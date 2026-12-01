import assert from 'node:assert/strict';
import fs from 'node:fs';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';

import {
  PARTICIPANT_CONCURRENCY_GRANULARITY,
  PARTICIPANT_READ_DEPENDENCY_SCOPE as READ_SCOPE,
  PARTICIPANT_TRANSACTION_FAILURE_CODE as CODE,
  PARTICIPANT_TRANSACTION_REFUSAL_CAUSE as CAUSE,
  PARTICIPANT_TRANSACTION_STATE as STATE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {
  decodeParticipantValidationText,
} from '../../src/partition/partition-participant-read-dependencies.js';
import {
  discardParticipantSessions,
  findParticipantSession,
  getRetainedRowKeyHistoryStats,
  resetParticipantRowKeyHistory,
} from '../../src/partition/partition-participant-transaction-session.js';
import {
  MAX_SCOPED_FOOTPRINT_TUPLES,
  extractStatementWriteFootprint,
} from '../../src/partition/partition-write-footprint-contract.js';
import {
  projectTransactionParticipantFailure,
} from '../../src/query/distributed/transaction-participant-error-projection.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {PG_WIRE_SQLSTATE} from '../../src/query/pg/pg-wire-constants.js';
import {
  GENERATION_ORIGIN_INDEX,
  PARTITION_ID,
  applyCommitted,
  beginMessage,
  clearFixtureSingletons,
  commitMessage,
  generationOf,
  identityOf,
  operationOf,
  prepareCommandOf,
  prepareMessage,
  queryMessage,
  resetFixtureSingletons,
  send,
  settleTicks,
  sha256,
  shutdownAll,
  startLeader,
  temporaryDbPath,
  txMessage,
} from '../test-helpers/participant-transaction-fixture.js';

const ORDER_LINE_TABLE = 'order_line';
const NEW_ORDER_TABLE = 'new_order';
const STOCK_TABLE = 'stock';
const WAREHOUSE_ID = 1;
const DELIVERY_STAMP = '2026-12-01T10:00:00Z';
const INITIAL_STOCK_QTY = 100;
const CONFLICT_SETTLE_WAIT_MS = 2000;
const SHORT_WAIT_MS = 50;

const ORDER_LINE_SCHEMA = Object.freeze({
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

const NEW_ORDER_SCHEMA = Object.freeze({
  columns: [
    {name: 'w_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'd_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'o_id', type: 'INTEGER', primaryKey: true, notNull: true},
  ],
  primaryKey: ['w_id', 'd_id', 'o_id'],
  tableConstraints: [],
});

const STOCK_SCHEMA = Object.freeze({
  columns: [
    {name: 'w_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'i_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'quantity', type: 'INTEGER', notNull: true, checkSql: 'quantity >= 0'},
  ],
  primaryKey: ['w_id', 'i_id'],
  tableConstraints: [],
});

const ORDER_LINE_PK = Object.freeze(['w_id', 'd_id', 'o_id', 'line_number']);
const ORDER_LINE_COLS = Object.freeze([
  'w_id', 'd_id', 'o_id', 'line_number', 'amount_cents', 'delivery_d',
]);
const STOCK_PK = Object.freeze(['w_id', 'i_id']);
const STOCK_COLS = Object.freeze(['w_id', 'i_id', 'quantity']);

const INSERT_ORDER_LINE_SQL =
  `INSERT INTO ${ORDER_LINE_TABLE} ` +
  '(w_id, d_id, o_id, line_number, amount_cents, delivery_d) VALUES (?, ?, ?, ?, ?, ?)';
const DELIVERY_MARK_LINES_SQL =
  `UPDATE ${ORDER_LINE_TABLE} SET delivery_d = ? WHERE w_id = ? AND d_id = ? AND o_id = ?`;
const DELIVERY_LINES_SQL =
  `SELECT amount_cents FROM ${ORDER_LINE_TABLE} ` +
  'WHERE w_id = ? AND d_id = ? AND o_id = ? ORDER BY line_number';
const UPDATE_ORDER_LINE_BY_WAREHOUSE_SQL =
  `UPDATE ${ORDER_LINE_TABLE} SET delivery_d = ? WHERE w_id = ?`;
const UPDATE_ORDER_LINE_UNSCOPED_SQL =
  `UPDATE ${ORDER_LINE_TABLE} SET delivery_d = ? WHERE d_id = ?`;
const SELECT_ORDER_LINE_UNSCOPED_SQL =
  `SELECT amount_cents FROM ${ORDER_LINE_TABLE} WHERE d_id = ?`;
const UPDATE_ORDER_LINE_MUTATE_PK_SQL =
  `UPDATE ${ORDER_LINE_TABLE} SET o_id = ? WHERE w_id = ? AND d_id = ? AND o_id = ?`;

const INSERT_NEW_ORDER_SQL =
  `INSERT INTO ${NEW_ORDER_TABLE} (w_id, d_id, o_id) VALUES (?, ?, ?)`;
const DELIVERY_OLDEST_NEW_ORDER_SQL =
  `SELECT o_id FROM ${NEW_ORDER_TABLE} WHERE w_id = ? AND d_id = ? ORDER BY o_id ASC LIMIT 1`;
const DELIVERY_DELETE_NEW_ORDER_SQL =
  `DELETE FROM ${NEW_ORDER_TABLE} WHERE w_id = ? AND d_id = ? AND o_id = ?`;
const SELECT_NEW_ORDER_RANGE_UNSCOPED_SQL =
  `SELECT o_id FROM ${NEW_ORDER_TABLE} WHERE o_id < ? ORDER BY o_id ASC LIMIT 1`;

const INSERT_STOCK_SQL =
  `INSERT INTO ${STOCK_TABLE} (w_id, i_id, quantity) VALUES (?, ?, ?)`;
const UPDATE_STOCK_SQL =
  `UPDATE ${STOCK_TABLE} SET quantity = quantity - ? WHERE w_id = ? AND i_id = ?`;

const CONFLICT_CODES = new Set([
  CODE.ALREADY_ACTIVE,
  CODE.STALE_READ,
  CODE.PREPARE_REFUSED,
  CODE.RESERVED,
]);

function txIdHex(prefixChar, index = 0) {
  return `${prefixChar}${index.toString(16).padStart(31, '0')}`;
}

function withImmediateProposals(leader) {
  leader.controllablePort.setProposeHandler(async (entry) => {
    leader.controllablePort.commit(entry);
  });
}

async function startTableLeader(tableName, schema, extra = {}) {
  const started = await startLeader({
    tableName,
    schema,
    ...extra,
  }, extra.partitionId ?? PARTITION_ID);
  started.leader.concurrencyGranularity = PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
  started.leader.conflictSettleWaitMs = extra.conflictSettleWaitMs ?? SHORT_WAIT_MS;
  if (extra.enableWaitQueue === true) {
    started.leader.cdcIntegrationService = {enabled: true};
  }
  withImmediateProposals(started.leader);
  return started;
}

function seedOrderLines(leader, rows) {
  const insert = leader.db.prepare(INSERT_ORDER_LINE_SQL);
  leader.db.transaction(() => {
    for (const [wId, dId, oId, lineNumber, amountCents, deliveryD = null] of rows) {
      insert.run(wId, dId, oId, lineNumber, amountCents, deliveryD);
    }
  })();
}

function seedNewOrders(leader, rows) {
  const insert = leader.db.prepare(INSERT_NEW_ORDER_SQL);
  leader.db.transaction(() => {
    for (const [wId, dId, oId] of rows) {
      insert.run(wId, dId, oId);
    }
  })();
}

function seedStockRows(leader, itemIds, qty = INITIAL_STOCK_QTY) {
  const insert = leader.db.prepare(INSERT_STOCK_SQL);
  leader.db.transaction(() => {
    for (const itemId of itemIds) {
      insert.run(WAREHOUSE_ID, itemId, qty);
    }
  })();
}

function readOrderLine(leader, wId, dId, oId, lineNumber) {
  return leader.db
    .prepare(
      `SELECT amount_cents, delivery_d FROM ${ORDER_LINE_TABLE} ` +
      'WHERE w_id = ? AND d_id = ? AND o_id = ? AND line_number = ?',
    )
    .get(wId, dId, oId, lineNumber) ?? null;
}

function readNewOrder(leader, wId, dId, oId) {
  return leader.db
    .prepare(
      `SELECT o_id FROM ${NEW_ORDER_TABLE} WHERE w_id = ? AND d_id = ? AND o_id = ?`,
    )
    .get(wId, dId, oId) ?? null;
}

function assertConflictRefusal(answer, label) {
  assert.equal(answer.success, false, `${label}: expected refusal, got ${JSON.stringify(answer)}`);
  assert.equal(
    CONFLICT_CODES.has(answer.failureCode),
    true,
    `${label}: expected conflict failureCode, got ${answer.failureCode}`,
  );
  if (answer.failureCode === CODE.PREPARE_REFUSED) {
    assert.equal(answer.refusalCause, CAUSE.CONFLICT, `${label}: expected refusalCause=conflict`);
  }
  const projected = projectTransactionParticipantFailure(answer);
  assert.equal(
    projected.errorCode,
    QUERY_ERROR_CODE.WRITE_CONFLICT,
    `${label}: must project to WRITE_CONFLICT (${PG_WIRE_SQLSTATE.SERIALIZATION_FAILURE})`,
  );
}

async function prepareAndCommit(leader, tx, label) {
  const prep = await send(leader, prepareMessage(tx));
  assert.equal(prep.success, true, `${label} PREPARE failed: ${JSON.stringify(prep)}`);
  const committed = await send(leader, commitMessage(tx, prep.preparedDigest));
  assert.equal(committed.success, true, `${label} COMMIT failed: ${JSON.stringify(committed)}`);
  assert.equal(committed.state, STATE.COMMITTED);
  return {prep, committed};
}

async function rollbackUnbound(leader, tx) {
  await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, tx));
}

async function runQuery(leader, tx, sql, params) {
  return send(leader, queryMessage(tx, sql, params));
}

test('conflicts-attributed-to-exact-dependency: distinguishes exact PK keys, PK-prefix spans, and unscoped partition footprints', async (t) => {
  resetFixtureSingletons();
  const {leader: olLeader} = await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
    partitionId: 'a5c-attr-ol',
  });
  const {leader: noLeader} = await startTableLeader(NEW_ORDER_TABLE, NEW_ORDER_SCHEMA, {
    partitionId: 'a5c-attr-no',
  });
  const {leader: stockLeader} = await startTableLeader(STOCK_TABLE, STOCK_SCHEMA, {
    partitionId: 'a5c-attr-stock',
  });
  try {
    seedOrderLines(olLeader, [[1, 2, 50, 1, 500, null]]);
    seedNewOrders(noLeader, [[1, 2, 50]]);
    seedStockRows(stockLeader, [10]);

    // Healthy control 1: exact full-PK INSERT on order_line and UPDATE on stock are scoped exact.
    const insertFp = extractStatementWriteFootprint({
      sql: INSERT_ORDER_LINE_SQL,
      params: [1, 1, 100, 1, 250, null],
      pkCols: ORDER_LINE_PK,
      allCols: ORDER_LINE_COLS,
    });
    assert.equal(insertFp.scoped, true);
    assert.deepEqual(insertFp.rowKeys, ['["1","1","100","1"]']);

    const stockFp = extractStatementWriteFootprint({
      sql: UPDATE_STOCK_SQL,
      params: [1, 1, 10],
      pkCols: STOCK_PK,
      allCols: STOCK_COLS,
    });
    assert.equal(stockFp.scoped, true);
    assert.deepEqual(stockFp.rowKeys, ['["1","10"]']);

    // Healthy control 2: non-leading predicate (missing w_id) stays unscoped partition-wide '*'.
    const unscopedWriteFp = extractStatementWriteFootprint({
      sql: UPDATE_ORDER_LINE_UNSCOPED_SQL,
      params: [DELIVERY_STAMP, 2],
      pkCols: ORDER_LINE_PK,
      allCols: ORDER_LINE_COLS,
    });
    assert.equal(unscopedWriteFp.scoped, false);
    assert.deepEqual(unscopedWriteFp.rowKeys, []);

    const txUnscopedRead = identityOf(txIdHex('a', 1), {
      partitionId: 'a5c-attr-ol',
      sessionId: 'a5c-attr-unscoped-read',
    });
    assert.equal((await send(olLeader, beginMessage(txUnscopedRead))).success, true);
    const unscopedReadRes = await runQuery(
      olLeader, txUnscopedRead, SELECT_ORDER_LINE_UNSCOPED_SQL, [2],
    );
    assert.equal(unscopedReadRes.success, true);
    const unscopedSession = findParticipantSession(olLeader, txUnscopedRead);
    assert.equal(unscopedSession.readScope, READ_SCOPE.PARTITION);
    assert.equal(unscopedSession.hasUnscopedRead, true);
    await rollbackUnbound(olLeader, txUnscopedRead);

    // Healthy control 3: true same-row stock conflict attributes exact row key '["1","10"]'.
    const txS1 = identityOf(txIdHex('a', 2), {partitionId: 'a5c-attr-stock', sessionId: 'a5c-s1'});
    const txS2 = identityOf(txIdHex('a', 3), {partitionId: 'a5c-attr-stock', sessionId: 'a5c-s2'});
    assert.equal((await send(stockLeader, beginMessage(txS1))).success, true);
    assert.equal((await send(stockLeader, beginMessage(txS2))).success, true);
    assert.equal((await runQuery(stockLeader, txS1, UPDATE_STOCK_SQL, [1, 1, 10])).success, true);
    const stockConflict = await runQuery(stockLeader, txS2, UPDATE_STOCK_SQL, [1, 1, 10]);
    assertConflictRefusal(stockConflict, 'same-row stock update');
    assert.equal(stockConflict.detail, '["1","10"]');
    await rollbackUnbound(stockLeader, txS1);
    await rollbackUnbound(stockLeader, txS2);

    t.diagnostic('healthy controls passed: exact INSERT/UPDATE, unscoped missing w_id, stock');

    // RED witness 1: DELIVERY_MARK_LINES binds contiguous leading prefix (w_id, d_id, o_id).
    const markLinesFp = extractStatementWriteFootprint({
      sql: DELIVERY_MARK_LINES_SQL,
      params: [DELIVERY_STAMP, 1, 2, 50],
      pkCols: ORDER_LINE_PK,
      allCols: ORDER_LINE_COLS,
    });
    assert.equal(
      markLinesFp.scoped,
      true,
      `DELIVERY_MARK_LINES must produce scoped PK-prefix span, got ${JSON.stringify(markLinesFp)}`,
    );
    assert.deepEqual(markLinesFp.rowKeys, []);
    assert.deepEqual(markLinesFp.prefixSpans, ['prefix:["1","2","50"]']);

    // RED witness 2: DELIVERY_OLDEST_NEW_ORDER records scoped PK-prefix span ['prefix:["1","2"]'].
    const txOldest = identityOf(txIdHex('a', 4), {
      partitionId: 'a5c-attr-no',
      sessionId: 'a5c-attr-oldest',
    });
    assert.equal((await send(noLeader, beginMessage(txOldest))).success, true);
    const oldestRes = await runQuery(noLeader, txOldest, DELIVERY_OLDEST_NEW_ORDER_SQL, [1, 2]);
    assert.equal(oldestRes.success, true);
    const oldestSession = findParticipantSession(noLeader, txOldest);
    assert.equal(
      oldestSession.hasUnscopedRead,
      false,
      `DELIVERY_OLDEST_NEW_ORDER must stay scoped (got readScope=${oldestSession.readScope})`,
    );
    assert.equal(oldestSession.readScope, 'spans');
    assert.deepEqual([...oldestSession.readPrefixSpans], ['prefix:["1","2"]']);
    await rollbackUnbound(noLeader, txOldest);

    // RED witness 3: DELIVERY_LINES records scoped PK-prefix span ['prefix:["1","2","50"]'].
    const txLines = identityOf(txIdHex('a', 5), {
      partitionId: 'a5c-attr-ol',
      sessionId: 'a5c-attr-lines',
    });
    assert.equal((await send(olLeader, beginMessage(txLines))).success, true);
    const linesRes = await runQuery(olLeader, txLines, DELIVERY_LINES_SQL, [1, 2, 50]);
    assert.equal(linesRes.success, true);
    const linesSession = findParticipantSession(olLeader, txLines);
    assert.equal(
      linesSession.hasUnscopedRead,
      false,
      `DELIVERY_LINES must stay scoped (got readScope=${linesSession.readScope})`,
    );
    assert.equal(linesSession.readScope, 'spans');
    assert.deepEqual([...linesSession.readPrefixSpans], ['prefix:["1","2","50"]']);
    await rollbackUnbound(olLeader, txLines);
  } finally {
    await shutdownAll(olLeader, noLeader, stockLeader);
    clearFixtureSingletons();
  }
});

test('disjoint-rows-progress-true-conflicts-refused: disjoint delivery/new_order transactions commit cleanly while overlapping exact, prefix, phantom, and unscoped cases refuse', async (t) => {
  resetFixtureSingletons();
  const {leader: olLeader} = await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
    partitionId: 'a5c-disjoint-ol',
  });
  const {leader: noLeader} = await startTableLeader(NEW_ORDER_TABLE, NEW_ORDER_SCHEMA, {
    partitionId: 'a5c-disjoint-no',
  });
  const {leader: stockLeader} = await startTableLeader(STOCK_TABLE, STOCK_SCHEMA, {
    partitionId: 'a5c-disjoint-stock',
  });
  try {
    seedOrderLines(olLeader, [
      [1, 2, 50, 1, 500, null],
      [1, 2, 51, 1, 600, null],
      [1, 2, 52, 1, 700, null],
    ]);
    seedNewOrders(noLeader, [[1, 2, 50], [1, 2, 51]]);
    seedStockRows(stockLeader, [7]);

    // --- HEALTHY ADVERSARIAL CONTROLS (must pass today AND stay refused after Phase 2) ---

    // Control 1a: T1 inserts order_line (1,2,50,2) while T2 runs DELIVERY_MARK_LINES (1,2,50).
    const txC1aIns = identityOf(txIdHex('b', 1), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c1a-1',
    });
    const txC1aMark = identityOf(txIdHex('b', 2), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c1a-2',
    });
    assert.equal((await send(olLeader, beginMessage(txC1aIns))).success, true);
    assert.equal((await send(olLeader, beginMessage(txC1aMark))).success, true);
    assert.equal(
      (await runQuery(olLeader, txC1aIns, INSERT_ORDER_LINE_SQL, [1, 2, 50, 2, 100, null])).success,
      true,
    );
    const c1aConflict = await runQuery(
      olLeader, txC1aMark, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50],
    );
    assertConflictRefusal(c1aConflict, 'Control 1a: insert (1,2,50,2) vs mark lines (1,2,50)');
    await rollbackUnbound(olLeader, txC1aIns);
    await rollbackUnbound(olLeader, txC1aMark);

    // Control 1b (reverse): T2 stages DELIVERY_MARK_LINES (1,2,50) first, T1 inserts (1,2,50,2).
    const txC1bMark = identityOf(txIdHex('b', 3), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c1b-1',
    });
    const txC1bIns = identityOf(txIdHex('b', 4), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c1b-2',
    });
    assert.equal((await send(olLeader, beginMessage(txC1bMark))).success, true);
    assert.equal((await send(olLeader, beginMessage(txC1bIns))).success, true);
    const c1bMarkRes = await runQuery(
      olLeader, txC1bMark, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50],
    );
    assert.equal(c1bMarkRes.success, true);
    const c1bConflict = await runQuery(
      olLeader, txC1bIns, INSERT_ORDER_LINE_SQL, [1, 2, 50, 2, 100, null],
    );
    assertConflictRefusal(c1bConflict, 'Control 1b: mark lines (1,2,50) vs insert (1,2,50,2)');
    await rollbackUnbound(olLeader, txC1bMark);
    await rollbackUnbound(olLeader, txC1bIns);

    // Control 2: Phantom insert new_order (1,2,49) after T2 ran DELIVERY_OLDEST_NEW_ORDER (1,2).
    const txC2Deliv = identityOf(txIdHex('b', 5), {
      partitionId: 'a5c-disjoint-no', sessionId: 'c2-1',
    });
    const txC2Ins = identityOf(txIdHex('b', 6), {
      partitionId: 'a5c-disjoint-no', sessionId: 'c2-2',
    });
    assert.equal((await send(noLeader, beginMessage(txC2Deliv))).success, true);
    const c2Read = await runQuery(noLeader, txC2Deliv, DELIVERY_OLDEST_NEW_ORDER_SQL, [1, 2]);
    assert.equal(c2Read.success, true);
    assert.equal((await send(noLeader, beginMessage(txC2Ins))).success, true);
    assert.equal(
      (await runQuery(noLeader, txC2Ins, INSERT_NEW_ORDER_SQL, [1, 2, 49])).success,
      true,
    );
    await prepareAndCommit(noLeader, txC2Ins, 'Control 2 phantom insert (1,2,49)');
    const c2Delete = await runQuery(noLeader, txC2Deliv, DELIVERY_DELETE_NEW_ORDER_SQL, [1, 2, 50]);
    assertConflictRefusal(c2Delete, 'Control 2: phantom new_order (1,2,49) vs oldest (1,2)');
    await rollbackUnbound(noLeader, txC2Deliv);

    // Control 3: Same stock row (1,7) conflict.
    const txC3a = identityOf(txIdHex('b', 7), {
      partitionId: 'a5c-disjoint-stock', sessionId: 'c3-1',
    });
    const txC3b = identityOf(txIdHex('b', 8), {
      partitionId: 'a5c-disjoint-stock', sessionId: 'c3-2',
    });
    assert.equal((await send(stockLeader, beginMessage(txC3a))).success, true);
    assert.equal((await send(stockLeader, beginMessage(txC3b))).success, true);
    assert.equal((await runQuery(stockLeader, txC3a, UPDATE_STOCK_SQL, [1, 1, 7])).success, true);
    const c3Conflict = await runQuery(stockLeader, txC3b, UPDATE_STOCK_SQL, [1, 1, 7]);
    assertConflictRefusal(c3Conflict, 'Control 3: same stock row (1,7)');
    await rollbackUnbound(stockLeader, txC3a);
    await rollbackUnbound(stockLeader, txC3b);

    // Control 4: Overlapping partial prefixes (1) vs (1,2,50).
    const txC4a = identityOf(txIdHex('b', 9), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c4-1',
    });
    const txC4b = identityOf(txIdHex('b', 10), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c4-2',
    });
    assert.equal((await send(olLeader, beginMessage(txC4a))).success, true);
    assert.equal((await send(olLeader, beginMessage(txC4b))).success, true);
    const c4aStage = await runQuery(
      olLeader, txC4a, UPDATE_ORDER_LINE_BY_WAREHOUSE_SQL, [DELIVERY_STAMP, 1],
    );
    assert.equal(c4aStage.success, true);
    const c4Conflict = await runQuery(
      olLeader, txC4b, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50],
    );
    assertConflictRefusal(c4Conflict, 'Control 4: overlapping prefixes (1) vs (1,2,50)');
    await rollbackUnbound(olLeader, txC4a);
    await rollbackUnbound(olLeader, txC4b);

    // Control 5: Unscoped predicate missing leading w_id conflicts with everything.
    const txC5a = identityOf(txIdHex('b', 11), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c5-1',
    });
    const txC5b = identityOf(txIdHex('b', 12), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'c5-2',
    });
    assert.equal((await send(olLeader, beginMessage(txC5a))).success, true);
    assert.equal((await send(olLeader, beginMessage(txC5b))).success, true);
    assert.equal(
      (await runQuery(olLeader, txC5a, INSERT_ORDER_LINE_SQL, [1, 1, 99, 1, 100, null])).success,
      true,
    );
    const c5Conflict = await runQuery(
      olLeader, txC5b, UPDATE_ORDER_LINE_UNSCOPED_SQL, [DELIVERY_STAMP, 2],
    );
    assertConflictRefusal(c5Conflict, 'Control 5: unscoped WHERE d_id=2 vs insert (1,1,99,1)');
    await rollbackUnbound(olLeader, txC5a);
    await rollbackUnbound(olLeader, txC5b);

    t.diagnostic('all 5 healthy adversarial controls passed and refused true conflicts');

    // --- MEASURING RED WITNESSES (fail today on 0ac6f0939; must commit cleanly in Phase 2) ---

    // Disjoint Case 1a: T1 insert (1,1,100,1) first, T2 DELIVERY_MARK_LINES (1,2,50).
    const txD1aIns = identityOf(txIdHex('b', 20), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd1a-1',
    });
    const txD1aMark = identityOf(txIdHex('b', 21), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd1a-2',
    });
    assert.equal((await send(olLeader, beginMessage(txD1aIns))).success, true);
    assert.equal((await send(olLeader, beginMessage(txD1aMark))).success, true);
    assert.equal(
      (await runQuery(olLeader, txD1aIns, INSERT_ORDER_LINE_SQL, [1, 1, 100, 1, 250, null]))
        .success,
      true,
    );
    const d1aMarkStage = await runQuery(
      olLeader, txD1aMark, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50],
    );
    assert.equal(
      d1aMarkStage.success,
      true,
      'Disjoint Case 1a: DELIVERY_MARK_LINES (1,2,50) falsely conflicted with (1,1,100,1): ' +
      JSON.stringify(d1aMarkStage),
    );
    await prepareAndCommit(olLeader, txD1aIns, 'Disjoint Case 1a T1 insert');
    await prepareAndCommit(olLeader, txD1aMark, 'Disjoint Case 1a T2 DELIVERY_MARK_LINES');
    assert.equal(readOrderLine(olLeader, 1, 1, 100, 1)?.amount_cents, 250);
    assert.equal(readOrderLine(olLeader, 1, 2, 50, 1)?.delivery_d, DELIVERY_STAMP);

    // Disjoint Case 1b (reverse): T2 DELIVERY_MARK_LINES (1,2,51) first, T1 insert (1,1,101,1).
    const txD1bMark = identityOf(txIdHex('b', 22), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd1b-1',
    });
    const txD1bIns = identityOf(txIdHex('b', 23), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd1b-2',
    });
    assert.equal((await send(olLeader, beginMessage(txD1bMark))).success, true);
    assert.equal((await send(olLeader, beginMessage(txD1bIns))).success, true);
    assert.equal(
      (await runQuery(olLeader, txD1bMark, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 51]))
        .success,
      true,
    );
    const d1bInsStage = await runQuery(
      olLeader, txD1bIns, INSERT_ORDER_LINE_SQL, [1, 1, 101, 1, 300, null],
    );
    assert.equal(
      d1bInsStage.success,
      true,
      'Disjoint Case 1b: insert (1,1,101,1) falsely conflicted with (1,2,51): ' +
      JSON.stringify(d1bInsStage),
    );
    await prepareAndCommit(olLeader, txD1bMark, 'Disjoint Case 1b T2 DELIVERY_MARK_LINES');
    await prepareAndCommit(olLeader, txD1bIns, 'Disjoint Case 1b T1 insert');
    assert.equal(readOrderLine(olLeader, 1, 2, 51, 1)?.delivery_d, DELIVERY_STAMP);
    assert.equal(readOrderLine(olLeader, 1, 1, 101, 1)?.amount_cents, 300);

    // Disjoint Case 2: DELIVERY_OLDEST_NEW_ORDER (1,2) vs disjoint new_order insert (1,1,101).
    const txD2Deliv = identityOf(txIdHex('b', 24), {
      partitionId: 'a5c-disjoint-no', sessionId: 'd2-1',
    });
    const txD2Ins = identityOf(txIdHex('b', 25), {
      partitionId: 'a5c-disjoint-no', sessionId: 'd2-2',
    });
    assert.equal((await send(noLeader, beginMessage(txD2Deliv))).success, true);
    const d2Read = await runQuery(noLeader, txD2Deliv, DELIVERY_OLDEST_NEW_ORDER_SQL, [1, 2]);
    assert.equal(d2Read.success, true);
    const oldestOid = d2Read.rows[0].o_id;
    assert.equal((await send(noLeader, beginMessage(txD2Ins))).success, true);
    assert.equal(
      (await runQuery(noLeader, txD2Ins, INSERT_NEW_ORDER_SQL, [1, 1, 101])).success,
      true,
    );
    await prepareAndCommit(noLeader, txD2Ins, 'Disjoint Case 2 T1 new_order (1,1,101)');
    const d2Del = await runQuery(
      noLeader, txD2Deliv, DELIVERY_DELETE_NEW_ORDER_SQL, [1, 2, oldestOid],
    );
    assert.equal(
      d2Del.success,
      true,
      'Disjoint Case 2: DELIVERY_DELETE_NEW_ORDER failed after disjoint new_order insert: ' +
      JSON.stringify(d2Del),
    );
    await prepareAndCommit(noLeader, txD2Deliv, 'Disjoint Case 2 T2 delivery delete');
    assert.equal(readNewOrder(noLeader, 1, 1, 101)?.o_id, 101);
    assert.equal(readNewOrder(noLeader, 1, 2, oldestOid), null);

    // Disjoint Case 3: DELIVERY_LINES (1,2,52) vs disjoint order_line insert (1,1,102,1).
    const txD3Deliv = identityOf(txIdHex('b', 26), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd3-1',
    });
    const txD3Ins = identityOf(txIdHex('b', 27), {
      partitionId: 'a5c-disjoint-ol', sessionId: 'd3-2',
    });
    assert.equal((await send(olLeader, beginMessage(txD3Deliv))).success, true);
    const d3Read = await runQuery(olLeader, txD3Deliv, DELIVERY_LINES_SQL, [1, 2, 52]);
    assert.equal(d3Read.success, true);
    assert.equal((await send(olLeader, beginMessage(txD3Ins))).success, true);
    assert.equal(
      (await runQuery(olLeader, txD3Ins, INSERT_ORDER_LINE_SQL, [1, 1, 102, 1, 450, null]))
        .success,
      true,
    );
    await prepareAndCommit(olLeader, txD3Ins, 'Disjoint Case 3 T1 order_line (1,1,102,1)');
    const d3Mark = await runQuery(
      olLeader, txD3Deliv, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 52],
    );
    assert.equal(
      d3Mark.success,
      true,
      'Disjoint Case 3: DELIVERY_MARK_LINES failed after disjoint order_line insert: ' +
      JSON.stringify(d3Mark),
    );
    await prepareAndCommit(olLeader, txD3Deliv, 'Disjoint Case 3 T2 DELIVERY_MARK_LINES');
    assert.equal(readOrderLine(olLeader, 1, 1, 102, 1)?.amount_cents, 450);
    assert.equal(readOrderLine(olLeader, 1, 2, 52, 1)?.delivery_d, DELIVERY_STAMP);
  } finally {
    await shutdownAll(olLeader, noLeader, stockLeader);
    clearFixtureSingletons();
  }
});

test('generation-and-range-safety: preserves reopen hydration, generation-history conflict refusal, range/PK-mutation safety, and fail-closed validationText decoding', async (t) => {
  resetFixtureSingletons();
  const {directory: olDir, dbPath: olDbPath} = temporaryDbPath();
  const {directory: noDir, dbPath: noDbPath} = temporaryDbPath();
  let olLeader1 = null;
  let olLeader2 = null;
  let noLeader = null;
  try {
    olLeader1 = (await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
      partitionId: 'a5c-reopen-ol',
      dbPath: olDbPath,
    })).leader;
    noLeader = (await startTableLeader(NEW_ORDER_TABLE, NEW_ORDER_SCHEMA, {
      partitionId: 'a5c-reopen-no',
      dbPath: noDbPath,
    })).leader;

    seedOrderLines(olLeader1, [[1, 2, 50, 1, 500, null]]);
    seedNewOrders(noLeader, [[1, 2, 50], [1, 2, 51]]);

    // Healthy control A: PK-mutating UPDATE and range-only (non-leading) SELECT stay unscoped.
    const mutatePkFp = extractStatementWriteFootprint({
      sql: UPDATE_ORDER_LINE_MUTATE_PK_SQL,
      params: [99, 1, 2, 50],
      pkCols: ORDER_LINE_PK,
      allCols: ORDER_LINE_COLS,
    });
    assert.equal(mutatePkFp.scoped, false, 'UPDATE mutating PK column must remain unscoped');

    const txRange = identityOf(txIdHex('c', 1), {
      partitionId: 'a5c-reopen-no', sessionId: 'c-range',
    });
    const txOther = identityOf(txIdHex('c', 2), {
      partitionId: 'a5c-reopen-no', sessionId: 'c-other',
    });
    assert.equal((await send(noLeader, beginMessage(txRange))).success, true);
    assert.equal(
      (await runQuery(noLeader, txRange, SELECT_NEW_ORDER_RANGE_UNSCOPED_SQL, [100])).success,
      true,
    );
    assert.equal(findParticipantSession(noLeader, txRange).hasUnscopedRead, true);
    assert.equal((await send(noLeader, beginMessage(txOther))).success, true);
    assert.equal(
      (await runQuery(noLeader, txOther, INSERT_NEW_ORDER_SQL, [1, 3, 200])).success,
      true,
    );
    await prepareAndCommit(noLeader, txOther, 'Healthy control A intervening commit');
    const rangeDelete = await runQuery(
      noLeader, txRange, DELIVERY_DELETE_NEW_ORDER_SQL, [1, 2, 50],
    );
    assertConflictRefusal(rangeDelete, 'Healthy control A: non-leading range must refuse');
    await rollbackUnbound(noLeader, txRange);

    // Healthy control B: PREPARED DELIVERY_MARK_LINES (1,2,50) survives volatile wipe & full
    // file-backed PartitionService reopen and refuses overlapping (1,2,50,9).
    const txPrep = identityOf(txIdHex('c', 3), {
      partitionId: 'a5c-reopen-ol', sessionId: 'c-prep',
    });
    assert.equal((await send(olLeader1, beginMessage(txPrep))).success, true);
    assert.equal(
      (await runQuery(olLeader1, txPrep, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50]))
        .success,
      true,
    );
    const prepRes = await send(olLeader1, prepareMessage(txPrep));
    assert.equal(prepRes.success, true);

    // Wipe volatile caches and reconstruct from disk on olLeader1:
    olLeader1.db.pragma('wal_checkpoint(TRUNCATE)');
    discardParticipantSessions(olLeader1);
    resetParticipantRowKeyHistory(olLeader1);

    const txOverlapWipe = identityOf(txIdHex('c', 4), {
      partitionId: 'a5c-reopen-ol', sessionId: 'c-overlap-wipe',
    });
    assert.equal((await send(olLeader1, beginMessage(txOverlapWipe))).success, true);
    const overlapStage = await runQuery(
      olLeader1, txOverlapWipe, INSERT_ORDER_LINE_SQL, [1, 2, 50, 9, 100, null],
    );
    assertConflictRefusal(
      overlapStage,
      'Healthy control B1: overlapping insert (1,2,50,9) refused after disk reconstruction',
    );
    await rollbackUnbound(olLeader1, txOverlapWipe);

    // Full process-level PartitionService reopen from dbPath:
    olLeader1.db.pragma('wal_checkpoint(TRUNCATE)');
    await shutdownAll(olLeader1);
    olLeader1 = null;

    olLeader2 = (await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
      partitionId: 'a5c-reopen-ol',
      dbPath: olDbPath,
      generationOrigin: false,
      releaseAdmission: false,
    })).leader;
    discardParticipantSessions(olLeader2);
    resetParticipantRowKeyHistory(olLeader2);

    const txOverlapApply = identityOf(txIdHex('c', 8), {
      partitionId: 'a5c-reopen-ol', sessionId: 'c-overlap-apply',
    });
    const overlapPrepCmd = prepareCommandOf(
      txOverlapApply,
      [operationOf({id: 'ol-ov'}, {
        sql: INSERT_ORDER_LINE_SQL, params: [1, 2, 50, 9, 100, null],
      })],
      generationOf(olLeader2),
      'a5c-reopen-ol',
      GENERATION_ORIGIN_INDEX,
      {readScope: READ_SCOPE.NONE},
    );
    assert.equal(applyCommitted(olLeader2, overlapPrepCmd), null);
    const overlapRow = olLeader2.db
      .prepare('SELECT state FROM _participant_transactions WHERE participant_id = ?')
      .get(txOverlapApply.participantId);
    assert.equal(
      overlapRow,
      undefined,
      'Healthy control B2: overlapping PREPARE on reopened PartitionService must be RESERVED',
    );

    // Healthy control C: Malformed 'spans' validationText fails closed in decoder.
    const genDigest = sha256('generation:1');
    const malformedSpans = [
      JSON.stringify([['partition', 'a5c-reopen-ol', genDigest, GENERATION_ORIGIN_INDEX,
        {readScope: 'spans', readPrefixSpans: []}]]),
      JSON.stringify([['partition', 'a5c-reopen-ol', genDigest, GENERATION_ORIGIN_INDEX,
        {readScope: 'spans', readPrefixSpans: ['not-a-prefix']}]]),
      JSON.stringify([['partition', 'a5c-reopen-ol', genDigest, GENERATION_ORIGIN_INDEX,
        {readScope: 'spans', readPrefixSpans: ['prefix:["1","3"]', 'prefix:["1","2"]']}]]),
    ];
    for (let i = 0; i < malformedSpans.length; i += 1) {
      assert.equal(
        decodeParticipantValidationText(malformedSpans[i]),
        null,
        `Healthy control C: malformed spans validationText #${i} must fail closed`,
      );
    }

    t.diagnostic('healthy generation/reopen/range/malformed-spans controls passed');

    // RED witness 1: On the freshly reopened PartitionService holding PREPARED (1,2,50),
    // a disjoint PREPARE for order_line (1,1,100,1) MUST apply as PREPARED and COMMIT cleanly,
    // and then the reopened PREPARED (1,2,50) transaction MUST COMMIT cleanly too!
    const txDisjointReopen = identityOf(txIdHex('c', 5), {
      partitionId: 'a5c-reopen-ol', sessionId: 'c-disjoint-reopen',
    });
    const disjointPrepCmd = prepareCommandOf(
      txDisjointReopen,
      [operationOf({id: 'ol-disjoint'}, {
        sql: INSERT_ORDER_LINE_SQL, params: [1, 1, 100, 1, 333, null],
      })],
      generationOf(olLeader2),
      'a5c-reopen-ol',
      GENERATION_ORIGIN_INDEX,
      {readScope: READ_SCOPE.NONE},
    );
    assert.equal(applyCommitted(olLeader2, disjointPrepCmd), null);
    const disjointPrepRow = olLeader2.db
      .prepare('SELECT state, prepared_digest FROM _participant_transactions ' +
        'WHERE participant_id = ?')
      .get(txDisjointReopen.participantId);
    assert.equal(
      disjointPrepRow?.state,
      STATE.PREPARED,
      'Reopen RED witness 1: disjoint PREPARE (1,1,100,1) falsely blocked by reopened ' +
      `PREPARED (1,2,50): row=${JSON.stringify(disjointPrepRow)}`,
    );
    const commitDisjoint = await send(
      olLeader2, commitMessage(txDisjointReopen, disjointPrepRow.prepared_digest),
    );
    assert.equal(commitDisjoint.success, true);
    const commitPrep = await send(olLeader2, commitMessage(txPrep, prepRes.preparedDigest));
    assert.equal(
      commitPrep.success,
      true,
      'Reopen RED witness 1: reopened PREPARED (1,2,50) failed to commit after disjoint commit: ' +
      JSON.stringify(commitPrep),
    );
    assert.equal(readOrderLine(olLeader2, 1, 1, 100, 1)?.amount_cents, 333);
    assert.equal(readOrderLine(olLeader2, 1, 2, 50, 1)?.delivery_d, DELIVERY_STAMP);

    // RED witness 2: Hydrating generation history from durable SQLite after reset allows disjoint
    // DELIVERY_OLDEST_NEW_ORDER (1,2) to PREPARE and COMMIT after new_order (1,1,200) committed.
    const txReaderHydrate = identityOf(txIdHex('c', 6), {
      partitionId: 'a5c-reopen-no', sessionId: 'c-hydrate-reader',
    });
    const txWriterDisjoint = identityOf(txIdHex('c', 7), {
      partitionId: 'a5c-reopen-no', sessionId: 'c-hydrate-writer',
    });
    assert.equal((await send(noLeader, beginMessage(txReaderHydrate))).success, true);
    assert.equal(
      (await runQuery(noLeader, txReaderHydrate, DELIVERY_OLDEST_NEW_ORDER_SQL, [1, 2])).success,
      true,
    );
    assert.equal(
      (await runQuery(noLeader, txReaderHydrate, DELIVERY_DELETE_NEW_ORDER_SQL, [1, 2, 50]))
        .success,
      true,
    );
    assert.equal((await send(noLeader, beginMessage(txWriterDisjoint))).success, true);
    assert.equal(
      (await runQuery(noLeader, txWriterDisjoint, INSERT_NEW_ORDER_SQL, [1, 1, 200])).success,
      true,
    );
    await prepareAndCommit(noLeader, txWriterDisjoint, 'Reopen RED witness 2 disjoint new_order');
    resetParticipantRowKeyHistory(noLeader);
    await prepareAndCommit(noLeader, txReaderHydrate, 'Reopen RED witness 2 hydrated reader');
    assert.equal(readNewOrder(noLeader, 1, 1, 200)?.o_id, 200);
    assert.equal(readNewOrder(noLeader, 1, 2, 50), null);
  } finally {
    await shutdownAll(olLeader1, olLeader2, noLeader);
    fs.rmSync(olDir, {recursive: true, force: true});
    fs.rmSync(noDir, {recursive: true, force: true});
    clearFixtureSingletons();
  }
});

test('retry-and-reservation-lifetime-controls: enforces 64-tuple bound, releases prefix claims on rollback, wakes blocked overlapping waiters, and never blocks disjoint writers', async (t) => {
  resetFixtureSingletons();
  const {leader: olLeader} = await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
    partitionId: 'a5c-life-ol',
    enableWaitQueue: true,
    conflictSettleWaitMs: CONFLICT_SETTLE_WAIT_MS,
  });
  try {
    seedOrderLines(olLeader, [[1, 2, 50, 1, 500, null]]);

    // Healthy control 1: > MAX_SCOPED_FOOTPRINT_TUPLES (65) IN-list widens fail-closed to unscoped.
    const overBoundValues = Array.from(
      {length: MAX_SCOPED_FOOTPRINT_TUPLES + 1},
      (_, i) => i + 1,
    );
    const placeholders = overBoundValues.map(() => '?').join(', ');
    const overBoundSql =
      `UPDATE ${ORDER_LINE_TABLE} SET delivery_d = ? WHERE w_id = ? AND d_id IN (${placeholders})`;
    const overBoundFp = extractStatementWriteFootprint({
      sql: overBoundSql,
      params: [DELIVERY_STAMP, 1, ...overBoundValues],
      pkCols: ORDER_LINE_PK,
      allCols: ORDER_LINE_COLS,
    });
    assert.equal(overBoundFp.scoped, false, 'over-bound (>64) IN-list must widen to unscoped');

    // Holder acquires active prefix write DELIVERY_MARK_LINES (1,2,50).
    const txHold = identityOf(txIdHex('d', 1), {
      partitionId: 'a5c-life-ol', sessionId: 'life-hold',
    });
    assert.equal((await send(olLeader, beginMessage(txHold))).success, true);
    assert.equal(
      (await runQuery(olLeader, txHold, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 2, 50]))
        .success,
      true,
    );

    // Healthy control 2: Overlapping writer (1,2,50,9) parks behind active holder until rollback.
    const txOverlap = identityOf(txIdHex('d', 2), {
      partitionId: 'a5c-life-ol', sessionId: 'life-overlap',
    });
    assert.equal((await send(olLeader, beginMessage(txOverlap))).success, true);
    let overlapSettled = false;
    const overlapPromise = runQuery(
      olLeader, txOverlap, INSERT_ORDER_LINE_SQL, [1, 2, 50, 9, 111, null],
    ).then((res) => {
      overlapSettled = true;
      return res;
    });
    await settleTicks(6);
    assert.equal(overlapSettled, false, 'overlapping writer (1,2,50,9) must park behind holder');

    t.diagnostic('healthy bound and overlapping-waiter parking controls passed');

    // RED witness: While txHold holds DELIVERY_MARK_LINES (1,2,50), a disjoint writer (1,3,70,1)
    // must stage and commit immediately without waiting for txHold to settle!
    const txDisjoint = identityOf(txIdHex('d', 3), {
      partitionId: 'a5c-life-ol', sessionId: 'life-disjoint',
    });
    assert.equal((await send(olLeader, beginMessage(txDisjoint))).success, true);
    let disjointSettled = false;
    const disjointPromise = runQuery(
      olLeader, txDisjoint, INSERT_ORDER_LINE_SQL, [1, 3, 70, 1, 222, null],
    ).then((res) => {
      disjointSettled = true;
      return res;
    });
    await settleTicks(6);
    assert.equal(
      disjointSettled,
      true,
      'RED witness: disjoint writer (1,3,70,1) falsely parked behind active (1,2,50)',
    );
    const disjointStage = await disjointPromise;
    assert.equal(disjointStage.success, true);
    await prepareAndCommit(olLeader, txDisjoint, 'disjoint writer while prefix holder active');

    // Now roll back txHold -> txOverlap wakes up, stages, commits; idle history prunes to 0.
    await rollbackUnbound(olLeader, txHold);
    const overlapRes = await overlapPromise;
    assert.equal(overlapRes.success, true, `woken waiter failed: ${JSON.stringify(overlapRes)}`);
    await prepareAndCommit(olLeader, txOverlap, 'woken overlapping waiter after holder rollback');
    assert.equal(readOrderLine(olLeader, 1, 2, 50, 9)?.amount_cents, 111);
    assert.equal(readOrderLine(olLeader, 1, 3, 70, 1)?.amount_cents, 222);

    const idleStats = getRetainedRowKeyHistoryStats(olLeader);
    assert.equal(idleStats.scopedGenerationCount, 0);
    assert.equal(idleStats.committedRowKeyCount, 0);
    assert.equal(idleStats.preparedParticipantCount, 0);
  } finally {
    await shutdownAll(olLeader);
    clearFixtureSingletons();
  }
});

async function runSameOrderTrueContentionControl(olLeader) {
  let trueConflictCount = 0;
  for (let k = 0; k < 2; k += 1) {
    const targetOrder = 10 + k;
    const txD = identityOf(txIdHex('e', k * 2 + 1), {
      partitionId: 'a5c-amp-ol', sessionId: `amp-true-d-${k}`,
    });
    const txN = identityOf(txIdHex('e', k * 2 + 2), {
      partitionId: 'a5c-amp-ol', sessionId: `amp-true-n-${k}`,
    });
    assert.equal((await send(olLeader, beginMessage(txD))).success, true);
    assert.equal((await send(olLeader, beginMessage(txN))).success, true);
    assert.equal(
      (await runQuery(
        olLeader, txD, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, 4, targetOrder],
      )).success,
      true,
    );
    const conflictRes = await runQuery(
      olLeader, txN, INSERT_ORDER_LINE_SQL, [1, 4, targetOrder, 9, 99, null],
    );
    if (!conflictRes.success && CONFLICT_CODES.has(conflictRes.failureCode)) {
      trueConflictCount += 1;
    }
    await rollbackUnbound(olLeader, txD);
    await rollbackUnbound(olLeader, txN);
  }
  return trueConflictCount;
}

test('real-attempt-amplification-reduction: eliminates false conflict amplification across concurrent multi-district delivery and new_order workloads while preserving true same-district contention', async (t) => {
  resetFixtureSingletons();
  const {leader: olLeader} = await startTableLeader(ORDER_LINE_TABLE, ORDER_LINE_SCHEMA, {
    partitionId: 'a5c-amp-ol',
  });
  const {leader: noLeader} = await startTableLeader(NEW_ORDER_TABLE, NEW_ORDER_SCHEMA, {
    partitionId: 'a5c-amp-no',
  });
  try {
    const initialNewOrders = [];
    const initialOrderLines = [];
    for (let d = 1; d <= 4; d += 1) {
      for (let o = 10; o <= 11; o += 1) {
        initialNewOrders.push([WAREHOUSE_ID, d, o]);
        initialOrderLines.push([WAREHOUSE_ID, d, o, 1, 100 * d, null]);
        initialOrderLines.push([WAREHOUSE_ID, d, o, 2, 150 * d, null]);
      }
    }
    seedNewOrders(noLeader, initialNewOrders);
    seedOrderLines(olLeader, initialOrderLines);

    // 1. Healthy positive contention control: 2 same-order delivery vs new_order MUST conflict.
    const trueConflictCount = await runSameOrderTrueContentionControl(olLeader);
    assert.equal(
      trueConflictCount,
      2,
      `Healthy control: true same-order contention must produce 2 conflicts, got ${trueConflictCount}`,
    );

    // 2. Measuring workload: 8 delivery transactions (districts 1..4) interleaved concurrently with
    // 24 disjoint new_order transactions (on disjoint districts/orders), measuring committed
    // completions, false conflict counts, total attempts, and retry elapsed separately.
    let txSeq = 100;
    let totalAttempts = 0;
    let disjointFalseConflicts = 0;
    let committedDeliveries = 0;
    let committedNewOrders = 0;
    let retryElapsedMs = 0;

    async function runDisjointNewOrderWave(deliveryDistrict, baseOrderId) {
      const targetDistrict = (deliveryDistrict % 4) + 1;
      const orderId = baseOrderId;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        totalAttempts += 1;
        const attemptStart = performance.now();
        const idHex = txIdHex('f', txSeq++);
        const noTx = identityOf(idHex, {partitionId: 'a5c-amp-no', sessionId: `no-${txSeq}`});
        const olTx = identityOf(idHex, {partitionId: 'a5c-amp-ol', sessionId: `ol-${txSeq}`});
        assert.equal((await send(noLeader, beginMessage(noTx))).success, true);
        assert.equal((await send(olLeader, beginMessage(olTx))).success, true);
        const rNo = await runQuery(
          noLeader, noTx, INSERT_NEW_ORDER_SQL, [1, targetDistrict, orderId],
        );
        const rOl1 = rNo.success ?
          await runQuery(
            olLeader, olTx, INSERT_ORDER_LINE_SQL, [1, targetDistrict, orderId, 1, 50, null],
          ) : rNo;
        const rOl2 = rOl1.success ?
          await runQuery(
            olLeader, olTx, INSERT_ORDER_LINE_SQL, [1, targetDistrict, orderId, 2, 75, null],
          ) : rOl1;
        const pNo = rOl2.success ? await send(noLeader, prepareMessage(noTx)) : rOl2;
        const pOl = pNo.success ? await send(olLeader, prepareMessage(olTx)) : pNo;
        if (pNo.success && pOl.success) {
          const cNo = await send(noLeader, commitMessage(noTx, pNo.preparedDigest));
          const cOl = await send(olLeader, commitMessage(olTx, pOl.preparedDigest));
          assert.equal(cNo.success, true);
          assert.equal(cOl.success, true);
          committedNewOrders += 1;
          return true;
        }
        disjointFalseConflicts += 1;
        retryElapsedMs += performance.now() - attemptStart;
        await rollbackUnbound(noLeader, noTx);
        await rollbackUnbound(olLeader, olTx);
      }
      return false;
    }

    for (let round = 0; round < 8; round += 1) {
      const deliveryDistrict = (round % 4) + 1;
      const idHex = txIdHex('9', txSeq++);
      const dNoTx = identityOf(idHex, {partitionId: 'a5c-amp-no', sessionId: `del-no-${round}`});
      const dOlTx = identityOf(idHex, {partitionId: 'a5c-amp-ol', sessionId: `del-ol-${round}`});
      totalAttempts += 1;
      const dStart = performance.now();

      assert.equal((await send(noLeader, beginMessage(dNoTx))).success, true);
      assert.equal((await send(olLeader, beginMessage(dOlTx))).success, true);

      const oldest = await runQuery(
        noLeader, dNoTx, DELIVERY_OLDEST_NEW_ORDER_SQL, [1, deliveryDistrict],
      );
      assert.equal(oldest.success, true);
      const oId = oldest.rows[0].o_id;
      const lines = await runQuery(
        olLeader, dOlTx, DELIVERY_LINES_SQL, [1, deliveryDistrict, oId],
      );
      assert.equal(lines.success, true);

      // Interleave 2 disjoint new_order transactions BEFORE delivery stages writes.
      await runDisjointNewOrderWave(deliveryDistrict, 500 + round * 10 + 1);
      await runDisjointNewOrderWave(deliveryDistrict, 500 + round * 10 + 2);

      const delNo = await runQuery(
        noLeader, dNoTx, DELIVERY_DELETE_NEW_ORDER_SQL, [1, deliveryDistrict, oId],
      );
      const markOl = delNo.success ?
        await runQuery(
          olLeader, dOlTx, DELIVERY_MARK_LINES_SQL, [DELIVERY_STAMP, 1, deliveryDistrict, oId],
        ) : delNo;

      // Interleave 1 disjoint new_order WHILE delivery holds staged DELIVERY_MARK_LINES.
      if (markOl.success) {
        await runDisjointNewOrderWave(deliveryDistrict, 500 + round * 10 + 3);
      }

      const pDNo = markOl.success ? await send(noLeader, prepareMessage(dNoTx)) : markOl;
      const pDOl = pDNo.success ? await send(olLeader, prepareMessage(dOlTx)) : pDNo;
      if (pDNo.success && pDOl.success) {
        const cDNo = await send(noLeader, commitMessage(dNoTx, pDNo.preparedDigest));
        const cDOl = await send(olLeader, commitMessage(dOlTx, pDOl.preparedDigest));
        assert.equal(cDNo.success, true);
        assert.equal(cDOl.success, true);
        committedDeliveries += 1;
      } else {
        disjointFalseConflicts += 1;
        retryElapsedMs += performance.now() - dStart;
        await rollbackUnbound(noLeader, dNoTx);
        await rollbackUnbound(olLeader, dOlTx);
      }
    }

    const expectedTotal = 8 + 24;
    const committedCompletions = committedDeliveries + committedNewOrders;
    t.diagnostic(
      `A5C amplification metrics: trueConflicts=${trueConflictCount}/2, ` +
      `disjointFalseConflicts=${disjointFalseConflicts}, totalAttempts=${totalAttempts}, ` +
      `committedDeliveries=${committedDeliveries}/8, ` +
      `committedNewOrders=${committedNewOrders}/24, ` +
      `retryElapsedMs=${retryElapsedMs.toFixed(2)}`,
    );

    assert.equal(
      disjointFalseConflicts,
      0,
      'Expected 0 false conflicts across disjoint multi-district delivery+new_order workload, ' +
      `observed ${disjointFalseConflicts} false conflicts across ${totalAttempts} attempts ` +
      `(committedDeliveries=${committedDeliveries}/8, committedNewOrders=${committedNewOrders}/24)`,
    );
    assert.equal(committedCompletions, expectedTotal);
    assert.equal(totalAttempts, expectedTotal);
  } finally {
    await shutdownAll(olLeader, noLeader);
    clearFixtureSingletons();
  }
});

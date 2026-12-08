import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';

import {
  PARTICIPANT_CONCURRENCY_GRANULARITY,
  PARTICIPANT_TRANSACTION_FAILURE_CODE as CODE,
  PARTICIPANT_TRANSACTION_REPLAY_BOUND as BOUND,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {
  discardParticipantSessions,
  findParticipantSession,
  getRetainedRowKeyHistoryStats,
  resetParticipantRowKeyHistory,
} from '../../src/partition/partition-participant-transaction-session.js';
import {
  getStagingReplayStats,
} from '../../src/partition/partition-participant-transaction-staging.js';
import {
  readPartitionWriteGeneration,
} from '../../src/partition/partition-participant-transaction-store.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {
  V3,
  alterCommandOf,
  applyProposal,
  beginMessage,
  clearFixtureSingletons,
  commitDecision,
  commitMessage,
  identityOf,
  isDecisionCommand,
  isPrepareCommand,
  prepareCommandOf,
  prepareMessage,
  queryMessage,
  resetFixtureSingletons,
  resumeFixtureParticipantAdmission,
  send,
  shutdownAll,
  startLeader,
  temporaryDbPath,
  txMessage,
} from '../test-helpers/participant-transaction-fixture.js';

const STOCK_TABLE = 'stock';
const WAREHOUSE_ID = 1;
const INITIAL_STOCK_QTY = 100;
const DECREMENT_BY_ONE = 1;
const BATCH_SIZE_N = 10;
const LINEAR_EXECUTION_ALLOWANCE = 2;
const DISJOINT_AUTOCOMMIT_BASE_ITEM = 100;
const DISJOINT_TX_BASE_ITEM = 200;
const SEED_ITEM_COUNT = 260;
const MAX_RETAINED_GENERATIONS_BOUND = 1024;
const EVICTION_COMMIT_COUNT = 1030;
const CONFLICT_SETTLE_WAIT_MS = 50;
const LARGE_PAYLOAD_BYTES = 16384;

const STOCK_SCHEMA = Object.freeze({
  columns: [
    {name: 'w_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'i_id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'quantity', type: 'INTEGER', notNull: true, checkSql: 'quantity >= 0'},
  ],
  primaryKey: ['w_id', 'i_id'],
  tableConstraints: [],
});

const INSERT_STOCK_SQL =
  `INSERT INTO ${STOCK_TABLE} (w_id, i_id, quantity) VALUES (?, ?, ?)`;
const UPDATE_STOCK_SQL =
  `UPDATE ${STOCK_TABLE} SET quantity = quantity - ? WHERE w_id = ? AND i_id = ?`;
const SELECT_STOCK_SQL =
  `SELECT quantity FROM ${STOCK_TABLE} WHERE w_id = ? AND i_id = ?`;
const COUNT_STOCK_SQL =
  `SELECT COUNT(*) AS cnt FROM ${STOCK_TABLE}`;
const UNSCOPED_STOCK_UPDATE_SQL =
  `UPDATE ${STOCK_TABLE} SET quantity = quantity + 0`;

function txIdHex(prefixChar, index = 0) {
  return `${prefixChar}${index.toString(16).padStart(31, '0')}`;
}

function stockRowQty(leader, wId, iId) {
  return leader.db
    .prepare(`SELECT quantity FROM ${STOCK_TABLE} WHERE w_id = ? AND i_id = ?`)
    .get(wId, iId)?.quantity ?? null;
}

function seedStockRows(leader, count = SEED_ITEM_COUNT, quantity = INITIAL_STOCK_QTY) {
  const insert = leader.db.prepare(INSERT_STOCK_SQL);
  leader.db.transaction(() => {
    for (let i = 1; i <= count; i += 1) {
      insert.run(WAREHOUSE_ID, i, quantity);
    }
  })();
  // Apply one committed no-op write so lazy internal commit tables
  // (_partition_write_generation_history, _partition_statement_outcomes) are
  // created before test sessions capture schemaVersionBase.
  commitAutocommitStockUpdate(leader, 'a5s-seed-warmup', count, 0);
}

function withImmediateProposals(leader) {
  leader.controllablePort.setProposeHandler(async (entry) => {
    leader.controllablePort.commit(entry);
  });
}

async function startStockLeader(extra = {}) {
  const started = await startLeader({
    tableName: STOCK_TABLE,
    schema: STOCK_SCHEMA,
    ...extra,
  });
  started.leader.concurrencyGranularity = PARTICIPANT_CONCURRENCY_GRANULARITY.ROW_KEY;
  started.leader.conflictSettleWaitMs = CONFLICT_SETTLE_WAIT_MS;
  return started;
}

function installStatementCounter(db, sqlPrefix) {
  const stmtProto = Object.getPrototypeOf(db.prepare('SELECT 1'));
  const origRun = stmtProto.run;
  const origAll = stmtProto.all;
  const origGet = stmtProto.get;
  const origIterate = stmtProto.iterate;

  const counts = {
    run: 0,
    all: 0,
    get: 0,
    iterate: 0,
  };

  function matches(stmt) {
    return typeof stmt?.source === 'string' && stmt.source.startsWith(sqlPrefix);
  }

  stmtProto.run = function wrappedRun(...args) {
    if (matches(this)) counts.run += 1;
    return origRun.apply(this, args);
  };
  stmtProto.all = function wrappedAll(...args) {
    if (matches(this)) counts.all += 1;
    return origAll.apply(this, args);
  };
  stmtProto.get = function wrappedGet(...args) {
    if (matches(this)) counts.get += 1;
    return origGet.apply(this, args);
  };
  stmtProto.iterate = function wrappedIterate(...args) {
    if (matches(this)) counts.iterate += 1;
    return origIterate.apply(this, args);
  };

  return {
    counts,
    total() {
      return counts.run + counts.all + counts.get + counts.iterate;
    },
    reset() {
      counts.run = 0;
      counts.all = 0;
      counts.get = 0;
      counts.iterate = 0;
    },
    restore() {
      stmtProto.run = origRun;
      stmtProto.all = origAll;
      stmtProto.get = origGet;
      stmtProto.iterate = origIterate;
    },
  };
}

function installSqlParserCounter(sqlSubstr) {
  const origParse = SQLParser.prototype.parse;
  let parseCount = 0;
  SQLParser.prototype.parse = function wrappedParse(...args) {
    if (typeof this.sql === 'string' && this.sql.includes(sqlSubstr)) {
      parseCount += 1;
    }
    return origParse.apply(this, args);
  };
  return {
    get count() {
      return parseCount;
    },
    reset() {
      parseCount = 0;
    },
    restore() {
      SQLParser.prototype.parse = origParse;
    },
  };
}

function commitAutocommitStockUpdate(leader, entryId, iId, delta = DECREMENT_BY_ONE) {
  const cmd = {
    type: PARTITION_SERVICE_OPERATION.UPDATE,
    entryId,
    sql: UPDATE_STOCK_SQL,
    params: [delta, WAREHOUSE_ID, iId],
    timestamp: '',
    proposedBy: 'a5s-interleaver',
    proposedAt: 0,
  };
  leader.controllablePort.commit(cmd);
}

async function commitParticipantStockUpdate(leader, tx, iId, delta = DECREMENT_BY_ONE) {
  assert.equal((await send(leader, beginMessage(tx))).success, true);
  assert.equal(
    (await send(leader, queryMessage(tx, UPDATE_STOCK_SQL, [delta, WAREHOUSE_ID, iId]))).success,
    true,
  );
  const prep = await send(leader, prepareMessage(tx));
  assert.equal(prep.success, true);
  const committed = await send(leader, commitMessage(tx, prep.preparedDigest));
  assert.equal(committed.success, true);
}

test('actual-stage-prepare-apply-execution-census: counts real SQLite runs across stage/prepare/apply, checks counter fidelity, and reports AST re-parses for A1', async (t) => {
  resetFixtureSingletons();
  const {leader} = await startStockLeader();
  const updateCounter = installStatementCounter(leader.db, UPDATE_STOCK_SQL);
  const parserCounter = installSqlParserCounter(UPDATE_STOCK_SQL);
  try {
    seedStockRows(leader);
    withImmediateProposals(leader);

    const tx = identityOf(txIdHex('a', 1), {sessionId: 'a5s-census-sess'});
    assert.equal((await send(leader, beginMessage(tx))).success, true);

    const statsBefore = getStagingReplayStats(leader);
    updateCounter.reset();
    parserCounter.reset();

    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      const staged = await send(
        leader,
        queryMessage(tx, UPDATE_STOCK_SQL, [DECREMENT_BY_ONE, WAREHOUSE_ID, i]),
      );
      assert.equal(staged.success, true);
    }

    const stageTotalRuns = updateCounter.total();
    const stageObservedReplayRuns = stageTotalRuns - BATCH_SIZE_N;
    const stageParses = parserCounter.count;
    const statsAfter = getStagingReplayStats(leader);
    const deltaFastReplayed =
      statsAfter.fastReplayedOperations - statsBefore.fastReplayedOperations;
    const deltaFullReplayed =
      statsAfter.fullReplayedOperations - statsBefore.fullReplayedOperations;
    const deltaDisjointDirect =
      statsAfter.disjointDirectValidations - statsBefore.disjointDirectValidations;
    const deltaDirectExecutions =
      statsAfter.directStatementExecutions - statsBefore.directStatementExecutions;
    const deltaAvoidedReplays =
      statsAfter.avoidedReplayOperations - statsBefore.avoidedReplayOperations;
    const expectedAvoided = (BATCH_SIZE_N * (BATCH_SIZE_N - 1)) / 2;

    // Healthy control: with zero interleaving, N disjoint writes execute exactly N times.
    assert.equal(
      stageTotalRuns,
      BATCH_SIZE_N,
      `no-interleaving disjoint staging must execute ${BATCH_SIZE_N} SQLite runs`,
    );
    assert.equal(deltaDisjointDirect, BATCH_SIZE_N - 1);
    assert.equal(deltaFullReplayed, 0);

    // PREPARE dry run and COMMIT apply must stay linear (N executions each).
    updateCounter.reset();
    parserCounter.reset();
    const prep = await send(leader, prepareMessage(tx));
    assert.equal(prep.success, true);
    const prepareRuns = updateCounter.total();
    const prepareParses = parserCounter.count;
    assert.equal(
      prepareRuns,
      BATCH_SIZE_N,
      `PREPARE dry run must execute ${BATCH_SIZE_N} SQLite runs linearly`,
    );

    updateCounter.reset();
    parserCounter.reset();
    const committed = await send(leader, commitMessage(tx, prep.preparedDigest));
    assert.equal(committed.success, true);
    const applyRuns = updateCounter.total();
    const applyParses = parserCounter.count;
    assert.equal(
      applyRuns,
      BATCH_SIZE_N,
      `COMMIT apply must execute ${BATCH_SIZE_N} SQLite runs linearly`,
    );

    // Report-only A1 ledger observation of unmemoized parseSqlAstSafely re-parsing.
    t.diagnostic(
      `A1-parse-ledger (N=${BATCH_SIZE_N} disjoint stock updates): ` +
      `stageParses=${stageParses}, prepareParses=${prepareParses}, ` +
      `applyParses=${applyParses}, totalParses=${stageParses + prepareParses + applyParses}`,
    );

    // Red witness (counter fidelity): fastReplayedOperations delta MUST equal
    // observed replay executions beyond the N direct statement runs (0 here;
    // previously inflated to N*(N-1)/2 = 45).
    assert.equal(
      deltaFastReplayed,
      stageObservedReplayRuns,
      `fastReplayedOperations delta (${deltaFastReplayed}) must match observed ` +
      `replay executions (${stageObservedReplayRuns}), not logical avoided replays`,
    );
    assert.equal(
      deltaDirectExecutions,
      BATCH_SIZE_N - 1,
      `directStatementExecutions delta (${deltaDirectExecutions}) must equal direct write runs`,
    );
    assert.equal(
      deltaAvoidedReplays,
      expectedAvoided,
      `avoidedReplayOperations delta (${deltaAvoidedReplays}) must record logical avoided replays`,
    );
  } finally {
    parserCounter.restore();
    updateCounter.restore();
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('nonquadratic-or-measured-replay-reduction: disjoint interleaved commits keep staging SQLite executions linear for writes and read+write loops', async (t) => {
  resetFixtureSingletons();
  const {leader} = await startStockLeader();
  const updateCounter = installStatementCounter(leader.db, UPDATE_STOCK_SQL);
  try {
    seedStockRows(leader);
    withImmediateProposals(leader);

    const maxAllowedRuns = 2 * BATCH_SIZE_N + LINEAR_EXECUTION_ALLOWANCE;

    // Witness A: N=10 disjoint stock updates with an interleaved disjoint autocommit
    // commit between consecutive statements.
    const statsBeforeWrites = getStagingReplayStats(leader);
    const txWrite = identityOf(txIdHex('b', 1), {sessionId: 'a5s-interleaved-write'});
    assert.equal((await send(leader, beginMessage(txWrite))).success, true);

    let sessionWriteRuns = 0;
    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      updateCounter.reset();
      const res = await send(
        leader,
        queryMessage(txWrite, UPDATE_STOCK_SQL, [DECREMENT_BY_ONE, WAREHOUSE_ID, i]),
      );
      assert.equal(res.success, true);
      sessionWriteRuns += updateCounter.total();
      if (i < BATCH_SIZE_N) {
        commitAutocommitStockUpdate(
          leader,
          `a5s-auto-disjoint-${i}`,
          DISJOINT_AUTOCOMMIT_BASE_ITEM + i,
        );
      }
    }
    const statsAfterWrites = getStagingReplayStats(leader);

    const prepWrite = await send(leader, prepareMessage(txWrite));
    assert.equal(prepWrite.success, true);
    const commitWrite = await send(leader, commitMessage(txWrite, prepWrite.preparedDigest));
    assert.equal(commitWrite.success, true);

    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      assert.equal(stockRowQty(leader, WAREHOUSE_ID, i), INITIAL_STOCK_QTY - DECREMENT_BY_ONE);
    }

    // Witness B: N=10 read+update stock pairs with an interleaved disjoint participant
    // transaction committing between pairs (TPC-C new_order hot stock pattern).
    const statsBeforeRw = getStagingReplayStats(leader);
    const txReadWrite = identityOf(txIdHex('b', 2), {sessionId: 'a5s-interleaved-rw'});
    assert.equal((await send(leader, beginMessage(txReadWrite))).success, true);

    let sessionReadWriteUpdateRuns = 0;
    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      const targetItem = 20 + i;
      updateCounter.reset();
      const readRes = await send(
        leader,
        queryMessage(txReadWrite, SELECT_STOCK_SQL, [WAREHOUSE_ID, targetItem]),
      );
      assert.equal(readRes.success, true);
      assert.equal(readRes.rows?.[0]?.quantity, INITIAL_STOCK_QTY);
      sessionReadWriteUpdateRuns += updateCounter.total();

      updateCounter.reset();
      const writeRes = await send(
        leader,
        queryMessage(txReadWrite, UPDATE_STOCK_SQL, [DECREMENT_BY_ONE, WAREHOUSE_ID, targetItem]),
      );
      assert.equal(writeRes.success, true);
      sessionReadWriteUpdateRuns += updateCounter.total();

      if (i < BATCH_SIZE_N) {
        const otherTx = identityOf(txIdHex('c', i), {sessionId: `a5s-other-tx-${i}`});
        await commitParticipantStockUpdate(leader, otherTx, DISJOINT_TX_BASE_ITEM + i);
      }
    }
    const statsAfterRw = getStagingReplayStats(leader);

    const prepRw = await send(leader, prepareMessage(txReadWrite));
    assert.equal(prepRw.success, true);
    const commitRw = await send(leader, commitMessage(txReadWrite, prepRw.preparedDigest));
    assert.equal(commitRw.success, true);

    t.diagnostic(
      `interleaved-staging-runs (N=${BATCH_SIZE_N}): ` +
      `disjointWrites=${sessionWriteRuns}, readWriteLoopUpdates=${sessionReadWriteUpdateRuns}, ` +
      `bound<=${maxAllowedRuns}`,
    );

    assert.equal(
      sessionWriteRuns <= maxAllowedRuns,
      true,
      `interleaved disjoint writes ran ${sessionWriteRuns} SQLite UPDATE executions ` +
      `(expected <= ${maxAllowedRuns}; quadratic baseline is N*(N+1)/2 = 55)`,
    );
    assert.equal(
      sessionReadWriteUpdateRuns <= maxAllowedRuns,
      true,
      `interleaved read+update pairs ran ${sessionReadWriteUpdateRuns} SQLite UPDATE executions ` +
      `(expected <= ${maxAllowedRuns}; quadratic baseline is ~N^2 = 100)`,
    );
    const expectedTriangular = (BATCH_SIZE_N * (BATCH_SIZE_N - 1)) / 2;
    assert.equal(
      statsAfterWrites.directStatementExecutions - statsBeforeWrites.directStatementExecutions,
      BATCH_SIZE_N - 1,
    );
    assert.equal(
      statsAfterWrites.avoidedReplayOperations - statsBeforeWrites.avoidedReplayOperations,
      expectedTriangular,
    );
    assert.equal(
      statsAfterRw.disjointDirectReads - statsBeforeRw.disjointDirectReads,
      BATCH_SIZE_N - 1,
    );
    assert.equal(
      statsAfterRw.directStatementExecutions - statsBeforeRw.directStatementExecutions,
      2 * BATCH_SIZE_N - 1,
    );
    assert.equal(
      statsAfterRw.avoidedReplayOperations - statsBeforeRw.avoidedReplayOperations,
      2 * expectedTriangular,
    );
  } finally {
    updateCounter.restore();
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('dependent-and-disjoint-read-own-writes: preserves own-write visibility on dependent reads and advances validation generation after replayed reads', async () => {
  resetFixtureSingletons();
  const {leader} = await startStockLeader();
  const updateCounter = installStatementCounter(leader.db, UPDATE_STOCK_SQL);
  try {
    seedStockRows(leader);
    withImmediateProposals(leader);

    // 1. Healthy control: dependent same-row writes + read-own-writes + disjoint read.
    const txDep = identityOf(txIdHex('d', 1), {sessionId: 'a5s-dep-sess'});
    assert.equal((await send(leader, beginMessage(txDep))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txDep, UPDATE_STOCK_SQL, [5, WAREHOUSE_ID, 1]))).success,
      true,
    );
    assert.equal(
      (await send(leader, queryMessage(txDep, UPDATE_STOCK_SQL, [7, WAREHOUSE_ID, 1]))).success,
      true,
    );
    const ownRead = await send(leader, queryMessage(txDep, SELECT_STOCK_SQL, [WAREHOUSE_ID, 1]));
    assert.equal(ownRead.success, true);
    assert.equal(ownRead.rows?.[0]?.quantity, INITIAL_STOCK_QTY - 12);

    const disjointRead = await send(
      leader,
      queryMessage(txDep, SELECT_STOCK_SQL, [WAREHOUSE_ID, 2]),
    );
    assert.equal(disjointRead.success, true);
    assert.equal(disjointRead.rows?.[0]?.quantity, INITIAL_STOCK_QTY);

    const prepDep = await send(leader, prepareMessage(txDep));
    assert.equal(prepDep.success, true);
    assert.equal((await send(leader, commitMessage(txDep, prepDep.preparedDigest))).success, true);
    assert.equal(stockRowQty(leader, WAREHOUSE_ID, 1), INITIAL_STOCK_QTY - 12);

    // 2. Witness: after an interleaved disjoint commit, an own-row read replays staged
    // writes and must advance lastValidatedGeneration so a subsequent disjoint write
    // validates directly without replaying every prior operation again.
    const txReadAdvance = identityOf(txIdHex('d', 2), {sessionId: 'a5s-read-advance'});
    assert.equal((await send(leader, beginMessage(txReadAdvance))).success, true);
    for (let i = 10; i < 15; i += 1) {
      assert.equal(
        (await send(
          leader,
          queryMessage(txReadAdvance, UPDATE_STOCK_SQL, [3, WAREHOUSE_ID, i]),
        )).success,
        true,
      );
    }

    commitAutocommitStockUpdate(leader, 'a5s-disjoint-before-own-read', 150);

    const ownReadAfterCommit = await send(
      leader,
      queryMessage(txReadAdvance, SELECT_STOCK_SQL, [WAREHOUSE_ID, 10]),
    );
    assert.equal(ownReadAfterCommit.success, true);
    assert.equal(ownReadAfterCommit.rows?.[0]?.quantity, INITIAL_STOCK_QTY - 3);

    // Immediately stage a fresh disjoint write (no new commit intervened):
    // must run only the 1 new statement, not replay all 5 prior operations again.
    updateCounter.reset();
    const nextDisjointWrite = await send(
      leader,
      queryMessage(txReadAdvance, UPDATE_STOCK_SQL, [3, WAREHOUSE_ID, 16]),
    );
    assert.equal(nextDisjointWrite.success, true);
    const runsAfterReplayedRead = updateCounter.total();
    assert.equal(
      runsAfterReplayedRead,
      1,
      `disjoint write immediately after a replayed own-row read ran ${runsAfterReplayedRead} ` +
      'SQLite UPDATE executions (expected 1; replayed read must advance lastValidatedGeneration)',
    );

    const prepAdv = await send(leader, prepareMessage(txReadAdvance));
    assert.equal(prepAdv.success, true);
    assert.equal(
      (await send(leader, commitMessage(txReadAdvance, prepAdv.preparedDigest))).success,
      true,
    );
    assert.equal(stockRowQty(leader, WAREHOUSE_ID, 16), INITIAL_STOCK_QTY - 3);
  } finally {
    updateCounter.restore();
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('schema-generation-and-replay-divergence: interleaved conflicting commits, schema changes, and unscoped commits force canonical replay and keep STALE_READ/REPLAY_DIVERGED', async () => {
  resetFixtureSingletons();
  const {leader} = await startStockLeader();
  try {
    seedStockRows(leader);
    withImmediateProposals(leader);

    // Control 1: Interleaved commit modifying a key the session already read -> STALE_READ.
    const txStale = identityOf(txIdHex('e', 1), {sessionId: 'a5s-stale-read'});
    assert.equal((await send(leader, beginMessage(txStale))).success, true);
    const r1 = await send(leader, queryMessage(txStale, SELECT_STOCK_SQL, [WAREHOUSE_ID, 30]));
    assert.equal(r1.success, true);
    commitAutocommitStockUpdate(leader, 'a5s-stale-commit', 30);
    const afterStale = await send(
      leader,
      queryMessage(txStale, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 31]),
    );
    assert.equal(afterStale.success, false);
    assert.equal(afterStale.failureCode, CODE.STALE_READ);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txStale));

    // Control 2: Interleaved commit breaking a staged row's CHECK constraint -> REPLAY_DIVERGED.
    const txDiverge = identityOf(txIdHex('e', 2), {sessionId: 'a5s-replay-diverged'});
    assert.equal((await send(leader, beginMessage(txDiverge))).success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txDiverge, UPDATE_STOCK_SQL, [60, WAREHOUSE_ID, 40]),
      )).success,
      true,
    );
    // External commit reduces item 40 from 100 to 40; staged (-60) now violates CHECK (quantity >= 0).
    commitAutocommitStockUpdate(leader, 'a5s-conflict-staged-key', 40, 60);
    const diverged = await send(
      leader,
      queryMessage(txDiverge, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 41]),
    );
    assert.equal(diverged.success, false);
    assert.equal(diverged.failureCode, CODE.REPLAY_DIVERGED);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txDiverge));

    // Control 3: Interleaved commit on a key the session staged, followed by a disjoint read -> REPLAY_DIVERGED.
    const txDivergeRead = identityOf(txIdHex('e', 3), {sessionId: 'a5s-replay-diverged-read'});
    assert.equal((await send(leader, beginMessage(txDivergeRead))).success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txDivergeRead, UPDATE_STOCK_SQL, [60, WAREHOUSE_ID, 42]),
      )).success,
      true,
    );
    commitAutocommitStockUpdate(leader, 'a5s-conflict-staged-key-for-read', 42, 60);
    const divergedRead = await send(
      leader,
      queryMessage(txDivergeRead, SELECT_STOCK_SQL, [WAREHOUSE_ID, 43]),
    );
    assert.equal(divergedRead.success, false);
    assert.equal(divergedRead.failureCode, CODE.REPLAY_DIVERGED);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txDivergeRead));

    // Control 4: Schema change (ALTER TABLE) between statements forces full replay.
    const txSchema = identityOf(txIdHex('e', 4), {sessionId: 'a5s-schema-change'});
    assert.equal((await send(leader, beginMessage(txSchema))).success, true);
    assert.equal(
      (await send(leader, queryMessage(txSchema, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 50]))).success,
      true,
    );
    assert.equal(
      (await send(leader, queryMessage(txSchema, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 51]))).success,
      true,
    );
    leader.controllablePort.commit(
      alterCommandOf('a5s-alter-stock', `ALTER TABLE ${STOCK_TABLE} ADD COLUMN note TEXT`),
    );
    const statsBeforeSchema = getStagingReplayStats(leader);
    const afterSchema = await send(
      leader,
      queryMessage(txSchema, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 52]),
    );
    assert.equal(afterSchema.success, true);
    const statsAfterSchema = getStagingReplayStats(leader);
    assert.equal(
      statsAfterSchema.fullReplayedOperations - statsBeforeSchema.fullReplayedOperations,
      2,
      'schema change must force full replay of all prior staged operations',
    );
    assert.equal(
      statsAfterSchema.disjointDirectValidations,
      statsBeforeSchema.disjointDirectValidations,
      'schema change must not take direct disjoint validation shortcut',
    );
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txSchema));

    // Control 5: Unscoped intermediate commit forces full replay.
    const txUnscoped = identityOf(txIdHex('e', 5), {sessionId: 'a5s-unscoped-commit'});
    assert.equal((await send(leader, beginMessage(txUnscoped))).success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txUnscoped, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 60]),
      )).success,
      true,
    );
    leader.controllablePort.commit({
      type: PARTITION_SERVICE_OPERATION.UPDATE,
      entryId: 'a5s-unscoped-update',
      sql: UNSCOPED_STOCK_UPDATE_SQL,
      params: [],
      timestamp: '',
      proposedBy: 'a5s-interleaver',
      proposedAt: 0,
    });
    const statsBeforeUnscoped = getStagingReplayStats(leader);
    const afterUnscoped = await send(
      leader,
      queryMessage(txUnscoped, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 61]),
    );
    assert.equal(afterUnscoped.success, true);
    const statsAfterUnscoped = getStagingReplayStats(leader);
    assert.equal(
      statsAfterUnscoped.fullReplayedOperations - statsBeforeUnscoped.fullReplayedOperations,
      1,
      'unscoped intermediate commit must force full replay',
    );
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txUnscoped));

    // Control 6: Interleaved non-throwing commit on a key the session staged must still
    // force full replay (never direct validation) and be refused at PREPARE with CONFLICT.
    const txStagedConflict = identityOf(txIdHex('e', 6), {sessionId: 'a5s-staged-key-conflict'});
    assert.equal((await send(leader, beginMessage(txStagedConflict))).success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txStagedConflict, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 65]),
      )).success,
      true,
    );
    commitAutocommitStockUpdate(leader, 'a5s-same-staged-key-commit', 65, 1);
    const statsBeforeStagedConflict = getStagingReplayStats(leader);
    const afterStagedConflict = await send(
      leader,
      queryMessage(txStagedConflict, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 66]),
    );
    assert.equal(afterStagedConflict.success, true);
    const statsAfterStagedConflict = getStagingReplayStats(leader);
    assert.equal(
      statsAfterStagedConflict.fullReplayedOperations -
        statsBeforeStagedConflict.fullReplayedOperations,
      1,
      'interleaved commit on a staged key must force full replay even when SQL succeeds',
    );
    assert.equal(
      statsAfterStagedConflict.disjointDirectValidations,
      statsBeforeStagedConflict.disjointDirectValidations,
      'interleaved commit on a staged key must not take direct disjoint shortcut',
    );
    const prepConflict = await send(leader, prepareMessage(txStagedConflict));
    assert.equal(prepConflict.success, false);
    assert.equal(prepConflict.failureCode, CODE.PREPARE_REFUSED);
    assert.equal(prepConflict.refusalCause, V3.REFUSAL_CAUSE.CONFLICT);

    // Control 7 (M6a): Unscoped prior read + staged write + external disjoint commit + scoped
    // disjoint read must force full replay (never disjointDirectReads) and keep STALE_READ.
    const txUnscopedRead = identityOf(txIdHex('e', 7), {sessionId: 'a5s-unscoped-read-m6a'});
    assert.equal((await send(leader, beginMessage(txUnscopedRead))).success, true);
    const countRes = await send(leader, queryMessage(txUnscopedRead, COUNT_STOCK_SQL, []));
    assert.equal(countRes.success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txUnscopedRead, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 71]),
      )).success,
      true,
    );
    commitAutocommitStockUpdate(leader, 'a5s-m6a-disjoint-commit', 171, 1);
    const statsBeforeM6a = getStagingReplayStats(leader);
    const m6aRead = await send(
      leader,
      queryMessage(txUnscopedRead, SELECT_STOCK_SQL, [WAREHOUSE_ID, 72]),
    );
    assert.equal(m6aRead.success, true);
    const statsAfterM6a = getStagingReplayStats(leader);
    assert.equal(
      statsAfterM6a.fullReplayedOperations - statsBeforeM6a.fullReplayedOperations,
      1,
      'unscoped prior read + external commit must force full replay on disjoint read',
    );
    assert.equal(
      statsAfterM6a.disjointDirectReads,
      statsBeforeM6a.disjointDirectReads,
      'unscoped prior read must not take disjointDirectReads shortcut',
    );
    const m6aWrite = await send(
      leader,
      queryMessage(txUnscopedRead, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 73]),
    );
    assert.equal(m6aWrite.success, false);
    assert.equal(m6aWrite.failureCode, CODE.STALE_READ);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txUnscopedRead));

    // Control 8 (M6b / Scenario X): Stage write K1, read K2, external commit modifies K2,
    // disjoint read K3 (and second disjoint read K4 after K3 advances lastValidatedGeneration)
    // must force full replay (M1 readBaseGen guard) and subsequent write returns STALE_READ.
    const txScenarioX = identityOf(txIdHex('e', 8), {sessionId: 'a5s-scenario-x-m6b'});
    assert.equal((await send(leader, beginMessage(txScenarioX))).success, true);
    assert.equal(
      (await send(
        leader,
        queryMessage(txScenarioX, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 74]),
      )).success,
      true,
    );
    assert.equal(
      (await send(leader, queryMessage(txScenarioX, SELECT_STOCK_SQL, [WAREHOUSE_ID, 75]))).success,
      true,
    );
    commitAutocommitStockUpdate(leader, 'a5s-m6b-modify-k2', 75, 1);
    const statsBeforeM6bK3 = getStagingReplayStats(leader);
    assert.equal(
      (await send(leader, queryMessage(txScenarioX, SELECT_STOCK_SQL, [WAREHOUSE_ID, 76]))).success,
      true,
    );
    const statsAfterM6bK3 = getStagingReplayStats(leader);
    assert.equal(
      statsAfterM6bK3.fullReplayedOperations - statsBeforeM6bK3.fullReplayedOperations,
      1,
      'stale read key K2 must force full replay on disjoint read K3',
    );
    assert.equal(
      statsAfterM6bK3.disjointDirectReads,
      statsBeforeM6bK3.disjointDirectReads,
      'stale read key K2 must not take disjointDirectReads on K3',
    );
    const statsBeforeM6bK4 = getStagingReplayStats(leader);
    assert.equal(
      (await send(leader, queryMessage(txScenarioX, SELECT_STOCK_SQL, [WAREHOUSE_ID, 77]))).success,
      true,
    );
    const statsAfterM6bK4 = getStagingReplayStats(leader);
    assert.equal(
      statsAfterM6bK4.fullReplayedOperations - statsBeforeM6bK4.fullReplayedOperations,
      1,
      'M1 readBaseGen guard must keep full replay on K4 after K3 advanced lastValidatedGeneration',
    );
    assert.equal(
      statsAfterM6bK4.disjointDirectReads,
      statsBeforeM6bK4.disjointDirectReads,
      'M1 readBaseGen guard must refuse disjointDirectReads on K4',
    );
    const m6bWrite = await send(
      leader,
      queryMessage(txScenarioX, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 78]),
    );
    assert.equal(m6bWrite.success, false);
    assert.equal(m6bWrite.failureCode, CODE.STALE_READ);
    await send(leader, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txScenarioX));
  } finally {
    await shutdownAll(leader);
    clearFixtureSingletons();
  }
});

test('bounded-resource-and-recovery-proof: bounded history eviction falls back to full replay, replay bounds hold, and file-backed reopen commits linearly', async () => {
  resetFixtureSingletons();
  const {directory, dbPath} = temporaryDbPath();
  let leader1 = null;
  let leader2 = null;
  try {
    const started1 = await startStockLeader({dbPath});
    leader1 = started1.leader;
    const proposed1 = started1.proposed;
    seedStockRows(leader1);

    // 1. Bounded history eviction: open a session, stage 1 write, then commit > 1024
    // disjoint participant commits so in-memory generation history evicts older entries.
    const txEvict = identityOf(txIdHex('f', 1), {sessionId: 'a5s-evict-sess'});
    assert.equal((await send(leader1, beginMessage(txEvict))).success, true);
    assert.equal(
      (await send(leader1, queryMessage(txEvict, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 1]))).success,
      true,
    );

    const genBefore = readPartitionWriteGeneration(leader1.db);
    const evictionCmds = [];
    for (let i = 0; i < EVICTION_COMMIT_COUNT; i += 1) {
      const fillerItem = 100 + (i % 100);
      const txFiller = identityOf(txIdHex('9', i + 1), {sessionId: `a5s-filler-${i}`});
      const op = {
        entryId: `filler-op-${i}`,
        sql: UPDATE_STOCK_SQL,
        params: [0, WAREHOUSE_ID, fillerItem],
      };
      const prepCmd = prepareCommandOf(txFiller, [op], genBefore + i);
      evictionCmds.push(prepCmd, commitDecision(txFiller, prepCmd));
    }
    leader1.controllablePort.commitBatches(evictionCmds, [evictionCmds.length]);
    assert.equal(
      readPartitionWriteGeneration(leader1.db),
      genBefore + EVICTION_COMMIT_COUNT,
    );

    const historyStats = getRetainedRowKeyHistoryStats(leader1);
    assert.equal(
      historyStats.scopedGenerationCount <= MAX_RETAINED_GENERATIONS_BOUND,
      true,
      `retained scoped generation history (${historyStats.scopedGenerationCount}) must stay ` +
      `<= ${MAX_RETAINED_GENERATIONS_BOUND}`,
    );

    // With evicted intermediate generations, next write safely falls back to full replay.
    const statsBeforeEvicted = getStagingReplayStats(leader1);
    const afterEvict = await send(
      leader1,
      queryMessage(txEvict, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 2]),
    );
    assert.equal(afterEvict.success, true);
    const statsAfterEvicted = getStagingReplayStats(leader1);
    assert.equal(
      statsAfterEvicted.fullReplayedOperations - statsBeforeEvicted.fullReplayedOperations,
      1,
      'evicted intermediate history must fall back to canonical full replay',
    );
    assert.equal(leader1.db.inTransaction, false, 'staging must never leave SQLite tx open');
    await send(leader1, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txEvict));
    assert.equal(findParticipantSession(leader1, txEvict), null);

    // 2. Replay byte bound enforcement leaves session clean on refusal.
    const txBound = identityOf(txIdHex('f', 2), {sessionId: 'a5s-bound-sess'});
    assert.equal((await send(leader1, beginMessage(txBound))).success, true);
    const bigSql = `${UPDATE_STOCK_SQL} /* ${'x'.repeat(LARGE_PAYLOAD_BYTES)} */`;
    let boundRefused = null;
    for (let i = 0; i < BOUND.MAX_OPERATIONS; i += 1) {
      const res = await send(
        leader1,
        queryMessage(txBound, bigSql, [0, WAREHOUSE_ID, 70]),
      );
      if (!res.success) {
        boundRefused = res;
        break;
      }
    }
    assert.equal(boundRefused?.failureCode, CODE.REPLAY_BUDGET_EXCEEDED);
    assert.equal(leader1.db.inTransaction, false);
    await send(leader1, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, txBound));

    // 3. Recovery & linear apply after file-backed SQLite reopen.
    const txRec = identityOf(txIdHex('f', 3), {sessionId: 'a5s-rec-sess'});
    assert.equal((await send(leader1, beginMessage(txRec))).success, true);
    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      assert.equal(
        (await send(
          leader1,
          queryMessage(txRec, UPDATE_STOCK_SQL, [2, WAREHOUSE_ID, 80 + i]),
        )).success,
        true,
      );
    }
    const prepPromise = send(leader1, prepareMessage(txRec));
    await applyProposal(
      leader1,
      proposed1,
      (entry) => entry.transactionId === txRec.transactionId && isPrepareCommand(entry),
    );
    const prep = await prepPromise;
    assert.equal(prep.success, true);

    void send(leader1, commitMessage(txRec, prep.preparedDigest));
    const commitCmd = await applyProposal(
      leader1,
      proposed1,
      (entry) => entry.transactionId === txRec.transactionId && isDecisionCommand(entry),
    );
    assert.ok(commitCmd);
    // Reopen fresh PartitionService owner from disk to verify durability and clean state.
    await shutdownAll(leader1);
    leader1 = null;

    const started2 = await startStockLeader({dbPath, releaseAdmission: false});
    leader2 = started2.leader;
    discardParticipantSessions(leader2);
    resetParticipantRowKeyHistory(leader2);
    for (let i = 1; i <= BATCH_SIZE_N; i += 1) {
      assert.equal(stockRowQty(leader2, WAREHOUSE_ID, 80 + i), INITIAL_STOCK_QTY - 2);
    }
    assert.equal(leader2.db.inTransaction, false);
    await resumeFixtureParticipantAdmission(leader2);

    // Ensure another fresh transaction after reopen commits linearly.
    withImmediateProposals(leader2);
    const counter2 = installStatementCounter(leader2.db, UPDATE_STOCK_SQL);
    try {
      const txPost = identityOf(txIdHex('f', 4), {sessionId: 'a5s-post-reopen'});
      assert.equal((await send(leader2, beginMessage(txPost))).success, true);
      for (let i = 1; i <= 3; i += 1) {
        assert.equal(
          (await send(
            leader2,
            queryMessage(txPost, UPDATE_STOCK_SQL, [1, WAREHOUSE_ID, 90 + i]),
          )).success,
          true,
        );
      }
      const prepPost = await send(leader2, prepareMessage(txPost));
      assert.equal(prepPost.success, true);
      counter2.reset();
      const commitPost = await send(leader2, commitMessage(txPost, prepPost.preparedDigest));
      assert.equal(commitPost.success, true);
      assert.equal(counter2.total(), 3, 'COMMIT apply after reopen must remain linear');
      assert.equal(commitPost.state, V3.STATE.COMMITTED);
    } finally {
      counter2.restore();
    }
  } finally {
    await shutdownAll(leader1, leader2);
    fs.rmSync(directory, {recursive: true, force: true});
    clearFixtureSingletons();
  }
});

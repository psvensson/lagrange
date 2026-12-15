import assert from 'node:assert/strict';
import {test} from 'node:test';

import {listActiveParticipantSessions} from
  '../../src/partition/partition-participant-transaction-session.js';
import {
  PARTICIPANT_ENLISTMENT_MODE,
  TRANSACTION_ID_COLLISION_CODE,
} from '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {buildTransactionDecisionRecord} from
  '../../src/query/distributed/distributed-transaction-decision.js';
import {participantSetTextOf} from
  '../../src/query/distributed/distributed-transaction-participant-manifest.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from '../../src/query/query-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {
  readTransactionTelemetryAnswer,
  transactionSampleOf,
} from '../diagnostics/transaction-telemetry-sample-reader.js';
import {
  SESSION_LOSS_INSERT,
  SESSION_LOSS_TABLE,
  TRANSACTION_SHAPE,
  commitEveryProposal,
  createProgressWriteWorld,
  measureTransactionShape,
  mutationLabelOf,
  onRealParticipant,
} from './transaction-progress-write-witness-support.js';

const SILENT_LOG = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

const READ_ONLY_SHAPES = Object.freeze({
  ORDER_STATUS: Object.freeze({
    name: 'order_status',
    reads: Object.freeze(['customer', 'orders', 'order_line']),
    writes: Object.freeze([]),
  }),
  STOCK_LEVEL: Object.freeze({
    name: 'stock_level',
    reads: Object.freeze(['district', 'order_line', 'stock']),
    writes: Object.freeze([]),
  }),
  EMPTY: Object.freeze({
    name: 'empty_read_only',
    reads: Object.freeze([]),
    writes: Object.freeze([]),
  }),
});

async function runReadOnlyFlow({tables, finish, sessionId}) {
  const world = createProgressWriteWorld({tables});
  try {
    const {engine, gateway} = world.createEngine();
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true, begun.error);
    for (const table of tables) {
      const read = await engine.executeQuery(
        `SELECT id FROM ${table} WHERE id = ?`,
        ['row-1'],
        {sessionId, expectedTransactionId: begun.transactionId},
      );
      assert.equal(read.success, true, read.error);
    }
    const activeTx = engine.transactionCoordinator.workflowCoordinator.getWorkflowById(
      begun.transactionId,
    );
    const authoritativeBeforeFinish = activeTx?.participants?.size ?? -1;
    const readOnlyBeforeFinish = activeTx?.readOnlyParticipants?.size ?? -1;
    const finished = await engine.executeQuery(finish, [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    const workloadProposals = world.timeline.filter((event) =>
      event.kind === 'delivery' &&
      (event.operation === QUERY_OPERATION.PREPARE ||
        event.operation === QUERY_OPERATION.COMMIT)).length;
    const sample = transactionSampleOf(engine, begun.transactionId);
    const retainedWorkflowCount =
      engine.transactionCoordinator.workflowCoordinator.workflowsById.size;
    return {
      begun,
      finished,
      authoritativeBeforeFinish,
      readOnlyBeforeFinish,
      mutations: [...gateway.mutations],
      labels: gateway.mutations.map(mutationLabelOf),
      workloadProposals,
      ledger: world.ledger.entries(),
      violations: [...world.ledger.violations],
      sample,
      retainedWorkflowCount,
      telemetryAnswer: readTransactionTelemetryAnswer(engine),
    };
  } finally {
    await world.close();
  }
}

test('A2R-Census: pure read-only transactions hold zero durable participant obligations and must emit zero sql_transactions mutations while writes and locking reads retain durable obligations', async () => {
  const orderStatusCommit = await runReadOnlyFlow({
    tables: READ_ONLY_SHAPES.ORDER_STATUS.reads,
    finish: 'COMMIT',
    sessionId: 'census-order-status-commit',
  });
  assert.equal(orderStatusCommit.finished.success, true);
  assert.equal(orderStatusCommit.authoritativeBeforeFinish, 0);
  assert.equal(orderStatusCommit.readOnlyBeforeFinish, 3);
  assert.equal(orderStatusCommit.workloadProposals, 0);
  assert.deepEqual(orderStatusCommit.violations, []);
  assert.equal(
    orderStatusCommit.mutations.length,
    0,
    `pure read-only COMMIT must emit 0 coordinator-table mutations, observed ${
      orderStatusCommit.mutations.length
    }: ${JSON.stringify(orderStatusCommit.labels)}`,
  );

  const stockLevelRollback = await runReadOnlyFlow({
    tables: READ_ONLY_SHAPES.STOCK_LEVEL.reads,
    finish: 'ROLLBACK',
    sessionId: 'census-stock-level-rollback',
  });
  assert.equal(stockLevelRollback.finished.success, true);
  assert.equal(stockLevelRollback.authoritativeBeforeFinish, 0);
  assert.equal(stockLevelRollback.readOnlyBeforeFinish, 3);
  assert.equal(stockLevelRollback.workloadProposals, 0);
  assert.equal(
    stockLevelRollback.mutations.length,
    0,
    `pure read-only ROLLBACK must emit 0 coordinator-table mutations, observed ${
      stockLevelRollback.mutations.length
    }: ${JSON.stringify(stockLevelRollback.labels)}`,
  );
});

test('A2R-W1a: order_status read-only shape commits with zero coordinator-table proposals and zero consensus rounds', async () => {
  const measured = await measureTransactionShape(READ_ONLY_SHAPES.ORDER_STATUS);
  assert.equal(measured.committed, true);
  assert.equal(measured.workloadProposals, 0);
  assert.equal(
    measured.coordinatorTableProposals,
    0,
    `order_status expected 0 coordinatorTableProposals, observed ${measured.coordinatorTableProposals}`,
  );
  assert.equal(
    measured.rounds,
    0,
    `order_status expected 0 consensus rounds, observed ${measured.rounds}`,
  );
  assert.equal(measured.proposals, 0);
});

test('A2R-W1b: stock_level read-only shape commits with zero coordinator-table proposals and zero consensus rounds', async () => {
  const measured = await measureTransactionShape(READ_ONLY_SHAPES.STOCK_LEVEL);
  assert.equal(measured.committed, true);
  assert.equal(measured.workloadProposals, 0);
  assert.equal(
    measured.coordinatorTableProposals,
    0,
    `stock_level expected 0 coordinatorTableProposals, observed ${measured.coordinatorTableProposals}`,
  );
  assert.equal(
    measured.rounds,
    0,
    `stock_level expected 0 consensus rounds, observed ${measured.rounds}`,
  );
  assert.equal(measured.proposals, 0);
});

test('A2R-W1c: empty BEGIN/COMMIT, empty BEGIN/ROLLBACK, and read-only ROLLBACK emit zero replicated mutations and leave zero retained workflows in coordinator memory', async () => {
  const emptyMeasured = await measureTransactionShape(READ_ONLY_SHAPES.EMPTY);
  assert.equal(emptyMeasured.committed, true);
  assert.equal(emptyMeasured.coordinatorTableProposals, 0);
  assert.equal(emptyMeasured.rounds, 0);

  for (const [label, tables, finish] of [
    ['empty-commit', [], 'COMMIT'],
    ['empty-rollback', [], 'ROLLBACK'],
    ['order-status-rollback', READ_ONLY_SHAPES.ORDER_STATUS.reads, 'ROLLBACK'],
  ]) {
    const flow = await runReadOnlyFlow({tables, finish, sessionId: `w1c-${label}`});
    assert.equal(flow.finished.success, true, label);
    assert.equal(
      flow.mutations.length,
      0,
      `${label} expected 0 gateway mutations, observed ${flow.mutations.length}`,
    );
    assert.equal(
      flow.retainedWorkflowCount,
      0,
      `${label} must evict unregistered read-only workflow from workflowsById on end`,
    );
    assert.deepEqual(
      flow.sample.metadata.submissionCountByPurpose,
      {
        registration: 0,
        participantAdmission: 0,
        manifestFreeze: 0,
        preparing: 0,
        decisionAndCommitting: 0,
        settlement: 0,
      },
      `${label} telemetry submission counts must all be zero`,
    );
  }
});

test('A2R-Control-P1: SELECT FOR UPDATE persists registration and participant manifest before participant BEGIN and lock reservation', async () => {
  const world = createProgressWriteWorld({tables: ['stock']});
  try {
    const {engine, gateway} = world.createEngine();
    const partitionId = world.layout.partitionOf.stock;
    const events = [];
    let separateBegins = 0;
    const origDeliver = engine.messageRouter.deliver.bind(engine.messageRouter);
    engine.messageRouter.deliver = async (address, message) => {
      const pid = address.split('/')[2];
      if (message?.type === QUERY_OPERATION.TRANSACTION &&
          message?.operation === QUERY_OPERATION.BEGIN) {
        separateBegins += 1;
      }
      if (message?.implicitBegin === true || message?.operation === QUERY_OPERATION.BEGIN) {
        const row = world.transactionRow(message.transactionId);
        events.push({
          kind: 'participant-begin',
          pid,
          rowPresent: row !== null,
          participantSetText: row?.participant_set_text ?? null,
        });
      }
      return origDeliver(address, message);
    };

    const sessionId = 'control-p1-for-update';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);

    const lockingRead = await engine.executeQuery(
      'SELECT id FROM stock WHERE id = ? FOR UPDATE',
      ['item-1'],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    assert.equal(lockingRead.success, true, lockingRead.error);
    assert.equal(separateBegins, 0, 'locking read piggybacks begin with 0 separate BEGIN RPCs');
    assert.equal(events.length, 1);
    assert.equal(events[0].rowPresent, true,
      'sql_transactions row must be durable before locking-read participant BEGIN');
    assert.equal(
      events[0].participantSetText,
      JSON.stringify([[`${begun.transactionId}:${partitionId}`, partitionId]]),
      'durableBeforePrepare participant manifest must be persisted before locking-read BEGIN',
    );
    const mutationsBeforeCommit = gateway.mutations.map(mutationLabelOf);
    assert.ok(mutationsBeforeCommit.includes('registration'));
    assert.ok(mutationsBeforeCommit.includes('manifestAppend'));

    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true);
    assert.equal(world.transactionRow(begun.transactionId)?.status, 'COMMITTED');
    assert.equal(world.transactionRow(begun.transactionId)?.decision, 'COMMIT');
  } finally {
    await world.close();
  }
});

test('A2R-Control-P2: read-to-write promotion persists registration before freeze/PREPARE, preserves BEGIN-minted epoch across interleaved sessions, and begins each participant at most once', async () => {
  const world = createProgressWriteWorld({tables: ['customer', 'orders']});
  try {
    const {engine} = world.createEngine();
    const coordinator = engine.transactionCoordinator;
    const customerPid = world.layout.partitionOf.customer;
    const ordersPid = world.layout.partitionOf.orders;
    const beginsByPartition = {customer: 0, orders: 0};
    let separateBegins = 0;
    let rowDurableBeforePrepare = false;

    const origDeliver = engine.messageRouter.deliver.bind(engine.messageRouter);
    engine.messageRouter.deliver = async (address, message) => {
      const pid = address.split('/')[2];
      if (message?.type === QUERY_OPERATION.TRANSACTION &&
          message?.operation === QUERY_OPERATION.BEGIN) {
        separateBegins += 1;
      }
      if (message?.implicitBegin === true || message?.operation === QUERY_OPERATION.BEGIN) {
        if (pid === customerPid) beginsByPartition.customer += 1;
        if (pid === ordersPid) beginsByPartition.orders += 1;
      }
      return origDeliver(address, message);
    };
    const origPrepare = coordinator.prepareParticipant.bind(coordinator);
    coordinator.prepareParticipant = async (sessionId, pid, identity) => {
      const row = world.transactionRow(identity.transactionId);
      rowDurableBeforePrepare = row !== null && row.participant_set_state === 'FROZEN';
      return origPrepare(sessionId, pid, identity);
    };

    const sessionId = 'control-p2-promote';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);
    const readRes = await engine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c-1'],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    assert.equal(readRes.success, true);

    // Interleave another session BEGIN so coordinator.nextEpoch advances before promotion:
    const otherBegin = await engine.executeQuery('BEGIN', [], {sessionId: 'control-p2-other'});
    assert.equal(otherBegin.success, true);
    assert.ok(otherBegin.transactionEpoch > begun.transactionEpoch);
    assert.equal((await engine.executeQuery('ROLLBACK', [], {
      sessionId: 'control-p2-other',
      expectedTransactionId: otherBegin.transactionId,
    })).success, true);

    // Promote customer (already read) and enlist orders (new write partition):
    const writeCustomer = await engine.executeQuery(
      'INSERT INTO customer (id, name) VALUES (?, ?)',
      ['c-2', 'Alice'],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    assert.equal(writeCustomer.success, true);
    const writeOrders = await engine.executeQuery(
      'INSERT INTO orders (id, name) VALUES (?, ?)',
      ['o-1', 'Order1'],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    assert.equal(writeOrders.success, true);

    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true);
    assert.equal(rowDurableBeforePrepare, true);
    assert.equal(separateBegins, 0, 'read-to-write promotion uses 0 separate BEGIN RPCs');
    assert.deepEqual(beginsByPartition, {customer: 1, orders: 1},
      'promoted read-only participant must not receive a second BEGIN');
    const persisted = world.transactionRow(begun.transactionId);
    assert.equal(persisted.transaction_epoch, begun.transactionEpoch,
      'persisted epoch must match the exact epoch minted at BEGIN');
    assert.equal(persisted.status, 'COMMITTED');
    assert.equal(persisted.decision, 'COMMIT');
    assert.deepEqual(world.ledger.violations, []);
  } finally {
    await world.close();
  }
});

test('A2R-Control-P3: NEW_ORDER and PAYMENT write shapes preserve durable registration, freeze, decision, and budget bounds', async () => {
  const newOrder = await measureTransactionShape(TRANSACTION_SHAPE.NEW_ORDER);
  const payment = await measureTransactionShape(TRANSACTION_SHAPE.PAYMENT);

  assert.equal(newOrder.committed, true);
  assert.equal(payment.committed, true);
  assert.equal(newOrder.coordinatorTableProposals, 5);
  assert.equal(payment.coordinatorTableProposals, 5);
  assert.equal(newOrder.rounds <= 7, true, `newOrder rounds=${newOrder.rounds}`);
  assert.equal(payment.rounds <= 7, true, `payment rounds=${payment.rounds}`);
  assert.equal(newOrder.proposals <= 16, true, `newOrder proposals=${newOrder.proposals}`);
  assert.equal(payment.proposals <= 14, true, `payment proposals=${payment.proposals}`);
});

test('A2R-Control-I1: read-only COMMIT/ROLLBACK preserve public answer shape, telemetry accounting, and fail closed on expired budget', async () => {
  const world = createProgressWriteWorld({tables: ['customer', 'orders']});
  try {
    const {engine} = world.createEngine();
    const sessionId = 'control-i1-parity';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);
    assert.equal(begun.operation, QUERY_OPERATION.BEGIN_TRANSACTION);
    assert.equal(typeof begun.transactionId, 'string');
    assert.equal(begun.transactionId.length, 32);

    assert.equal((await engine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c1'],
      {sessionId, expectedTransactionId: begun.transactionId},
    )).success, true);
    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true);
    assert.equal(committed.operation, QUERY_OPERATION.COMMIT);
    assert.equal(committed.transactionId, begun.transactionId);
    assert.deepEqual(committed.participants, ['p1']);
    assert.equal(committed.commitMode, 'TWO_PHASE_COMMIT');
    assert.deepEqual(
      committed.decisionTrace.map((entry) => entry.event),
      ['PARTICIPANT_SET_FROZEN', 'COMMIT_MODE_SELECTED'],
    );
    const sample = transactionSampleOf(engine, begun.transactionId);
    assert.deepEqual(sample.operations.map((op) => op.kind), ['BEGIN', 'READ', 'COMMIT']);
    assert.equal(sample.readStatementCount, 1);
    assert.equal(sample.writeStatementCount, 0);
    assert.equal(sample.outcome, 'COMMITTED');

    // Negative control: expired read-only transaction must fail closed on COMMIT with TIMEOUT:
    const expiredSession = 'control-i1-expired';
    const expiredBegin = await engine.executeQuery('BEGIN', [], {sessionId: expiredSession});
    assert.equal(expiredBegin.success, true);
    assert.equal((await engine.executeQuery(
      'SELECT id FROM orders WHERE id = ?',
      ['o1'],
      {sessionId: expiredSession, expectedTransactionId: expiredBegin.transactionId},
    )).success, true);
    world.advancePastDeadline();
    const expiredCommit = await engine.executeQuery('COMMIT', [], {
      sessionId: expiredSession,
      expectedTransactionId: expiredBegin.transactionId,
    });
    assert.equal(expiredCommit.success, false);
    assert.equal(expiredCommit.errorCode, QUERY_ERROR_CODE.TIMEOUT);
    assert.equal(expiredCommit.commitPointReached, false);
    assert.equal(engine.hasActiveTransaction(expiredSession), false);
  } finally {
    await world.close();
  }
});

test('A2R-Control-I2: real participant read-only isolation hides uncommitted writes and releases volatile sessions on COMMIT, ROLLBACK, cancel, and closeSession', async () => {
  const facts = await onRealParticipant(async ({leader, proposed, engine}) => {
    leader.concurrencyGranularity = 'row-key';
    leader.conflictSettleWaitMs = 50;
    const pump = commitEveryProposal(leader, proposed);
    try {
      // Seed one committed row:
      const seedBegin = await engine.executeQuery('BEGIN', [], {sessionId: 'seed'});
      assert.equal((await engine.executeQuery(
        SESSION_LOSS_INSERT, ['k1', 'committed-v1'], {sessionId: 'seed'},
      )).success, true);
      assert.equal((await engine.executeQuery('COMMIT', [], {
        sessionId: 'seed',
        expectedTransactionId: seedBegin.transactionId,
      })).success, true);

      // Open an uncommitted writer on a distinct key and verify reader sees only committed data:
      const writerBegin = await engine.executeQuery('BEGIN', [], {sessionId: 'writer'});
      assert.equal((await engine.executeQuery(
        SESSION_LOSS_INSERT, ['k2', 'uncommitted-v2'], {sessionId: 'writer'},
      )).success, true);
      const activeSessionCount = () => Array.from(listActiveParticipantSessions(leader)).length;
      assert.equal(activeSessionCount(), 1);

      const outcomes = {};
      const sessionsAfterMode = {};
      for (const mode of ['COMMIT', 'ROLLBACK', 'CANCEL', 'CLOSE']) {
        const sid = `ro-${mode.toLowerCase()}`;
        const roBegin = await engine.executeQuery('BEGIN', [], {sessionId: sid});
        assert.equal(roBegin.success, true);
        const readRes = await engine.executeQuery(
          `SELECT id, value FROM ${SESSION_LOSS_TABLE} WHERE id = ?`,
          ['k1'],
          {sessionId: sid, expectedTransactionId: roBegin.transactionId},
        );
        assert.equal(readRes.success, true, readRes.error);
        assert.deepEqual(readRes.rows, [{id: 'k1', value: 'committed-v1'}],
          `${mode}: read-only transaction sees committed row`);
        assert.equal(
          activeSessionCount(),
          2,
          `${mode}: volatile read-only session is open during active tx`,
        );

        if (mode === 'COMMIT' || mode === 'ROLLBACK') {
          const fin = await engine.executeQuery(mode, [], {
            sessionId: sid,
            expectedTransactionId: roBegin.transactionId,
          });
          outcomes[mode] = fin.success === true;
        } else if (mode === 'CANCEL') {
          const cancelled = await engine.transactionCoordinator.cancel(sid);
          outcomes[mode] = cancelled.success === true && cancelled.cancellation === true;
        } else {
          const closed = await engine.transactionCoordinator.closeSession(sid);
          outcomes[mode] = closed.success === true;
        }
        assert.equal(engine.hasActiveTransaction(sid), false);
        sessionsAfterMode[mode] = activeSessionCount();
      }

      // Roll back the uncommitted writer and verify a subsequent write commits cleanly:
      assert.equal((await engine.executeQuery('ROLLBACK', [], {
        sessionId: 'writer',
        expectedTransactionId: writerBegin.transactionId,
      })).success, true);
      assert.equal(activeSessionCount(), 0);

      const followBegin = await engine.executeQuery('BEGIN', [], {sessionId: 'follow-writer'});
      assert.equal((await engine.executeQuery(
        SESSION_LOSS_INSERT, ['k3', 'after-ro-release'], {sessionId: 'follow-writer'},
      )).success, true);
      const followCommit = await engine.executeQuery('COMMIT', [], {
        sessionId: 'follow-writer',
        expectedTransactionId: followBegin.transactionId,
      });
      return {
        outcomes,
        sessionsAfterMode,
        followCommitted: followCommit.success === true,
        activeSessionsOnParticipant: activeSessionCount(),
        committedRowIds: leader.db.prepare(
          `SELECT id FROM ${SESSION_LOSS_TABLE} ORDER BY id`,
        ).all().map((row) => row.id),
      };
    } finally {
      await pump.stop();
    }
  });

  assert.deepEqual(facts.outcomes, {
    COMMIT: true,
    ROLLBACK: true,
    CANCEL: true,
    CLOSE: true,
  });
  assert.deepEqual(facts.sessionsAfterMode, {
    COMMIT: 1,
    ROLLBACK: 1,
    CANCEL: 1,
    CLOSE: 1,
  }, 'each read-only end mode must immediately release its volatile participant session');
  assert.equal(facts.followCommitted, true);
  assert.equal(facts.activeSessionsOnParticipant, 0,
    'all volatile read-only sessions must be released from the participant');
  assert.deepEqual(facts.committedRowIds, ['k1', 'k3'],
    'uncommitted k2 was never visible or committed');
});

test('A2R-Control-F1: closed-session/aborted BEGIN disposal, cancel outcome, and unwired persistence engine BEGIN refusal', async (t) => {
  // 1. Unwired engine without persistence gateway/CDC refuses BEGIN synchronously:
  const unwired = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: SILENT_LOG,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => unwired.shutdown());
  const refusedBegin = await unwired.transactionCoordinator.begin('unwired-session');
  assert.equal(refusedBegin.success, false);
  assert.equal(
    refusedBegin.errorCode,
    QUERY_ERROR_CODE.TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE,
  );
  assert.equal(unwired.hasActiveTransaction('unwired-session'), false);

  // 2. Aborted signal disposes BEGIN cleanly:
  const world = createProgressWriteWorld({tables: ['customer']});
  try {
    const {engine} = world.createEngine();
    const controller = new AbortController();
    controller.abort();
    const abortedBegin = await engine.transactionCoordinator.begin('aborted-sess', {
      abortSignal: controller.signal,
    });
    assert.equal(abortedBegin.success, true);
    assert.equal(engine.hasActiveTransaction('aborted-sess'), false,
      'aborted BEGIN must immediately dispose the transaction');

    // 3. Explicit cancel releases volatile read-only participant and marks typed cancellation:
    const roBegin = await engine.executeQuery('BEGIN', [], {sessionId: 'cancel-sess'});
    assert.equal((await engine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c1'],
      {sessionId: 'cancel-sess', expectedTransactionId: roBegin.transactionId},
    )).success, true);
    const cancelled = await engine.transactionCoordinator.cancel('cancel-sess');
    assert.equal(cancelled.success, true);
    assert.equal(cancelled.cancellation, true);
    assert.equal(cancelled.outcome, 'typed_transaction_cancelled');
    assert.equal(engine.hasActiveTransaction('cancel-sess'), false);
    assert.equal(world.ledger.entries().every((entry) => entry.state === 'ABSENT'), true);
  } finally {
    await world.close();
  }
});

test('A2R-Control-F2: coordinator crash during active read-only tx leaves zero durable obligations and expired read-only sweep releases volatile sessions with commitPointReached=false', async () => {
  const world = createProgressWriteWorld({tables: ['customer']});
  try {
    // (a) Active read-only tx on a coordinator that crashes before COMMIT/ROLLBACK:
    const {engine: crashedEngine} = world.createEngine();
    const crashBegin = await crashedEngine.executeQuery('BEGIN', [], {sessionId: 'crash-ro'});
    assert.equal(crashBegin.success, true);
    assert.equal((await crashedEngine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c-crash'],
      {sessionId: 'crash-ro', expectedTransactionId: crashBegin.transactionId},
    )).success, true);
    assert.equal(
      world.transactionRow(crashBegin.transactionId),
      null,
      'pure read-only tx leaves no sql_transactions row on crash',
    );

    world.advancePastDeadline();
    const {engine: restarted} = world.createEngine({recoverRows: true});
    const replay = await restarted.activateDistributedTransactionRecovery();
    assert.equal(replay.totalRecovered, 0);
    assert.equal(replay.failed, 0);
    assert.deepEqual(world.ledger.violations, []);
    assert.equal(world.ledger.entries().every((entry) => entry.state !== 'PREPARED'), true);

    // (b) Live coordinator recovery sweep expires an abandoned read-only tx and releases sessions:
    const {engine: sweepEngine, gateway: sweepGateway} = world.createEngine();
    const abandonedBegin = await sweepEngine.executeQuery('BEGIN', [], {sessionId: 'sweep-ro'});
    assert.equal((await sweepEngine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c-sweep'],
      {sessionId: 'sweep-ro', expectedTransactionId: abandonedBegin.transactionId},
    )).success, true);
    const abandonedParticipantId = `${abandonedBegin.transactionId}:${world.layout.partitionOf.customer}`;
    // Advance clock directly WITHOUT sweeping ledger sessions so runRecoverySweep itself must release:
    world.clock.nowMs += 120_000;
    assert.equal(
      world.ledger.entries().find((entry) => entry.participantId === abandonedParticipantId)?.state,
      'ACTIVE',
      'volatile participant session is still ACTIVE before recovery sweep runs',
    );
    const timelineBeforeSweep = world.timeline.length;
    const sweep = await sweepEngine.transactionCoordinator.runRecoverySweep();
    assert.equal(sweep.swept, 1);
    assert.equal(sweep.resolved, 1);
    assert.equal(sweep.failed, 0);
    assert.equal(sweepEngine.hasActiveTransaction('sweep-ro'), false);
    assert.equal(
      world.ledger.entries().find((entry) => entry.participantId === abandonedParticipantId)?.state,
      'ABSENT',
      'recovery sweep must transition volatile read-only participant session to ABSENT',
    );
    assert.equal(
      world.timeline.slice(timelineBeforeSweep).some(
        (event) => event.kind === 'delivery' && event.operation === QUERY_OPERATION.ROLLBACK,
      ),
      true,
      'recovery sweep must deliver unbound ROLLBACK to release volatile read-only session',
    );
    assert.equal(sweepGateway.mutations.length, 0,
      'sweeping an expired read-only tx must emit zero sql_transactions mutations');
    assert.equal(sweepEngine.transactionCoordinator.workflowCoordinator.workflowsById.size, 0,
      'sweeping an expired read-only tx must evict it from workflowsById');
    const lateCommit = await sweepEngine.executeQuery('COMMIT', [], {
      sessionId: 'sweep-ro',
      expectedTransactionId: abandonedBegin.transactionId,
    });
    assert.equal(lateCommit.success, false);
    assert.equal(lateCommit.errorCode, QUERY_ERROR_CODE.NO_TRANSACTION);
    assert.equal(lateCommit.commitPointReached, false);
  } finally {
    await world.close();
  }
});

test('A2R-Control-F3: deferred registration ID collision or persistence failure at promotion fails closed without re-minting and releases volatile read-only participants', async () => {
  for (const failureCase of [
    {
      name: 'id-collision',
      error: Object.assign(
        new Error('UNIQUE constraint failed: sql_transactions.transaction_id'),
        {code: TRANSACTION_ID_COLLISION_CODE},
      ),
      expectedCode: TRANSACTION_ID_COLLISION_CODE,
    },
    {
      name: 'persist-unavailable',
      error: Object.assign(
        new Error('sql_transactions write timed out'),
        {code: QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED},
      ),
      expectedCode: QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED,
    },
  ]) {
    const world = createProgressWriteWorld({tables: ['customer', 'orders']});
    try {
      const {engine} = world.createEngine();
      const coordinator = engine.transactionCoordinator;
      const sessionId = `f3-${failureCase.name}`;
      let insertAttempts = 0;
      const mintedIds = [];
      const origCreateId = coordinator.createTransactionId.bind(coordinator);
      coordinator.createTransactionId = (sid) => {
        const id = origCreateId(sid);
        mintedIds.push(id);
        return id;
      };
      const origPersist = coordinator.persistTransaction.bind(coordinator);
      coordinator.persistTransaction = async (record, opts) => {
        if (opts?.insertOnce === true) {
          insertAttempts += 1;
          throw failureCase.error;
        }
        return origPersist(record, opts);
      };
      const authoritativeBegins = [];
      const origBegin = coordinator.beginParticipant.bind(coordinator);
      coordinator.beginParticipant = async (sid, pid, identity) => {
        if (pid === world.layout.partitionOf.orders) {
          authoritativeBegins.push(pid);
        }
        return origBegin(sid, pid, identity);
      };

      // 1. BEGIN must succeed without hitting sql_transactions:
      const begun = await engine.executeQuery('BEGIN', [], {sessionId});
      assert.equal(begun.success, true,
        `${failureCase.name}: BEGIN must not fail on deferred sql_transactions persistence`);
      assert.equal(insertAttempts, 0,
        `${failureCase.name}: BEGIN must perform 0 sql_transactions inserts`);

      // 2. Volatile read-only SELECT succeeds and opens a volatile session on customer:
      const readRes = await engine.executeQuery(
        'SELECT id FROM customer WHERE id = ?',
        ['c-1'],
        {sessionId, expectedTransactionId: begun.transactionId},
      );
      assert.equal(readRes.success, true);

      // 3. Promotion to authoritative write triggers deferred registration, fails closed,
      //    never re-mints, releases volatile customer session, and never begins orders:
      const writeRes = await engine.executeQuery(
        'INSERT INTO orders (id, name) VALUES (?, ?)',
        ['o-fail', 'v'],
        {sessionId, expectedTransactionId: begun.transactionId},
      );
      assert.equal(writeRes.success, false,
        `${failureCase.name}: promotion must fail closed`);
      assert.equal(writeRes.errorCode, failureCase.expectedCode);
      assert.equal(insertAttempts, 1,
        `${failureCase.name}: must never retry/re-mint after BEGIN returned transactionId`);
      assert.equal(mintedIds.length, 1,
        `${failureCase.name}: exactly one transactionId minted at BEGIN, zero re-mints`);
      assert.deepEqual(authoritativeBegins, [],
        `${failureCase.name}: must not begin authoritative participant after registration failure`);
      assert.equal(engine.hasActiveTransaction(sessionId), false,
        `${failureCase.name}: failed promotion must abort and clear active session transaction`);
      assert.equal(
        world.ledger.entries().every((entry) => entry.state === 'ABSENT'),
        true,
        `${failureCase.name}: volatile read-only participant session must be released`,
      );
      assert.equal(
        coordinator.workflowCoordinator.workflowsById.size,
        0,
        `${failureCase.name}: aborted unregistered workflow must be removed from workflowsById`,
      );
    } finally {
      await world.close();
    }
  }
});

test('A2R-Control-P1-Explicit: direct AUTHORITATIVE enlistment without prior reads registers durably before participant BEGIN', async () => {
  const world = createProgressWriteWorld({tables: ['customer']});
  try {
    const {engine} = world.createEngine();
    const coordinator = engine.transactionCoordinator;
    const partitionId = world.layout.partitionOf.customer;
    let durableAtParticipantBegin = false;
    const origBegin = coordinator.beginParticipant.bind(coordinator);
    coordinator.beginParticipant = async (sid, pid, identity) => {
      durableAtParticipantBegin = world.transactionRow(identity.transactionId) !== null;
      return origBegin(sid, pid, identity);
    };
    const begun = await coordinator.begin('direct-auth');
    assert.equal(begun.success, true);
    const enlisted = await coordinator.enlistParticipantsOwned(
      'direct-auth',
      [partitionId],
      PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
    );
    assert.equal(enlisted.success, true);
    assert.equal(durableAtParticipantBegin, true);
    assert.equal((await coordinator.rollback('direct-auth')).success, true);
  } finally {
    await world.close();
  }
});

test('A2R-Control-P4: concurrent direct enlistParticipantsOwned calls deduplicate deferred registration into one insertOnce', async () => {
  const world = createProgressWriteWorld({tables: ['customer', 'orders']});
  try {
    const {engine, gateway} = world.createEngine();
    const coordinator = engine.transactionCoordinator;
    let releaseInsert = null;
    const insertEntered = new Promise((resolve) => {
      const origPersist = coordinator.persistTransaction.bind(coordinator);
      coordinator.persistTransaction = async (record, opts) => {
        if (opts?.insertOnce === true) {
          resolve();
          await new Promise((r) => {
            releaseInsert = r;
          });
        }
        return origPersist(record, opts);
      };
    });

    const begun = await coordinator.begin('concurrent-direct-enlist');
    assert.equal(begun.success, true);
    const enlistA = coordinator.enlistParticipantsOwned(
      'concurrent-direct-enlist',
      [world.layout.partitionOf.customer],
      PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
    );
    await insertEntered;
    const enlistB = coordinator.enlistParticipantsOwned(
      'concurrent-direct-enlist',
      [world.layout.partitionOf.orders],
      PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
    );
    releaseInsert();
    const [resA, resB] = await Promise.all([enlistA, enlistB]);
    assert.equal(resA.success, true);
    assert.equal(resB.success, true);
    const inserts = gateway.mutations.filter(
      (m) => m.tableName === 'sql_transactions' && m.operation === 'insert',
    );
    assert.equal(inserts.length, 1,
      'concurrent direct enlistParticipantsOwned calls must perform exactly one insertOnce');
    assert.equal((await coordinator.commit('concurrent-direct-enlist')).success, true);
  } finally {
    await world.close();
  }
});

test('A2R-Control-F4: advancedTransactionRow handoff at promotion preserves recovery commit and never poisons endedTransactions with commitPointReached=false', async () => {
  const world = createProgressWriteWorld({tables: ['customer', 'orders']});
  try {
    const {engine, gateway} = world.createEngine();
    const coordinator = engine.transactionCoordinator;
    const origSubmit = gateway.submitMutation.bind(gateway);
    let interceptedId = null;
    gateway.submitMutation = async (mutation, opts) => {
      const result = await origSubmit(mutation, opts);
      if (interceptedId === null &&
          mutation.tableName === 'sql_transactions' &&
          mutation.operation === 'insert') {
        interceptedId = mutation.row.transaction_id;
        const ordersPid = world.layout.partitionOf.orders;
        const evidence = {
          preparedDigest: 'e'.repeat(64),
          prepareIndex: 1,
          prepareTerm: 1,
        };
        const decision = buildTransactionDecisionRecord({
          transactionId: interceptedId,
          participants: new Map([[ordersPid, {partitionId: ordersPid, ...evidence}]]),
        }, 'COMMIT');
        gateway.db.prepare(
          'UPDATE sql_transactions SET status = ?, participant_set_state = ?, ' +
          'participant_set_text = ?, commit_mode = ?, frozen_participant_count = ?, ' +
          'decision = ?, decision_text = ?, decision_digest = ?, updated_at = updated_at + 1 ' +
          'WHERE transaction_id = ?',
        ).run(
          'COMMITTING',
          'FROZEN',
          participantSetTextOf(interceptedId, [ordersPid]),
          'TWO_PHASE_COMMIT',
          1,
          decision.decision,
          decision.decisionText,
          decision.decisionDigest,
          interceptedId,
        );
        return {success: false, error: 'simulated lost INSERT answer at promotion'};
      }
      return result;
    };

    const sessionId = 'f4-advanced-handoff';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);
    assert.equal((await engine.executeQuery(
      'SELECT id FROM customer WHERE id = ?',
      ['c-1'],
      {sessionId, expectedTransactionId: begun.transactionId},
    )).success, true);

    const writeRes = await engine.executeQuery(
      'INSERT INTO orders (id, name) VALUES (?, ?)',
      ['o-1', 'v'],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    assert.equal(writeRes.success, false);
    assert.equal(writeRes.errorCode, QUERY_ERROR_CODE.TRANSACTION_RECOVERY_INCOMPLETE);
    assert.equal(engine.hasActiveTransaction(sessionId), false);
    assert.ok(coordinator.getRecoveryObligation(begun.transactionId) !== null,
      'advanced row must be installed in recovery owner after volatile workflow eviction');

    // While recovery holds the obligation, late COMMIT answers IN_DOUBT (never commitPointReached=false):
    const heldCommit = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(heldCommit.success, false);
    assert.equal(heldCommit.errorCode, QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT);
    assert.notEqual(heldCommit.commitPointReached, false);

    // After recovery resumes and settles the COMMIT, a late COMMIT must still NEVER report commitPointReached=false:
    const replay = await coordinator.resumeRecoveredTransactions();
    assert.equal(replay.resumed, 1);
    assert.equal(replay.failed, 0);
    assert.equal(world.transactionRow(begun.transactionId)?.status, 'COMMITTED');
    const postRecoveryCommit = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(postRecoveryCommit.success, false);
    assert.equal(postRecoveryCommit.errorCode, QUERY_ERROR_CODE.NO_TRANSACTION);
    assert.equal(Object.hasOwn(postRecoveryCommit, 'commitPointReached'), false,
      'advancedTransactionRow handoff must not poison endedTransactions with commitPointReached=false');
  } finally {
    await world.close();
  }
});

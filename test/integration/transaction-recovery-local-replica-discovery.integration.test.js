/**
 * Recovery of abandoned transactions discovered from the engines' own local
 * replicas of `sql_transactions`, against a real three-replica rs-raft
 * participant group (lever 1 of the 2026-11-28 OLTP programme; fixture
 * transaction-coordinator-group-fixture.js, coordinator-table replicas from
 * coordinator-table-replica-fixture.js).
 *
 * Each engine stands for one node: the coordinator-table replica it hosts is
 * the leader (the owner's store itself) or a follower (a copy of the owner's
 * rows taken when the test says). Up to RF engines may discover and re-drive
 * the same transaction; every participant replica must apply it once.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TABLES} from '../../src/constants/index.js';
import {TRANSACTION_STATUS} from
  '../../src/query/distributed/distributed-transaction-coordinator.js';
import {withTransactionGroup} from
  '../test-helpers/transaction-coordinator-group-fixture.js';
import {
  coordinatorReplicaOf,
  copyCoordinatorRows,
} from '../test-helpers/coordinator-table-replica-fixture.js';

const STAGED = Object.freeze([['l-1', 'one'], ['l-2', 'two']]);
const STOP_WAIT_MS = 30000;
const TEST_TIMEOUT_MS = 240000;
const PAST_DEADLINE_MS = 10 * 60 * 1000;

function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  })]).finally(() => clearTimeout(timer));
}

function storeRowOf(ctx, transactionId) {
  return ctx.store.prepare('SELECT status, decision, decision_digest FROM ' +
    `${TABLES.SQL_TRANSACTIONS} WHERE transaction_id = ?`).get(transactionId) ?? null;
}

// What every participant replica holds of the transaction.
function participantFactsOf(ctx, transactionId) {
  return ctx.replicaStates().map((state) => ({
    rows: state.rows.map((row) => `${row.id}=${row.value}`),
    states: state.participants.filter((row) => row.transaction_id === transactionId)
      .map((row) => row.state),
    txopOutcomes: state.txopOutcomes,
    generation: state.generation,
  }));
}

function cachedCoordinatorRows(engine) {
  return [TABLES.SQL_TRANSACTIONS, TABLES.SQL_TRANSACTION_PARTICIPANTS]
    .reduce((count, tableName) => count + engine.systemCache.count(tableName), 0);
}

async function stage(engine, session, table) {
  const begun = await engine.executeQuery('BEGIN', [], {sessionId: session});
  assert.equal(begun.success, true, `BEGIN admitted: ${JSON.stringify(begun)}`);
  for (const params of STAGED) {
    const staged = await engine.executeQuery(
      `INSERT INTO ${table} (id, value) VALUES (?, ?)`, [...params], {sessionId: session});
    assert.equal(staged.success, true, `staged: ${JSON.stringify(staged)}`);
  }
  return begun;
}

// A coordinator that records its COMMIT decision and stops before any decision
// fan-out reaches a participant: the abandoned decided transaction.
async function abandonAfterDecision(ctx, session) {
  const first = ctx.createCoordinator();
  let reached;
  const fanoutReached = new Promise((resolve) => {
    reached = resolve;
  });
  first.transactionCoordinator.commitParticipant = () => {
    reached(true);
    return new Promise(() => {});
  };
  const begun = await stage(first, session, ctx.table);
  void first.executeQuery('COMMIT', [], {sessionId: session}).catch(() => {});
  assert.notEqual(await within(fanoutReached, STOP_WAIT_MS), null,
    'the first coordinator stops after its decision, before fan-out');
  await ctx.settle();
  const generationBefore = ctx.replicaStates().map((state) => state.generation);
  const recorded = storeRowOf(ctx, begun.transactionId);
  assert.equal(recorded?.decision, 'COMMIT', 'the decision is recorded');
  return {begun, transactionId: begun.transactionId, generationBefore, recorded};
}

function committedOnce(ctx, abandoned) {
  const facts = participantFactsOf(ctx, abandoned.transactionId);
  return {
    row: storeRowOf(ctx, abandoned.transactionId)?.status,
    sameDecision: storeRowOf(ctx, abandoned.transactionId)?.decision_digest ===
      abandoned.recorded?.decision_digest,
    replicas: facts.map((replica, index) => ({rows: replica.rows,
      states: replica.states, txopOutcomes: replica.txopOutcomes,
      generationStep: replica.generation - abandoned.generationBefore[index]})),
  };
}

const COMMITTED_ONCE = Object.freeze({row: 'COMMITTED', sameDecision: true,
  replicas: [0, 1, 2].map(() => ({rows: STAGED.map(([id, value]) => `${id}=${value}`),
    states: ['COMMITTED'], txopOutcomes: STAGED.length, generationStep: 1}))});

test('RW1/RF: a decided transaction whose coordinator stopped is discovered by both ' +
  'other replica holders; both re-drive it and every participant replica applies ' +
  'it once', {timeout: TEST_TIMEOUT_MS}, async () => {
  const facts = await withTransactionGroup('lever1-rf', async (ctx) => {
    const abandoned = await abandonAfterDecision(ctx, 'rf-session');
    const engines = [0, 1].map((index) => ctx.createCoordinator({cacheRows: true,
      localReplicas: [coordinatorReplicaOf(copyCoordinatorRows(ctx.store),
        {replicaId: `sql_transactions-p1-r${index + 2}`})]}));
    const replays = await Promise.all(engines.map((engine) =>
      engine.activateDistributedTransactionRecovery()));
    await ctx.settle();
    const sweeps = [];
    for (const engine of engines) {
      sweeps.push(await engine.transactionCoordinator.runRecoverySweep());
    }
    await ctx.settle();
    return {replays: replays.map((replay) => ({total: replay.totalRecovered,
      failed: replay.failed})), laterSweeps: sweeps.map((sweep) => sweep.swept),
    outcome: committedOnce(ctx, abandoned)};
  });
  assert.deepEqual(facts.outcome, COMMITTED_ONCE);
  assert.deepEqual(facts.replays, [{total: 1, failed: 0}, {total: 1, failed: 0}],
    'both replica holders discovered and re-drove it');
  assert.deepEqual(facts.laterSweeps, [0, 0], 'nothing remains to recover');
});

test('G1: the replica holder that leads runs no engine yet; the two follower holders ' +
  'discover from their own replicas, with no cache row, and complete the transaction ' +
  'within two sweep ticks', {timeout: TEST_TIMEOUT_MS}, async () => {
  const facts = await withTransactionGroup('lever1-g1', async (ctx) => {
    const abandoned = await abandonAfterDecision(ctx, 'g1-session');
    const dormantLeaderHolder = ctx.createCoordinator({
      localReplicas: [coordinatorReplicaOf(ctx.store, {leads: true})]});
    const followers = [0, 1].map((index) => ctx.createCoordinator({
      localReplicas: [coordinatorReplicaOf(copyCoordinatorRows(ctx.store),
        {replicaId: `sql_transactions-p1-r${index + 2}`})]}));
    const cached = followers.map(cachedCoordinatorRows);
    await Promise.all(followers.map((engine) => engine.activateDistributedTransactionRecovery()));
    await ctx.settle();
    let ticks = 0;
    while (ticks < 2 && storeRowOf(ctx, abandoned.transactionId)?.status !==
        TRANSACTION_STATUS.COMMITTED) {
      for (const engine of followers) await engine.transactionCoordinator.runRecoverySweep();
      await ctx.settle();
      ticks += 1;
    }
    return {cached, dormantActivated:
      dormantLeaderHolder.distributedTransactionRecoveryActivated === true,
    outcome: committedOnce(ctx, abandoned)};
  });
  assert.deepEqual(facts.cached, [0, 0], 'no follower engine holds a coordinator row in cache');
  assert.equal(facts.dormantActivated, false);
  assert.deepEqual(facts.outcome, COMMITTED_ONCE);
});

test('RW3: one discoverer is held at its first owner read while the other completes; ' +
  'released, it finds the transaction settled and changes nothing',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const facts = await withTransactionGroup('lever1-rw3', async (ctx) => {
    const abandoned = await abandonAfterDecision(ctx, 'rw3-session');
    const [held, other] = [0, 1].map((index) => ctx.createCoordinator({cacheRows: true,
      localReplicas: [coordinatorReplicaOf(copyCoordinatorRows(ctx.store),
        {replicaId: `sql_transactions-p1-r${index + 2}`})]}));
    let releaseRead;
    const readHeld = new Promise((resolve) => {
      releaseRead = resolve;
    });
    let reachedRead;
    const readReached = new Promise((resolve) => {
      reachedRead = resolve;
    });
    const gateway = held.getControlPlaneSystemTableGateway();
    const ownerRead = gateway.readAuthoritativeRows.bind(gateway);
    let first = true;
    gateway.readAuthoritativeRows = async (...args) => {
      if (first) {
        first = false;
        reachedRead();
        await readHeld;
      }
      return ownerRead(...args);
    };
    const heldReplay = held.activateDistributedTransactionRecovery();
    assert.notEqual(await within(readReached, STOP_WAIT_MS), null);
    const otherReplay = await other.activateDistributedTransactionRecovery();
    await ctx.settle();
    const afterOther = committedOnce(ctx, abandoned);
    const mutationsBeforeRelease = held.coordinatorStore.mutations.length;
    releaseRead();
    const heldResult = await heldReplay;
    await ctx.settle();
    return {otherReplay: {total: otherReplay.totalRecovered, failed: otherReplay.failed},
      afterOther, heldFailed: heldResult.failed,
      heldWrites: held.coordinatorStore.mutations.length - mutationsBeforeRelease,
      final: committedOnce(ctx, abandoned)};
  });
  assert.deepEqual(facts.otherReplay, {total: 1, failed: 0});
  assert.deepEqual(facts.afterOther, COMMITTED_ONCE);
  assert.equal(facts.heldFailed, 0);
  assert.equal(facts.heldWrites, 0, 'the released re-drive reads the settled owner and writes nothing');
  assert.deepEqual(facts.final, COMMITTED_ONCE);
});

test('RW2: an undecided OPEN transaction whose coordinator stopped is rolled back after ' +
  'its deadline by an engine discovering it from its own replica',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const facts = await withTransactionGroup('lever1-rw2', async (ctx) => {
    const first = ctx.createCoordinator();
    const begun = await stage(first, 'rw2-session', ctx.table);
    await ctx.settle();
    const before = storeRowOf(ctx, begun.transactionId);
    const recovering = ctx.createCoordinator({cacheRows: true,
      nowFn: () => Date.now() + PAST_DEADLINE_MS,
      localReplicas: [coordinatorReplicaOf(copyCoordinatorRows(ctx.store))]});
    const replay = await recovering.activateDistributedTransactionRecovery();
    await ctx.settle();
    return {before: before?.status, replay: {total: replay.totalRecovered,
      failed: replay.failed}, after: storeRowOf(ctx, begun.transactionId),
    replicas: participantFactsOf(ctx, begun.transactionId).map((replica) => ({
      rows: replica.rows, states: replica.states}))};
  });
  assert.equal(facts.before, 'ACTIVE');
  assert.deepEqual(facts.replay, {total: 1, failed: 0});
  assert.deepEqual({status: facts.after?.status, decision: facts.after?.decision},
    {status: 'ROLLED_BACK', decision: 'ROLLBACK'});
  for (const replica of facts.replicas) {
    assert.deepEqual(replica.rows, [], 'nothing staged is applied');
    assert.ok(replica.states.every((state) => state !== 'COMMITTED' && state !== 'PREPARED'),
      `participant ends rolled back: ${JSON.stringify(replica.states)}`);
  }
});

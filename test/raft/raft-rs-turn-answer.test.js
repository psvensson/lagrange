// A runtime turn's answer is named where the turn produced it: settled when
// the work completed within the call, pending when it waits on I/O. A
// consumer switches on `settled`; continuing a settled turn stays in the
// same synchronous run, and continuing a pending one takes exactly the
// promise reactions the earlier value-or-promise chaining took.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {createRuntimeDispatcher} from '../../src/raft/raft-rs-runtime-owner.js';
import {RUNTIME_PHASE} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {
  continueTurn,
  pendingTurn,
  readHostAdmission,
  settledTurn,
  turnChainValue,
  turnFromForeignAnswer,
} from '../../src/raft/raft-rs-turn-answer.js';

test('a settled turn continues in the same synchronous run', () => {
  const order = [];
  const continued = continueTurn(settledTurn(1), (value) => {
    order.push(`continuation ${value}`);
    return settledTurn(value + 1);
  });
  order.push('after');
  assert.deepEqual(order, ['continuation 1', 'after']);
  assert.equal(continued.settled, true);
  assert.equal(continued.result, 2);
  assert.ok(Object.isFrozen(continued));
});

test('a pending turn continues after its promise, as a pending turn', async () => {
  const order = [];
  const continued = continueTurn(pendingTurn(Promise.resolve(1)), (value) => {
    order.push(`continuation ${value}`);
    return settledTurn(value + 1);
  });
  order.push('after');
  assert.equal(continued.settled, false);
  assert.equal(await continued.pending, 2);
  assert.deepEqual(order, ['after', 'continuation 1']);
});

test('a continuation that waits again is adopted by the pending chain',
  async () => {
    const continued = continueTurn(pendingTurn(Promise.resolve(1)),
      (value) => pendingTurn(Promise.resolve(value * 10)));
    assert.equal(await continued.pending, 10);
  });

test('continuing a pending turn takes the same reactions as then-chaining',
  async () => {
    const ticks = async (makeChain) => {
      let settledAt = null;
      let tick = 0;
      makeChain().then(() => {
        settledAt = tick;
      });
      for (; tick < 20 && settledAt === null; tick += 1) {
        await null;
      }
      return settledAt;
    };
    const viaThen = await ticks(() => Promise.resolve(1)
      .then((value) => Promise.resolve(value + 1)));
    const viaTurn = await ticks(() => continueTurn(
      pendingTurn(Promise.resolve(1)),
      (value) => pendingTurn(Promise.resolve(value + 1))).pending);
    assert.equal(viaTurn, viaThen);
    const viaThenSync = await ticks(() => Promise.resolve(1)
      .then((value) => value + 1));
    const viaTurnSync = await ticks(() => continueTurn(
      pendingTurn(Promise.resolve(1)),
      (value) => settledTurn(value + 1)).pending);
    assert.equal(viaTurnSync, viaThenSync);
  });

test('a settled or pending turn reads as one chain value', async () => {
  assert.equal(turnChainValue(settledTurn(3)), 3);
  assert.equal(await turnChainValue(pendingTurn(Promise.resolve(4))), 4);
});

test('a foreign answer is named once: settled values, pending promises and ' +
  'thenables (their then read exactly once)', async () => {
  assert.equal(turnFromForeignAnswer(7).settled, true);
  assert.equal(turnFromForeignAnswer(null).result, null);
  const plain = {acknowledged: true};
  assert.equal(turnFromForeignAnswer(plain).result, plain);
  const promised = turnFromForeignAnswer(Promise.resolve('sent'));
  assert.equal(promised.settled, false);
  assert.equal(await promised.pending, 'sent');
  let reads = 0;
  const thenable = {get then() {
    reads += 1;
    return (resolve) => resolve('adopted');
  }};
  const adopted = turnFromForeignAnswer(thenable);
  assert.equal(adopted.settled, false);
  assert.equal(await adopted.pending, 'adopted');
  assert.equal(reads, 1, 'the foreign then is read once');
});

test('a host admission predicate admits only on true, called once with no receiver or arguments',
  () => {
    const calls = [];
    const admitted = readHostAdmission(function(...args) {
      calls.push({receiver: this, args});
      return true;
    });
    assert.deepEqual(admitted, {admitted: true, threw: false, error: null});
    assert.deepEqual(calls, [{receiver: undefined, args: []}]);
    const pending = Promise.resolve(true);
    for (const answer of [false, 1, 'true', {}, null, undefined, pending]) {
      assert.deepEqual(readHostAdmission(() => answer),
        {admitted: false, threw: false, error: null}, `answer ${typeof answer}`);
    }
    assert.ok(Object.isFrozen(admitted));
  });

test('a host admission predicate that throws refuses, and the thrown value is kept as thrown',
  () => {
    const error = new Error('placement read failed');
    const symbol = Symbol('thrown');
    const nullPrototype = Object.create(null);
    for (const thrown of [error, 'thrown text', null, symbol, nullPrototype]) {
      const read = readHostAdmission(() => {
        throw thrown;
      });
      assert.equal(read.admitted, false);
      assert.equal(read.threw, true);
      assert.equal(read.error, thrown, 'the same value, unconverted');
      assert.ok(Object.isFrozen(read));
    }
    const notCallable = readHostAdmission(undefined);
    assert.equal(notCallable.admitted, false);
    assert.equal(notCallable.threw, true);
  });

test('containUnexpectedThrow describes a null-prototype object and a throwing message getter ' +
  'without throwing', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const dispatcher = createRuntimeDispatcher({
    database: db,
    groupId: 'unexpected-throw-group',
    replicaIdentity: 'unexpected-throw-r1',
    peerId: '1',
    readOpeningHistory: () => 'never-opened',
    recordOpeningHistory: () => undefined,
    bootstrap: {voters: ['1'], learners: [], joiningExistingGroup: false, identityExisted: false},
    timing: {heartbeatMs: 30, electionMinMs: 150, electionMaxMs: 300, tickIntervalMs: 10},
    timers: {now: () => 1000, setTimeout: () => 1, clearTimeout: () => undefined},
    sendToPeer: () => undefined,
    resolvePeerAddress: () => 'inproc://r1',
    resolvePeerIdentity: () => 'unexpected-throw-r1',
    applyCommittedEntry: () => undefined,
    applyTransactionRolledBack: () => undefined,
    emit: () => undefined,
  });
  t.after(() => dispatcher.close({enterCore: true}));

  const nullPrototype = Object.create(null);
  const throwingMessage = {
    get message() {
      throw new Error('message getter');
    },
  };
  for (const thrown of [nullPrototype, throwingMessage]) {
    const contained = dispatcher.containUnexpectedThrow(thrown);
    assert.equal(contained.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(contained.phase, RUNTIME_PHASE.UNEXPECTED_THROW);
    assert.equal(contained.reason, 'object');
    assert.equal(contained.recoveryRequired, true);
    assert.equal(contained.failure?.phase, RUNTIME_PHASE.UNEXPECTED_THROW);
    assert.equal(contained.failure?.reason, 'object');
  }
});

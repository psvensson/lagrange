// Deterministic regression tests for early-wake recoveryTimer stranding and
// post-replacement held-group recovery scheduling across all three runtime
// owner sites (reconstructGroup, replaceRuntime retry window, and
// post-HEALTHY replacement handoff).

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setImmediate as nextEventLoopTurn} from 'node:timers/promises';

import {VirtualTimeSource} from '../../../src/time/time-source.js';
import {RAFT_ROLE} from '../../../src/raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from
  '../../../src/raft/raft-operation-port-constants.js';
import {
  RAFT_RS_SQL,
  RAFT_RS_TABLE,
} from '../../../src/raft/raft-rs-durable-store-constants.js';
import {RaftRsDurableStore} from '../../../src/raft/raft-rs-durable-store.js';
import {
  HEALTHY,
  PERSISTENCE_ADMISSION_WAIT,
  RECOVERY_REQUIRED,
  RUNTIME_PHASE,
  RUNTIME_REASON,
  UNHEALTHY,
  USABLE,
} from '../../../src/raft/raft-rs-runtime-owner-constants.js';
import {setCoreFaultInjector} from '../../../src/raft/raft-rs-runtime-owner.js';
import {recoveryRetryWindowMsOf} from
  '../../../src/raft/raft-rs-runtime-tuning.js';
import {turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {
  PARTITION_TIMING,
  PartitionNodeCluster,
} from './partition-node-cluster.js';

const TEST_TIMEOUT_MS = 20000;
const PRIMARY_START_MS = 1000;
const SIBLING_START_MS = 5000;
const CORE_OP_PROPOSE = 'propose';
const CORE_OP_CREATE_NODE = 'create_node';
const SQL_BEGIN = 'BEGIN';
const SQL_ROLLBACK = 'ROLLBACK';
const DROP_APPLIED_STATE_SQL = `DROP TABLE ${RAFT_RS_TABLE.APPLIED_STATE}`;
const RETRY_WINDOW_MS = recoveryRetryWindowMsOf(PARTITION_TIMING);

// Wraps VirtualTimeSource so timers with delay >= minSkewDelayMs fire 1ms
// early while now() is still retryNotBefore - 1, mirroring wall-clock vs
// monotonic timer rounding without sleep or flake.
function createEarlyWakeClock({startMs = PRIMARY_START_MS, minSkewDelayMs}) {
  const inner = new VirtualTimeSource({startMs});
  const scheduled = [];
  let earlyWakesInjected = 0;
  return {
    scheduled,
    get earlyWakesInjected() {
      return earlyWakesInjected;
    },
    now() {
      return inner.now();
    },
    setTimeout(callback, ms, ...args) {
      const requestedMs = Number(ms);
      const skewed = Number.isFinite(requestedMs) &&
        requestedMs >= minSkewDelayMs;
      const effectiveMs = skewed ? requestedMs - 1 : requestedMs;
      if (skewed) earlyWakesInjected += 1;
      scheduled.push({requestedMs, effectiveMs, atMs: inner.now()});
      return inner.setTimeout(callback, effectiveMs, ...args);
    },
    clearTimeout(handle) {
      return inner.clearTimeout(handle);
    },
    setInterval(callback, ms, ...args) {
      return inner.setInterval(callback, ms, ...args);
    },
    clearInterval(handle) {
      return inner.clearInterval(handle);
    },
    charge(opKey, inputSize) {
      return inner.charge(opKey, inputSize);
    },
    advance(ms) {
      return inner.advance(ms);
    },
    pendingTimerCount() {
      return inner.pendingTimerCount();
    },
  };
}

async function advanceAndFlush(clock, ms) {
  clock.advance(ms);
  await nextEventLoopTurn();
}

async function openLoneLeader(partitionId, timeSource, initialCommand) {
  const replicaId = `${partitionId}-r1`;
  const cluster = new PartitionNodeCluster({
    partitionId,
    replicaIds: [replicaId],
    substrateFor: () => ({timeSource}),
  });
  const replica = cluster.replica(replicaId);
  const port = replica.node;
  const campaigned = await turnChainValue(port.campaign());
  assert.equal(campaigned.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  const proposed = await turnChainValue(port.propose(initialCommand));
  assert.equal(proposed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assert.equal(port.readStatus().role, RAFT_ROLE.LEADER);
  assert.equal(timeSource.pendingTimerCount(), 0);
  return {cluster, replica, port};
}

function restoreAppliedStateTable(db, groupId, saved) {
  db.exec(RAFT_RS_SQL.CREATE_APPLIED_STATE_TABLE);
  const store = new RaftRsDurableStore(db);
  store.putBootstrapAppliedState(groupId, saved.confState, {
    bootstrapIndex: saved.bootstrapIndex,
    admissionIndex: saved.admissionIndex,
    membershipGenerationIndex: saved.membershipGenerationIndex,
  });
  store.putAppliedState(groupId, saved.appliedIndex, saved.confState);
}

test('Site 1: early recoveryTimer wake in reconstructGroup re-arms for ' +
  'remaining window without stranding or premature retry',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const clock = createEarlyWakeClock({minSkewDelayMs: RETRY_WINDOW_MS});
  const {cluster, replica, port} = await openLoneLeader(
    'early-wake-reconstruct', clock, 'before-fault');
  try {
    const saved = RaftRsDurableStore.readDurableRecordIn(
      replica.db, cluster.partitionId);
    replica.db.exec(DROP_APPLIED_STATE_SQL);

    const failed = await turnChainValue(port.propose('during-fault'));
    assert.equal(failed.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(failed.recoveryRequired, true);
    await nextEventLoopTurn();
    assert.equal(clock.pendingTimerCount(), 1);

    // First reconstruction attempt runs at retryNotBefore and fails on the
    // missing table, establishing the persistent retry window.
    await advanceAndFlush(clock, 0);
    const held = port.readStatus();
    assert.equal(held.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(held.phase, RUNTIME_PHASE.DURABLE_RECORD_READ);
    assert.equal(held.attempts, 1);
    assert.equal(held.retryAfterMs, RETRY_WINDOW_MS);
    assert.ok(clock.earlyWakesInjected >= 1);
    assert.equal(clock.pendingTimerCount(), 1);

    // Heal durable storage before the early wake fires at retryNotBefore - 1.
    restoreAppliedStateTable(replica.db, cluster.partitionId, saved);

    await advanceAndFlush(clock, RETRY_WINDOW_MS - 1);
    const deferred = port.readStatus();
    assert.equal(deferred.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(deferred.attempts, 1,
      'early wake must not increment reconstruction attempts early');
    assert.equal(deferred.retryAfterMs, 1,
      'exactly 1ms remains before retryNotBefore');
    assert.equal(clock.pendingTimerCount(), 1,
      'early wake must re-arm recoveryTimer instead of stranding');
    assert.equal(clock.scheduled.at(-1).requestedMs, 1);

    // Advancing the remaining 1ms recovers and elects leader with zero
    // external tick() or propose() calls.
    await advanceAndFlush(clock, 1);
    const healed = port.readStatus();
    assert.equal(healed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(healed.groupHealth, USABLE);
    assert.equal(healed.role, RAFT_ROLE.LEADER);
    assert.equal(clock.pendingTimerCount(), 0);
    assert.deepEqual(replica.appliedCommands, ['before-fault', 'during-fault']);
  } finally {
    cluster.dispose();
  }
});

test('Site 2: early recoveryTimer wake in replaceRuntime retry window ' +
  're-arms and recovers shared runtime autonomously',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const clock = createEarlyWakeClock({minSkewDelayMs: RETRY_WINDOW_MS});
  const {cluster, replica, port} = await openLoneLeader(
    'early-wake-replace', clock, 'before-trap');
  try {
    const genBefore = port.readStatus().runtimeGeneration;
    let trapPropose = true;
    let trapFirstRestore = true;
    setCoreFaultInjector((groupId, operation) => {
      if (groupId !== cluster.partitionId) return;
      if (operation === CORE_OP_PROPOSE && trapPropose) {
        trapPropose = false;
        throw new globalThis.WebAssembly.RuntimeError('injected core trap');
      }
      if (operation === CORE_OP_CREATE_NODE && trapFirstRestore) {
        trapFirstRestore = false;
        throw new globalThis.WebAssembly.RuntimeError(
          'injected replacement trap');
      }
    });

    const trapped = await turnChainValue(port.propose('trap-trigger'));
    assert.equal(trapped.outcome, RAFT_OPERATION_OUTCOME.CORE_FATAL);
    await nextEventLoopTurn();
    assert.equal(clock.pendingTimerCount(), 1);

    // First replacement attempt traps inside create_node and sets
    // runtimeRecovery.retryNotBefore to now + RETRY_WINDOW_MS.
    await advanceAndFlush(clock, 0);
    setCoreFaultInjector(null);

    const held = port.readStatus();
    assert.equal(held.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(held.runtimeHealth, UNHEALTHY);
    assert.equal(held.attempts, 1);
    assert.equal(held.retryAfterMs, RETRY_WINDOW_MS);
    assert.equal(clock.earlyWakesInjected, 1);
    assert.equal(clock.pendingTimerCount(), 1);

    // Early wake at retryNotBefore - 1 must re-arm for 1ms without bumping
    // shared replacement attempts.
    await advanceAndFlush(clock, RETRY_WINDOW_MS - 1);
    const deferred = port.readStatus();
    assert.equal(deferred.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(deferred.runtimeHealth, UNHEALTHY);
    assert.equal(deferred.attempts, 1,
      'early wake must not increment replacement attempts');
    assert.equal(deferred.retryAfterMs, 1);
    assert.equal(clock.pendingTimerCount(), 1,
      'early wake must re-arm runtime recovery timer');
    assert.equal(clock.scheduled.at(-1).requestedMs, 1);

    // Advancing 1ms completes replacement and restores leadership autonomously.
    await advanceAndFlush(clock, 1);
    const recovered = port.readStatus();
    assert.equal(recovered.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(recovered.runtimeHealth, HEALTHY);
    assert.equal(recovered.groupHealth, USABLE);
    assert.equal(recovered.role, RAFT_ROLE.LEADER);
    assert.equal(recovered.runtimeGeneration, genBefore + 2);
    assert.equal(clock.pendingTimerCount(), 0);

    const afterWrite = await turnChainValue(port.propose('after-recovery'));
    assert.equal(afterWrite.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.deepEqual(
      replica.appliedCommands, ['before-trap', 'after-recovery']);
  } finally {
    setCoreFaultInjector(null);
    cluster.dispose();
  }
});

test('Site 3: sibling held in RECOVERY_REQUIRED during REPLACING gets ' +
  'recoveryTimer after HEALTHY transition and heals on its own clock',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const primaryClock = new VirtualTimeSource({startMs: PRIMARY_START_MS});
  const siblingClock = new VirtualTimeSource({startMs: SIBLING_START_MS});
  const primary = await openLoneLeader(
    'post-replace-primary', primaryClock, 'p-before');
  const sibling = await openLoneLeader(
    'post-replace-sibling', siblingClock, 's-before');
  try {
    const genBefore = primary.port.readStatus().runtimeGeneration;
    sibling.replica.db.exec(SQL_BEGIN);

    let trapPrimary = true;
    setCoreFaultInjector((groupId, operation) => {
      if (groupId === primary.cluster.partitionId &&
          operation === CORE_OP_PROPOSE && trapPrimary) {
        trapPrimary = false;
        throw new globalThis.WebAssembly.RuntimeError(
          'injected primary core trap');
      }
    });

    const trapped = await turnChainValue(primary.port.propose('p-trap'));
    assert.equal(trapped.outcome, RAFT_OPERATION_OUTCOME.CORE_FATAL);
    await nextEventLoopTurn();
    assert.equal(primaryClock.pendingTimerCount(), 1);
    assert.equal(siblingClock.pendingTimerCount(), 0);

    // Primary replaces the shared runtime while sibling still holds BEGIN.
    await advanceAndFlush(primaryClock, 0);
    setCoreFaultInjector(null);

    const primaryAfter = primary.port.readStatus();
    assert.equal(primaryAfter.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(primaryAfter.runtimeHealth, HEALTHY);
    assert.equal(primaryAfter.role, RAFT_ROLE.LEADER);
    assert.equal(primaryAfter.runtimeGeneration, genBefore + 1);
    assert.equal(primaryClock.pendingTimerCount(), 0);

    const siblingHeld = sibling.port.readStatus();
    assert.equal(siblingHeld.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(siblingHeld.recoveryRequired, true);
    assert.equal(siblingHeld.groupHealth, RECOVERY_REQUIRED);
    assert.equal(siblingHeld.runtimeHealth, HEALTHY);
    assert.equal(
      siblingHeld.failure?.reason, RUNTIME_REASON.USER_TRANSACTION_OPEN);
    assert.equal(siblingClock.pendingTimerCount(), 1,
      'sibling recoveryTimer must be armed once runtime becomes HEALTHY');

    // While BEGIN remains open, sibling polls on its own clock without
    // burning reconstruction attempts.
    await advanceAndFlush(siblingClock, 0);
    assert.equal(sibling.port.readStatus().outcome,
      RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(sibling.port.readStatus().attempts, 0);
    assert.equal(siblingClock.pendingTimerCount(), 1);

    // Releasing BEGIN lets sibling heal autonomously on its next poll turn.
    sibling.replica.db.exec(SQL_ROLLBACK);
    await advanceAndFlush(
      siblingClock, PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS);

    const siblingHealed = sibling.port.readStatus();
    assert.equal(siblingHealed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(siblingHealed.runtimeHealth, HEALTHY);
    assert.equal(siblingHealed.groupHealth, USABLE);
    assert.equal(siblingHealed.role, RAFT_ROLE.LEADER);
    assert.equal(siblingHealed.runtimeGeneration, genBefore + 1);
    assert.equal(siblingClock.pendingTimerCount(), 0);

    const afterWrite = await turnChainValue(sibling.port.propose('s-after'));
    assert.equal(afterWrite.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.deepEqual(
      sibling.replica.appliedCommands, ['s-before', 's-after']);
  } finally {
    if (sibling.replica.db.inTransaction) {
      sibling.replica.db.exec(SQL_ROLLBACK);
    }
    setCoreFaultInjector(null);
    sibling.cluster.dispose();
    primary.cluster.dispose();
  }
});

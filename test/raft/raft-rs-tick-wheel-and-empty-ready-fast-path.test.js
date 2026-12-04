import assert from 'node:assert/strict';
import {test} from 'node:test';

import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  countSharedTickMembers,
  countSharedTickWheels,
  readSharedTickWheelMetrics,
  registerSharedTickCallback,
  unregisterSharedTickCallback,
} from '../../src/raft/raft-rs-tick-wheel.js';
import {
  createPortClockObligationController,
} from '../../src/raft/raft-rs-current-authority.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {setActualCoreEntryObserver} from '../../src/raft/raft-rs-runtime-owner.js';
import {
  CORE_OPERATION,
  HEALTHY,
  RECOVERY_REQUIRED,
  USABLE,
} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {tuningOf} from '../../src/raft/raft-rs-runtime-tuning.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {DELIVERED_TO_PEER, PartitionNodeCluster} from
  './raft-rs-backend/partition-node-cluster.js';

const PARTITION_ID = 'tf-p1';
const LEADER = 'tf-p1-r1';
const FOLLOWER_A = 'tf-p1-r2';
const FOLLOWER_B = 'tf-p1-r3';
const TICK_INTERVAL_MS = 20;
const QUIET_ROUNDS = 20;
const SETTLE_LIMIT = 200;

function createCountingTimers(startMs = 0) {
  let nextId = 1;
  let nowMs = startMs;
  const active = new Map();
  const timers = {
    setIntervalCalls: 0,
    clearIntervalCalls: 0,
    now() {
      return nowMs;
    },
    advance(ms) {
      nowMs += ms;
    },
    setInterval(fn, ms) {
      timers.setIntervalCalls += 1;
      const id = nextId;
      nextId += 1;
      const handle = {id, fn, ms, unreffed: false, unref() {
        this.unreffed = true;
      }};
      active.set(id, handle);
      return handle;
    },
    clearInterval(handle) {
      timers.clearIntervalCalls += 1;
      active.delete(handle.id);
    },
    fireAll(advanceMs = TICK_INTERVAL_MS) {
      nowMs += advanceMs;
      for (const handle of [...active.values()]) {
        handle.fn();
      }
    },
    activeCount() {
      return active.size;
    },
  };
  return timers;
}

class FastPathScenario {
  constructor() {
    this.clock = new VirtualTimeSource({startMs: 0});
    this.queue = [];
    this.measuring = false;
    this.entries = new Map();
    this.cluster = new PartitionNodeCluster({
      partitionId: PARTITION_ID,
      replicaIds: [LEADER, FOLLOWER_A, FOLLOWER_B],
      substrateFor: () => ({timeSource: this.clock}),
      sendFor: (from, address, envelope) => {
        this.queue.push({from, to: this.cluster.replicaIdOf(address), envelope});
        return DELIVERED_TO_PEER;
      },
    });
    setActualCoreEntryObserver((entry) => {
      if (this.measuring) {
        this.entries.set(entry.operation, (this.entries.get(entry.operation) ?? 0) + 1);
      }
    });
  }

  port(replicaId) {
    return this.cluster.node(replicaId);
  }

  deliver(predicate) {
    const selected = [];
    const kept = [];
    for (const item of this.queue.splice(0)) {
      (predicate(item) ? selected : kept).push(item);
    }
    this.queue.push(...kept);
    for (const item of selected) {
      this.port(item.to).step(item.envelope);
    }
    this.clock.advance(0);
    return selected;
  }

  settle() {
    for (let round = 0; round < SETTLE_LIMIT; round += 1) {
      if (this.queue.length === 0) return;
      this.deliver(() => true);
    }
    throw new Error('partition did not settle');
  }

  leaderTicksOneHeartbeat() {
    const heartbeatTicks = tuningOf(
      this.cluster.replica(LEADER).request.timing,
    ).heartbeatTick;
    for (let tick = 0; tick < heartbeatTicks; tick += 1) {
      this.port(LEADER).tick();
    }
  }

  async electAndWarm() {
    await turnChainValue(this.port(LEADER).campaign());
    this.settle();
    for (let i = 0; i < 4; i += 1) {
      this.leaderTicksOneHeartbeat();
      this.settle();
    }
    assert.equal(this.port(LEADER).readStatus().role, RAFT_ROLE.LEADER);
  }

  async measure(work) {
    this.entries.clear();
    this.measuring = true;
    try {
      await work();
      this.clock.advance(0);
      await new Promise((resolve) => setImmediate(resolve));
      this.clock.advance(0);
    } finally {
      this.measuring = false;
    }
    return new Map(this.entries);
  }

  dispose() {
    setActualCoreEntryObserver(null);
    this.cluster.dispose();
  }
}

test('shared tick wheel collapses intervals, preserves coalesced batching, and cleans up unref errors', async () => {
  const timersA = createCountingTimers();
  const timersB = createCountingTimers();
  const hits = [];
  const reg1 = registerSharedTickCallback(timersA, TICK_INTERVAL_MS, () => hits.push('a1'));
  const reg2 = registerSharedTickCallback(timersA, TICK_INTERVAL_MS, () => hits.push('a2'));
  const reg3 = registerSharedTickCallback(timersB, TICK_INTERVAL_MS, () => hits.push('b1'));

  assert.equal(timersA.setIntervalCalls, 1, 'ports on timersA share one interval');
  assert.equal(timersB.setIntervalCalls, 1, 'ports on timersB stay isolated');
  assert.equal(countSharedTickWheels(timersA), 1);
  assert.equal(countSharedTickMembers(timersA, TICK_INTERVAL_MS), 2);

  // One full 20ms turn fires all members together so MessageRouter's
  // setImmediate CONSENSUS_ENVELOPE batcher coalesces heartbeats into 1 frame.
  timersA.fireAll();
  assert.deepEqual(hits, ['a1', 'a2']);
  const metrics = readSharedTickWheelMetrics(timersA);
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].memberCount, 2);
  assert.equal(metrics[0].dispatchCount, 1);

  unregisterSharedTickCallback(reg1);
  assert.equal(timersA.clearIntervalCalls, 0, 'wheel stays armed while member remains');
  assert.equal(countSharedTickMembers(timersA, TICK_INTERVAL_MS), 1);

  unregisterSharedTickCallback(reg2);
  assert.equal(timersA.clearIntervalCalls, 1, 'wheel clears interval on last unregister');
  assert.equal(countSharedTickWheels(timersA), 0);
  assert.equal(timersA.activeCount(), 0);

  unregisterSharedTickCallback(reg3);
  assert.equal(timersB.clearIntervalCalls, 1);
  assert.equal(countSharedTickWheels(timersB), 0);

  // Frozen timers adapters remain fully supported.
  const frozenBacking = createCountingTimers();
  const frozenTimers = Object.freeze({
    now: () => frozenBacking.now(),
    setInterval: (fn, ms) => frozenBacking.setInterval(fn, ms),
    clearInterval: (handle) => frozenBacking.clearInterval(handle),
  });
  const frozenReg = registerSharedTickCallback(
    frozenTimers, TICK_INTERVAL_MS, () => hits.push('frozen'),
  );
  assert.ok(frozenReg !== null, 'frozen timers adapters share wheels cleanly');
  frozenBacking.fireAll();
  assert.equal(hits[hits.length - 1], 'frozen');
  unregisterSharedTickCallback(frozenReg);
  assert.equal(frozenBacking.activeCount(), 0);

  // If handle.unref() throws, the created interval handle is cleared before rethrowing.
  let unrefCleared = 0;
  const throwingUnrefTimers = {
    now: () => 0,
    setInterval: () => ({
      unref() {
        throw new Error('unref-boom');
      },
    }),
    clearInterval: () => {
      unrefCleared += 1;
    },
  };
  assert.throws(
    () => registerSharedTickCallback(throwingUnrefTimers, TICK_INTERVAL_MS, () => {}),
    /unref-boom/,
  );
  assert.equal(unrefCleared, 1, 'clearInterval called when handle.unref() throws');
  assert.equal(countSharedTickWheels(throwingUnrefTimers), 0);
});

test('shared tick wheel measures actual per-group callback start delay using injected timers.now() without ambient globals', () => {
  const timers = createCountingTimers(1_000);
  let turn = 0;
  const regFirst = registerSharedTickCallback(timers, TICK_INTERVAL_MS, () => {
    if (turn === 2) {
      timers.advance(15);
    }
  });
  const regSecond = registerSharedTickCallback(timers, TICK_INTERVAL_MS, () => {
    timers.advance(2);
  });

  const realPerfNow = globalThis.performance.now;
  const realDateNow = Date.now;
  globalThis.performance.now = () => {
    throw new Error('ambient performance.now must not be called by tick wheel');
  };
  Date.now = () => {
    throw new Error('ambient Date.now must not be called by tick wheel');
  };
  try {
    turn = 1;
    timers.fireAll(TICK_INTERVAL_MS);
    turn = 2;
    // Next interval fires on schedule at T+40ms (18ms after turn 1's 2ms callback finished).
    timers.fireAll(TICK_INTERVAL_MS - 2);
    const [snapshot] = readSharedTickWheelMetrics(timers);
    assert.equal(snapshot.dispatchCount, 2);
    assert.equal(
      snapshot.lastDispatchDurationMs, 17,
      'dispatch duration captures combined callback execution time on injected clock',
    );
    assert.equal(
      snapshot.maxGroupTickDelayMs, 15,
      'later group callback delay captures actual 15ms wait behind earlier callback in same turn',
    );
  } finally {
    globalThis.performance.now = realPerfNow;
    Date.now = realDateNow;
    unregisterSharedTickCallback(regFirst);
    unregisterSharedTickCallback(regSecond);
  }
});

test('clock controller reconcileFast skips status reads when armed & usable', () => {
  const timers = createCountingTimers();
  let statusReads = 0;
  let ticks = 0;
  const lifecycle = {active: true};
  const group = {
    closed: false,
    reseedHold: null,
    health: USABLE,
    gateOpen: true,
    statusObservation: {
      runtimeHealth: HEALTHY,
      status: {raftState: 2, term: '1'},
      confState: {voters: ['1', '2', '3'], learners: [], votersOutgoing: [], learnersNext: []},
    },
  };
  let intervalMs = TICK_INTERVAL_MS;
  const controller = createPortClockObligationController({
    deferElection: false,
    joiningExistingGroup: false,
    bootstrapPeerIds: ['1', '2', '3'],
    lifecycle,
    timers,
    getTickIntervalMs: () => intervalMs,
    setTickIntervalMs: (next) => {
      intervalMs = next;
    },
    runScheduledTick: () => {
      ticks += 1;
    },
    readSettledStatus: () => {
      statusReads += 1;
      return {
        outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
        groupHealth: group.health,
        runtimeHealth: HEALTHY,
        role: RAFT_ROLE.LEADER,
        term: 1,
        gateOpen: true,
        confState: group.statusObservation.confState,
      };
    },
    emit: () => {},
  });

  controller.observeFromAuthority(group, group.statusObservation.status);
  controller.requestStartScheduling();
  assert.equal(timers.activeCount(), 1, 'requestStartScheduling arms one wheel');
  const readsBeforeFast = statusReads;

  controller.reconcileFast();
  controller.reconcileFast();
  assert.equal(statusReads, readsBeforeFast, 'reconcileFast makes zero settled status reads');

  timers.fireAll();
  assert.equal(ticks, 1);

  group.health = RECOVERY_REQUIRED;
  controller.reconcileFast();
  assert.equal(timers.activeCount(), 0, 'reconcileFast disarms when group requires recovery');

  group.health = USABLE;
  controller.reconcileFast();
  assert.equal(timers.activeCount(), 1, 'reconcileFast re-arms once group becomes usable again');

  lifecycle.active = false;
  controller.reconcileFast();
  assert.equal(timers.activeCount(), 0, 'reconcileFast disarms when lifecycle is inactive');
});

test('empty heartbeat Ready skips persist_ready while storage-bearing Ready persists', async () => {
  const scenario = new FastPathScenario();
  try {
    await scenario.electAndWarm();
    let emptyPersistCalls = 0;
    let emptyStepCalls = 0;
    for (let round = 0; round < QUIET_ROUNDS; round += 1) {
      scenario.leaderTicksOneHeartbeat();
      const hb = scenario.queue.splice(
        scenario.queue.findIndex((item) => item.to === FOLLOWER_A), 1,
      )[0];
      assert.equal(hb.envelope.message.msgType, RAFT_RS_MESSAGE_TYPE.HEARTBEAT);
      const entries = await scenario.measure(() => {
        scenario.port(FOLLOWER_A).step(hb.envelope);
      });
      emptyPersistCalls += entries.get('persist_ready') ?? 0;
      emptyStepCalls += entries.get('step') ?? 0;
      scenario.settle();
    }
    assert.equal(emptyStepCalls, QUIET_ROUNDS);
    assert.equal(emptyPersistCalls, 0, 'non-storage-bearing heartbeats skip persist_ready');

    const proposalEntries = await scenario.measure(async () => {
      await turnChainValue(scenario.port(LEADER).propose({op: 'storage-bearing'}));
    });
    assert.ok(
      (proposalEntries.get('persist_ready') ?? 0) >= 1,
      'storage-bearing proposal Ready still calls persist_ready',
    );
  } finally {
    scenario.dispose();
  }
});

test('quiet leader batches HEARTBEAT_RESPONSE with 1 drain and 0 status/conf_state', async () => {
  const scenario = new FastPathScenario();
  try {
    await scenario.electAndWarm();
    scenario.leaderTicksOneHeartbeat();
    // Deliver heartbeats to both followers so both queue HEARTBEAT_RESPONSE for LEADER.
    scenario.deliver((item) => item.to !== LEADER);
    const responses = scenario.queue.filter(
      (item) => item.to === LEADER &&
        item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
    );
    assert.equal(responses.length, 2, 'both followers replied with HEARTBEAT_RESPONSE');

    const leaderEntries = await scenario.measure(() => {
      scenario.deliver((item) => item.to === LEADER);
    });
    assert.equal(leaderEntries.get('step'), 2, 'both responses stepped');
    assert.equal(
      leaderEntries.get('has_ready'),
      1,
      'two queued HEARTBEAT_RESPONSE envelopes share one drainReady cycle',
    );
    assert.equal(
      leaderEntries.get(CORE_OPERATION.STATUS) ?? 0,
      0,
      'quiet leader HEARTBEAT_RESPONSE skips redundant status read',
    );
    assert.equal(
      leaderEntries.get(CORE_OPERATION.CONF_STATE) ?? 0,
      0,
      'quiet leader HEARTBEAT_RESPONSE skips redundant conf_state read',
    );

    // After electionTick leader ticks (MsgCheckQuorum boundary), quiet
    // HEARTBEAT_RESPONSE must force one fresh status observation so peer
    // recentActive=false transitions are never masked.
    for (let tick = 0; tick < 12; tick += 1) {
      scenario.port(LEADER).tick();
      scenario.clock.advance(0);
      scenario.queue.length = 0;
    }
    scenario.leaderTicksOneHeartbeat();
    scenario.deliver((item) => item.to === FOLLOWER_A);
    const refreshedEntries = await scenario.measure(() => {
      scenario.deliver((item) => item.to === LEADER);
    });
    assert.ok(
      (refreshedEntries.get(CORE_OPERATION.STATUS) ?? 0) >= 1,
      'status refreshes on HEARTBEAT_RESPONSE once electionTick leader ticks elapse',
    );
  } finally {
    scenario.dispose();
  }
});

test('tick-triggered storage-bearing Ready mutates a fresh per-tick drainState and elects cleanly',
  async () => {
    const scenario = new FastPathScenario();
    try {
      await scenario.electAndWarm();
      const termBefore = scenario.port(FOLLOWER_A).readStatus().term;
      // Isolate LEADER and advance both followers' clocks so checkQuorum/preVote
      // allows a real tick-triggered election to produce a storage-bearing Ready.
      let elected = false;
      for (let step = 0; step < 80; step += 1) {
        const tickA = await turnChainValue(scenario.port(FOLLOWER_A).tick());
        const tickB = await turnChainValue(scenario.port(FOLLOWER_B).tick());
        assert.equal(
          tickA.outcome,
          RAFT_OPERATION_OUTCOME.CORE_OK,
          `follower A tick #${step + 1} must not throw on readyChanged`,
        );
        assert.equal(
          tickB.outcome,
          RAFT_OPERATION_OUTCOME.CORE_OK,
          `follower B tick #${step + 1} must not throw on readyChanged`,
        );
        scenario.clock.advance(0);
        scenario.deliver((item) => item.from !== LEADER && item.to !== LEADER);
        const statusA = scenario.port(FOLLOWER_A).readStatus();
        const statusB = scenario.port(FOLLOWER_B).readStatus();
        assert.equal(statusA.groupHealth, USABLE, 'follower A stays usable after tick-driven Ready');
        assert.equal(statusB.groupHealth, USABLE, 'follower B stays usable after tick-driven Ready');
        if (statusA.role === RAFT_ROLE.LEADER || statusB.role === RAFT_ROLE.LEADER) {
          elected = true;
          assert.ok(Math.max(statusA.term, statusB.term) > termBefore);
          break;
        }
      }
      assert.equal(elected, true, 'tick-driven election cleanly elects a follower as leader');
    } finally {
      scenario.dispose();
    }
  },
);

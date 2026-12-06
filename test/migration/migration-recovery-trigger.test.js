import {EventEmitter} from 'events';
import {test} from '../../src/test-helpers/tap.js';
import {
  MIGRATION_RECOVERY_REASON,
  wireMigrationRecoveryOnLeaderElection,
} from '../../src/migration/migration-recovery-trigger.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTITION_SERVICE_EVENT,
} from '../../src/partition/partition-service-constants.js';
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {TrackedServiceRegistry} from '../../src/node/replica-handler-membership-relay.js';
import {relayPartitionConsensusObservations} from
  '../../src/partition/partition-service-raft-lifecycle-wiring.js';
import {RAFT_EVENT} from '../../src/raft/raft-operation-port-constants.js';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The node's consensus relay (the replica handler's tracked services) over
// two replicas of the migration record; a leader election of either is its
// relayed leader observation naming it.
function createPartitionServices() {
  const services = new TrackedServiceRegistry();
  for (const replicaId of ['r1', 'r2']) {
    services.set(replicaId, Object.assign(new EventEmitter(),
      {partitionId: INITIAL_PARTITION_IDS.schema_migrations, replicaId}));
  }
  return services;
}

function consensusEventsOf(services) {
  return {subscribe: (listener, kinds) =>
    services.subscribeConsensusObservations(listener, kinds)};
}

function elected(service) {
  service.emit(PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED, {partitionId: service.partitionId,
    replicaId: service.replicaId, leaderReplicaId: service.replicaId});
}

function createSqlQueryEngine(recoverCalls) {
  return {
    nodeId: 'node-a',
    messageRouter: null,
    migrationCoordinator: {
      async recoverMigrations() {
        recoverCalls.push(Date.now());
        return {success: true, recovered: 0};
      },
    },
  };
}

test('wireMigrationRecoveryOnLeaderElection coalesces bursty leader ' +
  'elections into one follow-up recovery', async (t) => {
  const recoverCalls = [];
  const partitionServices = createPartitionServices();
  // Deterministic clock and scheduler: the coalescing window is
  // timing-exact, so the test drives time explicitly instead of racing
  // real 5/25/35ms timers against host scheduling (this exact burst
  // assertion failed on a loaded CI runner when a >25ms event-loop stall
  // fired the cooldown before the not-yet check).
  let clockMs = 0;
  const scheduled = [];
  const detach = wireMigrationRecoveryOnLeaderElection({
    sqlQueryEngine: createSqlQueryEngine(recoverCalls),
    replicaConsensusEvents: consensusEventsOf(partitionServices),
    leaderElectionCooldownMs: 25,
    now: () => clockMs,
    scheduleTimeout: (callback, delayMs) => {
      const entry = {callback, dueAtMs: clockMs + delayMs, cleared: false};
      scheduled.push(entry);
      return entry;
    },
    cancelTimeout: (entry) => {
      if (entry) {
        entry.cleared = true;
      }
    },
    logger: {
      info() {},
      debug() {},
      error() {},
    },
  });
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));
  const fireDueTimers = async () => {
    for (const entry of scheduled.splice(0)) {
      if (!entry.cleared && entry.dueAtMs <= clockMs) {
        entry.callback();
      }
    }
    await flushMicrotasks();
  };

  await flushMicrotasks();
  t.equal(
    recoverCalls.length,
    1,
    'node restart should trigger the initial recovery once',
  );

  for (const partitionService of partitionServices.values()) {
    elected(partitionService);
    elected(partitionService);
  }

  await flushMicrotasks();
  t.equal(
    recoverCalls.length,
    1,
    'bursty leader-election events should not start immediate duplicate recoveries',
  );
  t.equal(
    scheduled.filter((entry) => !entry.cleared).length,
    1,
    'the burst should coalesce into exactly one scheduled follow-up recovery',
  );

  clockMs += 25;
  await fireDueTimers();
  t.equal(
    recoverCalls.length,
    2,
    'one coalesced recovery should run after the cooldown window',
  );

  detach();
});

test('wireMigrationRecoveryOnLeaderElection defers leader-election ' +
  'recovery while the node is backpressured', async (t) => {
  const recoverCalls = [];
  const partitionServices = createPartitionServices();
  const detach = wireMigrationRecoveryOnLeaderElection({
    sqlQueryEngine: createSqlQueryEngine(recoverCalls),
    replicaConsensusEvents: consensusEventsOf(partitionServices),
    leaderElectionCooldownMs: 0,
    pressureGovernor: {
      evaluate() {
        return {
          action: 'defer',
          retryAfterMs: 30,
          summary: {backpressured: true},
        };
      },
    },
    logger: {
      info() {},
      debug() {},
      error() {},
    },
  });

  await wait(5);
  t.equal(
    recoverCalls.length,
    1,
    'node restart should still trigger the initial recovery',
  );

  elected(partitionServices.get('r1'));
  elected(partitionServices.get('r2'));

  await wait(5);
  t.equal(
    recoverCalls.length,
    1,
    'pressure-deferred leader-election recovery should not run immediately',
  );

  await wait(40);
  t.equal(
    recoverCalls.length,
    2,
    'pressure-deferred leader-election recovery should resume after retryAfterMs',
  );

  detach();
});

test('the node relay hands a leading replica\'s applied progress only to a ' +
  'listener naming it; the trigger wakes only for the migration record', async (t) => {
  const services = createPartitionServices();
  const user = Object.assign(new EventEmitter(), {partitionId: 'users-p1', replicaId: 'u1'});
  services.set('u1', user);
  // The node's existing subscribers (release recovery, readiness wake,
  // create work, REPLACE owner) subscribe without naming kinds.
  const unnamed = [];
  const stopUnnamed = services.subscribeConsensusObservations((event) => unnamed.push(event));
  const recoverCalls = [];
  const detach = wireMigrationRecoveryOnLeaderElection({
    sqlQueryEngine: createSqlQueryEngine(recoverCalls),
    replicaConsensusEvents: consensusEventsOf(services),
    leaderElectionCooldownMs: 0,
    pressureGovernor: {evaluate: () => ({action: 'allow'})},
    logger: {info() {}, debug() {}, error() {}},
  });
  await wait(5);
  const progress = (service) => service.emit(PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED,
    {partitionId: service.partitionId, replicaId: service.replicaId, appliedProgress: true});
  progress(user);
  elected(user);
  await wait(5);
  t.equal(recoverCalls.length, 1, 'a user partition\'s progress or election wakes no pass');
  progress(services.get('r1'));
  await wait(5);
  t.equal(recoverCalls.length, 2, 'the record leader\'s applied progress wakes one pass');
  t.equal(unnamed.filter((event) => event.appliedProgress === true).length, 0,
    'a listener naming no kind never receives applied progress');
  t.equal(unnamed.length, 1, 'it still receives the leader observation');
  stopUnnamed();
  detach();
});

// A partition's relay over a port that records its subscriptions, leading.
function relayedPartition(partitionId, isLeader = true) {
  const listeners = new Map();
  const service = Object.assign(new EventEmitter(), {partitionId, replicaId: `${partitionId}-r1`,
    isLeader, raft: {subscribe(eventName, listener) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(listener);
      return () => listeners.get(eventName).delete(listener);
    }}});
  const observed = [];
  service.on(PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED, (event) => observed.push(event));
  relayPartitionConsensusObservations(service);
  const progressListeners = () => listeners.get(RAFT_EVENT.APPLIED_PROGRESS)?.size ?? 0;
  const apply = (times) => {
    for (let n = 0; n < times; n += 1) {
      for (const listener of listeners.get(RAFT_EVENT.APPLIED_PROGRESS) ?? []) listener();
    }
  };
  return {progressListeners, apply,
    progressObserved: () => observed.filter((event) => event.appliedProgress === true).length};
}

test('only the migration record relays its applied progress: a user partition and ' +
  'the ledger partition subscribe no port APPLIED_PROGRESS listener and emit none', async (t) => {
  const user = relayedPartition('users-p1');
  const ledger = relayedPartition(INITIAL_PARTITION_IDS.replica_operations);
  const record = relayedPartition(INITIAL_PARTITION_IDS.schema_migrations);
  const recordFollower = relayedPartition(INITIAL_PARTITION_IDS.schema_migrations, false);
  for (const partition of [user, ledger, record, recordFollower]) partition.apply(5);
  t.same([user.progressListeners(), ledger.progressListeners(), record.progressListeners()],
    [0, 0, 1], 'port APPLIED_PROGRESS listeners the relay adds (the base adds none)');
  t.same([user.progressObserved(), ledger.progressObserved(), record.progressObserved()],
    [0, 0, 5], 'applied-progress observations over 5 applied positions while leading');
  t.equal(recordFollower.progressObserved(), 0, 'a following record replica emits none');
});

function createDeterministicScheduler() {
  let clockMs = 0;
  const scheduled = [];
  const flushMicrotasks = async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    now: () => clockMs,
    advanceBy: (ms) => {
      clockMs += ms;
    },
    activeTimers: () => scheduled.filter((entry) => !entry.cleared),
    scheduleTimeout: (callback, delayMs) => {
      const entry = {callback, delayMs, dueAtMs: clockMs + delayMs, cleared: false};
      scheduled.push(entry);
      return entry;
    },
    cancelTimeout: (entry) => {
      if (entry) entry.cleared = true;
    },
    flushMicrotasks,
    fireDueTimers: async () => {
      const due = scheduled.filter((entry) => !entry.cleared && entry.dueAtMs <= clockMs);
      for (const entry of due) {
        entry.cleared = true;
        entry.callback();
      }
      await flushMicrotasks();
    },
  };
}

function createFakeCache() {
  const listeners = new Set();
  return {
    onCacheChange: (listener) => listeners.add(listener),
    offCacheChange: (listener) => listeners.delete(listener),
    emit: (tableName) => listeners.forEach((listener) => listener(tableName, 'update', {})),
  };
}

test('partitions-row cache change wakes recovery only while the local record replica leads',
  async (t) => {
    const services = createPartitionServices();
    const recordReplica = {
      partitionId: INITIAL_PARTITION_IDS.schema_migrations,
      replicaId: 'r1',
      isLeader: false,
    };
    const cache = createFakeCache();
    const recoverReasons = [];
    let nextReason = null;
    const scheduler = createDeterministicScheduler();
    const sqlQueryEngine = {
      nodeId: 'node-a',
      messageRouter: null,
      partitionServicesProvider: () => new Map([['r1', recordReplica]]),
      migrationCoordinator: {
        systemTableCache: cache,
        async recoverMigrations() {
          recoverReasons.push(nextReason);
          return {success: true, recovered: 0, remainingNonTerminal: 0, progressed: false};
        },
      },
    };
    sqlQueryEngine.migrationCoordinator.sqlCore = sqlQueryEngine;
    const detach = wireMigrationRecoveryOnLeaderElection({
      sqlQueryEngine,
      replicaConsensusEvents: consensusEventsOf(services),
      leaderElectionCooldownMs: 0,
      pressureGovernor: {evaluate: () => ({action: 'allow'})},
      now: scheduler.now,
      scheduleTimeout: scheduler.scheduleTimeout,
      cancelTimeout: scheduler.cancelTimeout,
      logger: {
        debug(_msg, ctx) {
          if (ctx?.reason) nextReason = ctx.reason;
        },
        info() {},
        error() {},
      },
    });

    await scheduler.flushMicrotasks();
    t.same(recoverReasons, [MIGRATION_RECOVERY_REASON.NODE_RESTART], 'initial restart pass only');

    cache.emit(TABLES.PARTITIONS);
    await scheduler.flushMicrotasks();
    t.equal(scheduler.activeTimers().length, 0,
      'follower does not schedule a pass on partitions-row change');
    t.equal(recoverReasons.length, 1, 'no pass runs while not leading the record');

    recordReplica.isLeader = true;
    cache.emit(TABLES.PARTITIONS);
    await scheduler.fireDueTimers();
    t.same(recoverReasons, [
      MIGRATION_RECOVERY_REASON.NODE_RESTART,
      MIGRATION_RECOVERY_REASON.PARTITION_ROW_CHANGED,
    ], 'leading record replica wakes on partitions-row change');

    detach();
  });

test('stalled non-terminal migration uses bounded exponential backoff, preempts on event wakes, ' +
  'and returns to idle quiescence once terminal or not leading', async (t) => {
  const services = createPartitionServices();
  const recordReplica = {
    partitionId: INITIAL_PARTITION_IDS.schema_migrations,
    replicaId: 'r1',
    isLeader: true,
  };
  const cache = createFakeCache();
  const scheduler = createDeterministicScheduler();
  let nextOutcome = {success: true, recovered: 1, remainingNonTerminal: 1, progressed: false};
  const passReasons = [];
  let currentReason = null;
  const sqlQueryEngine = {
    nodeId: 'node-a',
    messageRouter: null,
    partitionServicesProvider: () => new Map([['r1', recordReplica]]),
    migrationCoordinator: {
      systemTableCache: cache,
      async recoverMigrations() {
        passReasons.push(currentReason);
        if (nextOutcome instanceof Error) {
          throw nextOutcome;
        }
        return nextOutcome;
      },
    },
  };
  sqlQueryEngine.migrationCoordinator.sqlCore = sqlQueryEngine;
  const detach = wireMigrationRecoveryOnLeaderElection({
    sqlQueryEngine,
    replicaConsensusEvents: consensusEventsOf(services),
    leaderElectionCooldownMs: 1000,
    stalledRetryBaseMs: 2000,
    stalledRetryMaxMs: 10000,
    pressureGovernor: {evaluate: () => ({action: 'allow'})},
    now: scheduler.now,
    scheduleTimeout: scheduler.scheduleTimeout,
    cancelTimeout: scheduler.cancelTimeout,
    logger: {
      debug(_msg, ctx) {
        if (ctx?.reason) currentReason = ctx.reason;
      },
      info() {},
      error() {},
    },
  });

  await scheduler.flushMicrotasks();
  const observedDelays = [];
  for (let step = 0; step < 5; step += 1) {
    const active = scheduler.activeTimers();
    t.equal(active.length, 1, `step ${step}: exactly one stalled retry timer`);
    observedDelays.push(active[0].delayMs);
    scheduler.advanceBy(active[0].delayMs);
    await scheduler.fireDueTimers();
  }
  t.same(observedDelays, [2000, 4000, 8000, 10000, 10000],
    'stalled retries back off exponentially and cap at stalledRetryMaxMs');

  // A transient pass failure also schedules bounded retry while leading.
  nextOutcome = new Error('transient recording failure');
  scheduler.advanceBy(10000);
  await scheduler.fireDueTimers();
  t.equal(scheduler.activeTimers().length, 1, 'failed pass arms bounded retry while leading');

  // An event wake preempts the 10 s backoff and resets backoff delay.
  nextOutcome = {success: true, recovered: 1, remainingNonTerminal: 1, progressed: false};
  scheduler.advanceBy(1000);
  cache.emit(TABLES.PARTITIONS);
  t.equal(scheduler.activeTimers()[0].delayMs, 0,
    'partitions-row event preempts the longer stalled backoff timer');
  await scheduler.fireDueTimers();
  t.equal(passReasons.at(-1), MIGRATION_RECOVERY_REASON.PARTITION_ROW_CHANGED,
    'event wake ran the pass');
  t.equal(scheduler.activeTimers()[0].delayMs, 2000,
    'event wake reset the backoff back to base');

  // Once terminal (remainingNonTerminal === 0), idle quiescence: 0 timers armed.
  nextOutcome = {success: true, recovered: 1, remainingNonTerminal: 0, progressed: true};
  scheduler.advanceBy(2000);
  await scheduler.fireDueTimers();
  t.equal(scheduler.activeTimers().length, 0,
    'zero timers armed once no non-terminal migrations remain (idle quiescence)');

  // Losing leadership does not re-arm stalled retries.
  recordReplica.isLeader = false;
  nextOutcome = {success: true, recovered: 1, remainingNonTerminal: 1, progressed: false};
  services.get('r1').emit(PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED, {
    partitionId: INITIAL_PARTITION_IDS.schema_migrations,
    replicaId: 'r1',
    appliedProgress: true,
  });
  scheduler.advanceBy(1000);
  await scheduler.fireDueTimers();
  t.equal(scheduler.activeTimers().length, 0,
    'non-leader node never arms stalled retry timers');

  // Re-arming a STALLED_RETRY timer then calling detach() cancels it and blocks
  // any further scheduled passes (kills m_drop_detach_timer_cleanup).
  recordReplica.isLeader = true;
  nextOutcome = {success: true, recovered: 1, remainingNonTerminal: 1, progressed: false};
  cache.emit(TABLES.PARTITIONS);
  await scheduler.fireDueTimers();
  t.equal(scheduler.activeTimers().length, 1,
    'stalled retry timer armed before detach');
  const passesBeforeDetach = passReasons.length;
  detach();
  t.equal(scheduler.activeTimers().length, 0,
    'detach cancels any armed stalled retry timer immediately');
  scheduler.advanceBy(30000);
  await scheduler.fireDueTimers();
  t.equal(passReasons.length, passesBeforeDetach,
    'no recovery pass runs after detach');
});

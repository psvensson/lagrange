// Actual raft-rs ports: an acknowledged inbound envelope owns one foreground
// clock wake, with exact original-clock cancellation on close. Never use a
// polling reader, synthetic queue or direct core-step as a liveness substitute.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {RealTimeSource, VirtualTimeSource} from '../../../src/time/time-source.js';
import {RAFT_OPERATION_OUTCOME} from
  '../../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from
  '../../../src/raft/raft-rs-ingress-constants.js';
import {PERSISTENCE_ADMISSION_WAIT, RUNTIME_PHASE, RUNTIME_REASON} from
  '../../../src/raft/raft-rs-runtime-owner-constants.js';
import {setActualCoreEntryObserver, setCoreFaultInjector,
  setNativeInboundStageObserver} from
  '../../../src/raft/raft-rs-runtime-owner.js';
import {PartitionNodeCluster} from './partition-node-cluster.js';
import {coreTrappingAppend} from './core-trap-envelope.js';
import {turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {createGroupInboundDrainBudget} from
  '../../../src/raft/raft-rs-inbound-timer-custody.js';

function observedClock(clock = new VirtualTimeSource({startMs: 1000})) {
  const originalSet = clock.setTimeout.bind(clock);
  const originalClear = clock.clearTimeout.bind(clock);
  const issued = [];
  const cleared = [];
  clock.setTimeout = (callback, ms, ...args) => {
    const handle = originalSet(callback, ms, ...args);
    issued.push({handle, ms});
    return handle;
  };
  clock.clearTimeout = (handle) => {
    cleared.push(handle);
    return originalClear(handle);
  };
  return {clock, issued, cleared};
}

function observeHostTimeouts(context) {
  const originalSet = RealTimeSource.prototype.setTimeout;
  const originalClear = RealTimeSource.prototype.clearTimeout;
  const issued = [];
  const cleared = [];
  context.mock.method(RealTimeSource.prototype, 'now', () => 1_000);
  context.mock.method(RealTimeSource.prototype, 'setTimeout', function(callback, ms, ...args) {
    const record = {handle: null, ms, fired: false};
    record.handle = originalSet.call(this, (...values) => {
      record.fired = true;
      callback(...values);
    }, ms, ...args);
    issued.push(record);
    return record.handle;
  });
  context.mock.method(RealTimeSource.prototype, 'clearTimeout', function(handle) {
    cleared.push(handle);
    return originalClear.call(this, handle);
  });
  return {issued, cleared};
}

function freshNativeInboundGroup({partitionId, timeSource}) {
  const replicaIds = ['host-clock-r1', 'host-clock-r2', 'host-clock-r3'];
  const options = {partitionId, replicaIds};
  if (timeSource) options.substrateFor = () => ({timeSource});
  const cluster = new PartitionNodeCluster(options);
  const recipient = cluster.replica(replicaIds[1]);
  const status = recipient.node.readStatus();
  const sender = cluster.node(replicaIds[0]).readStatus();
  assert.equal(status.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assert.equal(sender.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  const term = String(Math.max(1, sender.term, status.term));
  const envelope = coreTrappingAppend({dbFile: recipient.dbFile,
    groupId: partitionId, status, from: sender.peerId, term});
  const heartbeatResponse = {
    groupId: partitionId,
    to: status.peerId,
    message: {
      from: sender.peerId,
      to: status.peerId,
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      term,
      commit: String(status.commitIndex),
    },
  };
  setCoreFaultInjector(null);
  return {cluster, recipient, envelope, heartbeatResponse};
}

async function withNativeInboundGroups(configurations, body) {
  const groups = [];
  try {
    for (const configuration of configurations) {
      groups.push(freshNativeInboundGroup(configuration));
    }
    await body(groups);
  } finally {
    setCoreFaultInjector(null);
    setActualCoreEntryObserver(null);
    for (const {cluster} of groups) cluster.dispose();
  }
}

function admitNativeEnvelopes(groups, countPerGroup = 1, envelopeOf = null) {
  for (const group of groups) {
    const envelope = envelopeOf ? envelopeOf(group) : group.envelope;
    for (let index = 0; index < countPerGroup; index += 1) {
      const accepted = turnChainValue(group.recipient.node.step(envelope));
      assert.notEqual(typeof accepted?.then, 'function');
      assert.equal(accepted.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(accepted.reason, 'inbound-enqueued');
    }
  }
}

function simulatedRealClock(readNow) {
  const clock = new RealTimeSource();
  clock.now = readNow;
  return clock;
}

function observeGroupCoreOperations(partitionId) {
  const operations = [];
  let steps = 0;
  let ticks = 0;
  setActualCoreEntryObserver((event) => {
    if (event.groupId !== partitionId) return;
    operations.push(event.operation);
    if (event.operation === 'step') steps += 1;
    else if (event.operation === 'tick' || event.operation === 'tick_and_poll_ready') ticks += 1;
  });
  return {
    operations,
    stepCount: () => steps,
    tickCount: () => ticks,
  };
}

function captureImmediateSlices(sliceCount, sample) {
  const slices = [];
  return new Promise((resolve) => {
    const schedule = () => {
      setImmediate(() => {
        slices.push(sample());
        if (slices.length >= sliceCount) {
          resolve(slices);
          return;
        }
        schedule();
      });
    };
    schedule();
  });
}

async function runDirectBoundedTickBurst(options) {
  const {partitionId, count, sliceCount, envelopeOf, readNow, onStep, afterFirstSlice} = options;
  let result;
  let slices;
  let obs;
  await withNativeInboundGroups([
    {partitionId, timeSource: simulatedRealClock(readNow)},
  ], async (groups) => {
    obs = observeGroupCoreOperations(partitionId);
    admitNativeEnvelopes([groups[0]], count, envelopeOf);
    if (onStep) {
      setCoreFaultInjector((groupId, operation) => {
        if (groupId === partitionId && operation === 'step') onStep();
      });
    }
    const slicesPromise = captureImmediateSlices(sliceCount, () => ({
      steps: obs.stepCount(),
      ticks: obs.tickCount(),
    }));
    const turn = groups[0].recipient.node.tick();
    afterFirstSlice({turn, obs, group: groups[0]});
    [slices, result] = await Promise.all([slicesPromise, turnChainValue(turn)]);
    setCoreFaultInjector(null);
  });
  return {slices, result, obs};
}

function assertTickRanAfterAllSteps(obs, expectedSteps, label) {
  assert.equal(obs.stepCount(), expectedSteps, `${label}: all ${expectedSteps} steps drained`);
  assert.equal(obs.tickCount(), 1, `${label}: direct tick ran once`);
  const tickIdx = obs.operations.findIndex((op) => op === 'tick' || op === 'tick_and_poll_ready');
  const lastStepIdx = obs.operations.lastIndexOf('step');
  assert.ok(lastStepIdx >= 0 && tickIdx > lastStepIdx,
    `${label}: F1/CA1 order holds (tick strictly after all pre-command steps)`);
}

function observeNativeSteps(expectedCount) {
  const steps = [];
  let finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  setActualCoreEntryObserver((event) => {
    if (event.operation !== 'step') return;
    steps.push(event.groupId);
    if (steps.length === expectedCount) finish();
  });
  return {steps, finished};
}

test('default production ports share a host wake and closing one group preserves sibling delivery',
  {timeout: 10000}, async (context) => withNativeInboundGroups([
    {partitionId: 'default-host-closed'},
    {partitionId: 'default-host-live-a'},
    {partitionId: 'default-host-live-b'},
  ], async (groups) => {
    const host = observeHostTimeouts(context);
    const observed = observeNativeSteps(2);
    admitNativeEnvelopes(groups);
    const drains = host.issued.filter((record) => record.ms === 0);
    assert.equal(drains.length, 1,
      'default production ports coalesce distinct groups on one real host timer');
    assert.equal(drains[0].handle.hasRef(), true,
      'accepted work keeps the actual platform timer referenced');
    assert.deepEqual(observed.steps, [], 'admission does not step the core inline');
    assert.equal(groups[0].recipient.node.close().outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(host.cleared.length, 0,
      'closing one group cannot cancel the siblings\' retained wake');
    await observed.finished;
    assert.deepEqual(observed.steps, ['default-host-live-a', 'default-host-live-b'],
      'the actual host callback steps each live group once and never the closed group');
    assert.equal(drains[0].fired, true);
  }));

test('shared host clock bounds aggregate steps per callback turn, interleaves foreground timers, ' +
  'and rotates groups in FIFO order',
{timeout: 15000}, async (context) => withNativeInboundGroups([
  {partitionId: 'bounded-slice-g1'},
  {partitionId: 'bounded-slice-g2'},
  {partitionId: 'bounded-slice-g3'},
  {partitionId: 'bounded-slice-g4'},
], async (groups) => {
  const host = observeHostTimeouts(context);
  const observed = observeNativeSteps(144);
  admitNativeEnvelopes(groups.slice(0, 2), 40);
  admitNativeEnvelopes(groups.slice(2), 32);
  const initialDrains = host.issued.filter((record) => record.ms === 0);
  assert.equal(initialDrains.length, 1,
    'all four multi-envelope group bursts coalesce onto one initial host timer');
  let foregroundStepsObserved = -1;
  let foregroundDistinctGroups = [];
  const foregroundRan = new Promise((resolve) => {
    setTimeout(() => {
      foregroundStepsObserved = observed.steps.length;
      foregroundDistinctGroups = [...new Set(observed.steps)];
      resolve();
    }, 0);
  });
  await foregroundRan;
  assert.equal(foregroundStepsObserved, 64,
    'first shared host callback stops at 64 aggregate steps so foreground timer interleaves');
  assert.deepEqual(foregroundDistinctGroups, ['bounded-slice-g1', 'bounded-slice-g2'],
    'first slice services only the first two FIFO groups before yielding to foreground work');
  await observed.finished;
  const drains = host.issued.filter((record) => record.ms === 0);
  assert.equal(drains.length, 3,
    '144 steps across 4 groups complete in 3 bounded shared-timer slices (64 + 64 + 16)');
  const sliceGroups = [
    [...new Set(observed.steps.slice(0, 64))],
    [...new Set(observed.steps.slice(64, 128))],
    [...new Set(observed.steps.slice(128, 144))],
  ];
  assert.deepEqual(sliceGroups, [
    ['bounded-slice-g1', 'bounded-slice-g2'],
    ['bounded-slice-g3', 'bounded-slice-g4'],
    ['bounded-slice-g1', 'bounded-slice-g2'],
  ], 'remaining queued groups (g3, g4) drain before re-armed groups (g1, g2) in fair FIFO order');
}));

test('closing a remaining group before a continuation slice skips it cleanly and ' +
  'closing all remaining groups cancels the continuation timer',
{timeout: 15000}, async (context) => withNativeInboundGroups([
  {partitionId: 'cont-close-g1'},
  {partitionId: 'cont-close-g2'},
  {partitionId: 'cont-close-g3'},
  {partitionId: 'cont-close-g4'},
], async (groups) => {
  const host = observeHostTimeouts(context);
  const observed = observeNativeSteps(65);
  admitNativeEnvelopes(groups.slice(0, 2), 32);
  admitNativeEnvelopes(groups.slice(2), 1);
  await new Promise((resolve) => {
    setTimeout(() => {
      assert.equal(observed.steps.length, 64,
        'first slice drains g1 and g2 (64 steps) and yields before g3 and g4');
      assert.equal(groups[2].recipient.node.close().outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(host.cleared.length, 0,
        'closing one remaining group leaves the continuation timer armed for g4');
      resolve();
    }, 0);
  });
  await observed.finished;
  assert.equal(observed.steps.includes('cont-close-g3'), false,
    'closed group g3 is never stepped when the continuation slice fires');
  assert.equal(observed.steps.at(-1), 'cont-close-g4',
    'surviving group g4 is stepped by the continuation slice');

  // Now queue another 2-slice workload across g1, g2, and g4, and close g4
  // (the sole remaining group for slice 2) before the continuation timer fires.
  const drainsBefore = host.issued.filter((record) => record.ms === 0).length;
  const secondRound = observeNativeSteps(64);
  admitNativeEnvelopes(groups.slice(0, 2), 32);
  admitNativeEnvelopes([groups[3]], 1);
  await new Promise((resolve) => {
    setTimeout(() => {
      const roundDrains = host.issued.filter((record) => record.ms === 0).slice(drainsBefore);
      assert.equal(roundDrains.length, 2,
        'slice 1 armed one continuation timer for g4');
      assert.equal(roundDrains[1].fired, false);
      assert.equal(groups[3].recipient.node.close().outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.deepEqual(host.cleared, [roundDrains[1].handle],
        'closing the final remaining group cancels the exact continuation timer handle');
      resolve();
    }, 0);
  });
  await secondRound.finished;
  await new Promise((resolve) => setImmediate(resolve));
  const roundDrains = host.issued.filter((record) => record.ms === 0).slice(drainsBefore);
  assert.equal(roundDrains[1].fired, false, 'cancelled continuation timer never fires');
  assert.equal(secondRound.steps.includes('cont-close-g4'), false,
    'closed final remaining group never enters the native core');
}));

test('final default-port close cancels the exact shared host timer before any native step',
  {timeout: 10000}, async (context) => withNativeInboundGroups([
    {partitionId: 'default-cancel-a'},
    {partitionId: 'default-cancel-b'},
  ], async (groups) => {
    const host = observeHostTimeouts(context);
    const observed = observeNativeSteps(2);
    admitNativeEnvelopes(groups);
    const drains = host.issued.filter((record) => record.ms === 0);
    assert.equal(drains.length, 1, 'one host timer owns both admitted group wakes');
    for (const {recipient} of groups) {
      assert.equal(recipient.node.close().outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }
    assert.deepEqual(host.cleared, [drains[0].handle],
      'the final member cancels the original platform handle exactly once');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drains[0].fired, false);
    assert.deepEqual(observed.steps, [], 'no retired opening enters the native core');
    assert.equal(host.issued.length, 1, 'closed groups acquire no successor wake');
  }));

test('explicit node clocks remain isolated from each other and the default host clock',
  {timeout: 10000}, async (context) => {
    const first = observedClock();
    const second = observedClock();
    await withNativeInboundGroups([
      {partitionId: 'explicit-host-a', timeSource: first.clock},
      {partitionId: 'explicit-host-b', timeSource: second.clock},
      {partitionId: 'default-host-isolated'},
    ], async (groups) => {
      const host = observeHostTimeouts(context);
      const observed = observeNativeSteps(3);
      admitNativeEnvelopes(groups);
      assert.equal(first.clock.pendingTimerCount(), 1);
      assert.equal(second.clock.pendingTimerCount(), 1);
      assert.equal(host.issued.filter((record) => record.ms === 0).length, 1);
      first.clock.advance(0);
      assert.deepEqual(observed.steps, ['explicit-host-a']);
      assert.equal(first.clock.pendingTimerCount(), 0);
      assert.equal(second.clock.pendingTimerCount(), 1);
      second.clock.advance(0);
      assert.deepEqual(observed.steps, ['explicit-host-a', 'explicit-host-b']);
      assert.equal(second.clock.pendingTimerCount(), 0);
      await observed.finished;
      assert.deepEqual(observed.steps,
        ['explicit-host-a', 'explicit-host-b', 'default-host-isolated']);
    });
  });

async function withAcceptedFollower(partitionId, body, createClock = observedClock) {
  const replicaIds = ['timer-r1', 'timer-r2', 'timer-r3'];
  const clocks = new Map(replicaIds.map((id) => [id, createClock()]));
  const cluster = new PartitionNodeCluster({
    partitionId, replicaIds,
    substrateFor: (replicaId) => ({timeSource: clocks.get(replicaId).clock}),
  });
  let failure = null;
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null), true,
      'the actual native group elects before timer ownership is tested');
    const leader = cluster.leaderReplicaId();
    const recipientId = replicaIds.find((id) => id !== leader);
    const recipient = cluster.replica(recipientId);
    const owned = clocks.get(recipientId);
    if (typeof owned.clock.advance === 'function') owned.clock.advance(0);
    else await new Promise((resolve) => setImmediate(resolve));
    const status = recipient.node.readStatus();
    assert.equal(status.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    const envelope = coreTrappingAppend({
      dbFile: recipient.dbFile,
      groupId: partitionId,
      status,
      from: cluster.raftPeerIdOf(leader),
      term: String(status.term),
    });
    // Reuse the existing real-envelope producer without injecting a core trap.
    setCoreFaultInjector(null);
    await body({cluster, recipient, owned, envelope});
  } catch (error) {
    failure = error;
  } finally {
    setCoreFaultInjector(null);
    try {
      cluster.dispose();
    } catch (error) {
      failure = failure === null ? error :
        new AggregateError([failure, error], 'real native timer fixture cleanup failed');
    }
  }
  if (failure !== null) throw failure;
}

// Start three real peers without delivering an earlier carrier into the
// recipient: an existing zero-delay timer would coalesce a newly admitted
// carrier and make its own acquisition impossible to measure.
async function withFreshUnsteppedRecipient(partitionId, body) {
  const replicaIds = ['timer-r1', 'timer-r2', 'timer-r3'];
  const clocks = new Map(replicaIds.map((id) =>
    [id, observedClock(new RealTimeSource())]));
  const cluster = new PartitionNodeCluster({partitionId, replicaIds,
    substrateFor: (id) => ({timeSource: clocks.get(id).clock})});
  let failure = null;
  try {
    const sender = cluster.node(replicaIds[0]);
    const recipient = cluster.replica(replicaIds[1]);
    const owned = clocks.get(replicaIds[1]);
    assert.equal(owned.issued.length, 0,
      'a never-delivered recipient has no preexisting inbound wake');
    // This tests admitted inbound custody, not election. The real registered
    // sending peer need not have formed a quorum before the first delivery.
    const senderStatus = sender.readStatus();
    const status = recipient.node.readStatus();
    assert.equal(status.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(senderStatus.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    const inboundTerm = String(Math.max(1, senderStatus.term, status.term));
    assert.equal(owned.issued.length, 0,
      'sender campaign queued transport, but delivered no recipient carrier');
    const envelope = coreTrappingAppend({
      dbFile: recipient.dbFile, groupId: partitionId,
      status, from: senderStatus.peerId, term: inboundTerm,
    });
    setCoreFaultInjector(null);
    await body({cluster, recipient, owned, envelope});
  } catch (error) {
    failure = error;
  } finally {
    setCoreFaultInjector(null);
    try {
      cluster.dispose();
    } catch (error) {
      failure = failure === null ? error : new AggregateError([failure, error],
        'fresh unstepped native recipient cleanup failed');
    }
  }
  if (failure !== null) throw failure;
}

test('an accepted native envelope references its original Node timer until its real turn',
  async () => withFreshUnsteppedRecipient('native-inbound-foreground-liveness', async ({
    recipient, owned, envelope,
  }) => {
    const issuedBefore = owned.issued.length;
    // Capture the scheduling obligation at the synchronous admission boundary;
    // awaiting a settled step can allow its 0ms callback to retire the timer.
    const accepted = turnChainValue(recipient.node.step(envelope));
    assert.notEqual(typeof accepted?.then, 'function',
      'native ingress returns its typed enqueue outcome before the drain');
    assert.equal(accepted.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(accepted.reason, 'inbound-enqueued',
      'the real native peer ingress admits the exact envelope');
    const current = owned.issued.slice(issuedBefore)
      .filter((record) => record.ms === 0);
    assert.equal(current.length, 1,
      'the original scheduler owns one newly accepted native drain');
    const handle = current[0].handle;
    assert.equal(typeof handle?.hasRef, 'function',
      'the native test observes an actual platform timeout');
    assert.equal(handle.hasRef(), true,
      'admitted Raft work keeps the Node event loop alive until its own turn');
    const closed = recipient.node.close();
    assert.equal(closed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(owned.cleared.filter((value) => value === handle).length, 1,
      'the original timer is retired by exact close instead of a stray callback');
  }));

test('two admitted native envelopes share one timer, then close cancels its exact handle',
  async () => withAcceptedFollower('native-inbound-timer-close', async ({
    cluster, recipient, owned, envelope,
  }) => {
    const baseline = owned.clock.pendingTimerCount();
    assert.equal(baseline, 0, 'old setup delivery has no pending timer');
    const first = await turnChainValue(recipient.node.step(envelope));
    const second = await turnChainValue(recipient.node.step(envelope));
    assert.equal(first.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(second.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(first.reason, 'inbound-enqueued');
    assert.equal(second.reason, 'inbound-enqueued');
    assert.equal(owned.clock.pendingTimerCount(), baseline + 1,
      'both accepted messages coalesce under the original native scheduler');
    const handle = owned.issued.at(-1)?.handle;
    assert.notEqual(handle, undefined);
    const beforeClose = cluster.coreEntryCount();
    const closed = recipient.node.close();
    assert.equal(closed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.ok(cluster.coreEntryCount() >= beforeClose,
      'the native close does not resurrect an earlier core generation');
    assert.equal(owned.clock.pendingTimerCount(), baseline,
      'the exact accepted-work timer is no longer owned');
    assert.equal(owned.cleared.filter((entry) => entry === handle).length, 1,
      'close clears the exact original timer once');
    const closedEntries = cluster.coreEntryCount();
    owned.clock.advance(0);
    assert.equal(cluster.coreEntryCount(), closedEntries,
      'an obsolete native wake cannot enter the core after close');
    assert.equal(recipient.node.close().reason, 'already-closed');
  }));

test('an accepted inbound retry stays bounded and close retires its original clock',
  async () => withAcceptedFollower('native-inbound-timer-retry', async ({
    recipient, owned, envelope,
  }) => {
    const db = recipient.db;
    const baseline = owned.clock.pendingTimerCount();
    assert.equal(baseline, 0);
    const accepted = await turnChainValue(recipient.node.step(envelope));
    assert.equal(accepted.reason, 'inbound-enqueued');
    const initialHandle = owned.issued.at(-1)?.handle;
    db.exec('BEGIN');
    try {
      owned.clock.advance(0);
      assert.equal(owned.clock.pendingTimerCount(), baseline + 1,
        'a held session retains exactly one native admission-retry timer');
      assert.equal(owned.issued.at(-1)?.ms,
        PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS,
        'the existing retry interval is not changed');
      assert.notEqual(owned.issued.at(-1)?.handle, initialHandle,
        'the first callback retires before a bounded retry is owned');
    } finally {
      db.exec('ROLLBACK');
    }
    const retryHandle = owned.issued.at(-1)?.handle;
    const closed = recipient.node.close();
    assert.equal(closed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(owned.clock.pendingTimerCount(), baseline);
    assert.equal(owned.cleared.filter((handle) => handle === retryHandle).length, 1,
      'the outstanding retry is cancelled through its original scheduler');
    owned.clock.advance(PERSISTENCE_ADMISSION_WAIT.BOUND_MS * 2);
    assert.equal(owned.clock.pendingTimerCount(), baseline,
      'nothing rearms a retry after native group close');
  }));


test('a replacement-time native drain preserves the admitted follower debt',
  () => {
    const partitionId = 'native-inbound-replacement-p1';
    const triggerId = 'native-inbound-replacement-trigger';
    const replicaIds = ['debt-r1', 'debt-r2', 'debt-r3'];
    const clocks = new Map(replicaIds.map((id) => [id, observedClock()]));
    const first = new PartitionNodeCluster({
      partitionId, replicaIds,
      substrateFor: (id) => ({timeSource: clocks.get(id).clock}),
    });
    const second = new PartitionNodeCluster({
      partitionId: triggerId, replicaIds: ['trigger-r1'],
    });
    const recipient = first.replica('debt-r2');
    const originalScheduler = clocks.get('debt-r2').clock;
    const stages = [];
    let coreSteps = 0;
    let injected = false;
    let advancedDuringReplacement = false;
    let failure = null;
    try {
      const status = recipient.node.readStatus();
      const sender = first.node('debt-r1').readStatus();
      assert.equal(status.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(sender.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(originalScheduler.pendingTimerCount(), 0);
      const envelope = coreTrappingAppend({dbFile: recipient.dbFile,
        groupId: partitionId, status, from: sender.peerId, term: '1'});
      setCoreFaultInjector(null);
      setNativeInboundStageObserver((event) => {
        if (event.groupId === partitionId &&
            event.replicaIdentity === 'debt-r2') {
          stages.push(event.stage);
        }
      });
      const accepted = turnChainValue(recipient.node.step(envelope));
      assert.equal(accepted.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(accepted.reason, 'inbound-enqueued');
      assert.equal(originalScheduler.pendingTimerCount(), 1,
        'one accepted inbound wake is owned before the replacement');
      setActualCoreEntryObserver((entry) => {
        if (entry.groupId === partitionId && entry.operation === 'step') {
          coreSteps += 1;
        }
        if (!advancedDuringReplacement && entry.groupId === partitionId &&
            entry.operation === 'create_node') {
          advancedDuringReplacement = true;
          // Exercise exactly the previously armed timer while the shared
          // runtime is rebuilding, not by manually ticking the recipient.
          originalScheduler.advance(0);
        }
      });
      setCoreFaultInjector((groupId, operation) => {
        if (!injected && groupId === triggerId &&
            (operation === 'tick' || operation === 'tick_and_poll_ready')) {
          injected = true;
          setCoreFaultInjector(null);
          throw new globalThis.WebAssembly.RuntimeError(
            'injected shared-core replacement');
        }
      });
      const trapped = turnChainValue(second.node('trigger-r1').tick());
      assert.equal(injected, true, 'the real second group traps its core');
      assert.notEqual(trapped.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      // Existing trigger-group recovery drives the shared replacement once;
      // no caller-side status read or tick touches the queued recipient.
      turnChainValue(second.node('trigger-r1').tick());
      assert.equal(advancedDuringReplacement, true,
        'the accepted timer fired inside the shared reconstruction barrier');
      assert.ok(stages.includes('callback') &&
        (stages.includes('turn-request') || stages.includes('runtime-held')),
      'the exact follower attempted or deferred its inbound wake at the barrier');
      assert.equal(coreSteps, 0,
        'a queued follower cannot enter an obsolete core mid-replacement');
      originalScheduler.advance(0);
      assert.ok(coreSteps > 0,
        'after shared recovery, exact accepted inbound debt must reenter native core ' +
        'without an unrelated reader or tick');
    } catch (error) {
      failure = error;
    } finally {
      setCoreFaultInjector(null);
      setActualCoreEntryObserver(null);
      setNativeInboundStageObserver(null);
      for (const cluster of [second, first]) {
        try {
          cluster.dispose();
        } catch (error) {
          failure = failure === null ? error :
            new AggregateError([failure, error],
              'shared replacement native timer cleanup failed');
        }
      }
    }
    if (failure !== null) throw failure;
  });

test('failed shared reconstruction retains the exact admitted wake until a later valid retry',
  () => {
    const partitionId = 'inbound-owned-runtime-retry-p1';
    const triggerId = 'inbound-owned-runtime-retry-trigger';
    const replicas = ['retry-a', 'retry-b', 'retry-c'];
    const clocks = new Map(replicas.map((id) => [id, observedClock()]));
    const triggerClock = new VirtualTimeSource({startMs: 1000});
    const group = new PartitionNodeCluster({
      partitionId, replicaIds: replicas,
      substrateFor: (id) => ({timeSource: clocks.get(id).clock}),
    });
    const triggerGroup = new PartitionNodeCluster({
      partitionId: triggerId, replicaIds: ['retry-trigger'],
      substrateFor: () => ({timeSource: triggerClock}),
    });
    const recipient = group.replica('retry-b');
    const scheduler = clocks.get('retry-b').clock;
    const stages = [];
    let trappedTick = false;
    let trappedReplacement = false;
    let callbackInReplacement = false;
    let stepped = 0;
    let failure = null;
    try {
      const status = recipient.node.readStatus();
      const sender = group.node('retry-a').readStatus();
      const envelope = coreTrappingAppend({dbFile: recipient.dbFile,
        groupId: partitionId, status,
        from: sender.peerId, term: '1'});
      setCoreFaultInjector(null);
      const admitted = turnChainValue(recipient.node.step(envelope));
      assert.equal(admitted.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(admitted.reason, 'inbound-enqueued');
      assert.equal(scheduler.pendingTimerCount(), 1);
      setNativeInboundStageObserver((event) => {
        if (event.groupId === partitionId &&
            event.replicaIdentity === 'retry-b') {
          stages.push(event.stage);
        }
      });
      setActualCoreEntryObserver((entry) => {
        if (entry.groupId === partitionId && entry.operation === 'step') {
          stepped += 1;
        }
        if (!callbackInReplacement && entry.groupId === partitionId &&
            entry.operation === 'create_node') {
          callbackInReplacement = true;
          scheduler.advance(0);
        }
      });
      setCoreFaultInjector((id, operation) => {
        if (id !== triggerId) return;
        if (!trappedTick && (operation === 'tick' || operation === 'tick_and_poll_ready')) {
          trappedTick = true;
          throw new globalThis.WebAssembly.RuntimeError('first shared core trap');
        }
        if (trappedTick && !trappedReplacement && operation === 'create_node') {
          trappedReplacement = true;
          setCoreFaultInjector(null);
          throw new globalThis.WebAssembly.RuntimeError(
            'injected failed shared reconstruction');
        }
      });
      const first = turnChainValue(triggerGroup.node('retry-trigger').tick());
      assert.equal(trappedTick, true, 'the real core tick traps once');
      assert.notEqual(first.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      const failed = turnChainValue(triggerGroup.node('retry-trigger').tick());
      assert.equal(trappedReplacement, true,
        'the first real shared reconstruction fails after accepted-wake callback');
      assert.equal(callbackInReplacement, true,
        'the native wake ran inside the first shared replacement barrier');
      assert.equal(failed.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
      assert.ok(stages.includes('runtime-held'),
        'the first replacement retains a typed transient inbound debt');
      assert.equal(stepped, 0,
        'no accepted inbound step enters an invalid core generation');
      assert.ok(Number.isSafeInteger(failed.retryAfterMs) && failed.retryAfterMs > 0,
        'the existing recovery owner retains a finite retry budget');
      scheduler.advance(0);
      assert.equal(stepped, 0,
        'no old timer may claim the accepted work while reconstruction is held');
      triggerClock.advance(failed.retryAfterMs);
      const resumed = turnChainValue(triggerGroup.node('retry-trigger').tick());
      assert.equal(resumed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK,
        'a later allowed runtime retry reconstructs the original groups');
      scheduler.advance(0);
      assert.ok(stepped > 0,
        'post-retry current-generation owner resubmits the one accepted inbound wake');
    } catch (error) {
      failure = error;
    } finally {
      setCoreFaultInjector(null);
      setActualCoreEntryObserver(null);
      setNativeInboundStageObserver(null);
      for (const cluster of [triggerGroup, group]) {
        try {
          cluster.dispose();
        } catch (error) {
          failure = failure === null ? error : new AggregateError([failure, error],
            'failed shared runtime retry and accepted timer cleanup failed');
        }
      }
    }
    if (failure !== null) throw failure;
  });

test('a failed timer clear is typed without skipping actual native group close',
  async () => withAcceptedFollower('native-inbound-timer-clear-fault', async ({
    cluster, recipient, owned, envelope,
  }) => {
    const baseline = owned.clock.pendingTimerCount();
    assert.equal(baseline, 0);
    assert.equal((await turnChainValue(recipient.node.step(envelope))).reason, 'inbound-enqueued');
    const originalClear = owned.clock.clearTimeout;
    const refusal = new Error('timer cancellation refused by source clock');
    owned.clock.clearTimeout = () => {
      throw refusal;
    };
    let closed;
    try {
      closed = recipient.node.close();
    } finally {
      owned.clock.clearTimeout = originalClear;
    }
    assert.equal(closed.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(closed.phase, 'inbound-timer-cleanup');
    assert.equal(closed.timerCleanupError, refusal,
      'the original Error object survives cleanup and reply');
    const entriesAfterClose = cluster.coreEntryCount();
    owned.clock.advance(0);
    assert.equal(cluster.coreEntryCount(), entriesAfterClose,
      'a failed clear disarms the callback rather than entering closed core');
    assert.equal(owned.clock.pendingTimerCount(), baseline,
      'the old finite timeout retires with no new work');
  }));

test('scheduled inbound drain bounds batches to 32 entries per turn and avoids ' +
  '0ms spin when an attempt does not succeed with CORE_OK', async () => {
  const REPLICAS = ['drain-a', 'drain-b', 'drain-c'];
  const [A, B] = REPLICAS;
  const setupBoundedDrainCluster = () => {
    const clocks = new Map(REPLICAS.map((id) =>
      [id, new VirtualTimeSource({startMs: 1000})]));
    let holdB = false;
    const heldB = [];
    const cluster = new PartitionNodeCluster({
      partitionId: 'bounded-inbound-drain',
      replicaIds: REPLICAS,
      substrateFor: (id) => ({timeSource: clocks.get(id)}),
      sendFor: (from) => {
        if (from !== B || !holdB) return undefined;
        const gate = Promise.withResolvers();
        heldB.push(gate);
        return gate.promise;
      },
    });
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() === A), true);
    assert.equal(cluster.propose(A, {bounded: 'warm'}).result.outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(cluster.settle(() => cluster.replica(B).appliedCommands.length === 1), true);
    assert.equal(cluster.propose(A, {bounded: 'drain'}).result.outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    const inbox = cluster.replica(B).inbox;
    const idx = inbox.findIndex((item) =>
      item.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND);
    assert.notEqual(idx, -1, 'setup: captured append envelope');
    const appendEnvelope = inbox.splice(idx, 1)[0];
    for (const clock of clocks.values()) clock.advance(0);
    return {
      cluster,
      clockB: clocks.get(B),
      envelope: appendEnvelope,
      heldB,
      setHold: (next) => {
        holdB = next;
      },
    };
  };

  const ctx = setupBoundedDrainCluster();
  const peerB = ctx.cluster.raftPeerIdOf(B);
  let bCoreSteps = 0;
  let trapStep = false;
  const drainTurns = [];
  const origSetTimeout = ctx.clockB.setTimeout.bind(ctx.clockB);
  ctx.clockB.setTimeout = (fn, ms, ...args) => origSetTimeout((...cbArgs) => {
    const startSteps = bCoreSteps;
    try {
      return fn(...cbArgs);
    } finally {
      if (ms === 0) {
        drainTurns.push(bCoreSteps - startSteps);
      }
    }
  }, ms, ...args);
  setCoreFaultInjector((groupId, operation, args) => {
    if (groupId !== ctx.cluster.partitionId || operation !== 'step') return;
    if (args[0]?.to === peerB) {
      bCoreSteps += 1;
    }
    if (trapStep) {
      throw new globalThis.WebAssembly.RuntimeError('drain-step-trap');
    }
  });
  // B's own turn held on a real send: a tick turn steps an append and its
  // reply waits on the held send. (A follower's proposal is refused and
  // sends nothing: raft-rs-proposal-term.js.)
  const holdTurnOfB = () => {
    ctx.cluster.node(B).step(ctx.envelope);
    return turnChainValue(ctx.cluster.node(B).tick());
  };
  try {
    ctx.setHold(true);
    const firstTurn = holdTurnOfB();
    for (let i = 0; i < 64 && ctx.heldB.length === 0; i += 1) {
      await Promise.resolve();
    }
    assert.equal(ctx.heldB.length, 1, 'setup: B owner turn held on send');
    for (let i = 0; i < 40; i += 1) {
      ctx.cluster.node(B).step(ctx.envelope);
    }
    ctx.setHold(false);
    ctx.heldB.splice(0).forEach((gate) => gate.resolve());
    assert.equal((await firstTurn).outcome, RAFT_OPERATION_OUTCOME.CORE_OK);

    const beforeTurn1 = bCoreSteps;
    ctx.clockB.advance(0);
    assert.deepEqual(drainTurns, [32, 8],
      '40 queued entries drain in bounded turns of 32 and 8 via successor 0ms wake');
    assert.equal(bCoreSteps - beforeTurn1, 40,
      'all 40 queued inbound entries completed across the two bounded turns');

    // Non-CORE_OK drain must not spin a 0ms timer loop.
    drainTurns.length = 0;
    ctx.setHold(true);
    const secondTurn = holdTurnOfB();
    for (let i = 0; i < 64 && ctx.heldB.length === 0; i += 1) {
      await Promise.resolve();
    }
    assert.equal(ctx.heldB.length, 1);
    for (let i = 0; i < 5; i += 1) {
      ctx.cluster.node(B).step(ctx.envelope);
    }
    ctx.setHold(false);
    ctx.heldB.splice(0).forEach((gate) => gate.resolve());
    assert.equal((await secondTurn).outcome, RAFT_OPERATION_OUTCOME.CORE_OK);

    const prevConsoleError = console.error;
    try {
      console.error = () => undefined;
      trapStep = true;
      const beforeTrap = ctx.cluster.coreEntryCount();
      ctx.clockB.advance(0);
      const afterTrap = ctx.cluster.coreEntryCount();
      assert.ok(afterTrap > beforeTrap, 'trap attempt entered core once');
      assert.deepEqual(drainTurns, [1],
        'non-CORE_OK drain executes one turn and reschedules zero successor wakes');
      ctx.clockB.advance(0);
      assert.equal(ctx.cluster.coreEntryCount(), afterTrap,
        'failed drain batch does not spin another 0ms scheduled inbound wake');
    } finally {
      console.error = prevConsoleError;
      trapStep = false;
    }
  } finally {
    setCoreFaultInjector(null);
    setActualCoreEntryObserver(null);
    ctx.cluster.dispose();
  }
});

test('shared pass enforces hard 64-step upper bound mid-group (30 + 30 + 4), ' +
  '16ms elapsed-time turn budget, and bounded cancelled-record scan',
{timeout: 15000}, async (context) => {
  await withNativeInboundGroups([
    {partitionId: 'hard-cap-g1'},
    {partitionId: 'hard-cap-g2'},
    {partitionId: 'hard-cap-g3'},
  ], async (groups) => {
    // 1. Hard 64-step upper bound across 3 groups with 30 envelopes each:
    const host = observeHostTimeouts(context);
    const observed90 = observeNativeSteps(90);
    admitNativeEnvelopes(groups, 30);
    let pass1Steps = [];
    const foregroundAfterPass1 = new Promise((resolve) => {
      setTimeout(() => {
        pass1Steps = [...observed90.steps];
        resolve();
      }, 0);
    });
    await foregroundAfterPass1;
    assert.equal(pass1Steps.length, 64,
      'pass 1 stops after exactly 64 steps (30 from g1, 30 from g2, 4 from g3)');
    assert.equal(
      pass1Steps.filter((id) => id === 'hard-cap-g3').length,
      4,
      'third group is preempted after 4 steps when shared 64-step budget is exhausted',
    );
    await observed90.finished;
    assert.equal(observed90.steps.length, 90,
      'pass 2 drains the remaining 26 envelopes of g3');
    assert.equal(host.issued.filter((record) => record.ms === 0).length, 2,
      '90 envelopes across 3 groups drain in 2 shared 0ms passes (64 + 26)');
  });

  // 2. Elapsed-time budget (16ms) yields mid-group when step execution advances the clock:
  let simulatedNowMs = 1_000;
  const elapsedClock = observedClock(new RealTimeSource());
  elapsedClock.clock.now = () => simulatedNowMs;
  await withNativeInboundGroups([
    {partitionId: 'elapsed-cap-g1', timeSource: elapsedClock.clock},
  ], async (groups) => {
    const observedElapsed = observeNativeSteps(10);
    admitNativeEnvelopes([groups[0]], 10);
    let stepsInPass = 0;
    setCoreFaultInjector((groupId, operation) => {
      if (groupId === 'elapsed-cap-g1' && operation === 'step') {
        stepsInPass += 1;
        if (stepsInPass === 3) {
          simulatedNowMs += 16;
        }
      }
    });
    let stepsAfterPass1 = -1;
    await new Promise((resolve) => {
      setTimeout(() => {
        stepsAfterPass1 = observedElapsed.steps.length;
        resolve();
      }, 0);
    });
    setCoreFaultInjector(null);
    assert.equal(stepsAfterPass1, 3,
      'elapsed-time budget yields early after 3 steps when clock advances by 16ms');
    await observedElapsed.finished;
    assert.equal(observedElapsed.steps.length, 10,
      'remaining 7 envelopes resume and drain on the next 0ms slice');
  });

  // 3. Cancelled queue entries consume scan/step budget in the shared pass:
  await withNativeInboundGroups([
    {partitionId: 'cancelled-scan-g1'},
    {partitionId: 'cancelled-scan-g2'},
    {partitionId: 'cancelled-scan-g3'},
    {partitionId: 'cancelled-scan-g4'},
  ], async (groups) => {
    const observed = observeNativeSteps(90);
    // Admit 1 envelope to g1 and cancel g1 by closing it so its queued record is inactive,
    // followed by 30 envelopes each on g2, g3, g4:
    admitNativeEnvelopes([groups[0]], 1);
    admitNativeEnvelopes(groups.slice(1), 30);
    assert.equal(groups[0].recipient.node.close().outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    let pass1Steps = [];
    await new Promise((resolve) => {
      setTimeout(() => {
        pass1Steps = [...observed.steps];
        resolve();
      }, 0);
    });
    // The 1 cancelled record for g1 consumed 1 step of the 64-step pass budget,
    // leaving 63 steps for live groups (30 from g2 + 30 from g3 + 3 from g4):
    assert.equal(pass1Steps.length, 63,
      'cancelled queue record consumes 1 step from the 64-step pass budget (leaving 63 live steps)');
    assert.equal(
      pass1Steps.filter((id) => id === 'cancelled-scan-g4').length,
      3,
      'g4 drains 3 steps in pass 1 after g1 (1 cancelled) + g2 (30) + g3 (30) = 64 budget units',
    );
    await observed.finished;
    assert.equal(observed.steps.length, 90,
      'remaining 27 envelopes of g4 drain cleanly on pass 2');
  });
});

test('direct synchronous command turns stay settled even when RealTimeSource steps exceed 16ms, ' +
  'while already-async microtask hops still yield across macrotasks', {timeout: 10000}, async () => {
  let simulatedNowMs = 1_000;
  const elapsedClock = observedClock(new RealTimeSource());
  elapsedClock.clock.now = () => simulatedNowMs;

  // 1. Direct synchronous turn through the actual raft-rs runtime owner:
  await withNativeInboundGroups([
    {partitionId: 'sync-turn-elapsed-g1', timeSource: elapsedClock.clock},
  ], async (groups) => {
    const observed = observeNativeSteps(6);
    admitNativeEnvelopes([groups[0]], 6);
    setCoreFaultInjector((groupId, operation) => {
      if (groupId === 'sync-turn-elapsed-g1' && operation === 'step') {
        simulatedNowMs += 8;
      }
    });
    const turn = groups[0].recipient.node.tick();
    setCoreFaultInjector(null);
    assert.equal(turn.settled, true,
      'direct synchronous tick() remains settled when synchronous inbound steps exceed 16ms');
    assert.equal(turn.result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(observed.steps.length, 6,
      'all 6 queued inbound envelopes drained synchronously without yielding to setImmediate');
  });

  // 2. Unit contract on createGroupInboundDrainBudget: async microtask-only
  // resumes (after beforeAsyncWait) still trigger shouldYieldMacrotask().
  let unitNowMs = 2_000;
  const unitClock = new RealTimeSource();
  unitClock.now = () => unitNowMs;
  const budget = createGroupInboundDrainBudget({
    clockSource: unitClock,
    queueLength: 10,
    isScheduledDrain: false,
    maxBatchSteps: 64,
    hasQueuedInbound: () => true,
  });
  for (let i = 0; i < 3; i += 1) {
    budget.consume();
    unitNowMs += 8;
  }
  assert.equal(budget.shouldYieldMacrotask(), false,
    'pure synchronous !isScheduledDrain turn never yields across macrotasks');
  const waitEpoch = budget.beforeAsyncWait();
  budget.onAsyncResume(waitEpoch);
  assert.equal(budget.shouldYieldMacrotask(), true,
    'already-async !isScheduledDrain turn yields after microtask-only resume exceeds 16ms');
  budget.onMacrotaskYield();
  assert.equal(budget.shouldYieldMacrotask(), false,
    'macrotask yield resets turn elapsed budget cleanly');
});

test('direct synchronous turn caps unbatched inbound drain at 64 steps per macrotask ' +
  'and runs the command after all queued envelopes drain', {timeout: 10000}, async () => {
  const {slices, result, obs} = await runDirectBoundedTickBurst({
    partitionId: 'direct-step-cap-g1',
    count: 150,
    sliceCount: 2,
    readNow: () => 1_000,
    afterFirstSlice: ({turn, obs: firstObs}) => {
      assert.equal(turn.settled, false,
        'direct tick() yields after 64 unbatched inbound steps on RealTimeSource');
      assert.equal(firstObs.stepCount(), 64,
        'first synchronous slice stops at exactly 64 inbound steps');
      assert.equal(firstObs.tickCount(), 0,
        'tick does not enter core before the queued inbound burst finishes draining');
    },
  });
  assert.deepEqual(slices, [
    {steps: 64, ticks: 0},
    {steps: 128, ticks: 0},
  ], 'setImmediate probes interleave after each 64-step slice before tick runs');
  assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assertTickRanAfterAllSteps(obs, 150, 'unbatched step cap');
});

test('direct synchronous turn caps batched HEARTBEAT_RESPONSE drain at 64 steps per macrotask',
  {timeout: 10000}, async () => {
    const {slices, result, obs} = await runDirectBoundedTickBurst({
      partitionId: 'direct-batch-cap-g1',
      count: 150,
      sliceCount: 2,
      envelopeOf: (group) => group.heartbeatResponse,
      readNow: () => 1_000,
      afterFirstSlice: ({turn, obs: firstObs}) => {
        assert.equal(turn.settled, false,
          'batched HEARTBEAT_RESPONSE drain yields after 64 steps instead of stepping 150 inline');
        assert.equal(firstObs.stepCount(), 64,
          'stepBatchableInboundResponses stops at 64 steps in the first synchronous slice');
        assert.equal(firstObs.operations.indexOf('poll_ready'), 64,
          'first 64 HEARTBEAT_RESPONSE envelopes step as one batch before drainReady');
      },
    });
    assert.deepEqual(slices, [
      {steps: 64, ticks: 0},
      {steps: 128, ticks: 0},
    ], 'batched HEARTBEAT_RESPONSE drain yields across macrotasks at 64-step boundaries');
    assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assertTickRanAfterAllSteps(obs, 150, 'batched heartbeat-response cap');
  });

test('direct synchronous turn yields after 16 steps / 64ms on slow RealTimeSource steps ' +
  'and tightens continuation slices to the 3-step / 16ms async budget',
{timeout: 10000}, async () => {
  let simulatedNowMs = 1_000;
  const {slices, result, obs} = await runDirectBoundedTickBurst({
    partitionId: 'direct-slow-cap-g1',
    count: 24,
    sliceCount: 2,
    readNow: () => simulatedNowMs,
    onStep: () => {
      simulatedNowMs += 4;
    },
    afterFirstSlice: ({turn, obs: firstObs}) => {
      assert.equal(turn.settled, false,
        'direct synchronous tick() yields after 16 steps / 64ms on RealTimeSource');
      assert.equal(firstObs.stepCount(), 16,
        'first synchronous slice stops at 16 steps once elapsed time reaches 64ms');
    },
  });
  assert.deepEqual(slices, [
    {steps: 16, ticks: 0},
    {steps: 20, ticks: 0},
  ], 'continuation slice tightens to async 16ms budget (4 steps at 4ms/step) before final slice');
  assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assertTickRanAfterAllSteps(obs, 24, 'slow-step real-clock cap');

  // Unit contract: onMacrotaskYield() switches direct budget to asyncTurn (3 steps / 16ms).
  let unitNowMs = 3_000;
  const budget = createGroupInboundDrainBudget({
    clockSource: simulatedRealClock(() => unitNowMs),
    queueLength: 32,
    isScheduledDrain: false,
    maxBatchSteps: 64,
    hasQueuedInbound: () => true,
  });
  for (let i = 0; i < 16; i += 1) {
    assert.equal(budget.shouldYieldMacrotask(), false,
      'direct sync budget stays below elapsed yield threshold before 16 steps / 64ms');
    budget.consume();
    unitNowMs += 4;
  }
  assert.equal(budget.shouldYieldMacrotask(), true,
    'direct sync budget yields at 16 steps / 64ms');
  budget.onMacrotaskYield();
  assert.equal(budget.asyncTurn, true,
    'onMacrotaskYield promotes a yielded direct turn to asyncTurn');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(budget.shouldYieldMacrotask(), false);
    budget.consume();
    unitNowMs += 6;
  }
  assert.equal(budget.shouldYieldMacrotask(), true,
    'yielded direct turn tightens to 3 steps / 16ms async elapsed budget');
});

test('direct synchronous turn on VirtualTimeSource drains 150 envelopes synchronously ' +
  'with zero setImmediate yields', {timeout: 10000}, async (context) => {
  const virtualClock = new VirtualTimeSource({startMs: 1_000});
  await withNativeInboundGroups([
    {partitionId: 'virtual-direct-no-yield-g1', timeSource: virtualClock},
  ], async (groups) => {
    const obs = observeGroupCoreOperations('virtual-direct-no-yield-g1');
    admitNativeEnvelopes([groups[0]], 150);
    const immediateSpy = context.mock.method(globalThis, 'setImmediate');
    let turn;
    try {
      turn = groups[0].recipient.node.tick();
      assert.equal(immediateSpy.mock.callCount(), 0,
        'VirtualTimeSource direct drain never schedules setImmediate yields');
    } finally {
      immediateSpy.mock.restore();
    }
    assert.equal(turn.settled, true,
      'VirtualTimeSource direct tick() remains synchronously settled for 150 envelopes');
    assert.equal(turn.result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assertTickRanAfterAllSteps(obs, 150, 'VirtualTimeSource isolation');
  });
});

test('closing a group while a direct drainInbound is yielded settles with typed ' +
  'GENERATION_CHANGED without running performCommand', {timeout: 10000}, async () => {
  await withNativeInboundGroups([
    {partitionId: 'direct-close-yielded-g1', timeSource: simulatedRealClock(() => 1_000)},
  ], async (groups) => {
    const obs = observeGroupCoreOperations('direct-close-yielded-g1');
    admitNativeEnvelopes([groups[0]], 150);
    const turn = groups[0].recipient.node.tick();
    assert.equal(turn.settled, false,
      'direct tick() yields at 64 steps before close');
    assert.equal(obs.stepCount(), 64, 'first slice stepped 64 envelopes before yield');
    assert.equal(obs.tickCount(), 0, 'tick has not entered core while yielded');

    const closed = groups[0].recipient.node.close();
    assert.equal(closed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);

    const opsAtClose = obs.operations.length;
    const result = await turnChainValue(turn);
    assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE,
      'closed yielded turn settles with typed host-failure');
    assert.equal(result.phase, RUNTIME_PHASE.GENERATION_CHANGED,
      'closed yielded turn reports runtime-generation-changed phase');
    assert.equal(result.reason, RUNTIME_REASON.GENERATION_CHANGED,
      'closed yielded turn reports execution generation changed reason');
    assert.equal(result.retryable, true);
    assert.equal(obs.stepCount(), 64,
      'no further inbound envelopes are stepped after close');
    assert.equal(obs.tickCount(), 0,
      'performCommand tick never enters core after close while yielded');
    assert.deepEqual(obs.operations.slice(opsAtClose), [],
      'resuming the closed yielded drain enters zero core operations');
  });
});

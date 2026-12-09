/**
 * The voter-ready activation wait (ReplicaHandler.waitForVoterReadyActivation,
 * bound REPLICA_HANDLER_DEFAULT.SYNC_TIMEOUT_MS) is a spent wait when the
 * replica never becomes a routable voter: exactly one wait_bound_spent ERROR
 * naming the bound and the role / services row the handler last observed,
 * and the same throw as before. A replica that becomes voter-ready logs none.
 */

import {EventEmitter} from 'node:events';
import {test} from '../../src/test-helpers/tap.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {waitForReadinessEventOrTimeout} from
  '../../src/node/replica-handler-readiness-wake.js';
import {PARTITION_SERVICE_EVENT} from
  '../../src/partition/partition-service-constants.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {captureLogger} from '../test-helpers/wait-bound-spent-capture.js';

const REPLICA_ID = 'nodes-p1-r4';
const PARTITION_ID = 'nodes-p1';
const SYNC_TIMEOUT_MS = 1;
const VIRTUAL_START_MS = 1000;

const waitForVoterReady = ReplicaHandler.prototype.waitForVoterReadyActivation;

function handlerThis(capture, {voterReady, timeSource}) {
  return {
    nodeId: 'node-a',
    logger: capture.logger,
    syncTimeoutMs: SYNC_TIMEOUT_MS,
    timeSource,
    throwIfShuttingDown() {},
    isReplicaVoterReady: () => voterReady,
    getTrackedReplicaRole: () => 'learner',
    systemTableCache: {
      get: () => ({
        service_id: REPLICA_ID,
        status: 'syncing',
        raft_role: 'learner',
        address: 'ws://127.0.0.1:8082',
      }),
    },
    seedLocalReplicaVoterRaftRole() {},
    getTrackedService: () => null,
  };
}

function tickingTimeSource(startMs = VIRTUAL_START_MS) {
  let nowMs = startMs;
  return {
    now() {
      const current = nowMs;
      nowMs += SYNC_TIMEOUT_MS;
      return current;
    },
  };
}

test('a replica that never becomes voter-ready spends the bound: one ' +
  'wait_bound_spent ERROR and the same throw', async (t) => {
  const capture = captureLogger();
  const clock = new VirtualTimeSource({startMs: VIRTUAL_START_MS});
  const wait = waitForVoterReady.call(
    handlerThis(capture, {voterReady: false, timeSource: clock}),
    REPLICA_ID, PARTITION_ID,
  );
  const rejection = t.rejects(
    wait,
    new RegExp(`did not become voter-ready within ${SYNC_TIMEOUT_MS}ms`),
    'the expiry still throws the same error',
  );
  clock.advance(SYNC_TIMEOUT_MS);
  await rejection;
  const errors = capture.errors();
  t.equal(errors.length, 1, 'exactly one ERROR');
  const context = errors[0].context;
  t.equal(context.event, 'wait_bound_spent');
  t.equal(context.wait, 'REPLICA_HANDLER_DEFAULT.SYNC_TIMEOUT_MS');
  t.equal(context.boundMs, SYNC_TIMEOUT_MS);
  t.equal(context.elapsedMs, SYNC_TIMEOUT_MS, 'elapsed time matches bound');
  t.match(context.lastObserved, {
    trackedRaftRole: 'learner',
    serviceRowPresent: true,
    serviceRowStatus: 'syncing',
    serviceRowRaftRole: 'learner',
    serviceRowHasAddress: true,
  }, 'lastObserved carries the role and services row last seen');
  t.ok(context.lastObserved.polls >= 1, 'the polls made are counted');
  t.same(context.scope, {
    nodeId: 'node-a',
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
  });
  t.notOk(capture.lines.some((line) => line.level === 'warn'),
    'the old WARN line is replaced, not doubled');
});

test('a replica that becomes voter-ready logs no spent wait', async (t) => {
  const capture = captureLogger();
  const clock = new VirtualTimeSource({startMs: VIRTUAL_START_MS});
  await waitForVoterReady.call(
    handlerThis(capture, {voterReady: true, timeSource: clock}),
    REPLICA_ID, PARTITION_ID,
  );
  t.equal(capture.errors().length, 0, 'no ERROR on normal completion');
});

test('entry clock is read once: ticking clock polls once, ready succeeds, ' +
  'and expired deadline skips polling', async (t) => {
  const timeoutPattern = new RegExp(`did not become voter-ready within ${SYNC_TIMEOUT_MS}ms`);

  const unreadyCapture = captureLogger();
  await t.rejects(
    waitForVoterReady.call(
      handlerThis(unreadyCapture, {
        voterReady: false,
        timeSource: tickingTimeSource(),
      }),
      REPLICA_ID, PARTITION_ID,
    ),
    timeoutPattern,
    'ticking clock still times out after polling when never ready',
  );
  t.equal(unreadyCapture.errors().length, 1, 'one wait_bound_spent ERROR');
  t.equal(unreadyCapture.errors()[0].context.event, 'wait_bound_spent');
  t.equal(unreadyCapture.errors()[0].context.lastObserved.polls, 1,
    'unready replica executes 1 poll before reporting spent bound');

  const readyCapture = captureLogger();
  await waitForVoterReady.call(
    handlerThis(readyCapture, {
      voterReady: true,
      timeSource: tickingTimeSource(),
    }),
    REPLICA_ID, PARTITION_ID,
  );
  t.equal(readyCapture.errors().length, 0,
    'ready replica succeeds without false expiry on a 1ms tick');

  const expiredCapture = captureLogger();
  const expiredClock = new VirtualTimeSource({startMs: VIRTUAL_START_MS});
  let voterChecks = 0;
  const expiredHandler = {
    ...handlerThis(expiredCapture, {voterReady: true, timeSource: expiredClock}),
    isReplicaVoterReady: () => {
      voterChecks += 1;
      return true;
    },
  };
  await t.rejects(
    waitForVoterReady.call(
      expiredHandler, REPLICA_ID, PARTITION_ID,
      {deadlineAtMs: expiredClock.now()},
    ),
    timeoutPattern,
    'already-expired deadline throws immediately',
  );
  t.equal(voterChecks, 0, 'already-expired deadline does not poll');
  t.equal(expiredCapture.errors()[0].context.lastObserved.polls, 0,
    'already-expired deadline reports 0 polls');
});

test('waitForReadinessEventOrTimeout wakes immediately on consensus, ' +
  'admission, and SERVICES cache events and cleans up listeners', async (t) => {
  const consensusListeners = new Set();
  const cacheListeners = new Set();
  const service = new EventEmitter();
  const handler = {
    consensusEvents: {
      subscribe(fn) {
        consensusListeners.add(fn);
        return () => consensusListeners.delete(fn);
      },
    },
    systemTableCache: {
      onCacheChange(fn) {
        cacheListeners.add(fn);
      },
      offCacheChange(fn) {
        cacheListeners.delete(fn);
      },
    },
  };

  // Wake on matching consensus event only when predicate accepts it.
  let consensusReady = false;
  const startConsensus = Date.now();
  const waitConsensus = waitForReadinessEventOrTimeout(
    handler, REPLICA_ID, service, 5000, {
      watchServicesCache: true,
      shouldWakeOnConsensus: () => consensusReady,
    },
  );
  for (const fn of consensusListeners) fn({replicaId: 'other-replica'});
  for (const fn of consensusListeners) fn({replicaId: REPLICA_ID});
  t.equal(consensusListeners.size, 1, 'non-ready consensus event does not wake');
  consensusReady = true;
  for (const fn of consensusListeners) fn({replicaId: REPLICA_ID});
  await waitConsensus;
  t.ok(Date.now() - startConsensus < 1000, 'woke immediately on consensus event');
  t.equal(consensusListeners.size, 0, 'consensus listener cleaned up');
  t.equal(cacheListeners.size, 0, 'cache listener cleaned up');
  t.equal(service.listenerCount(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED), 0);

  // Wake on admission settlement event.
  const waitAdmission = waitForReadinessEventOrTimeout(
    handler, REPLICA_ID, service, 5000,
  );
  service.emit(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED);
  await waitAdmission;
  t.equal(service.listenerCount(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED), 0);

  // Wake on matching SERVICES cache update while ignoring non-matching rows
  // and skipping consensus subscription when watchConsensus is false.
  const waitCache = waitForReadinessEventOrTimeout(
    handler, REPLICA_ID, service, 5000, {
      watchConsensus: false,
      watchServicesCache: true,
      matchesServicesRow: (row) => row.create_attempt_token === 'attempt-1',
    },
  );
  t.equal(consensusListeners.size, 0, 'watchConsensus:false skips consensus subscription');
  for (const fn of cacheListeners) {
    fn(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', {
      service_id: REPLICA_ID, create_attempt_token: 'another-attempt',
    });
  }
  t.equal(cacheListeners.size, 1, 'wrong-attempt SERVICES row does not wake');
  for (const fn of cacheListeners) {
    fn(SYSTEM_TABLE_NAME.SERVICES, 'UPSERT', {
      service_id: REPLICA_ID, create_attempt_token: 'attempt-1',
    });
  }
  await waitCache;
  t.equal(cacheListeners.size, 0, 'cache listener cleaned up after wake');
});

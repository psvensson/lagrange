/**
 * A proposal attempt that spends its per-attempt deadline is one
 * wait_bound_spent ERROR, and the proposal still rejects. The observation
 * the report carries (the replica's leadership at expiry) is gathered inside
 * the reporter's guard: an observation that throws becomes the named
 * observation_failed state in the line and never stops the timer callback
 * from rejecting the proposal.
 */

import {test} from '../../src/test-helpers/tap.js';
import {routeMessageGroupCommand} from
  '../../src/message-group/message-group-proposal-routing.js';
import {RetryStatus} from '../../src/message-group/message-retry-handler.js';
import {captureLogger} from '../test-helpers/wait-bound-spent-capture.js';
import {pendingTurn} from '../../src/raft/raft-rs-turn-answer.js';

const PROPOSE_TIMEOUT_MS = 25;
const SETTLE_BOUND_MS = 200;
const PROPOSAL_DEADLINE_WAIT =
  'proposeTimeoutMs (MESSAGE_GROUP_DELIVERY_TIMEOUT_MS / attempts)';
const UNSETTLED = 'proposal_never_settled';

/** Timers whose expiry the test fires by hand, recording a thrown callback. */
function manualTimers() {
  const armed = [];
  return {
    armed,
    now: () => 0,
    setTimeout(callback) {
      armed.push(callback);
      return armed.length;
    },
    clearTimeout() {},
  };
}

/** One attempt, no retry: the routing's outcome is that attempt's. */
const singleAttemptRetryHandler = {
  async executeWithRetry(operation) {
    try {
      await operation(null, null, 0);
      return {status: RetryStatus.SUCCESS, attempt: 0};
    } catch (error) {
      return {status: RetryStatus.MAX_RETRIES_EXCEEDED, lastError: error};
    }
  },
};

/**
 * A leading replica whose port never answers the proposal, and whose
 * leadership read throws from the second read on (the first one routes).
 */
function leaderWithFailingLeadershipRead(logger, timers) {
  let leadershipReads = 0;
  return {
    groupId: 'mg-1',
    replicaId: 'mg-1-r1',
    logger,
    providedTimeSource: timers,
    commandRetryHandler: singleAttemptRetryHandler,
    raft: {propose: () => pendingTurn(new Promise(() => {}))},
    isCurrentRaftLeader() {
      leadershipReads += 1;
      if (leadershipReads > 1) {
        throw new Error('raft port closed');
      }
      return true;
    },
    getRole: () => 'leader',
  };
}

test('a proposal deadline whose observation throws still rejects the ' +
  'proposal and reports exactly one spent wait', async (t) => {
  const capture = captureLogger();
  const timers = manualTimers();
  const service = leaderWithFailingLeadershipRead(capture.logger, timers);
  const routing = routeMessageGroupCommand(service, {
    type: 'CDC', tableName: 'nodes', operation: 'UPDATE', causeId: 'cause-1',
  }, {
    maxAttempts: 1,
    proposeTimeoutMs: PROPOSE_TIMEOUT_MS,
    computeRetryDelayMs: () => 0,
    onRetry: () => {},
  });
  const settled = routing.then(
    () => 'resolved',
    (error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  t.equal(timers.armed.length, 1, 'one proposal deadline is armed');

  let callbackError = null;
  try {
    timers.armed[0]();
  } catch (error) {
    callbackError = error;
  }
  t.equal(callbackError, null,
    'the expiry callback never throws out of the timer');

  const outcome = await Promise.race([
    settled,
    new Promise((resolve) =>
      setTimeout(() => resolve(UNSETTLED), SETTLE_BOUND_MS)),
  ]);
  t.not(outcome, UNSETTLED, 'the proposal settles within its bound');
  t.ok(outcome instanceof Error, 'the proposal rejects');
  t.match(outcome?.message, /after 25ms/, 'with the deadline error');

  const spent = capture.spent()
    .filter((line) => line.context.wait === PROPOSAL_DEADLINE_WAIT);
  t.equal(spent.length, 1, 'exactly one wait_bound_spent ERROR');
  t.equal(spent[0]?.context.lastObserved.state, 'observation_failed',
    'the throwing observation is the named observation_failed state');
  t.match(spent[0]?.context.lastObserved.error, /raft port closed/);
  t.match(spent[0]?.context.scope, {groupId: 'mg-1', replicaId: 'mg-1-r1'},
    'the scope is still reported');
});

test('caller-aborted and hedge-superseded direct delivery does not emit ' +
  'false wait_bound_spent ERROR logs while genuine exhaustion still does',
async (t) => {
  const {MessageGroupService} = await import(
    '../../src/message-group/message-group-service.js'
  );
  const {
    buildTransportDeliveryOutcome,
    TRANSPORT_DELIVERY_OUTCOME_STATE,
  } = await import(
    '../../src/transport/transport-semantic-outcome.js'
  );
  const capture = captureLogger();
  const baseService = (mode) => Object.assign(
    Object.create(MessageGroupService.prototype),
    {
      groupId: 'mg-direct',
      replicaId: 'mg-direct-r1',
      logger: capture.logger,
      pendingMessages: new Map(),
      retryMaxAttempts: 2,
      retryInitialDelayMs: 1,
      retryBackoffMultiplier: 1,
      retryMaxDelayMs: 1,
      retryJitterFactor: 0,
      now: () => 5000,
      sleep: async () => {},
      transport: {
        async deliver(_target, _envelope, deliveryOptions) {
          if (deliveryOptions?.signal?.aborted) {
            throw new Error('Recovery read delivery closed');
          }
          if (mode === 'hedge') {
            throw Object.assign(new Error('Recovery read delivery closed'), {
              hedgeSuperseded: true,
            });
          }
          return {
            delivered: false,
            error: 'target unreachable',
            transport: buildTransportDeliveryOutcome({
              deliveryState: TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED,
              error: 'target unreachable',
            }),
          };
        },
      },
    },
  );

  // 1. Caller-aborted signal: 0 wait_bound_spent ERRORs.
  const abortController = new AbortController();
  abortController.abort(new Error('hedged read settled'));
  const abortedService = baseService('abort');
  await t.rejects(
    abortedService.deliverDirectOnlyMessage(
      {id: 'm-aborted', targetService: 'node-2/partition/user-p1',
        payload: {type: 'QUERY'}, attempts: 0, createdAt: 4900},
      {transportDeliveryOptions: {signal: abortController.signal}},
    ),
    /Recovery read delivery closed|Query message delivery failed/u,
    'aborted direct-only delivery still rejects',
  );
  t.equal(capture.spent().length, 0,
    'caller-aborted direct delivery emits 0 wait_bound_spent ERRORs');

  // 2. hedgeSuperseded error: 0 wait_bound_spent ERRORs.
  const hedgeService = baseService('hedge');
  await t.rejects(
    hedgeService.deliverDirectOnlyMessage(
      {id: 'm-hedge', targetService: 'node-2/partition/user-p1',
        payload: {type: 'QUERY'}, attempts: 0, createdAt: 4900},
      {},
    ),
    /Recovery read delivery closed|Query message delivery failed/u,
    'hedge-superseded direct-only delivery still rejects',
  );
  t.equal(capture.spent().length, 0,
    'hedge-superseded direct delivery emits 0 wait_bound_spent ERRORs');

  // 3. Inverse witness: genuine non-aborted exhaustion still emits wait_bound_spent.
  const exhaustedService = baseService('fail');
  await t.rejects(
    exhaustedService.deliverDirectOnlyMessage(
      {id: 'm-real-fail', targetService: 'node-2/partition/user-p1',
        payload: {type: 'QUERY'}, attempts: 0, createdAt: 4900},
      {},
    ),
    /target unreachable|Query message delivery failed/u,
  );
  t.equal(capture.spent().length, 1,
    'genuine non-aborted direct delivery exhaustion still emits wait_bound_spent');

  // 4. Real withDeliveryLifetime ROUTER_MESSAGE_TIMEOUT inverse witness:
  // when MessageRouter's deliveryLifetime aborts the signal due to timeout,
  // direct delivery MUST STILL emit wait_bound_spent ERROR (not classify it as
  // caller-aborted!).
  const {withDeliveryLifetime} = await import(
    '../../src/transport/message-router-delivery-lifetime.js'
  );
  const {ROUTER_MESSAGE_TIMEOUT_ERROR_CODE} = await import(
    '../../src/transport/transport-error-codes.js'
  );
  let clockNowMs = 5000;
  const timers = [];
  const fakeRouter = {
    messageTimeoutMs: 50,
    timeSource: {
      now: () => clockNowMs,
      setTimeout: (fn) => {
        const entry = {fn, cleared: false};
        timers.push(entry);
        return entry;
      },
      clearTimeout: (entry) => {
        if (entry) entry.cleared = true;
      },
    },
    connectionAuthorityOwner: {
      captureDeliveryLifetime: () => ({
        isCurrent: () => true,
        signal: new AbortController().signal,
      }),
    },
  };
  const timeoutService = Object.assign(baseService('timeout'), {
    transport: {
      deliver(_target, _envelope, deliveryOptions) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(deliveryOptions.signal.reason);
          if (deliveryOptions.signal.aborted) {
            onAbort();
            return;
          }
          deliveryOptions.signal.addEventListener('abort', onAbort, {once: true});
          clockNowMs += 100;
          const activeTimer = timers.find((entry) => !entry.cleared);
          activeTimer?.fn();
        });
      },
    },
  });
  await t.rejects(
    withDeliveryLifetime(fakeRouter, {timeoutMs: 50}, (lifetimeOptions) =>
      timeoutService.deliverDirectOnlyMessage(
        {
          id: 'm-router-timeout',
          targetService: 'node-2/partition/user-p1',
          payload: {type: 'QUERY'},
          attempts: 0,
          createdAt: 4900,
        },
        {
          transportDeliveryOptions: {
            signal: lifetimeOptions.signal,
            deliveryLifetime: lifetimeOptions.deliveryLifetime,
          },
        },
      ),
    ),
    {code: ROUTER_MESSAGE_TIMEOUT_ERROR_CODE},
    'real withDeliveryLifetime timeout rejects with ROUTER_MESSAGE_TIMEOUT',
  );
  t.equal(capture.spent().length, 2,
    'real withDeliveryLifetime ROUTER_MESSAGE_TIMEOUT STILL emits wait_bound_spent ERROR');
  t.equal(
    capture.spent().at(-1)?.context?.lastObserved?.lastErrorCode,
    ROUTER_MESSAGE_TIMEOUT_ERROR_CODE,
    'emitted wait_bound_spent records ROUTER_MESSAGE_TIMEOUT error code',
  );
});

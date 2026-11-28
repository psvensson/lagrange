// A write redirect and its target's cooldown: the redirect yields to an
// immediately triable candidate only while the target still has cooldown left;
// a target cooling down is waited for before submission, and a client
// cancellation during that wait ends the attempt before any delivery.
import {test} from '../../src/test-helpers/tap.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {executePartitionLeaderRedirectAttempt} from
  '../../src/query/query-executor-recovery-read-delivery.js';
import {
  REDIRECT_STEP_ACTION,
  createInvocationTermFloorTracker,
} from '../../src/query/query-executor-self-leader-term-floor.js';
import {createPartitionTargetRetryTracker} from
  '../../src/query/query-executor-partition-candidate-state.js';

const PARTITION = 'sys_ledger-p1';

test('abort during a redirected write target cooldown prevents submission', async (t) => {
  const controller = new AbortController();
  const waiting = Promise.withResolvers();
  const releaseWait = Promise.withResolvers();
  const targetRetryTracker = createPartitionTargetRetryTracker({
    now: () => 0,
    defaultRetryDelayMs: 10,
    waitForRetryBudget: async () => {
      waiting.resolve();
      await releaseWait.promise;
      return true;
    },
  });
  targetRetryTracker.recordTargetFailure('A', {backpressured: true, retryAfterMs: 100});
  const deliveries = [];
  const executor = {
    logger: {debug() {}},
    messageRouter: {deliver: (address) => deliveries.push(address)},
  };
  const invocation = createInvocationTermFloorTracker(executor, PARTITION, {
    forRead: false, executionOptions: {signal: controller.signal},
  });
  const redirected = executePartitionLeaderRedirectAttempt({
    address: 'B', response: {leaderAddress: 'A'}, partitionId: PARTITION,
    candidateQueue: [{address: 'B'}], candidateIndex: 0,
    attemptedAddresses: new Set(['A', 'B']), executor, invocation, targetRetryTracker,
  });
  await waiting.promise;
  controller.abort(new Error('client cancelled during target cooldown'));
  releaseWait.resolve();
  await t.rejects(redirected, /client cancelled during target cooldown/);
  t.same(deliveries, [], 'no write reached the router after cancellation');
});

function redirectAttemptTo(target, targetRetryTracker, submission) {
  const executor = {logger: {debug() {}}, messageRouter: {deliver: () => {}}};
  return executePartitionLeaderRedirectAttempt({
    address: 'B', response: {leaderAddress: target}, partitionId: PARTITION,
    candidateQueue: [{address: 'B'}, {address: 'C'}], candidateIndex: 0,
    attemptedAddresses: new Set(['B']), executor,
    invocation: createInvocationTermFloorTracker(executor, PARTITION, {
      forRead: false, executionOptions: {},
    }),
    targetRetryTracker,
    buildRouterDeliveryOptions: () => {
      submission.optionsBuilt += 1;
      return null;
    },
    buildDeadlineSpentFailureResult: () => submission.unadmitted,
  });
}

test('a write redirect yields to the next triable candidate only while its target cools down',
  async (t) => {
    const targetRetryTracker = createPartitionTargetRetryTracker({
      now: () => 0, defaultRetryDelayMs: 10, waitForRetryBudget: async () => true,
    });
    const submission = {optionsBuilt: 0, unadmitted: {success: false}};

    t.equal(targetRetryTracker.getRemainingDelayMs('A'), 0, 'target A has no cooldown');
    const fresh = await redirectAttemptTo('A', targetRetryTracker, submission);
    t.equal(fresh.action, REDIRECT_STEP_ACTION.RETURN,
      'a target without cooldown is submitted to, not skipped');
    t.equal(fresh.result, submission.unadmitted);
    t.equal(submission.optionsBuilt, 1, 'the redirect went on to build its delivery');

    targetRetryTracker.recordTargetFailure('D', {backpressured: true, retryAfterMs: 100});
    t.ok(targetRetryTracker.getRemainingDelayMs('D') > 0, 'target D cools down');
    const cooling = await redirectAttemptTo('D', targetRetryTracker, submission);
    t.same(cooling, {action: REDIRECT_STEP_ACTION.CONTINUE},
      'a cooling target yields to the next triable candidate');
    t.equal(submission.optionsBuilt, 1, 'no delivery was built for the cooling target');
    t.end();
  });

// A cooldown recorded for the target while its redirected delivery is in
// flight (the tracker is shared by every step of the attempt) does not outlive
// the target's acceptance of that delivery. A cooldown that existed before the
// submission is already ended by the wait for the target, so only this
// in-flight cooldown tells the acceptance's own clearing apart.
test('a write redirect the target accepts ends a cooldown recorded during its delivery',
  async (t) => {
    const targetRetryTracker = createPartitionTargetRetryTracker({
      now: () => 0, defaultRetryDelayMs: 10, waitForRetryBudget: async () => true,
    });
    const deliveries = [];
    const executor = {
      logger: {debug() {}},
      clearTemporarilyUnroutableAddress() {},
      setSessionPartitionAddress() {},
      messageRouter: {
        deliver: async (address) => {
          deliveries.push(address);
          targetRetryTracker.recordTargetFailure('A', {backpressured: true, retryAfterMs: 100});
          return buildDeliveryEnvelope({acknowledged: true}, {success: true, affectedRows: 1});
        },
      },
    };
    const step = await executePartitionLeaderRedirectAttempt({
      address: 'B', response: {leaderAddress: 'A'}, partitionId: PARTITION,
      candidateQueue: [{address: 'B'}], candidateIndex: 0,
      attemptedAddresses: new Set(['B']), executor,
      invocation: createInvocationTermFloorTracker(executor, PARTITION, {
        forRead: false, executionOptions: {},
      }),
      targetRetryTracker,
      buildRouterDeliveryOptions: () => ({}),
      buildRequest: () => ({}),
      candidateEligibility: {redirectCandidate: null},
      markRecoverySubmission: () => {},
      executionOptions: {},
      unknownOutcome: {observeAnswer: () => null},
      attemptBudget: {reportDeadlineSpentBeforeAttempt() {}},
    });
    t.same(deliveries, ['A'], 'the redirect was delivered to its target');
    t.equal(step.action, REDIRECT_STEP_ACTION.RETURN, 'the accepted answer ends the attempt');
    t.equal(targetRetryTracker.getRemainingDelayMs('A'), 0,
      'the accepted target is no longer cooling');
    t.end();
  });

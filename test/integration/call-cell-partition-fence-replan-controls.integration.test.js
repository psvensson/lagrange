/**
 * Quest call-cell-partition-fence-replan: refusal-safety controls for the
 * outer re-plan of a PARTITION_FENCE refusal. Each control is green on
 * 19a9f218d (today nothing re-plans) and must stay green once the re-plan
 * lands: the re-plan may only re-dispatch a shard the refusal proves never
 * ran, only onto a leader-only move the dispatcher's OWN view publishes at
 * the refused epoch, and only within the caller's deadline, abort signal
 * and the bounded topology retry budget.
 *
 * Same composition as call-cell-partition-fence-replan.integration.test.js
 * (per-node SystemTableCache/SQLQueryEngine views over the real
 * attachCallCellInvoker, handlers, Cells and partition SQLite); the
 * dispatcher's view only moves through its own CDC delivery
 * (`advanceDispatcherView`). The REPLICA-stale path and the paged
 * (pageIndex > 0) fail-fast rule stay covered by the existing unit
 * controls in test/service/call-cell-removing-replica-pre-exec-retry.test.js.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PARTITION_STATE} from '../../src/partition/partition-constants.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CALL_OUTCOME_CLASS,
  callFailureProvesNoExecution,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';
import {managedTimeout} from '../../src/test-helpers/managed-timers.js';
import {
  CALL_SERVICE_NAME,
  SECURITY_CONTEXT,
  TOP_N,
} from './call-cell-two-node-deployment-fixture.js';
import {
  LEADER_MOVE_NODE,
  PARTITION_EPOCH,
  composePartitionLeaderMoveDeployment,
  invokeDirectCall,
  replaceDeliveredOutcome,
  scheduleDispatcherViewAfterRefusal,
} from './call-cell-partition-leader-move-fixture.js';
import {componentizeCombinedGuest} from './http-to-call-request-cell-fixture.js';

const {DISPATCHER, FOLLOWER, NEW_LEADER, STALE_LEADER} = LEADER_MOVE_NODE;
const NO_RUNS = Object.freeze({
  [DISPATCHER]: 0, [FOLLOWER]: 0, [NEW_LEADER]: 0, [STALE_LEADER]: 0,
});
// The re-plan is bounded by the existing topology retry budget
// (CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT: 5 x 250 ms), far below the
// caller deadline; a view that never converges must surface well inside
// this bound.
const REPLAN_SETTLE_BOUND_MS = 5000;
const CALLER_DEADLINE_MS = 30000;
// Strictly below both the view-convergence lag and the 5 x 250 ms (1250 ms)
// topology retry budget so the caller deadline—not the retry count—must
// preempt the re-plan wait before the dispatcher's view converges.
const SHORT_DEADLINE_MS = 550;
const VIEW_LAG_PAST_SHORT_DEADLINE_MS = 900;
const ABORT_AFTER_REFUSAL_MS = 200;
const DEADLINE_SETTLE_SLACK_MS = 500;
const LOST_ANSWER_MESSAGE = 'answer lost after the receiver refused';

function directCallRequest(overrides = {}) {
  return {
    argumentsJson: JSON.stringify({topN: TOP_N}),
    deadlineMs: Date.now() + CALLER_DEADLINE_MS,
    name: CALL_SERVICE_NAME,
    securityContext: SECURITY_CONTEXT,
    ...overrides,
  };
}

async function composeObserved(t, observed) {
  const deployment = await composePartitionLeaderMoveDeployment(t, {
    componentBytes: await componentizeCombinedGuest(),
    onCallCellDelivery: observed.onCallCellDelivery,
  });
  observed.deployment = deployment;
  return {deployment, invoker: deployment.attachInvoker().invoker};
}

// The refused shard was dispatched exactly once, to the stale leader, and
// no guest ran anywhere; asserted after the dispatcher's view changed so
// a late background re-dispatch would be observed.
async function assertNoReDispatch(deployment, observed) {
  await observed.viewAdvanced;
  assert.deepEqual(
    deployment.deliveries.map((delivery) => delivery.nodeId), [STALE_LEADER],
    'only the refused dispatch to the stale leader; no re-dispatch');
  assert.deepEqual(deployment.runCounts(), NO_RUNS);
}

function assertRetrySafeFenceRefusal(failure) {
  assert.ok(failure, 'the invocation fails typed');
  assert.equal(failure.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    `${failure.code}: ${failure.message}`);
  const outcome = publicCallOutcomeOf(failure);
  assert.equal(outcome.outcomeClass, CALL_OUTCOME_CLASS.RETRYABLE_STALE_TARGET);
  assert.equal(outcome.retrySafe, true);
}

describe('Call Cell partition-fence re-plan refusal-safety controls ' +
  '(green today, must stay green)', () => {
  it('the dispatcher\'s view never converges: a bounded, typed, retry-safe ' +
    'failure well before the deadline and no re-dispatch of the identical ' +
    'fence', async (t) => {
    const observed = {onCallCellDelivery: () => undefined};
    const {deployment, invoker} = await composeObserved(t, observed);
    const request = directCallRequest();
    const startedAtMs = Date.now();

    const {failure, settledAtMs} = await invokeDirectCall(invoker, request);

    assertRetrySafeFenceRefusal(failure);
    assert.equal(failure.staleKind, CALL_CELL_STALE_KIND.PARTITION_FENCE);
    assert.ok(settledAtMs - startedAtMs < REPLAN_SETTLE_BOUND_MS,
      `settled in ${settledAtMs - startedAtMs} ms`);
    assert.deepEqual(
      deployment.deliveries.map((delivery) =>
        [delivery.nodeId, delivery.fence.hostNodeId]),
      [[STALE_LEADER, STALE_LEADER]],
      'one dispatch; never to 05, the leader named only by the refusal');
    assert.deepEqual(deployment.runCounts(), NO_RUNS);
  });

  for (const {name, viewChange} of [
    {
      name: 'the partition is no longer NORMAL (SPLITTING) at the refused ' +
        'epoch',
      viewChange: {leaderNodeId: NEW_LEADER, state: PARTITION_STATE.SPLITTING},
    },
    {
      name: 'the active partition-set epoch moved past the refused ' +
        'partition (superseded parent)',
      viewChange: {
        activePartitionVersion: PARTITION_EPOCH + 1,
        leaderNodeId: NEW_LEADER,
      },
    },
    {
      name: 'the epoch moved and the same partition id is routable on 05 at ' +
        'the new epoch',
      viewChange: {
        activePartitionVersion: PARTITION_EPOCH + 1,
        leaderNodeId: NEW_LEADER,
        partitionVersion: PARTITION_EPOCH + 1,
      },
    },
  ]) {
    it(`${name}: no per-slot re-plan across a topology-epoch or state ` +
      'change; typed retry-safe failure', async (t) => {
      const observed = scheduleDispatcherViewAfterRefusal(t, viewChange);
      const {deployment, invoker} = await composeObserved(t, observed);
      const startedAtMs = Date.now();

      const {failure, settledAtMs} =
        await invokeDirectCall(invoker, directCallRequest());

      assertRetrySafeFenceRefusal(failure);
      assert.ok(settledAtMs - startedAtMs < REPLAN_SETTLE_BOUND_MS);
      await assertNoReDispatch(deployment, observed);
    });
  }

  for (const {name, onRefusal} of [
    {
      name: 'the refusal answer is lost (ambiguous transport outcome)',
      onRefusal: () => {
        throw new Error(LOST_ANSWER_MESSAGE);
      },
    },
    {
      name: 'the refusal claims the guest was already invoked',
      onRefusal: (_delivery, envelope) =>
        replaceDeliveredOutcome(envelope, {invoked: true}),
    },
  ]) {
    it(`${name}: no re-dispatch even after the dispatcher's view converges; ` +
      'outcome uncertain, never retry-safe', async (t) => {
      const observed = scheduleDispatcherViewAfterRefusal(
        t, {leaderNodeId: NEW_LEADER}, {onRefusal});
      const {deployment, invoker} = await composeObserved(t, observed);

      const {failure} = await invokeDirectCall(invoker, directCallRequest());

      assert.ok(failure, 'the invocation fails');
      const outcome = publicCallOutcomeOf(failure);
      assert.equal(outcome.outcomeClass, CALL_OUTCOME_CLASS.OUTCOME_UNCERTAIN,
        `${failure.code}: ${failure.message}`);
      assert.equal(outcome.retrySafe, false);
      await assertNoReDispatch(deployment, observed);
    });
  }

  it('the caller deadline expires before the dispatcher\'s view converges: ' +
    'no dispatch after the deadline and no re-dispatch once the view ' +
    'converges', async (t) => {
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: NEW_LEADER}, {lagMs: VIEW_LAG_PAST_SHORT_DEADLINE_MS});
    const {deployment, invoker} = await composeObserved(t, observed);
    const deadlineMs = Date.now() + SHORT_DEADLINE_MS;

    const {failure, settledAtMs} =
      await invokeDirectCall(invoker, directCallRequest({deadlineMs}));

    assert.ok(failure, 'the invocation fails typed');
    assert.ok([CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED].includes(failure.code),
    `${failure.code}: ${failure.message}`);
    assert.equal(callFailureProvesNoExecution(failure), true);
    assert.ok(settledAtMs <= deadlineMs + DEADLINE_SETTLE_SLACK_MS,
      `settled ${settledAtMs - deadlineMs} ms after the deadline`);
    assert.ok(deployment.deliveries.every(
      (delivery) => delivery.deliveredAtMs < deadlineMs));
    await assertNoReDispatch(deployment, observed);
  });

  it('the caller aborts while the re-plan would wait: no re-dispatch once ' +
    'the dispatcher\'s view converges', async (t) => {
    const controller = new AbortController();
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: NEW_LEADER}, {
        onRefusal: () => {
          managedTimeout({teardown: (cleanup) => t.after(cleanup)},
            () => controller.abort(), ABORT_AFTER_REFUSAL_MS);
        },
      });
    const {deployment, invoker} = await composeObserved(t, observed);

    const {failure} = await invokeDirectCall(
      invoker, directCallRequest({signal: controller.signal}));

    assert.ok(failure, 'the invocation fails typed');
    assert.ok([CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED].includes(failure.code),
    `${failure.code}: ${failure.message}`);
    assert.equal(callFailureProvesNoExecution(failure), true);
    await assertNoReDispatch(deployment, observed);
  });
});

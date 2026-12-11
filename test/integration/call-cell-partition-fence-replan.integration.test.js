/**
 * Quest call-cell-partition-fence-replan: deterministic witnesses for the
 * missing outer re-plan of a Call Cell shard refused before guest
 * execution with TARGET_STALE staleKind PARTITION_FENCE (r5 r002
 * measurement:3:5: n06 dispatched to the stale leader n01 after Raft
 * moved the partition to n05; n01 refused correctly; nothing re-planned;
 * the client saw 503 request_cell_route_unavailable).
 *
 * Owner paths exercised: CallCellInvoker.invoke ->
 * planInvocationShardsWithRetry -> CallPartitionTopology.resolveShardHost
 * (the dispatcher's OWN SystemTableCache/SQLQueryEngine view) ->
 * dispatchShardRunWithRetry -> CallCellStatementAdapter -> ServiceDispatcher
 * -> RuntimeServiceHandler call-cell admission -> assertPartitionFenceCurrent
 * (each receiver's OWN view), composed by the real attachCallCellInvoker;
 * the first witness enters through the real request Cell
 * (ServiceRuntimeLifecycle + WasmComponentDriver + RequestCellCallBridge).
 *
 * Every witness in the first suite is red on 19a9f218d (no layer re-plans
 * a PARTITION_FENCE refusal). The baseline suite is green today: with the
 * dispatcher's view already current the same composition serves (and
 * activates a missing Cell) on the new leader, so the witnesses are red
 * only for the missing re-plan. The refusal-safety controls that must stay
 * green live in call-cell-partition-fence-replan-controls.integration.test.js.
 * The dispatcher's view advances only through
 * `advanceDispatcherView` (its own CDC delivery), scheduled after the
 * refusal so the re-plan must consume the advanced view rather than the
 * refusing receiver's `host=` diagnostic.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  readInvokerExecutionCustody,
} from '../../src/service/call-nested-invocation-custody.js';
import {
  CALL_SERVICE_NAME,
  DECLARED_TABLE,
  EXPECTED_RESULT_JSON,
  SECURITY_CONTEXT,
  TOP_N,
} from './call-cell-two-node-deployment-fixture.js';
import {
  LEADER_MOVE_NODE,
  MOVED_PARTITION,
  PARTITION_EPOCH,
  SIBLING_PARTITION,
  composePartitionLeaderMoveDeployment,
  invokeDirectCall,
  isPartitionFenceRefusal,
  scheduleDispatcherViewAfterRefusal,
} from './call-cell-partition-leader-move-fixture.js';
import {
  buildHttpInvocation,
  componentizeCombinedGuest,
  composeOutboundCallPolicy,
  composeRequestCell,
} from './http-to-call-request-cell-fixture.js';

const {DISPATCHER, FOLLOWER, NEW_LEADER, STALE_LEADER} = LEADER_MOVE_NODE;
const HTTP_STATUS_OK = 200;
const OUTER_INVOCATION_ID = 'partition-fence-replan-outer';
// The moved partition alone holds ids 1-4 (the r5 single-shard shape).
const SINGLE_SHARD_RESULT_JSON = JSON.stringify([
  {key: '3', score: 4.9},
  {key: '1', score: 4.5},
  {key: '2', score: 3.5},
]);
const ACTIVATION_TUNABLES = Object.freeze({
  activationLeaseMs: 60000,
  activationRetryIntervalMs: 100,
  activationWaitMs: 15000,
});

function directCallRequest() {
  return {
    argumentsJson: JSON.stringify({topN: TOP_N}),
    name: CALL_SERVICE_NAME,
    securityContext: SECURITY_CONTEXT,
  };
}

function runDeliverySummary(deployment) {
  return deployment.runDeliveries().map((delivery) => ({
    fenceHost: delivery.fence?.hostNodeId ?? null,
    nodeId: delivery.nodeId,
    outcome: delivery.processed ? 'processed' :
      `${delivery.outcome?.code}/${delivery.outcome?.staleKind}`,
    partitionId: delivery.partitionId,
  }));
}

// The refused shard re-dispatched once to `servingNode`, from the
// dispatcher's advanced view, under the refused slot's wire identity and
// partition epoch.
function assertReplannedOnce(deployment, observed, partitionId, servingNode) {
  const moved = deployment.runDeliveries()
    .filter((delivery) => delivery.partitionId === partitionId);
  assert.deepEqual(
    moved.map((delivery) => delivery.nodeId), [STALE_LEADER, servingNode],
    `the refused shard is dispatched to the stale leader once, then once to ${
      servingNode}: ${JSON.stringify(runDeliverySummary(deployment))}`);
  assert.ok(isPartitionFenceRefusal(moved[0]),
    'the stale leader refused before execution (PARTITION_FENCE, invoked=false)');
  assert.equal(moved[1].processed, true);
  assert.equal(moved[1].fence.hostNodeId, servingNode,
    'the re-dispatch fence names the dispatcher view\'s leader');
  assert.equal(moved[1].fence.partitionVersion, PARTITION_EPOCH);
  assert.equal(moved[1].fence.activePartitionVersion, PARTITION_EPOCH);
  assert.equal(moved[1].invocationId, moved[0].invocationId,
    'the re-dispatch carries the refused slot\'s wire identity');
  assert.ok(observed.viewAdvancedAtMs !== null &&
    moved[1].deliveredAtMs >= observed.viewAdvancedAtMs,
  'the re-dispatch happened only after the dispatcher\'s own view advanced');
  assert.deepEqual(
    deployment.messageRouter.partitionQueryDeliveries
      .filter((id) => id.startsWith(DECLARED_TABLE)),
    [], 'raw shard rows never crossed the router');
}

describe('Call Cell partition-fence refusal is re-planned from the ' +
  'dispatcher\'s own canonical view', () => {
  it('request Cell bridged call: a shard refused by the stale leader is ' +
    're-planned onto the leader the dispatcher\'s view converges to and ' +
    'the client receives 200 (r5 measurement:3:5)', async (t) => {
    const componentBytes = await componentizeCombinedGuest();
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: NEW_LEADER});
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes, onCallCellDelivery: observed.onCallCellDelivery,
    });
    observed.deployment = deployment;
    const {driver, lifecycle, replica} = await composeRequestCell(
      t, componentBytes, {nodeId: DISPATCHER});
    deployment.attachInvoker({
      runtimeAccessPolicyOwner: composeOutboundCallPolicy(
        deployment.dispatcherCache, {nodeId: DISPATCHER}),
      wasmComponentDriver: driver,
    });
    assert.equal((await lifecycle.prepare(replica, {})).status, 'ready');
    assert.equal((await lifecycle.start(replica)).status, 'running');

    const outcome = await lifecycle.invoke(replica, buildHttpInvocation(
      OUTER_INVOCATION_ID, {topN: TOP_N}));
    const response = JSON.parse(outcome.value);

    assert.ok(observed.refusedAtMs !== null,
      'precondition: the stale leader refused the first dispatch');
    assert.equal(response.status, HTTP_STATUS_OK,
      `the client receives 200, not ${response.status} ${response.body}`);
    assert.equal(response.body, SINGLE_SHARD_RESULT_JSON);
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 0, [NEW_LEADER]: 1, [STALE_LEADER]: 0,
    }, 'the account guest ran exactly once, on the new leader only');
    assertReplannedOnce(deployment, observed, MOVED_PARTITION, NEW_LEADER);
  });

  it('direct two-shard call: only the refused shard is re-planned; the ' +
    'sibling shard runs exactly once and the reduced result is exact',
  async (t) => {
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: NEW_LEADER});
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes: await componentizeCombinedGuest(),
      onCallCellDelivery: observed.onCallCellDelivery,
      shardPartitions: [MOVED_PARTITION, SIBLING_PARTITION],
    });
    observed.deployment = deployment;
    const {invoker} = deployment.attachInvoker();
    const request = directCallRequest();

    const {failure, resultJson} = await invokeDirectCall(invoker, request);

    assert.equal(failure, null,
      `the invocation succeeds, not ${failure?.code}: ${failure?.message}`);
    assert.equal(resultJson, EXPECTED_RESULT_JSON);
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 1, [NEW_LEADER]: 1, [STALE_LEADER]: 0,
    }, 'each shard guest ran exactly once; never on the stale leader');
    assert.deepEqual(
      deployment.runDeliveries()
        .filter((delivery) => delivery.partitionId === SIBLING_PARTITION)
        .map((delivery) => [delivery.nodeId, delivery.processed]),
      [[FOLLOWER, true]], 'the sibling shard was dispatched exactly once');
    assertReplannedOnce(deployment, observed, MOVED_PARTITION, NEW_LEADER);
    assert.deepEqual(
      [...readInvokerExecutionCustody(request).childExecutingNodes].sort(),
      [FOLLOWER, NEW_LEADER].sort(),
      'custody names the nodes that executed, never the refusing node');
  });

  it('re-plan consumes the dispatcher\'s view, never the receiver hint: ' +
    'the refusal names 05 but the dispatcher converges to 07, so the shard ' +
    'runs on 07 and 05 is never contacted', async (t) => {
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: FOLLOWER});
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes: await componentizeCombinedGuest(),
      onCallCellDelivery: observed.onCallCellDelivery,
      // 05 still believes itself leader (it would serve a hint-built
      // fence); 07 holds the leadership the dispatcher's CDC publishes.
      receiverLeaders: {[FOLLOWER]: FOLLOWER, [NEW_LEADER]: NEW_LEADER},
    });
    observed.deployment = deployment;
    const {invoker} = deployment.attachInvoker();

    const {failure, resultJson} =
      await invokeDirectCall(invoker, directCallRequest());

    assert.match(deployment.runDeliveries()[0]?.outcome?.message ?? '',
      new RegExp(`host=${NEW_LEADER} fenceHost=${STALE_LEADER}`),
      'the refusal diagnostic names 05 as the receiver-side leader');
    assert.equal(failure, null,
      `the invocation succeeds, not ${failure?.code}: ${failure?.message}`);
    assert.equal(resultJson, SINGLE_SHARD_RESULT_JSON);
    assert.equal(deployment.deliveries.filter(
      (delivery) => delivery.nodeId === NEW_LEADER).length, 0,
    'the node named only by the refusal hint is never dispatched to');
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 1, [NEW_LEADER]: 0, [STALE_LEADER]: 0,
    });
    assertReplannedOnce(deployment, observed, MOVED_PARTITION, FOLLOWER);
  });

  it('a re-planned host without a ready Cell hands over to the existing ' +
    'HOST_CELL_UNAVAILABLE activation path on that host, never the ' +
    'refusing node', async (t) => {
    const observed = scheduleDispatcherViewAfterRefusal(
      t, {leaderNodeId: NEW_LEADER});
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes: await componentizeCombinedGuest(),
      onCallCellDelivery: observed.onCallCellDelivery,
      readyReplicaNodes: [STALE_LEADER, DISPATCHER, FOLLOWER],
    });
    observed.deployment = deployment;
    const {invoker} = deployment.attachInvoker({tunables: ACTIVATION_TUNABLES});

    const {failure, resultJson} =
      await invokeDirectCall(invoker, directCallRequest());

    assert.equal(failure, null,
      `the invocation succeeds, not ${failure?.code}: ${failure?.message}`);
    assert.equal(resultJson, SINGLE_SHARD_RESULT_JSON);
    assert.deepEqual(deployment.readActivationLeaseNodes(), [NEW_LEADER],
      'exactly one activation lease, pinned to the re-planned host');
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 0, [NEW_LEADER]: 1, [STALE_LEADER]: 0,
    }, 'the activated Cell on the new leader ran the shard once');
    assertReplannedOnce(deployment, observed, MOVED_PARTITION, NEW_LEADER);
  });
});

describe('baseline: the leader-move composition serves when the ' +
  'dispatcher\'s view is already current (green today)', () => {
  it('dispatcher view names the new leader: the shard runs once there and ' +
    'the stale leader is never contacted', async (t) => {
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes: await componentizeCombinedGuest(),
      dispatcherLeader: NEW_LEADER,
    });
    const {invoker} = deployment.attachInvoker();
    const request = directCallRequest();

    const {failure, resultJson} = await invokeDirectCall(invoker, request);

    assert.equal(failure, null, failure?.message);
    assert.equal(resultJson, SINGLE_SHARD_RESULT_JSON);
    assert.deepEqual(
      [...readInvokerExecutionCustody(request).childExecutingNodes],
      [NEW_LEADER], 'custody names the executing node');
    assert.deepEqual(runDeliverySummary(deployment), [{
      fenceHost: NEW_LEADER, nodeId: NEW_LEADER, outcome: 'processed',
      partitionId: MOVED_PARTITION,
    }]);
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 0, [NEW_LEADER]: 1, [STALE_LEADER]: 0,
    });
  });

  it('dispatcher view names the new leader that has no ready Cell: the ' +
    'existing activation path pins one lease there and the shard runs once',
  async (t) => {
    const deployment = await composePartitionLeaderMoveDeployment(t, {
      componentBytes: await componentizeCombinedGuest(),
      dispatcherLeader: NEW_LEADER,
      readyReplicaNodes: [STALE_LEADER, DISPATCHER, FOLLOWER],
    });
    const {invoker} = deployment.attachInvoker({tunables: ACTIVATION_TUNABLES});

    const {failure, resultJson} =
      await invokeDirectCall(invoker, directCallRequest());

    assert.equal(failure, null, failure?.message);
    assert.equal(resultJson, SINGLE_SHARD_RESULT_JSON);
    assert.deepEqual(deployment.readActivationLeaseNodes(), [NEW_LEADER]);
    assert.deepEqual(deployment.runCounts(), {
      [DISPATCHER]: 0, [FOLLOWER]: 0, [NEW_LEADER]: 1, [STALE_LEADER]: 0,
    });
    assert.equal(deployment.deliveries.filter(
      (delivery) => delivery.nodeId === STALE_LEADER).length, 0);
  });
});

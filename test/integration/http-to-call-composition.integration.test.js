/**
 * Multi-node HTTP-to-call composition proof: one combined service-cell
 * component (handle-request + run + reduce) deployed twice over the
 * shared two-node production composition — call Cells on BOTH nodes
 * (partitions split across them), plus a request Cell driven through the
 * REAL ServiceRuntimeLifecycle + WasmComponentDriver whose
 * RequestCellCallBridge is attached by the REAL attachCallCellInvoker
 * bootstrap module (wasmComponentDriver + the REAL
 * RuntimeAccessPolicyOwner reading a real CONFIG-row v2 calls policy).
 *
 * Proves: the request handler's bridged callBinding reaches the one
 * CallCellInvoker and returns the reduced JSON as the HTTP response;
 * two shard runs genuinely overlap across the nodes (rendezvous
 * barrier); raw shard rows never cross the router; the inner call runs
 * under the system-owned child identity `<outer>#call-1`; an undeclared
 * target surfaces to the guest as typed target_not_allowed before any
 * dispatch; outer replay through the durable invocation fence returns
 * the journaled response without re-running the inner call; and one
 * injected shard failure yields no visible reduce result. The request
 * Cell composition (combined guest, journal, policy owner) is shared with
 * the partition-fence re-plan witness through
 * http-to-call-request-cell-fixture.js.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {TABLES} from '../../src/constants/index.js';
import {
  DECLARED_TABLE,
  EXPECTED_RESULT_JSON,
  NODE_A,
  NODE_B,
  TOP_N,
  composeTwoNodeDeployment,
} from './call-cell-two-node-deployment-fixture.js';
import {
  buildHttpInvocation,
  componentizeCombinedGuest,
  composeOutboundCallPolicy,
  composeRequestCell,
} from './http-to-call-request-cell-fixture.js';

const HTTP_STATUS_OK = 200;
const HTTP_STATUS_FORBIDDEN = 403;
const TARGET_NOT_ALLOWED_CODE = 'target_not_allowed';
const UNDECLARED_TARGET = 'undeclared-target';
const OUTER_INVOCATION = Object.freeze({
  FAILED_SHARD: 'http-to-call-outer-shard-failure',
  PRIMARY: 'http-to-call-outer-primary',
  UNDECLARED: 'http-to-call-outer-undeclared',
});
const CHILD_CALL_SUFFIX = '#call-1';
const BARRIER_TIMEOUT_MS = 15000;
const PARALLEL_LIMIT = 2;
const INJECTED_SHARD_FAILURE = 'injected shard failure';

function runCounts(nodes) {
  return Object.fromEntries(
    Object.entries(nodes).map(([nodeId, node]) =>
      [nodeId, node.runtimeInvocationOwner.invocations.run.length]));
}

function recordedInvocationIds(nodes, exportName) {
  return Object.values(nodes)
    .flatMap((node) => node.runtimeInvocationOwner.invocations[exportName])
    .map((entry) => entry.invocationId)
    .sort();
}

function readCoordinationRows(partitionStores) {
  const slots = partitionStores.databases
    .get(`${TABLES.CALL_CELL_REDUCE_SLOTS}-p1`)
    .prepare(`SELECT * FROM ${TABLES.CALL_CELL_REDUCE_SLOTS}`)
    .all();
  const results = partitionStores.databases
    .get(`${TABLES.CALL_CELL_REDUCE_RESULTS}-p1`)
    .prepare(`SELECT * FROM ${TABLES.CALL_CELL_REDUCE_RESULTS}`)
    .all();
  return {results, slots};
}

describe('HTTP-to-call composition across two production nodes', () => {
  it('bridges handle-request through the one CallCellInvoker with ' +
    'overlapping shard runs, child identity, typed refusal, durable ' +
    'replay, and no visible result on shard failure',
  async (testContext) => {
    // Cross-node rendezvous barrier plus a per-node failure switch on
    // the receiver-side run seam.
    const control = {
      barrierArmed: false,
      entered: [],
      failNode: null,
      waiters: [],
    };
    const onRunEntered = async (nodeId) => {
      if (control.failNode === nodeId) {
        throw new Error(INJECTED_SHARD_FAILURE);
      }
      if (!control.barrierArmed) return;
      control.entered.push(nodeId);
      if (control.entered.length >= 2) {
        for (const release of control.waiters) release();
        control.waiters = [];
        return;
      }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(
            'no overlap: the second shard run never entered while the ' +
            'first was parked'));
        }, BARRIER_TIMEOUT_MS);
        timer.unref?.();
        control.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    const componentBytes = await componentizeCombinedGuest();
    const {attachInvoker, messageRouter, nodes, partitionStores,
      systemTableCache} = await composeTwoNodeDeployment(testContext, {
      componentBytesProvider: () => componentBytes,
      onRunEntered,
    });
    const {driver, lifecycle, replica} =
      await composeRequestCell(testContext, componentBytes);

    // Production attachment: the SAME call composes the invoker AND
    // injects the RequestCellCallBridge into the real driver against
    // the REAL RuntimeAccessPolicyOwner reading the CONFIG-row policy.
    const policyOwner = composeOutboundCallPolicy(systemTableCache);
    attachInvoker({
      runtimeAccessPolicyOwner: policyOwner,
      tunables: {maxConcurrentShardRuns: PARALLEL_LIMIT},
      wasmComponentDriver: driver,
    });

    const prepared = await lifecycle.prepare(replica, {});
    assert.equal(prepared.status, 'ready', prepared.error);
    const started = await lifecycle.start(replica);
    assert.equal(started.status, 'running', started.error);

    // 1. The composed path: HTTP-shaped request -> handle-request ->
    // bridged callBinding -> run beside both partitions (overlapping)
    // -> reduce -> the reduced JSON as the HTTP response body.
    control.barrierArmed = true;
    const invocation = buildHttpInvocation(
      OUTER_INVOCATION.PRIMARY, {topN: TOP_N});
    const first = await lifecycle.invoke(replica, invocation);
    control.barrierArmed = false;
    assert.equal(first.journaled, true);
    assert.equal(first.replayed, false);
    const response = JSON.parse(first.value);
    assert.equal(response.status, HTTP_STATUS_OK, first.value);
    assert.equal(response.body, EXPECTED_RESULT_JSON,
      'the HTTP response body is the reduced distributed result');
    assert.deepEqual([...control.entered].sort(),
      [NODE_A, NODE_B].sort(),
      'both partition-host nodes entered run while the barrier held');
    assert.deepEqual(runCounts(nodes), {[NODE_A]: 1, [NODE_B]: 1},
      'each shard run executed on its partition host node');
    assert.deepEqual(
      messageRouter.partitionQueryDeliveries
        .filter((partitionId) => partitionId.startsWith(DECLARED_TABLE)),
      [],
      'raw shard rows never crossed the router before run',
    );

    // 2. System-owned child identity on real shard/reduce invocations and
    // zero durable SQL coordination rows for unkeyed nested #call- work.
    const childInvocationId =
      `${OUTER_INVOCATION.PRIMARY}${CHILD_CALL_SUFFIX}`;
    assert.deepEqual(
      recordedInvocationIds(nodes, 'run'),
      [`${childInvocationId}#slot-1`, `${childInvocationId}#slot-2`],
      'every shard run carries the system-owned child invocation id',
    );
    assert.deepEqual(
      recordedInvocationIds(nodes, 'reduce'),
      [`${childInvocationId}#reduce`],
      'the reduce invocation carries the system-owned child identity',
    );
    const coordination = readCoordinationRows(partitionStores);
    assert.equal(coordination.slots.length, 0,
      'unkeyed nested #call- coordination leaves zero durable SQL slot rows');
    assert.equal(coordination.results.length, 0,
      'unkeyed nested #call- coordination leaves zero durable SQL result rows');

    // 3. Outer replay through the durable invocation fence: the SAME
    // invocation identity returns the journaled response and the inner
    // call does not run again.
    const replayed = await lifecycle.invoke(replica, invocation);
    assert.equal(replayed.replayed, true,
      'the second identical invocation is served from the journal');
    assert.equal(replayed.value, first.value,
      'the replayed response is identical to the journaled response');
    assert.deepEqual(runCounts(nodes), {[NODE_A]: 1, [NODE_B]: 1},
      'replay executed zero additional shard runs');
    assert.deepEqual(
      recordedInvocationIds(nodes, 'reduce'),
      [`${childInvocationId}#reduce`],
      'replay executed zero additional reduce invocations',
    );

    // 4. Undeclared target: refused by the durable outbound-call policy
    // BEFORE dispatch, surfaced to the guest as the typed
    // target_not_allowed binding-call-error, mapped by the guest to 403.
    const refused = await lifecycle.invoke(replica, buildHttpInvocation(
      OUTER_INVOCATION.UNDECLARED,
      {target: UNDECLARED_TARGET, topN: TOP_N},
    ));
    const refusedResponse = JSON.parse(refused.value);
    assert.equal(refusedResponse.status, HTTP_STATUS_FORBIDDEN,
      refused.value);
    assert.equal(JSON.parse(refusedResponse.body).code,
      TARGET_NOT_ALLOWED_CODE);
    assert.deepEqual(runCounts(nodes), {[NODE_A]: 1, [NODE_B]: 1},
      'the undeclared target never dispatched a shard run');
    assert.deepEqual(
      recordedInvocationIds(nodes, 'reduce'),
      [`${childInvocationId}#reduce`],
      'the refusal never invoked reduce',
    );

    // 5. One injected shard failure prevents reduce: no reduce invocation
    // or visible result for that invocation's child id, and the guest
    // surfaces a typed non-200 failure instead of a fabricated result.
    control.failNode = NODE_B;
    const failed = await lifecycle.invoke(replica, buildHttpInvocation(
      OUTER_INVOCATION.FAILED_SHARD, {topN: TOP_N}));
    control.failNode = null;
    const failedResponse = JSON.parse(failed.value);
    assert.notEqual(failedResponse.status, HTTP_STATUS_OK,
      'a shard failure never yields a 200 result');
    assert.equal(typeof JSON.parse(failedResponse.body).code, 'string');
    assert.deepEqual(
      recordedInvocationIds(nodes, 'reduce'),
      [`${childInvocationId}#reduce`],
      'incomplete partials never invoked reduce or produced a visible result',
    );
    const afterFailure = readCoordinationRows(partitionStores);
    assert.equal(afterFailure.results.length, 0,
      'nested invocations never leak durable SQL result rows on failure');
  });
});

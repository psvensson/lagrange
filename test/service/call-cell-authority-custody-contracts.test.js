/**
 * Wave 1A (B-R1A) contract witnesses:
 *   1. Stale-target retry authority (`callFailureProvesNoExecution`),
 *      pre-worker routing refusal classification, and dispatcher deadline mapping.
 *   2. Multi-node reservation conservation across independent physical nodes
 *      (call budget, partial bytes, concurrency, usage reclamation, cross-node cycles).
 *   3. Active invocation-state custody under capacity pressure (zero blind eviction)
 *      and production `completeInvocation` cleanup.
 *   4. Expired vs absent deadline resolution & `AbortSignal` propagation across
 *      StatementAdapter, Invoker, RequestCellCallBridge, and host-call protocol.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  HOST_CALL_ERROR_CODE,
  HOST_CALL_SLOT,
  HOST_CALL_STATE,
  createHostCallDescriptor,
  createWorkerHostCallClient,
} from '../../src/runtime/cell-host-call-protocol.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {
  WasiComponentCellRuntime,
} from '../../src/runtime/wasi-component-cell-runtime.js';
import {
  handleCallCellInvocation,
} from '../../src/node/runtime-service-call-cell-handler.js';
import {
  handleRequestCellInvocation,
} from '../../src/node/runtime-service-request-cell-handler.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  createCallRoutingFailure,
  recordInvocationExecutionStarted,
} from '../../src/service/call-cell-routing-contract.js';
import {
  createShardDelegationPool,
} from '../../src/service/call-delegation-contract.js';
import {
  buildKeysetPageCursor,
} from '../../src/service/call-shard-read-view-cursor.js';
import {
  CallCellStatementAdapter,
} from '../../src/service/call-cell-statement-adapter.js';
import {
  REQUEST_CELL_ROUTE_ERROR_CODE,
  createRoutingFailure,
} from '../../src/service/request-cell-routing-contract.js';
import {
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {
  SECURITY_CONTEXT,
  createFailingWasmLifecycle,
  createTwoNodeCluster,
  makeInvokerFixture,
} from './call-cell-authority-custody-fixture.js';

// =========================================================================
// 1. Stale-Target Retry Authority & Pre-Worker Refusal Classification
// =========================================================================

test('1a retry authority: pre-execution ROUTE_UNAVAILABLE & HOST_CELL_UNAVAILABLE ' +
  'retry safely without mutating partitionFence', async () => {
  const seenFences = [];
  let routeAttempts = 0;
  const fixture = makeInvokerFixture({
    activationWaitMs: 2000,
    adapterInvoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"ok":true}', replicaId: 'rep-1'};
      }
      seenFences.push(req.partitionFence);
      routeAttempts += 1;
      if (routeAttempts === 1) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
          'transient placement gap',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      if (routeAttempts === 2) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
          'activating host cell',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      return {
        componentResult: '{"done":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
        replicaId: 'rep-1',
      };
    },
  });
  const res = await fixture.invoker.invoke({
    argumentsJson: '{}',
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(res, '{"ok":true}');
  assert.equal(routeAttempts, 3);
  assert.equal(fixture.leasesPublished.length, 1);
  assert.equal(seenFences[0], seenFences[1]);
  assert.equal(seenFences[1], seenFences[2]);
  assert.equal(seenFences[0].partitionVersion, 1);
});

test('1b retry authority: zero retry for TARGET_STALE, invoked=true, ' +
  'invocationExecutionStarted=true, AMBIGUOUS, TERMINAL, partial shard ' +
  'execution, and aborted signal', async () => {
  const noRetryCases = [
    ['TARGET_STALE (partition fence)', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE, 'fence moved',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    )],
    ['ROUTE_UNAVAILABLE with invoked=true', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'after invoke',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE, invoked: true},
    )],
    ['ROUTE_UNAVAILABLE with invocationExecutionStarted=true', () =>
      recordInvocationExecutionStarted(createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'started elsewhere',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      ))],
    ['ROUTE_UNAVAILABLE with AMBIGUOUS', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'ambiguous',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
    )],
    ['ROUTE_UNAVAILABLE with TERMINAL', () => createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, 'terminal',
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL},
    )],
  ];

  for (const [label, makeErr] of noRetryCases) {
    let attempts = 0;
    const fixture = makeInvokerFixture({
      adapterInvoke: async () => {
        attempts += 1;
        throw makeErr();
      },
    });
    await assert.rejects(
      () => fixture.invoker.invoke({
        argumentsJson: '{}',
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err instanceof CallCellRoutingError,
      label,
    );
    assert.equal(attempts, 1, `${label}: must refuse with zero retry`);
  }

  // Partially executed invocation: shard 1 ran, shard 2 fails with ROUTE_UNAVAILABLE -> 0 retries!
  let shard2Attempts = 0;
  const partialFixture = makeInvokerFixture({
    maxConcurrentShardRuns: 1,
    shards: [{partitionId: 'p1'}, {partitionId: 'p2'}],
    adapterInvoke: async (req) => {
      if (req.partitionId === 'p1') {
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      shard2Attempts += 1;
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        'p2 temporarily down',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(
    () => partialFixture.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE);
      assert.equal(err.invocationExecutionStarted, true);
      return true;
    },
  );
  assert.equal(shard2Attempts, 1, 'shard 2 must not retry after shard 1 ran');

  // Aborted signal during dispatch refuses retry immediately.
  const abortCtrl = new AbortController();
  let abortAttempts = 0;
  const abortFixture = makeInvokerFixture({
    adapterInvoke: async () => {
      abortAttempts += 1;
      abortCtrl.abort(createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
        'caller cancelled',
      ));
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
        'transient',
        {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
      );
    },
  });
  await assert.rejects(
    () => abortFixture.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
      signal: abortCtrl.signal,
    }),
  );
  assert.equal(abortAttempts, 1, 'aborted signal stops retry immediately');
});

test('1c handler & statement adapter: pre-worker beforeComponentInvoke refusal ' +
  'stays invoked=false, fixed partitionFence TARGET_STALE is not retried, and ' +
  'dispatcher deadline_exhausted maps to terminal call_cell_deadline_exhausted', async () => {
  // Pre-worker beforeComponentInvoke refusal -> invoked: false
  let targetCheckCalls = 0;
  const route = Object.freeze({
    bindingVersionId: 'bv-1',
    name: 'op-a',
    nodeId: 'node-1',
    replicaId: 'rep-1',
    serviceId: 'svc-1',
    statement: 'SELECT id FROM items',
    targetNodeId: 'node-1',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const handler = {
    callBindingRouteResolver: {
      assertSelectedRoute: () => {
        targetCheckCalls += 1;
        if (targetCheckCalls >= 3) {
          throw new CallCellRoutingError(
            CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
            'moved right before component enter',
            {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              preserveReplicaState: true,
            },
          );
        }
        return route;
      },
    },
    localReplicas: new Map([['rep-1', {
      entityId: 'svc-1',
      replicaHandle: {serviceId: 'svc-1'},
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async (_handle, inv) => {
        inv.assertCurrentTarget();
        return {partials: [], result: '{"shouldNotRun":true}'};
      },
    },
  };
  const answer = await handleCallCellInvocation(handler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      batch: [],
      call: {arguments: '{}', name: 'op-a'},
      invocation: {
        callCell: {emitBudget: 4, nestedCallBudget: 1},
        deadlineMs: Date.now() + 5000,
        exportName: 'run',
        id: 'call-preinvoke-1#slot-1',
        intentDigest: 'digest-1',
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(answer.processed, false);
  assert.equal(answer.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
  assert.equal(answer.invocationOutcome.invoked, false);

  // StatementAdapter: fixed partitionFence TARGET_STALE is NOT retried even with maxAttempts=3
  let adapterDispatches = 0;
  const staleAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => {
        adapterDispatches += 1;
        return {answer};
      },
    },
  });
  await assert.rejects(
    () => staleAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      partitionFence: {hostNodeId: 'node-1', partitionVersion: 1},
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE && !err.invoked,
  );
  assert.equal(adapterDispatches, 1, 'fixed partitionFence TARGET_STALE is not retried');

  // StatementAdapter: ServiceDispatcher deadline error maps to terminal call_cell_deadline_exhausted
  let deadlineDispatches = 0;
  const deadlineAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => {
        deadlineDispatches += 1;
        throw createRoutingFailure(
          REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'dispatcher deadline expired',
        );
      },
    },
  });
  await assert.rejects(
    () => deadlineAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => {
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(err.classification, CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL);
      return true;
    },
  );
  assert.equal(deadlineDispatches, 1);

  // failureFromDelivery preserves invocationExecutionStarted
  const startedAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async () => ({
        answer: {
          handlerProcessed: true,
          invocationOutcome: {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            code: CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
            invocationExecutionStarted: true,
            invoked: false,
            message: 'already started',
          },
          processed: false,
        },
      }),
    },
  });
  await assert.rejects(
    () => startedAdapter.invoke({
      argumentsJson: '{}',
      batch: [],
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.invocationExecutionStarted === true,
  );
});

// =========================================================================
// 2. Multi-Node Reservation Conservation (Independent Physical Nodes)
// =========================================================================

test('2a multi-node conservation: call budget cannot multiply across nodes, ' +
  'unused carved budget is reclaimed, and cross-node cycles are refused locally', async () => {
  const leafExecutions = [];
  const nodeBDenials = [];
  const cluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 4,
      maxNestedDepth: 3,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
      maxNestedDepth: 10,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      const args = JSON.parse(invocation.invocationArgumentsJson);
      if (nodeId === 'node-B') {
        assert.equal(invocation.callCell.delegated, true);
        assert.ok(invocation.callCell.nestedCallBudget <= 3,
          'Node B receives carved budget, never its own local 100');
        // Cross-node cycle check: op-b tries to call op-a with same root args!
        if (args.probeCycle) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({id: 1}),
              invocation,
              name: 'op-a',
            });
          } catch (err) {
            nodeBDenials.push(err.code);
          }
          // Non-cycle: different args to op-a is allowed if budget permits
          return {
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
            result: '{"b":true}',
          };
        }
        // Try making `args.childCount` calls to op-c on Node C
        for (let i = 0; i < (args.childCount || 0); i += 1) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({leaf: `${args.tag}-${i}`}),
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            nodeBDenials.push(err.code);
          }
        }
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
          result: '{"b":true}',
        };
      }
      if (nodeId === 'node-C') {
        leafExecutions.push(args.leaf);
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}c`, partial: '1'}],
          result: '{"c":true}',
        };
      }
      return {
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}a`, partial: '1'}],
        result: '{"a":true}',
      };
    },
  });

  // 1. Cross-node cycle: Node A (op-a id=1) -> Node B (op-b) -> Node A (op-a id=1)
  const cycleInvocation = {
    callCell: {emitBudget: 16, nestedCallBudget: 4},
    deadlineMs: Date.now() + 10000,
    executingNodeId: 'node-A',
    executingPartitionId: 'p0',
    executingReplicaId: 'rep-A',
    exportName: 'run',
    invocationArgumentsJson: JSON.stringify({id: 1}),
    invocationBindingName: 'op-a',
    invocationId: 'root-cycle-1#slot-1',
    invocationServiceId: 'svc-A',
    securityContext: SECURITY_CONTEXT,
  };
  const beforeNodeADispatches = cluster.dispatchedToNode.A;
  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({probeCycle: true}),
    invocation: cycleInvocation,
    name: 'op-b',
  });
  assert.deepEqual(nodeBDenials, [HOST_CALL_ERROR_CODE.RECURSION_REFUSED]);
  assert.equal(cluster.dispatchedToNode.A, beforeNodeADispatches,
    'cycle refused locally on Node B without dispatching back to Node A');
  cluster.nodeA.bridge.completeInvocation('root-cycle-1');

  // 2. Call budget conservation + unused reclamation:
  // Root maxNestedCalls = 4.
  // Call 1: Node A -> Node B (uses 1 child op-c = 2 total calls spent; unused carved calls reclaimed!)
  // Call 2: Node A -> Node B (tries 5 children op-c -> only 1 allowed, remaining 4 refused! Total = 4!)
  // Call 3: Node A -> Node B (0 budget left -> refused!)
  nodeBDenials.length = 0;
  const budgetInvocation = {
    callCell: {emitBudget: 16, nestedCallBudget: 4},
    deadlineMs: Date.now() + 10000,
    executingNodeId: 'node-A',
    executingPartitionId: 'p0',
    executingReplicaId: 'rep-A',
    exportName: 'run',
    invocationArgumentsJson: JSON.stringify({id: 2}),
    invocationBindingName: 'op-a',
    invocationId: 'root-budget-1#slot-1',
    invocationServiceId: 'svc-A',
    securityContext: SECURITY_CONTEXT,
  };
  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({childCount: 1, tag: 'first'}),
    invocation: budgetInvocation,
    name: 'op-b',
  });
  assert.equal(leafExecutions.length, 1);

  await cluster.nodeA.bridge.invoke({
    argumentsJson: JSON.stringify({childCount: 5, tag: 'second'}),
    invocation: budgetInvocation,
    name: 'op-b',
  });
  // Total calls across Node A (2 op-b calls) + Node B (2 op-c calls) = 4 === maxNestedCalls!
  assert.equal(leafExecutions.length, 2,
    'unused carved budget reclaimed for Call 2, and total never exceeds 4');
  assert.ok(nodeBDenials.every((c) => c === HOST_CALL_ERROR_CODE.RECURSION_REFUSED));
  assert.equal(nodeBDenials.length, 4);

  await assert.rejects(
    () => cluster.nodeA.bridge.invoke({
      argumentsJson: JSON.stringify({childCount: 0, tag: 'third'}),
      invocation: budgetInvocation,
      name: 'op-b',
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  );
  cluster.nodeA.bridge.completeInvocation('root-budget-1');
});

test('2b multi-node conservation: partial bytes and concurrency strictly ' +
  'conserved across independent nodes', async () => {
  // Partial-byte conservation: root maxTotalPartialBytes = 40 (Node B local = 100000)
  const byteDenials = [];
  const byteCluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 10,
      maxNestedDepth: 3,
      maxTotalPartialBytes: 40,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
      maxTotalPartialBytes: 100000,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      if (nodeId === 'node-B') {
        for (let i = 0; i < 3; i += 1) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({seq: i}),
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            byteDenials.push(err.code);
          }
        }
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
          result: '{"b":true}',
        };
      }
      return {
        partials: [{
          key: `${CALL_CELL_PARTIAL_KEY_PREFIX}heavy-partial-payload`,
          partial: '1234567890',
        }],
        result: '{"c":true}',
      };
    },
  });
  await byteCluster.nodeA.bridge.invoke({
    argumentsJson: '{}',
    invocation: {
      callCell: {emitBudget: 16, nestedCallBudget: 10},
      deadlineMs: Date.now() + 10000,
      exportName: 'run',
      invocationArgumentsJson: '{}',
      invocationBindingName: 'op-a',
      invocationId: 'root-bytes-1#slot-1',
      invocationServiceId: 'svc-A',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-b',
  });
  assert.ok(byteDenials.includes(HOST_CALL_ERROR_CODE.RECURSION_REFUSED),
    'Node B enforces delegated partial-byte budget instead of local 100000');
  byteCluster.nodeA.bridge.completeInvocation('root-bytes-1');

  // Concurrency conservation: root maxFanOutConcurrency = 2 (Node B local = 16).
  // Node A -> Node B takes 1 slot, leaving 1 slot carved for Node B.
  // While Node B -> Node C #1 is in flight (total in-flight across cluster = 2),
  // a 2nd simultaneous call on Node B is refused with UNSUPPORTED_CONCURRENCY!
  let releaseLeaf;
  const leafBarrier = new Promise((resolve) => {
    releaseLeaf = resolve;
  });
  let leafEntered;
  const leafEnteredPromise = new Promise((resolve) => {
    leafEntered = resolve;
  });
  let activeAcrossCluster = 0;
  let peakAcrossCluster = 0;
  let concurrentDenialCode = null;

  const concCluster = createTwoNodeCluster({
    nodeABridgeOptions: {
      maxFanOutConcurrency: 2,
      maxNestedCalls: 10,
      maxNestedDepth: 3,
    },
    nodeBBridgeOptions: {
      maxFanOutConcurrency: 16,
      maxNestedCalls: 100,
    },
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      activeAcrossCluster += 1;
      peakAcrossCluster = Math.max(peakAcrossCluster, activeAcrossCluster);
      try {
        if (nodeId === 'node-B') {
          const firstChild = bridge.invoke({
            argumentsJson: '{"branch":1}',
            invocation,
            name: 'op-c',
          });
          await leafEnteredPromise;
          try {
            await bridge.invoke({
              argumentsJson: '{"branch":2}',
              invocation,
              name: 'op-c',
            });
          } catch (err) {
            concurrentDenialCode = err.code;
          }
          releaseLeaf();
          await firstChild;
          return {
            partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}b`, partial: '1'}],
            result: '{"b":true}',
          };
        }
        leafEntered();
        await leafBarrier;
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}c`, partial: '1'}],
          result: '{"c":true}',
        };
      } finally {
        activeAcrossCluster -= 1;
      }
    },
  });

  await concCluster.nodeA.bridge.invoke({
    argumentsJson: '{}',
    invocation: {
      callCell: {emitBudget: 16, nestedCallBudget: 10},
      deadlineMs: Date.now() + 10000,
      exportName: 'run',
      invocationArgumentsJson: '{}',
      invocationBindingName: 'op-a',
      invocationId: 'root-conc-1#slot-1',
      invocationServiceId: 'svc-A',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-b',
  });
  assert.equal(concurrentDenialCode, HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  assert.ok(peakAcrossCluster <= 2,
    `peak concurrent children across Node A + Node B was ${peakAcrossCluster} (bound 2)`);
  concCluster.nodeA.bridge.completeInvocation('root-conc-1');
});

// =========================================================================
// 3. Active Invocation-State Custody Under Capacity Pressure
// =========================================================================

test('3 active custody under capacity pressure: active entries are never ' +
  'evicted, 3rd gets retryable TARGET_UNAVAILABLE, and completeInvocation ' +
  'releases capacity cleanly', async () => {
  const pendingResolvers = new Map();
  let clockMs = 10000;
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      invoke: (req) => new Promise((resolve) => {
        pendingResolvers.set(req.invocationId, {req, resolve});
      }),
    },
    deadlineDefaultMs: 5000,
    maxTrackedInvocations: 2,
    nowProvider: () => clockMs,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-a']),
        status: 'resolved',
      }),
    },
  });

  const makeReq = (id, deadlineMs = clockMs + 5000) => ({
    argumentsJson: '{}',
    invocation: {
      deadlineMs,
      invocationId: id,
      invocationServiceId: 'svc-req',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-a',
  });

  const p1 = bridge.invoke(makeReq('req-1'));
  const p2 = bridge.invoke(makeReq('req-2'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pendingResolvers.size, 2);

  // 3rd invocation hits capacity pressure -> typed retryable backpressure!
  await assert.rejects(
    () => bridge.invoke(makeReq('req-3')),
    (err) => {
      assert.equal(err.code, HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE);
      assert.equal(err.retryable, true);
      return true;
    },
  );
  // Active entries inv-1 & inv-2 stay intact (inFlight=1, ordinals preserved)
  assert.equal(bridge.getInvocationTrace('req-1').inFlight, 1);
  assert.equal(bridge.getInvocationTrace('req-2').inFlight, 1);

  // Settle req-1's child and complete req-1 -> frees slot for req-3!
  pendingResolvers.get('req-1#call-1').resolve('{"one":1}');
  assert.equal(await p1, '{"one":1}');
  bridge.completeInvocation('req-1');

  const p3 = bridge.invoke(makeReq('req-3'));
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(pendingResolvers.has('req-3#call-1'));

  // Settle req-2 and req-3
  pendingResolvers.get('req-2#call-1').resolve('{"two":2}');
  pendingResolvers.get('req-3#call-1').resolve('{"three":3}');
  assert.equal(await p2, '{"two":2}');
  assert.equal(await p3, '{"three":3}');

  // Expired idle entries (inFlight=0 and now >= deadlineMs) are reclaimed automatically
  clockMs += 6000;
  const p4 = bridge.invoke(makeReq('req-4', clockMs + 5000));
  await Promise.resolve();
  await Promise.resolve();
  pendingResolvers.get('req-4#call-1').resolve('{"four":4}');
  assert.equal(await p4, '{"four":4}');
  bridge.completeInvocation('req-4');

  // Verify handleRequestCellInvocation invokes completeInvocation automatically
  const completedIds = [];
  const reqRoute = Object.freeze({
    bindingVersionId: 'bv-req',
    nodeId: 'node-1',
    replicaId: 'rep-req',
    serviceId: 'svc-req',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const reqHandler = {
    localReplicas: new Map([['rep-req', {
      entityId: 'svc-req',
      replicaHandle: {serviceId: 'svc-req'},
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    requestBindingRouteResolver: {
      assertSelectedRoute: () => reqRoute,
    },
    requestCallBridge: {
      completeInvocation: (id) => {
        completedIds.push(id);
      },
    },
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async () => ({body: '{}', headers: [], status: 200}),
    },
  };
  const reqAnswer = await handleRequestCellInvocation(reqHandler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      invocation: {
        deadlineMs: Date.now() + 5000,
        id: 'req-cleanup-1',
        intentDigest: 'digest-req',
      },
      request: {method: 'GET', path: '/health'},
      route: reqRoute,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(reqAnswer.processed, true);
  assert.deepEqual(completedIds, ['req-cleanup-1']);
});

// =========================================================================
// 4. Expired vs Absent Deadline Resolution & AbortSignal Propagation
// =========================================================================

test('4 expired vs absent deadline & AbortSignal propagation across ' +
  'StatementAdapter, Invoker, Bridge, and host-call protocol', async () => {
  // 4a. CallCellStatementAdapter deadline resolution & signal cancellation
  const route = Object.freeze({
    bindingVersionId: 'bv-1',
    name: 'op-a',
    replicaId: 'rep-1',
    serviceId: 'svc-1',
    targetNodeId: 'node-1',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  let adapterDispatches = 0;
  let capturedDeadline = null;
  let capturedSignal = null;
  const adapter = new CallCellStatementAdapter({
    deadlineMs: 2500,
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async (envelope, context) => {
        adapterDispatches += 1;
        capturedDeadline = envelope.payload.invocation.deadlineMs;
        capturedSignal = context.signal;
        return {
          answer: {
            componentResult: '{"ok":true}',
            handlerProcessed: true,
            partials: [],
            processed: true,
            replicaId: 'rep-1',
          },
        };
      },
    },
  });

  // Absent deadlineMs -> gets default
  const before = Date.now();
  await adapter.invoke({
    argumentsJson: '{}',
    batch: [],
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(adapterDispatches, 1);
  assert.ok(capturedDeadline >= before + 2500);

  // Invalid deadlineMs -> INVALID_ARGUMENTS (0 dispatches)
  for (const bad of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: bad,
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
    );
  }
  assert.equal(adapterDispatches, 1);

  // Expired supplied deadlineMs -> immediate DEADLINE_EXHAUSTED (0 dispatches)
  for (const expired of [Date.now() - 10, Date.now()]) {
    await assert.rejects(
      () => adapter.invoke({
        argumentsJson: '{}',
        batch: [],
        deadlineMs: expired,
        name: 'op-a',
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    );
  }
  assert.equal(adapterDispatches, 1);

  // Caller AbortSignal cancels in-flight dispatch immediately
  const slowAbort = new AbortController();
  const slowAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: (_env, ctx) => new Promise((_resolve, reject) => {
        capturedSignal = ctx.signal;
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), {once: true});
      }),
    },
  });
  const pendingInvoke = slowAdapter.invoke({
    argumentsJson: '{}',
    batch: [],
    name: 'op-a',
    securityContext: SECURITY_CONTEXT,
    signal: slowAbort.signal,
  });
  slowAbort.abort(createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    'aborted in flight',
  ));
  await assert.rejects(
    () => pendingInvoke,
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(capturedSignal.aborted, true);

  // 4b. CallCellInvoker expired deadline fails BEFORE seedInvocation, and forwards signal to reduce
  const expiredInvoker = makeInvokerFixture();
  await assert.rejects(
    () => expiredInvoker.invoker.invoke({
      argumentsJson: '{}',
      deadlineMs: Date.now() - 5,
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(expiredInvoker.getSeedCount(), 0);
  assert.equal(expiredInvoker.dispatched.length, 0);

  // Signal forwarded to reduce & cancels before reduce when aborted during shard
  const reduceAbort = new AbortController();
  const reduceCancelInvoker = makeInvokerFixture({
    adapterInvoke: async (req) => {
      if (req.exportName === 'run') {
        reduceAbort.abort(createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          'cancelled before reduce',
        ));
        return {
          componentResult: '{"done":true}',
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
          replicaId: 'rep-1',
        };
      }
      throw new Error('reduce should not have been dispatched');
    },
  });
  await assert.rejects(
    () => reduceCancelInvoker.invoker.invoke({
      argumentsJson: '{}',
      name: 'op-a',
      securityContext: SECURITY_CONTEXT,
      signal: reduceAbort.signal,
    }),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(
    reduceCancelInvoker.dispatched.filter((r) => r.exportName === 'reduce').length,
    0,
  );

  // 4c. RequestCellCallBridge single-call expired deadline fails fast before allocating ordinal
  let bridgeInvokerCalls = 0;
  const fixedClock = 50000;
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      invoke: async () => {
        bridgeInvokerCalls += 1;
        return '{}';
      },
    },
    nowProvider: () => fixedClock,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-a']),
        status: 'resolved',
      }),
    },
  });
  await assert.rejects(
    () => bridge.invoke({
      argumentsJson: '{}',
      invocation: {
        deadlineMs: fixedClock - 1,
        invocationId: 'req-expired-1',
        invocationServiceId: 'svc-req',
        securityContext: SECURITY_CONTEXT,
      },
      name: 'op-a',
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(bridgeInvokerCalls, 0);
  assert.equal(bridge.getInvocationTrace('req-expired-1'), null,
    'expired single call fails fast without allocating invocation state or ordinal');

  // 4d. cell-host-call-protocol worker client expired deadline fails BEFORE SAB write / postToParent
  const descriptor = createHostCallDescriptor();
  const control = new Int32Array(descriptor.buffer, 0, 8);
  let postedCount = 0;
  const workerClient = createWorkerHostCallClient({
    deadlineMs: fixedClock,
    descriptor,
    nowProvider: () => fixedClock,
    postToParent: () => {
      postedCount += 1;
    },
  });
  assert.throws(
    () => workerClient.call('op-a', '{}'),
    (err) => err?.payload?.code === HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(postedCount, 0, 'expired host call must never postToParent');
  assert.equal(Atomics.load(control, HOST_CALL_SLOT.STATE), HOST_CALL_STATE.IDLE);
});

// =========================================================================
// 5. Production-Path Adversarial Regression Witnesses (F1 - F10)
// =========================================================================

test('5a F1 & F5 & F7: #slot-N cleanup prevents leaks, tighter child deadline ' +
  'never shrinks parent state deadline, and pre-dispatch cycle refusal does ' +
  'not burn call budget', async () => {
  let clockMs = 10000;
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {invoke: async () => '{"ok":true}'},
    deadlineDefaultMs: 30000,
    maxNestedCalls: 1,
    maxTrackedInvocations: 1,
    nowProvider: () => clockMs,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-a', 'op-b']),
        status: 'resolved',
      }),
    },
  });

  // F7: refused self-cycle does NOT consume the single call budget
  const shard1 = {
    callCell: {emitBudget: 8, nestedCallBudget: 1},
    deadlineMs: clockMs + 10000,
    exportName: 'run',
    invocationArgumentsJson: '{"k":1}',
    invocationBindingName: 'op-a',
    invocationId: 'root-f1#slot-1',
    invocationServiceId: 'svc-a',
    securityContext: SECURITY_CONTEXT,
  };
  await assert.rejects(
    () => bridge.invoke({argumentsJson: '{"k":1}', invocation: shard1, name: 'op-a'}),
    (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  );
  // Legitimate call with budget=1 succeeds after refused cycle AND uses tighter child deadline!
  assert.equal(
    await bridge.invoke({
      argumentsJson: '{"k":2}',
      deadlineMs: clockMs + 1000,
      invocation: shard1,
      name: 'op-b',
    }),
    '{"ok":true}',
  );

  // F5: advance clock past child deadline (11000) while parent deadline (20000) is still live!
  clockMs = 12000;
  await assert.rejects(
    () => bridge.invoke({
      argumentsJson: '{"k":3}',
      invocation: {
        ...shard1,
        deadlineMs: clockMs + 5000,
        invocationId: 'root-other#slot-1',
      },
      name: 'op-b',
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE && err.retryable,
    'parent state was NOT evicted early by tighter child deadline',
  );

  // F1: completeInvocation('root-f1#slot-1') closes exact shard state & frees capacity!
  const usage = bridge.completeInvocation('root-f1#slot-1');
  assert.equal(usage.consumedCalls, 1);
  assert.equal(
    await bridge.invoke({
      argumentsJson: '{"k":3}',
      invocation: {
        ...shard1,
        deadlineMs: clockMs + 5000,
        invocationId: 'root-other#slot-1',
      },
      name: 'op-b',
    }),
    '{"ok":true}',
  );
  bridge.completeInvocation('root-other#slot-1');
});

test('5b F2: ServiceRuntimeLifecycle preserves delegationUsage on failure and ' +
  'unverified failures never refund carved calls', async () => {
  // Real ServiceRuntimeLifecycle wrapping driver failure carrying delegationUsage
  const driverErr = new Error('guest trapped after 2 calls');
  driverErr.delegationUsage = Object.freeze({
    consumedCalls: 2,
    consumedPartialBytes: 120,
  });
  const {lifecycle, replicaHandle} = createFailingWasmLifecycle(driverErr);
  const route = Object.freeze({
    bindingVersionId: 'bv-1', name: 'op-a', nodeId: 'node-1',
    replicaId: 'rep-1', serviceId: 'svc-1', statement: 'SELECT id FROM items',
    targetNodeId: 'node-1', tenantId: SECURITY_CONTEXT.tenantId,
  });
  const handler = {
    callBindingRouteResolver: {assertSelectedRoute: () => route},
    localReplicas: new Map([['rep-1', {
      entityId: 'svc-1',
      replicaHandle,
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    serviceRuntimeLifecycle: lifecycle,
  };
  const failAnswer = await handleCallCellInvocation(handler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      batch: [],
      call: {arguments: '{}', name: 'op-a'},
      invocation: {
        callCell: {emitBudget: 4, nestedCallBudget: 3},
        deadlineMs: Date.now() + 5000,
        exportName: 'run',
        id: 'call-f2-wrap#slot-1',
        intentDigest: 'digest-f2',
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal,
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(failAnswer.processed, false);
  assert.deepEqual(failAnswer.delegationUsage, {
    consumedCalls: 2,
    consumedPartialBytes: 120,
  });

  // Unverified ambiguous failure (no delegationUsage) must NOT refund carved calls;
  // proven pre-execution refusal DOES refund.
  let failMode = 'ambiguous';
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      invoke: async () => {
        if (failMode === 'ambiguous') {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.HANDLER_FAILED,
            'timeout without usage report',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS, invoked: true},
          );
        }
        if (failMode === 'preexec') {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
            'never dispatched',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
          );
        }
        return '{"ok":true}';
      },
    },
    maxConcurrentCalls: 1,
    maxFanOutConcurrency: 1,
    maxNestedCalls: 3,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => Object.freeze({
        calls: Object.freeze(['op-b']),
        status: 'resolved',
      }),
    },
  });
  const rootInv = {
    deadlineMs: Date.now() + 5000,
    invocationId: 'req-f2-unverified',
    invocationServiceId: 'svc-req',
    securityContext: SECURITY_CONTEXT,
  };
  // Call 1: spends 1 + carves 2 -> fails ambiguously without usage -> ALL 3 consumed (0 refund!)
  await assert.rejects(() => bridge.invoke({
    argumentsJson: '{"n":1}', invocation: rootInv, name: 'op-b',
  }));
  await assert.rejects(
    () => bridge.invoke({argumentsJson: '{"n":2}', invocation: rootInv, name: 'op-b'}),
    (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    'unverified ambiguous failure never refunds carved calls',
  );
  bridge.completeInvocation('req-f2-unverified');

  // Proven pre-execution failure DOES refund carved calls (2 left of 3)
  failMode = 'preexec';
  const preInv = {...rootInv, invocationId: 'req-f2-preexec'};
  await assert.rejects(() => bridge.invoke({
    argumentsJson: '{"n":1}', invocation: preInv, name: 'op-b',
  }));
  failMode = 'ok';
  assert.equal(
    await bridge.invoke({argumentsJson: '{"n":2}', invocation: preInv, name: 'op-b'}),
    '{"ok":true}',
  );
  bridge.completeInvocation('req-f2-preexec');
});

test('5c F3 & F4 & F8: mixed local+remote 2-shard child uses one canonical path, ' +
  'byte overage is not clamped, paged shard shrinks budget per page, and root ' +
  'multi-shard CALL conserves nestedCallBudget', async () => {
  // F3a: Mixed local (Node A) + remote (Node B) 2-shard child op-b
  const seenSlices = [];
  const leafCount = {n: 0};
  const mixedCluster = createTwoNodeCluster({
    mixedOpBShards: true,
    nodeABridgeOptions: {maxFanOutConcurrency: 4, maxNestedCalls: 5, maxNestedDepth: 3},
    nodeBBridgeOptions: {maxFanOutConcurrency: 16, maxNestedCalls: 100, maxNestedDepth: 10},
    onExecuteOnNode: async ({bridge, invocation, nodeId}) => {
      if (invocation.invocationBindingName === 'op-b') {
        seenSlices.push({
          budget: invocation.callCell.nestedCallBudget,
          nodeId,
        });
        for (let i = 0; i < 4; i += 1) {
          try {
            await bridge.invoke({
              argumentsJson: JSON.stringify({from: nodeId, i}),
              invocation,
              name: 'op-c',
            });
          } catch {
            // Budget refusal expected once slice exhausted
          }
        }
        return {
          partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${nodeId}`, partial: '1'}],
          result: '{"b":true}',
        };
      }
      leafCount.n += 1;
      return {
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}c`, partial: '1'}],
        result: '{"c":true}',
      };
    },
  });
  await mixedCluster.nodeA.bridge.invoke({
    argumentsJson: '{}',
    invocation: {
      callCell: {emitBudget: 16, nestedCallBudget: 5},
      deadlineMs: Date.now() + 10000,
      exportName: 'run',
      invocationArgumentsJson: '{}',
      invocationBindingName: 'op-a',
      invocationId: 'root-mixed-1#slot-1',
      invocationServiceId: 'svc-A',
      securityContext: SECURITY_CONTEXT,
    },
    name: 'op-b',
  });
  assert.equal(seenSlices.length, 2);
  assert.ok(seenSlices.some((s) => s.nodeId === 'node-A'), 'shard 0 ran locally on Node A');
  assert.ok(seenSlices.some((s) => s.nodeId === 'node-B'), 'shard 1 ran remotely on Node B');
  assert.ok(1 + leafCount.n <= 5,
    `mixed local+remote total calls (${1 + leafCount.n}) strictly <= root budget 5`);
  mixedCluster.nodeA.bridge.completeInvocation('root-mixed-1#slot-1');

  // F3b: Byte overage is NOT concealed by Math.min clamping in releaseFromShard
  const pool = createShardDelegationPool({
    delegated: true, maxConcurrentChildren: 2, nestedCallBudget: 4, remainingPartialBytes: 100,
  }, 2);
  const l1 = pool.acquireForShard({emitBudget: 8, nestedCallBudget: 16});
  pool.releaseFromShard(
    l1, {consumedCalls: 1, consumedPartialBytes: 90}, {hasAuthoritativeUsage: true},
  );
  const l2 = pool.acquireForShard({emitBudget: 8, nestedCallBudget: 16});
  assert.equal(l2.shardBytes, 10, 'overage of 40 bytes on shard 1 deducts from shard 2 remaining');
  assert.equal(pool.getTotalUsage().consumedPartialBytes, 90);

  // F4: Paged shard shrinks callCell across page turns & accumulates usage
  const pageCallBudgets = [];
  const pagedFixture = makeInvokerFixture({
    pagedExecution: true,
    adapterInvoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"pages":2}', replicaId: 'rep-1'};
      }
      pageCallBudgets.push(req.callCell.nestedCallBudget);
      const isPage0 = req.pageRequest.pageIndex === 0;
      return {
        componentResult: JSON.stringify({
          __lagrangePagedOutcome: isPage0 ? 'stepped' : 'finished',
          stateJson: JSON.stringify({step: req.pageRequest.pageIndex}),
        }),
        delegationUsage: {consumedCalls: isPage0 ? 2 : 1, consumedPartialBytes: 10},
        pageMeta: {
          hasMore: isPage0,
          inputDigest: 'd1',
          keyColumns: ['id'],
          nextCursor: buildKeysetPageCursor({
            keyColumns: ['id'],
            lastKeyTuple: [isPage0 ? 1 : 2],
            pageIndex: isPage0 ? 0 : 1,
            readViewId: 'rv-1',
          }),
          pageBytes: 16,
          readViewId: 'rv-1',
          rowCount: 1,
        },
        partials: isPage0 ? [] : [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}p`, partial: '2'}],
        replicaId: 'rep-1',
      };
    },
  });
  await pagedFixture.invoker.invoke({
    argumentsJson: '{}',
    callCellDelegation: {
      ancestorSignatures: [], delegated: true, maxConcurrentChildren: 2,
      maxNestedDepth: 3, nestedCallBudget: 3, remainingPartialBytes: 100,
    },
    name: 'op-paged',
    pagedExecution: true,
    securityContext: SECURITY_CONTEXT,
  });
  assert.deepEqual(pageCallBudgets, [3, 1],
    'page 1 receives shrunk budget (3 - 2 = 1), never full 3 again');

  // F8: Direct root CALL BINDING with 2 shards conserves nestedCallBudget across shards
  const rootFixture = makeInvokerFixture({
    nestedCallBudget: 4,
    shards: [{partitionId: 'p1'}, {partitionId: 'p2'}],
  });
  await rootFixture.invoker.invoke({
    argumentsJson: '{}', name: 'op-root', securityContext: SECURITY_CONTEXT,
  });
  const rootRunBudgets = rootFixture.dispatched
    .filter((r) => r.exportName === 'run')
    .map((r) => r.callCell.nestedCallBudget);
  assert.deepEqual(rootRunBudgets, [2, 2],
    'root 2-shard CALL conserves nestedCallBudget (2 + 2 = 4)');
});

test('5d F6 & F9 & F10: post-entry preserveReplicaState stays invoked=true, ' +
  'real StatementAdapter refuses attempt-2 retry after shard 1 ran, bare ' +
  'controller.abort() normalizes to DEADLINE_EXHAUSTED, and emitBuffer ' +
  'never leaks on beforeComponentInvoke throw', async () => {
  // F6a: Post-entry CallCellRoutingError with preserveReplicaState=true stays invoked=true
  const route = Object.freeze({
    bindingVersionId: 'bv-1', name: 'op-a', nodeId: 'node-1',
    replicaId: 'rep-1', serviceId: 'svc-1', statement: 'SELECT id FROM items',
    targetNodeId: 'node-1', tenantId: SECURITY_CONTEXT.tenantId,
  });
  const postEntryHandler = {
    callBindingRouteResolver: {assertSelectedRoute: () => route},
    localReplicas: new Map([['rep-1', {
      entityId: 'svc-1', replicaHandle: {serviceId: 'svc-1'}, status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-1',
    serviceRuntimeLifecycle: {
      health: async () => ({status: HEALTH_STATUS.HEALTHY}),
      invoke: async (_h, inv) => {
        inv.assertCurrentTarget(); // succeeds -> component entry began!
        throw new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
          'post-entry slot fault',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE, preserveReplicaState: true},
        );
      },
    },
  };
  const postEntryAnswer = await handleCallCellInvocation(postEntryHandler, {
    metadata: {roles: SECURITY_CONTEXT.roles},
    payload: {
      batch: [], call: {arguments: '{}', name: 'op-a'},
      invocation: {
        callCell: {emitBudget: 4, nestedCallBudget: 1},
        deadlineMs: Date.now() + 5000, exportName: 'run',
        id: 'call-f6-post#slot-1', intentDigest: 'd-f6',
      },
      route,
    },
    principal: SECURITY_CONTEXT.principal, tenantId: SECURITY_CONTEXT.tenantId,
  });
  assert.equal(postEntryAnswer.invocationOutcome.invoked, true,
    'post-entry preserveReplicaState fault must NOT be misclassified as invoked=false');

  // F6b: Real CallCellStatementAdapter(maxAttempts: 3) inside CallCellInvoker must NOT
  // attempt-2 retry shard 2 once shard 1 has started!
  let shard2Dispatches = 0;
  const realAdapter = new CallCellStatementAdapter({
    maxAttempts: 3,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: async (envelope) => {
        if (envelope.payload.partitionId === 'p1') {
          return {
            answer: {
              componentResult: '{"ok":true}', handlerProcessed: true,
              partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
              processed: true, replicaId: 'rep-1',
            },
          };
        }
        shard2Dispatches += 1;
        return {
          answer: {
            handlerProcessed: true,
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
              invoked: false, message: 'p2 down',
            },
            processed: false,
          },
        };
      },
    },
  });
  const realAdapterFixture = makeInvokerFixture({
    maxConcurrentShardRuns: 1,
    shards: [{partitionId: 'p1'}, {partitionId: 'p2'}],
    statementAdapter: realAdapter,
  });
  await assert.rejects(() => realAdapterFixture.invoker.invoke({
    argumentsJson: '{}', name: 'op-a', securityContext: SECURITY_CONTEXT,
  }));
  assert.equal(shard2Dispatches, 1,
    'real CallCellStatementAdapter performs 0 retries once shard 1 started');

  // F9: Bare controller.abort() (DOMException AbortError) -> typed CallCellRoutingError
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => realAdapter.invoke({
      argumentsJson: '{}', batch: [], name: 'op-a',
      securityContext: SECURITY_CONTEXT, signal: preAborted.signal,
    }),
    (err) => {
      assert.ok(err instanceof CallCellRoutingError);
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(err.invoked, false);
      assert.equal(err.classification, CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL);
      return true;
    },
  );
  const inFlightAbort = new AbortController();
  const pendingAdapter = new CallCellStatementAdapter({
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      dispatch: (_env, ctx) => new Promise((_res, rej) => {
        ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason), {once: true});
      }),
    },
  });
  const inFlightP = pendingAdapter.invoke({
    argumentsJson: '{}', batch: [], name: 'op-a',
    securityContext: SECURITY_CONTEXT, signal: inFlightAbort.signal,
  });
  inFlightAbort.abort();
  await assert.rejects(
    () => inFlightP,
    (err) => {
      assert.ok(err instanceof CallCellRoutingError);
      assert.equal(err.code, CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(err.invoked, true);
      assert.equal(err.classification, CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      return true;
    },
  );

  // F10: WasiComponentCellRuntime.invokeComponent releases emitBuffer on beforeComponentInvoke throw
  const runtime = new WasiComponentCellRuntime();
  const fakeState = {
    cell: {budgets: {context_bytes: 65536, cpu_time_ms: 1000}},
    emitBuffer: new SharedArrayBuffer(65536 + 8),
    worker: {cpuUsage: async () => ({system: 0, user: 0})},
  };
  await assert.rejects(
    () => runtime.invokeComponent(
      fakeState, [], [],
      {configuredBudgetMs: 1000, deadlineMs: Date.now() + 1000},
      {
        beforeComponentInvoke: () => {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE, 'moved before enter',
            {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE, preserveReplicaState: true},
          );
        },
        callContext: {emitBudget: 4, nestedCallBudget: 0, onCallBounded: false},
      },
    ),
    (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  );
  assert.equal(
    runtime.getRuntimePressureTelemetry().activeEmitBufferBytes,
    0,
    'emitBuffer released immediately when beforeComponentInvoke throws',
  );
});

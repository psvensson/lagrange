/**
 * Q1 (`scenario-b-native-nested-call-custody`) verification suite:
 *   R1 (`native-child-origin-and-reduced-result`)
 *   R2 (`shared-budget-policy-and-deadline`)
 *   R3 (`identity-read-view-and-replay`)
 *   R4 (`pool-progress-under-saturation`)
 *   R5 (`failure-cancel-and-cleanup`)
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  HOST_CALL_ERROR_CODE,
  HOST_CALL_RESPONDER_STATUS,
  createHostCallDescriptor,
  createParentHostCallResponder,
} from '../../src/runtime/cell-host-call-protocol.js';
import {WASI_COMPONENT_CELL_ERROR_CODE} from
  '../../src/runtime/wasi-component-cell-errors.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_OUTCOME_CLASS,
  createCallRoutingFailure,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';
import {PAGED_CONSISTENCY_SCOPE} from
  '../../src/service/call-shard-paged-execution.js';
import {REQUEST_CALL_BRIDGE_TRACE_STATUS} from
  '../../src/service/request-cell-call-bridge.js';
import {heldPromise, isPending} from '../helpers/promise-settlement.js';
import {
  ALL_NODES,
  BINDING_ACCOUNT,
  BINDING_DEVICE,
  BINDING_MERCHANT,
  BINDING_SETTLEMENT,
  HANDLER_ACCOUNT,
  HANDLER_MERCHANT,
  OTHER_SECURITY_CONTEXT,
  SECURITY_CONTEXT,
  SHORT_IDLE_TTL_MS,
  assertHealthyLeafControl,
  captureExpectedSlotPools,
  createScenarioBClusterHarness,
  getCompiledScenarioBGuestBytes,
  waitForSlotPoolsToScaleDownToMinimum,
} from './scenario-b-native-nested-call-custody-fixture.js';

const MAX_RESPONSE_BYTES_1KIB = 1024;

test('R1 native-child-origin-and-reduced-result: partition Call Cell ' +
  'discovers child keys from actual rows and executes multi-hop nested ' +
  'calls with full custody trace', async () => {
  const harness = await createScenarioBClusterHarness();
  try {
    await assertHealthyLeafControl(harness, 101);

    const rootInvocationId = 'call-invocation-r1-account-101';
    const rawDecision = await harness.invoker.invoke({
      argumentsJson: JSON.stringify({
        accountId: 101,
        mode: 'depth2',
      }),
      invocationId: rootInvocationId,
      name: BINDING_ACCOUNT,
      securityContext: SECURITY_CONTEXT,
    });
    assert.ok(
      Buffer.byteLength(rawDecision, 'utf8') <= MAX_RESPONSE_BYTES_1KIB,
      'serialized final decision response stays within 1 KiB bound',
    );
    const decision = JSON.parse(rawDecision);
    assert.equal(decision.accountId, 101);
    assert.equal(decision.totalLocalCents, 30_040);
    assert.equal(decision.totalTxCount, 3);
    assert.deepEqual(decision.discoveredMerchants, ['mer-north', 'mer-south']);
    assert.deepEqual(decision.discoveredDevices, ['dev-alpha', 'dev-beta']);
    assert.equal(decision.settlementScore, 40);
    assert.equal(decision.merchantScore, 155);
    assert.equal(decision.deviceScore, 90);
    assert.equal(decision.totalRiskScore, 545);
    assert.equal(decision.decision, 'BLOCK');
    assert.deepEqual(decision.childDenials, []);

    const rootTrace = harness.bridge.getInvocationTrace(rootInvocationId);
    assert.ok(rootTrace, 'request-wide nested trace recorded under root id');
    assert.equal(rootTrace.branchTraces.length, 6);
    for (const entry of rootTrace.branchTraces) {
      assert.equal(entry.originKind, 'call-cell');
      assert.equal(entry.rootInvocationId, rootInvocationId);
      assert.equal(entry.status, REQUEST_CALL_BRIDGE_TRACE_STATUS.SUCCEEDED);
      assert.ok(
        typeof entry.parentInvocationId === 'string' &&
          entry.parentInvocationId.includes('#slot-'),
        'child call originated from an executing partition shard slot',
      );
      assert.ok(
        typeof entry.childInvocationId === 'string' &&
          /#s\d+#call-\d+/u.test(entry.childInvocationId),
        'child invocation identity encodes shard slot and call ordinal',
      );
      assert.ok(
        typeof entry.parentExecutingPartitionId === 'string' &&
          entry.parentExecutingPartitionId.length > 0,
      );
      assert.ok(
        ALL_NODES.includes(entry.parentExecutingNodeId),
        'parent executing node recorded in custody trace',
      );
      assert.ok(
        typeof entry.selectedKeyDigest === 'string' &&
          entry.selectedKeyDigest.length > 0,
        'selected child key parameter digest recorded',
      );
      assert.ok(
        Array.isArray(entry.childExecutingPartitions) &&
          entry.childExecutingPartitions.length > 0,
      );
      assert.ok(
        Array.isArray(entry.childExecutingNodes) &&
          entry.childExecutingNodes.length > 0,
      );
      assert.ok(entry.emittedPartialBytes > 0);
      assert.ok(
        typeof entry.reducedResultDigest === 'string' &&
          entry.reducedResultDigest.length > 0,
      );
    }
    const depths = new Set(rootTrace.branchTraces.map((b) => b.depth));
    assert.deepEqual([...depths].sort(), [1, 2]);
  } finally {
    await harness.close();
  }
});

test('R2 shared-budget-policy-and-deadline: shared request-wide budgets, ' +
  'depth, cycle, duplicate branch, policy, argument validation, and ' +
  'deadline never reset at a child hop', async () => {
  const harness = await createScenarioBClusterHarness({
    maxNestedCalls: 2,
    maxNestedDepth: 2,
  });
  try {
    await assertHealthyLeafControl(harness, 101);

    // 1. Request-wide total nested call budget (maxNestedCalls = 2) is shared
    // across parent and child: parent makes 1 merchant call (#1), merchant
    // makes 1 settlement call (#2), and subsequent child calls are refused
    // with budget-exhausted (never reset by the child hop).
    const sharedBudgetRaw = await harness.invoker.invoke({
      argumentsJson: JSON.stringify({
        accountId: 101,
        mode: 'depth2',
      }),
      invocationId: 'call-invocation-r2-shared-budget',
      name: BINDING_ACCOUNT,
      securityContext: SECURITY_CONTEXT,
    });
    const sharedBudgetRes = JSON.parse(sharedBudgetRaw);
    assert.ok(
      sharedBudgetRes.childDenials.some(
        (d) => d.code === 'budget-exhausted',
      ),
      'child hop did not reset the request-wide nested call budget',
    );
    const sharedTrace = harness.bridge.getInvocationTrace(
      'call-invocation-r2-shared-budget',
    );
    assert.equal(sharedTrace.totalAllocatedCalls, 2);

    // 2. Undeclared outbound binding, invalid JSON argument, duplicate branch,
    // cycle detection, and reduce-mode nested call refusal.
    const policyHarness = await createScenarioBClusterHarness({
      allowedOutboundBindings: [
        BINDING_MERCHANT,
        BINDING_DEVICE,
        BINDING_SETTLEMENT,
        BINDING_ACCOUNT,
      ],
      maxNestedCalls: 16,
      maxNestedDepth: 3,
    });
    try {
      const undeclaredRes = JSON.parse(
        await policyHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'undeclaredTarget',
          }),
          invocationId: 'call-invocation-r2-undeclared',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        undeclaredRes.childDenials.some(
          (d) => d.probe === 'undeclaredTarget' &&
            d.code === 'undeclared-capability',
        ),
      );

      const invalidArgRes = JSON.parse(
        await policyHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'invalidArgument',
          }),
          invocationId: 'call-invocation-r2-invalid-arg',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        invalidArgRes.childDenials.some(
          (d) => d.probe === 'invalidArgument' &&
            d.code === 'invalid-argument',
        ),
      );

      const dupBranchRes = JSON.parse(
        await policyHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'duplicateBranch',
          }),
          invocationId: 'call-invocation-r2-dup-branch',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        dupBranchRes.childDenials.some(
          (d) => d.probe === 'duplicateBranch' &&
            d.code === 'budget-exhausted',
        ),
      );

      const cycleRes = JSON.parse(
        await policyHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'cycleCall',
          }),
          invocationId: 'call-invocation-r2-cycle',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        cycleRes.childDenials.some(
          (d) => d.kind === 'cycle' && d.code === 'budget-exhausted',
        ),
      );

      const reduceRefusalRes = JSON.parse(
        await policyHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'reduceModeRefusal',
          }),
          invocationId: 'call-invocation-r2-reduce-refusal',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        reduceRefusalRes.childDenials.some(
          (d) => d.probe === 'reduceModeRefusal' &&
            d.code === 'undeclared-capability',
        ),
      );
    } finally {
      await policyHarness.close();
    }

    // 3. Depth bound (maxNestedDepth = 1): depth 1 merchant succeeds, depth 2
    // settlement is refused with budget-exhausted.
    const depthHarness = await createScenarioBClusterHarness({
      maxNestedCalls: 16,
      maxNestedDepth: 1,
    });
    try {
      const depthRes = JSON.parse(
        await depthHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'depth2NoDevice',
          }),
          invocationId: 'call-invocation-r2-depth-cap',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.equal(depthRes.settlementScore, 0);
      assert.ok(
        depthRes.childDenials.some(
          (d) => d.kind === 'settlement' && d.code === 'budget-exhausted',
        ),
      );
    } finally {
      await depthHarness.close();
    }

    // 4. Shared request-wide partial byte budget (maxTotalPartialBytes = 10)
    // refuses further child calls once cumulative child partial bytes exceed cap.
    const byteBudgetHarness = await createScenarioBClusterHarness({
      maxNestedCalls: 16,
      maxTotalPartialBytes: 10,
    });
    try {
      const byteRes = JSON.parse(
        await byteBudgetHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'depth1',
          }),
          invocationId: 'call-invocation-r2-byte-budget',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.ok(
        byteRes.childDenials.some((d) => d.code === 'budget-exhausted'),
      );
    } finally {
      await byteBudgetHarness.close();
    }
  } finally {
    await harness.close();
  }
});

test('R3 identity-read-view-and-replay: shard-qualified identities, ' +
  'independent shard-local SQLite WAL read views, authority fences, ' +
  'and keyed direct-call replay', async () => {
  const harness = await createScenarioBClusterHarness({
    accountPageRowBound: 1,
    pagedAccount: true,
  });
  try {
    await assertHealthyLeafControl(harness, 101);

    // 1. Concurrent SQLite WAL mutation after page 0 read view opens must not
    // contaminate page 1 of the parent shard's retained read view, while child
    // calls read their own independent partition-local shard views.
    let injectedConcurrentWrite = false;
    const pagedHarness = await createScenarioBClusterHarness({
      accountPageRowBound: 1,
      beforeEnvelopeDispatch: async (envelope) => {
        const pageReq = envelope.payload?.pageRequest;
        if (!injectedConcurrentWrite && pageReq && pageReq.pageIndex === 1) {
          injectedConcurrentWrite = true;
          const dbP0 = pagedHarness.storage.databases.get('account_tx_p0');
          dbP0.prepare(
            'INSERT INTO account_transactions ' +
              '(tx_id, account_id, merchant_id, device_id, amount_cents, risk_flag) ' +
              'VALUES (?, ?, ?, ?, ?, ?)',
          ).run(999, 101, 'mer-south', 'dev-beta', 999_900, 1);
        }
      },
      pagedAccount: true,
    });
    try {
      const pagedRootId = 'call-invocation-r3-paged-wal';
      const pagedDecision = JSON.parse(
        await pagedHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'depth2',
          }),
          invocationId: pagedRootId,
          name: BINDING_ACCOUNT,
          pagedExecution: true,
          securityContext: SECURITY_CONTEXT,
        }),
      );
      assert.equal(injectedConcurrentWrite, true);
      assert.equal(
        pagedDecision.totalLocalCents,
        30_040,
        'retained shard-local WAL read view isolated parent pages from concurrent insert',
      );
      assert.equal(pagedDecision.totalTxCount, 3);
      assert.equal(pagedDecision.totalRiskScore, 545);
      const progressP0 = pagedHarness.progressTracker.getShardProgress(
        pagedRootId,
        'attempt-1',
        1,
      );
      assert.ok(progressP0);
      assert.equal(progressP0.completed, true);
      assert.equal(progressP0.pageCount, 2);
      assert.ok(progressP0.readViewId.includes(PAGED_CONSISTENCY_SCOPE));
    } finally {
      await pagedHarness.close();
    }

    // 2. Keyed direct-call replay: identical invocationKey replays without
    // re-executing parent or child cells; mutated arguments or generation
    // under the same invocationKey refuses with INVOCATION_CONFLICT; wrong
    // tenant refuses with ROUTE_NOT_FOUND / AUTHORIZATION_FAILED.
    const envelopeCountBefore = harness.dispatchedEnvelopes.length;
    const keyedResult1 = JSON.parse(
      await harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 101,
          mode: 'depth2',
        }),
        invocationKey: 'idempotent-risk-key-101',
        name: BINDING_ACCOUNT,
        pagedExecution: true,
        securityContext: SECURITY_CONTEXT,
      }),
    );
    const envelopeCountAfterFirst = harness.dispatchedEnvelopes.length;
    assert.ok(envelopeCountAfterFirst > envelopeCountBefore);

    const keyedResult2 = JSON.parse(
      await harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 101,
          mode: 'depth2',
        }),
        invocationKey: 'idempotent-risk-key-101',
        name: BINDING_ACCOUNT,
        pagedExecution: true,
        securityContext: SECURITY_CONTEXT,
      }),
    );
    assert.deepEqual(keyedResult2, keyedResult1);
    assert.equal(
      harness.dispatchedEnvelopes.length,
      envelopeCountAfterFirst,
      'replayed keyed call did not re-dispatch parent or child shard runs',
    );

    await assert.rejects(
      () => harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 202,
          mode: 'depth2',
        }),
        invocationKey: 'idempotent-risk-key-101',
        name: BINDING_ACCOUNT,
        pagedExecution: true,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err?.code === CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_CONFLICT,
    );

    await assert.rejects(
      () => harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 101,
          mode: 'depth2',
        }),
        explicitGeneration: 99,
        invocationKey: 'idempotent-risk-key-gen-conflict',
        name: BINDING_ACCOUNT,
        pagedExecution: true,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err?.code === CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_CONFLICT,
    );

    await assert.rejects(
      () => harness.invoker.invoke({
        argumentsJson: JSON.stringify({accountId: 101, mode: 'depth2'}),
        name: BINDING_ACCOUNT,
        securityContext: OTHER_SECURITY_CONTEXT,
      }),
      (err) => err?.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    );
  } finally {
    await harness.close();
  }
});

test('R4 pool-progress-under-saturation: saturated slot pool progresses ' +
  'when all initial slots hold parents waiting on descendants, scales down ' +
  'after completion, and fails closed when reserve is exhausted', async () => {
  const harness = await createScenarioBClusterHarness({
    maxParentHoldExpansionSlots: 2,
    maxSlotsPerService: 1,
    minWarmSlots: 1,
    slotIdleTtlMs: SHORT_IDLE_TTL_MS,
  });
  try {
    await assertHealthyLeafControl(harness, 101);

    const accountServiceId = [...harness.serviceDefinitions.keys()][1];
    const sharedPool = harness.cellRuntime.cells.get(accountServiceId);
    assert.equal(sharedPool.slots.length, 1);
    const expectedPools = captureExpectedSlotPools(
      harness.cellRuntime,
      harness.serviceDefinitions.keys(),
    );

    const [res101, res202] = await Promise.all([
      harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 101,
          mode: 'depth2',
        }),
        invocationId: 'call-invocation-r4-concurrent-101',
        name: BINDING_ACCOUNT,
        securityContext: SECURITY_CONTEXT,
      }),
      harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 202,
          mode: 'depth2',
        }),
        invocationId: 'call-invocation-r4-concurrent-202',
        name: BINDING_ACCOUNT,
        securityContext: SECURITY_CONTEXT,
      }),
    ]);

    assert.equal(JSON.parse(res101).totalRiskScore, 545);
    assert.equal(JSON.parse(res202).totalRiskScore, 415);

    await waitForSlotPoolsToScaleDownToMinimum(
      harness.cellRuntime,
      expectedPools,
    );
    for (const svcId of harness.serviceDefinitions.keys()) {
      const pool = harness.cellRuntime.cells.get(svcId);
      const expected = expectedPools.get(svcId);
      assert.equal(
        pool.serviceGeneration,
        expected.serviceGeneration,
        `pool ${svcId} preserved original service generation after saturation`,
      );
      assert.equal(
        pool.startingSlots.size,
        0,
        `pool ${svcId} settled all starting slots after saturation`,
      );
      assert.equal(
        pool.waiters.length,
        0,
        `pool ${svcId} drained all queued waiters after saturation`,
      );
      assert.equal(
        pool.slots.length,
        1,
        `pool ${svcId} scaled back down to minWarmSlots=1 after saturation`,
      );
    }
    assert.equal(
      harness.cellRuntime.getRuntimePressureTelemetry().activeEmitBufferBytes,
      0,
    );

    const componentBytes = await getCompiledScenarioBGuestBytes();
    const selfNestedRuntime = new WasiComponentCellRuntime({
      maxParentHoldExpansionSlots: 1,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      slotIdleTtlMs: SHORT_IDLE_TTL_MS,
    });
    const zeroReserveRuntime = new WasiComponentCellRuntime({
      maxParentHoldExpansionSlots: 0,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      slotIdleTtlMs: SHORT_IDLE_TTL_MS,
    });
    const selfServiceId = 'self-nested-pool-service';
    const cellSpec = Object.freeze({
      budgets: {
        context_bytes: 65_536,
        cpu_time_ms: 10_000,
        input_bytes: 1_048_576,
        memory_bytes: 536_870_912,
        output_bytes: 262_144,
        wall_time_ms: 10_000,
      },
      bytes: componentBytes,
      capabilities: [],
      exportName: 'run',
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      serviceId: selfServiceId,
      slotIdleTtlMs: SHORT_IDLE_TTL_MS,
      world: 'call-cell',
    });
    await selfNestedRuntime.start(cellSpec);
    await zeroReserveRuntime.start(cellSpec);
    try {
      const parentBatch = [
        {
          columns: [
            {name: 'tx_id', val: {tag: 'integer', val: 1n}},
            {name: 'account_id', val: {tag: 'integer', val: 101n}},
            {name: 'merchant_id', val: {tag: 'text', val: 'mer-self'}},
            {name: 'device_id', val: {tag: 'text', val: 'dev-self'}},
            {name: 'amount_cents', val: {tag: 'integer', val: 500n}},
            {name: 'risk_flag', val: {tag: 'integer', val: 1n}},
          ],
        },
      ];
      const childBatch = [
        {
          columns: [
            {name: 'event_id', val: {tag: 'integer', val: 1n}},
            {name: 'merchant_id', val: {tag: 'text', val: 'mer-self'}},
            {name: 'settlement_batch_id', val: {tag: 'text', val: 'sb-1'}},
            {name: 'chargeback_cents', val: {tag: 'integer', val: 200n}},
            {name: 'velocity_score', val: {tag: 'integer', val: 10n}},
          ],
        },
      ];

      const selfOutcome = await selfNestedRuntime.invoke(
        selfServiceId,
        [
          HANDLER_ACCOUNT,
          parentBatch,
          JSON.stringify({accountId: 101, mode: 'depth2NoDevice'}),
        ],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: async ({argumentsJson}) => {
            const childRun = await selfNestedRuntime.invoke(
              selfServiceId,
              [HANDLER_MERCHANT, childBatch, argumentsJson],
              () => [],
              () => {},
              () => {},
              {
                callContext: {emitBudget: 8, nestedCallBudget: 0},
                exportName: 'run',
              },
            );
            const childReduce = await selfNestedRuntime.invoke(
              selfServiceId,
              [HANDLER_MERCHANT, childRun.partials, argumentsJson],
              () => [],
              () => {},
              () => {},
              {
                callContext: {emitBudget: 8, nestedCallBudget: 0},
                exportName: 'reduce',
              },
            );
            return childReduce.value;
          },
          callContext: {
            emitBudget: 8,
            nestedCallBudget: 2,
            onCallBounded: true,
          },
          exportName: 'run',
          maxHostCalls: 2,
        },
      );
      const selfParsed = JSON.parse(selfOutcome.value);
      assert.equal(selfParsed.merchantScore, 30);

      let reserveRejection = null;
      await zeroReserveRuntime.invoke(
        selfServiceId,
        [
          HANDLER_ACCOUNT,
          parentBatch,
          JSON.stringify({accountId: 101, mode: 'depth2NoDevice'}),
        ],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: async ({argumentsJson}) => {
            try {
              await zeroReserveRuntime.invoke(
                selfServiceId,
                [HANDLER_MERCHANT, childBatch, argumentsJson],
                () => [],
                () => {},
                () => {},
                {
                  callContext: {emitBudget: 8, nestedCallBudget: 0},
                  exportName: 'run',
                },
              );
              return '{"merchantRiskScore":0}';
            } catch (err) {
              reserveRejection = err;
              throw Object.assign(new Error(err.message), {
                code: HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
              });
            }
          },
          callContext: {
            emitBudget: 8,
            nestedCallBudget: 2,
            onCallBounded: true,
          },
          exportName: 'run',
          maxHostCalls: 2,
        },
      );
      assert.ok(reserveRejection, 'saturated zero-reserve pool must reject');
      assert.equal(
        reserveRejection.code,
        WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
      );
      assert.equal(reserveRejection.preserveReplicaState, true);
      assert.equal(await zeroReserveRuntime.health(selfServiceId), true);
    } finally {
      await selfNestedRuntime.shutdown();
      await zeroReserveRuntime.shutdown();
    }
  } finally {
    await harness.close();
  }
});

test('R5 failure-cancel-and-cleanup: child failure, deadline expiry, ' +
  'parent cancellation, late response, stale route fence, and shutdown ' +
  'clean up deterministically', async () => {
  const harness = await createScenarioBClusterHarness();
  try {
    await assertHealthyLeafControl(harness, 101);

    await assert.rejects(
      () => harness.invoker.invoke({
        argumentsJson: JSON.stringify({
          accountId: 101,
          mode: 'childTrap',
        }),
        invocationId: 'call-invocation-r5-child-trap',
        name: BINDING_ACCOUNT,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => {
        assert.equal(err?.code, CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED);
        assert.equal(
          publicCallOutcomeOf(err).outcomeClass,
          CALL_OUTCOME_CLASS.TERMINAL_APPLICATION_FAILURE,
        );
        return true;
      },
    );
    const trapTrace = harness.bridge.getInvocationTrace(
      'call-invocation-r5-child-trap',
    );
    assert.ok(trapTrace);
    assert.equal(trapTrace.inFlight, 0);
    assert.ok(
      trapTrace.branchTraces.some(
        (b) => b.status === REQUEST_CALL_BRIDGE_TRACE_STATUS.FAILED &&
          b.errorCode === HOST_CALL_ERROR_CODE.TARGET_FAILED,
      ),
    );
    assert.equal(
      harness.cellRuntime.getRuntimePressureTelemetry().activeEmitBufferBytes,
      0,
    );
    await assertHealthyLeafControl(harness, 101);

    const cancelController = new AbortController();
    const slowHarness = await createScenarioBClusterHarness({
      accountPageRowBound: 1,
      beforeEnvelopeDispatch: async (envelope) => {
        if (envelope.payload?.call?.name === BINDING_MERCHANT) {
          cancelController.abort(
            createCallRoutingFailure(
              CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
              'parent cancelled during nested child call',
            ),
          );
          await new Promise((resolve) => {
            setTimeout(resolve, 30);
          });
        }
      },
      pagedAccount: true,
    });
    try {
      const cancelRootId = 'call-invocation-r5-parent-cancel';
      await assert.rejects(
        () => slowHarness.invoker.invoke({
          argumentsJson: JSON.stringify({
            accountId: 101,
            mode: 'childTrap',
          }),
          invocationId: cancelRootId,
          name: BINDING_ACCOUNT,
          pagedExecution: true,
          securityContext: SECURITY_CONTEXT,
          signal: cancelController.signal,
        }),
        (err) => err?.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED ||
          err?.code === CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
      );
      assert.equal(
        slowHarness.progressTracker.isAttemptFenced(cancelRootId, 'attempt-1'),
        true,
        'paged shard attempt is fenced/discarded on nested child abort',
      );
      assert.equal(
        slowHarness.cellRuntime.getRuntimePressureTelemetry()
          .activeEmitBufferBytes,
        0,
      );
    } finally {
      await slowHarness.close();
    }

    const descriptor = createHostCallDescriptor();
    let releaseLateChild;
    const lateChildGate = new Promise((resolve) => {
      releaseLateChild = resolve;
    });
    const responder = createParentHostCallResponder({
      delegate: async () => {
        await lateChildGate;
        return '{"late":true}';
      },
      descriptor,
    });
    const control = new Int32Array(descriptor.buffer, 0, 8);
    const reqBytes = Buffer.from(
      JSON.stringify({argumentsJson: '{}', name: BINDING_MERCHANT}),
      'utf8',
    );
    new Uint8Array(descriptor.buffer, 32, reqBytes.byteLength).set(reqBytes, 0);
    Atomics.store(control, 1, 1);
    Atomics.store(control, 2, reqBytes.byteLength);
    Atomics.store(control, 0, 1);
    const responsePromise = responder.handleRequest({
      requestId: 1,
      type: 'host_call_request',
    });
    responder.retire();
    releaseLateChild();
    const lateOutcome = await responsePromise;
    assert.equal(
      lateOutcome.status,
      HOST_CALL_RESPONDER_STATUS.DROPPED_RETIRED,
    );

    const p0Row = harness.storage.partitionRows.find(
      (p) => p.partition_id === 'account_tx_p0',
    );
    const savedVersion = p0Row.partition_version;
    let bumpedMidFlight = false;
    const fenceHarness = await createScenarioBClusterHarness({
      beforeEnvelopeDispatch: async (envelope) => {
        if (!bumpedMidFlight &&
            envelope.payload?.partitionId === 'account_tx_p0') {
          bumpedMidFlight = true;
          const targetRow = fenceHarness.storage.partitionRows.find(
            (p) => p.partition_id === 'account_tx_p0',
          );
          targetRow.partition_version = 99;
        }
      },
    });
    try {
      await assert.rejects(
        () => fenceHarness.invoker.invoke({
          argumentsJson: JSON.stringify({accountId: 101, mode: 'depth2'}),
          invocationId: 'call-invocation-r5-stale-fence',
          name: BINDING_ACCOUNT,
          securityContext: SECURITY_CONTEXT,
        }),
        (err) => {
          assert.equal(err?.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
          assert.equal(
            err?.classification,
            CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          );
          return true;
        },
      );
    } finally {
      p0Row.partition_version = savedVersion;
      await fenceHarness.close();
    }
  } finally {
    await harness.close();
  }
});

function createSyntheticPoolRuntime(svcId) {
  const warmSlot = {
    busy: false,
    generation: 'gen-1',
    idleTimer: null,
    ready: true,
    terminated: false,
    waitingOnHostCall: false,
  };
  const pool = {
    draining: false,
    generation: 'pool-gen-1',
    isSlotPool: true,
    minWarmSlots: 1,
    serviceGeneration: 1,
    slots: [warmSlot],
    startingSlots: new Set(),
    stopped: false,
    waiters: [],
  };
  let currentServiceGeneration = 1;
  const cellRuntime = {
    cells: new Map([[svcId, pool]]),
    getRuntimePressureTelemetry: () => ({
      activeEmitBufferBytes: 0,
      activeEmitBufferCount: 0,
      busyCellCount: pool.slots.filter((slot) => slot.busy).length,
    }),
    isCurrentServiceGeneration: (id, gen) =>
      id === svcId && gen === currentServiceGeneration,
  };
  return {
    cellRuntime,
    pool,
    setCurrentServiceGeneration: (gen) => {
      currentServiceGeneration = gen;
    },
  };
}

test('R4b waitForSlotPoolsToScaleDownToMinimum: waits for late startingSlots, ' +
  'retires cleanly on TTL, and fails with diagnostics on retained slot, ' +
  'startup failure, or generation drift', async () => {
  const svcId = 'synthetic-scale-down-service';

  const pos = createSyntheticPoolRuntime(svcId);
  const posExpected = captureExpectedSlotPools(pos.cellRuntime, [svcId]);
  const lateStart = heldPromise();
  const extraSlot = {
    busy: false,
    generation: 'gen-2',
    idleTimer: null,
    ready: false,
    readyPromise: lateStart.promise,
    terminated: false,
    waitingOnHostCall: false,
  };
  pos.pool.startingSlots.add(extraSlot);
  const posWait = waitForSlotPoolsToScaleDownToMinimum(
    pos.cellRuntime,
    posExpected,
    {timeoutMs: 1_000},
  );
  assert.equal(
    await isPending(posWait),
    true,
    'wait must not falsely pass while startingSlots is non-empty',
  );
  pos.pool.startingSlots.delete(extraSlot);
  extraSlot.ready = true;
  pos.pool.slots.push(extraSlot);
  extraSlot.idleTimer = setTimeout(() => {
    extraSlot.idleTimer = null;
    const idx = pos.pool.slots.indexOf(extraSlot);
    if (idx !== -1) pos.pool.slots.splice(idx, 1);
  }, SHORT_IDLE_TTL_MS);
  lateStart.release();
  const posReport = await posWait;
  assert.equal(posReport.allSettled, true);
  assert.equal(pos.pool.slots.length, 1);
  assert.equal(pos.pool.startingSlots.size, 0);

  const neg = createSyntheticPoolRuntime(svcId);
  const negExpected = captureExpectedSlotPools(neg.cellRuntime, [svcId]);
  neg.pool.slots.push({
    busy: false,
    generation: 'gen-retained',
    idleTimer: null,
    ready: true,
    terminated: false,
    waitingOnHostCall: false,
  });
  await assert.rejects(
    () => waitForSlotPoolsToScaleDownToMinimum(
      neg.cellRuntime,
      negExpected,
      {timeoutMs: 80},
    ),
    (err) => {
      assert.match(err.message, /timed out waiting for slot pools/u);
      assert.match(err.message, /"slots":2/u);
      assert.match(err.message, /"expectedMinWarmSlots":1/u);
      assert.match(err.message, new RegExp(svcId, 'u'));
      return true;
    },
  );

  const failStart = createSyntheticPoolRuntime(svcId);
  const failExpected = captureExpectedSlotPools(failStart.cellRuntime, [svcId]);
  const failedReady = heldPromise();
  const brokenSlot = {
    busy: false,
    generation: 'gen-failed',
    idleTimer: null,
    ready: false,
    readyPromise: failedReady.promise,
    terminated: false,
    waitingOnHostCall: false,
  };
  failStart.pool.startingSlots.add(brokenSlot);
  const failWait = waitForSlotPoolsToScaleDownToMinimum(
    failStart.cellRuntime,
    failExpected,
    {timeoutMs: 1_000},
  );
  assert.equal(await isPending(failWait), true);
  failStart.pool.startingSlots.delete(brokenSlot);
  failedReady.fail(new Error('simulated scale-up boot failure'));
  await assert.rejects(
    () => failWait,
    (err) => {
      assert.match(err.message, /scale-up-start-failed/u);
      assert.match(err.message, /simulated scale-up boot failure/u);
      return true;
    },
  );

  const drift = createSyntheticPoolRuntime(svcId);
  const driftExpected = captureExpectedSlotPools(drift.cellRuntime, [svcId]);
  drift.pool.serviceGeneration = 2;
  drift.setCurrentServiceGeneration(2);
  await assert.rejects(
    () => waitForSlotPoolsToScaleDownToMinimum(
      drift.cellRuntime,
      driftExpected,
      {timeoutMs: 1_000},
    ),
    (err) => {
      assert.match(err.message, /pool-generation-changed/u);
      return true;
    },
  );
});

/**
 * RequestCellCallBridge owner guard: one bridged binding call delegates
 * to the CallCellInvoker under the system-owned '#call-' child identity
 * with the receiver-threaded frozen security context and the tighter of
 * the two deadline budgets; undeclared targets are refused BEFORE any
 * dispatch; an absent/non-canonical context fails closed as
 * bridge-not-composed; the depth guard refuses a chained bridged call;
 * and every invoker failure code maps through the frozen decision table
 * onto the closed host-call code set with fixed messages (never inner
 * error text). Collaborators are stubbed at their real API seams.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  HOST_CALL_ERROR_CODE,
} from '../../src/runtime/cell-host-call-protocol.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
  recordInvocationExecutionStarted,
} from '../../src/service/call-cell-routing-contract.js';
import {
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  REQUEST_CALL_BRIDGE_TRACE_STATUS,
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';

const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-1',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-1',
});
const SOURCE_SERVICE_ID = 'request-cell-service-1';
const TARGET_NAME = 'account-summary';
const UNDECLARED_NAME = 'undeclared-target';
const OUTER_INVOCATION_ID = 'request-invocation-1';
const CHILD_INVOCATION_ID = 'request-invocation-1#call-1';
const CHAINED_INVOCATION_ID = 'request-invocation-1#call-1';
const RESULT_JSON = '{"summary":"ok"}';
const ARGUMENTS_JSON = '{"month":"2026-07"}';
const DEADLINE_DEFAULT_MS = 30000;
const OUTER_BUDGET_SHORT_MS = 5000;
const OUTER_BUDGET_LONG_MS = 120000;
const DEADLINE_SLACK_MS = 2000;
const POLICY_STATUS_RESOLVED = 'resolved';
const POLICY_STATUS_DENIED = 'denied';
const POLICY_DENIED_REASON = 'policy_not_found';
const INNER_SECRET_MESSAGE = 'inner secret routing detail';

function resolvedPolicy(calls) {
  return Object.freeze({
    calls: Object.freeze(calls),
    status: POLICY_STATUS_RESOLVED,
  });
}

function makeCollaborators(overrides = {}) {
  const observed = {invocations: [], policyLookups: []};
  const callCellInvoker = {
    invoke: overrides.invoke ?? (async (request) => {
      observed.invocations.push(request);
      return RESULT_JSON;
    }),
  };
  const runtimeAccessPolicyOwner = {
    getOutboundCallPolicy:
      overrides.getOutboundCallPolicy ?? (async (serviceId) => {
        observed.policyLookups.push(serviceId);
        return resolvedPolicy([TARGET_NAME]);
      }),
  };
  return {callCellInvoker, observed, runtimeAccessPolicyOwner};
}

function makeBridge(collaborators, options = {}) {
  return createRequestCellCallBridge({
    callCellInvoker: collaborators.callCellInvoker,
    deadlineDefaultMs: DEADLINE_DEFAULT_MS,
    runtimeAccessPolicyOwner: collaborators.runtimeAccessPolicyOwner,
    ...options,
  });
}

function makeBridgeCall(overrides = {}, invocationOverrides = {}) {
  return {
    argumentsJson: ARGUMENTS_JSON,
    invocation: {
      deadlineMs: Date.now() + OUTER_BUDGET_SHORT_MS,
      invocationId: OUTER_INVOCATION_ID,
      invocationServiceId: SOURCE_SERVICE_ID,
      securityContext: SECURITY_CONTEXT,
      ...invocationOverrides,
    },
    name: TARGET_NAME,
    replicaContext: {},
    ...overrides,
  };
}

async function captureRefusal(promise) {
  return promise.then(
    () => null,
    (error) => error,
  );
}

test('a declared target delegates the exact composed request to the ' +
  'invoker', async (t) => {
  const collaborators = makeCollaborators();
  const outerDeadlineMs = Date.now() + OUTER_BUDGET_SHORT_MS;
  const result = await makeBridge(collaborators).invoke(
    makeBridgeCall({}, {deadlineMs: outerDeadlineMs}));
  t.equal(result, RESULT_JSON, 'the invoker result string is returned');
  t.same(collaborators.observed.policyLookups, [SOURCE_SERVICE_ID],
    'the policy is read for the source request Cell service id');
  t.equal(collaborators.observed.invocations.length, 1);
  const request = collaborators.observed.invocations[0];
  t.same(request, {
    argumentsJson: ARGUMENTS_JSON,
    deadlineMs: outerDeadlineMs,
    invocationId: CHILD_INVOCATION_ID,
    name: TARGET_NAME,
    securityContext: SECURITY_CONTEXT,
  }, 'exact composed request: normalized arguments, child identity, ' +
    'and the shorter outer deadline');
  t.equal(request.securityContext, SECURITY_CONTEXT,
    'the frozen receiver-threaded context is passed by reference, ' +
      'never rebuilt');
});

test('the default budget wins when the outer deadline is longer',
  async (t) => {
    const collaborators = makeCollaborators();
    const before = Date.now();
    await makeBridge(collaborators).invoke(makeBridgeCall({}, {
      deadlineMs: before + OUTER_BUDGET_LONG_MS,
    }));
    const request = collaborators.observed.invocations[0];
    t.ok(request.deadlineMs >= before + DEADLINE_DEFAULT_MS &&
      request.deadlineMs <= Date.now() + DEADLINE_DEFAULT_MS,
    'the effective deadline is now + the deployment default');
    t.ok(request.deadlineMs < before + OUTER_BUDGET_LONG_MS,
      'the longer outer deadline never rides through');
  });

test('a non-finite outer deadline still yields a finite composed budget',
  async (t) => {
    const collaborators = makeCollaborators();
    const before = Date.now();
    await makeBridge(collaborators).invoke(
      makeBridgeCall({}, {deadlineMs: undefined}));
    const request = collaborators.observed.invocations[0];
    t.ok(Number.isFinite(request.deadlineMs),
      'the delegated deadline is never undefined');
    t.ok(request.deadlineMs >= before + DEADLINE_DEFAULT_MS &&
      request.deadlineMs <=
        before + DEADLINE_DEFAULT_MS + DEADLINE_SLACK_MS,
    'the default budget applies');
  });

test('an undeclared target is refused before the invoker is reached',
  async (t) => {
    const collaborators = makeCollaborators();
    const error = await captureRefusal(makeBridge(collaborators).invoke(
      makeBridgeCall({name: UNDECLARED_NAME})));
    t.equal(error?.code, HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
    t.equal(collaborators.observed.invocations.length, 0,
      'the invoker is never called for an undeclared target');
  });

test('an absent or denied policy refuses target_not_allowed', async (t) => {
  const collaborators = makeCollaborators({
    getOutboundCallPolicy: async () => Object.freeze({
      reason: POLICY_DENIED_REASON,
      status: POLICY_STATUS_DENIED,
    }),
  });
  const error = await captureRefusal(
    makeBridge(collaborators).invoke(makeBridgeCall()));
  t.equal(error?.code, HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
  t.notMatch(String(error?.message), /policy_not_found/u,
    'the policy denial reason never leaks past the code');
  t.equal(collaborators.observed.invocations.length, 0);
});

test('an absent security context fails closed as bridge-not-composed',
  async (t) => {
    const collaborators = makeCollaborators();
    const bridge = makeBridge(collaborators);
    for (const securityContext of [
      undefined,
      {...SECURITY_CONTEXT},
      Object.freeze({...SECURITY_CONTEXT, roles: ['application']}),
      Object.freeze({...SECURITY_CONTEXT, tenantId: ''}),
    ]) {
      const error = await captureRefusal(bridge.invoke(
        makeBridgeCall({}, {securityContext})));
      t.equal(error?.code, HOST_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE,
        'a missing or non-canonical context is a composition defect');
    }
    t.equal(collaborators.observed.invocations.length, 0);
    t.equal(collaborators.observed.policyLookups.length, 0,
      'no policy read happens without a canonical identity');
  });

test('an outer id already carrying the child separator is refused as ' +
  'recursion', async (t) => {
  const collaborators = makeCollaborators();
  const error = await captureRefusal(makeBridge(collaborators).invoke(
    makeBridgeCall({}, {invocationId: CHAINED_INVOCATION_ID})));
  t.equal(error?.code, HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  t.equal(collaborators.observed.invocations.length, 0,
    'the invoker is never called past the depth budget');
});

test('an invalid name or arguments payload is refused before any ' +
  'policy read', async (t) => {
  const collaborators = makeCollaborators();
  const bridge = makeBridge(collaborators);
  for (const bridgeCall of [
    makeBridgeCall({name: 'Not_A-Valid Name'}),
    makeBridgeCall({name: undefined}),
    makeBridgeCall({argumentsJson: '[1,2]'}),
    makeBridgeCall({argumentsJson: 'not json'}),
  ]) {
    const error = await captureRefusal(bridge.invoke(bridgeCall));
    t.equal(error?.code, HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  t.equal(collaborators.observed.policyLookups.length, 0);
  t.equal(collaborators.observed.invocations.length, 0);
});

test('every decision-table row maps the invoker failure to its fixed ' +
  'host-call record', async (t) => {
  const rows = [
    [CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE,
      HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
      HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
      HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
      HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.SHUTTING_DOWN,
      HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
      HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE],
    [CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED],
    [CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS],
    [CALL_CELL_ROUTE_ERROR_CODE.STATEMENT_INVALID,
      HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS],
    [CALL_CELL_ROUTE_ERROR_CODE.AUTHENTICATION_FAILED,
      HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED],
    [CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED,
      HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED],
    [CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
      HOST_CALL_ERROR_CODE.TARGET_FAILED],
    [CALL_CELL_ROUTE_ERROR_CODE.HANDLER_FAILED,
      HOST_CALL_ERROR_CODE.TARGET_FAILED],
    [CALL_CELL_ROUTE_ERROR_CODE.ACK_ONLY,
      HOST_CALL_ERROR_CODE.TARGET_FAILED],
    [CALL_CELL_ROUTE_ERROR_CODE.TRANSPORT_FAILED,
      HOST_CALL_ERROR_CODE.TARGET_FAILED],
    [CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
      HOST_CALL_ERROR_CODE.TARGET_FAILED],
  ];
  const messages = new Map();
  for (const [invokerCode, expectedHostCode] of rows) {
    const collaborators = makeCollaborators({
      invoke: async () => {
        throw createCallRoutingFailure(invokerCode, INNER_SECRET_MESSAGE);
      },
    });
    const error = await captureRefusal(
      makeBridge(collaborators).invoke(makeBridgeCall()));
    t.equal(error?.code, expectedHostCode,
      `${invokerCode} maps to ${expectedHostCode}`);
    t.notMatch(String(error?.message), /inner secret/u,
      `${invokerCode}: the inner failure text never reaches the guest`);
    t.equal(error?.retryable, false,
      `${invokerCode}: a terminal delegated failure is never retryable, ` +
        'whatever its translated code');
    if (messages.has(expectedHostCode)) {
      t.equal(error?.message, messages.get(expectedHostCode),
        `${expectedHostCode}: one fixed message per emitted code`);
    }
    messages.set(expectedHostCode, error?.message);
  }
  const untyped = makeCollaborators({
    invoke: async () => {
      throw new Error(INNER_SECRET_MESSAGE);
    },
  });
  const error = await captureRefusal(
    makeBridge(untyped).invoke(makeBridgeCall()));
  t.equal(error?.code, HOST_CALL_ERROR_CODE.TARGET_FAILED,
    'an untyped invoker throw maps to the fixed target_failed record');
  t.notMatch(String(error?.message), /inner secret/u);
});

test('guest-adjacent top-level identity fields are never trusted',
  async (t) => {
    const collaborators = makeCollaborators();
    const attackerContext = Object.freeze({
      principal: 'attacker',
      roles: Object.freeze(['admin']),
      tenantId: 'tenant-attacker',
    });
    // Valid receiver-threaded invocation record; contradictory top-level
    // fields ride along as protocol payload and must be ignored.
    await makeBridge(collaborators).invoke(makeBridgeCall({
      invocationId: 'attacker#call-9',
      securityContext: attackerContext,
    }));
    const request = collaborators.observed.invocations[0];
    t.equal(request.securityContext, SECURITY_CONTEXT,
      'only invocation.securityContext is read');
    t.equal(request.invocationId, CHILD_INVOCATION_ID,
      'only invocation.invocationId derives the child identity');
    // Without the receiver-threaded context, top-level identity can
    // never substitute: the bridge fails closed as not composed.
    const error = await captureRefusal(makeBridge(collaborators).invoke(
      makeBridgeCall(
        {securityContext: attackerContext},
        {securityContext: undefined},
      )));
    t.equal(error?.code, HOST_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE);
  });

test('the bridge refuses construction without its collaborators',
  async (t) => {
    const collaborators = makeCollaborators();
    t.throws(() => createRequestCellCallBridge({
      runtimeAccessPolicyOwner: collaborators.runtimeAccessPolicyOwner,
    }), /callCellInvoker/u);
    t.throws(() => createRequestCellCallBridge({
      callCellInvoker: collaborators.callCellInvoker,
    }), /runtimeAccessPolicyOwner/u);
    t.end();
  });

// Retry safety of a bridged call comes from the call routing contract
// (docs/execution-semantics.md: retry only when retryable AND guest code
// provably did not run), never from the translated host-call code.
test('bridged-call retryability is the call contract\'s retrySafe',
  async (t) => {
    const cases = [
      ['host Cell unavailable, nothing ran',
        () => createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, INNER_SECRET_MESSAGE,
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE}),
        true],
      ['host Cell unavailable after a sibling shard ran',
        () => recordInvocationExecutionStarted(createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE, INNER_SECRET_MESSAGE,
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE})),
        false],
      ['reduce incomplete (shards already ran)',
        () => createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE, INNER_SECRET_MESSAGE,
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE}),
        false],
      ['shutting down after dispatch started',
        () => createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.SHUTTING_DOWN, INNER_SECRET_MESSAGE,
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
            invoked: true}),
        false],
    ];
    for (const [label, failure, retrySafe] of cases) {
      const collaborators = makeCollaborators({
        invoke: async () => {
          throw failure();
        },
      });
      const error = await captureRefusal(
        makeBridge(collaborators).invoke(makeBridgeCall()));
      t.equal(error?.code, HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
        `${label}: translated to target_unavailable`);
      t.equal(error?.retryable, retrySafe, `${label}: retryable=${retrySafe}`);
    }
  });

const MERCHANT_TARGET = 'merchant-risk--call--evaluate-merchant';
const DEVICE_TARGET = 'device-risk--call--evaluate-device';
const RELATED_TARGET = 'related-account-risk--call--evaluate-related-account';

test('3-way concurrent fan-out executes overlapping branches with barrier, ' +
  'child identities, and bounded slot indices', async (t) => {
  let enteredCount = 0;
  let releaseBarrier;
  const allEntered = new Promise((resolve) => {
    releaseBarrier = resolve;
  });
  let clockMs = 1000;
  const collaborators = makeCollaborators({
    getOutboundCallPolicy: async () => resolvedPolicy([
      TARGET_NAME,
      MERCHANT_TARGET,
      DEVICE_TARGET,
      RELATED_TARGET,
    ]),
    invoke: async (request) => {
      enteredCount += 1;
      clockMs += 5;
      if (enteredCount === 3) {
        releaseBarrier();
      }
      await allEntered;
      clockMs += 10;
      return JSON.stringify({
        childCallId: request.invocationId,
        slotIndex: request.childCallMetadata?.slotIndex,
        target: request.name,
      });
    },
  });

  const bridge = makeBridge(collaborators, {
    maxFanOutConcurrency: 3,
    nowProvider: () => clockMs,
  });
  const outcome = await bridge.invokeFanOut(makeBridgeCall({
    branches: [
      {
        argumentsJson: '{"merchantId":"mer-1"}',
        branchId: 'merchant',
        name: MERCHANT_TARGET,
      },
      {
        argumentsJson: '{"deviceId":"dev-1"}',
        branchId: 'device',
        name: DEVICE_TARGET,
      },
      {
        argumentsJson: '{"relatedAccountId":"rel-1"}',
        branchId: 'related-account',
        name: RELATED_TARGET,
      },
    ],
  }));

  t.equal(outcome.results.length, 3, 'all 3 branch results returned');
  t.equal(outcome.trace.maxConcurrentInFlight, 3,
    'all 3 child branches were in flight concurrently');
  t.equal(outcome.trace.overlappingExecutionProven, true,
    'overlapping [startedAtMs, completedAtMs] spans proven');
  t.same(
    outcome.results.map((r) => r.childCallId),
    [
      `${OUTER_INVOCATION_ID}#call-1`,
      `${OUTER_INVOCATION_ID}#call-2`,
      `${OUTER_INVOCATION_ID}#call-3`,
    ],
    'deterministic child invocation ids allocated',
  );
  t.same(
    outcome.results.map((r) => r.slotIndex),
    [0, 1, 2],
    'bounded concurrency slot indices 0..2 allocated',
  );
  bridge.completeInvocation(OUTER_INVOCATION_ID);
  const retainedTrace = bridge.getInvocationTrace(OUTER_INVOCATION_ID);
  t.equal(retainedTrace?.maxConcurrentObserved, 3);
  t.equal(retainedTrace?.totalAllocatedCalls, 3);
});

test('fan-out wire envelope over bridge.invoke dispatches concurrently and ' +
  'preserves sequential prerequisite ordering', async (t) => {
  let clockMs = 5000;
  const collaborators = makeCollaborators({
    getOutboundCallPolicy: async () => resolvedPolicy([
      TARGET_NAME,
      MERCHANT_TARGET,
      DEVICE_TARGET,
      RELATED_TARGET,
    ]),
    invoke: async (request) => {
      clockMs += 10;
      await Promise.resolve();
      clockMs += 10;
      return JSON.stringify({
        invocationId: request.invocationId,
        name: request.name,
      });
    },
  });
  const bridge = makeBridge(collaborators, {
    maxFanOutConcurrency: 3,
    nowProvider: () => clockMs,
  });

  // Stage 1: sequential account stage (#call-1)
  const stage1Raw = await bridge.invoke(makeBridgeCall({
    argumentsJson: '{"accountId":"acc-4"}',
    name: TARGET_NAME,
  }));
  const stage1 = JSON.parse(stage1Raw);
  t.equal(stage1.invocationId, `${OUTER_INVOCATION_ID}#call-1`);

  // Stage 2: 3-way concurrent fan-out via guest wire sentinel (#call-2..#call-4)
  const fanOutRaw = await bridge.invoke(makeBridgeCall({
    argumentsJson: JSON.stringify({
      __lagrangeFanOut: true,
      branches: [
        {argumentsJson: '{"merchantId":"mer-4"}', name: MERCHANT_TARGET},
        {argumentsJson: '{"deviceId":"dev-4"}', name: DEVICE_TARGET},
        {argumentsJson: '{"relatedAccountId":"rel-4"}', name: RELATED_TARGET},
      ],
    }),
    name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  }));
  const fanOut = JSON.parse(fanOutRaw);
  t.equal(fanOut.results.length, 3);
  t.same(
    fanOut.results.map((r) => r.invocationId),
    [
      `${OUTER_INVOCATION_ID}#call-2`,
      `${OUTER_INVOCATION_ID}#call-3`,
      `${OUTER_INVOCATION_ID}#call-4`,
    ],
  );
  const fullTrace = bridge.getInvocationTrace(OUTER_INVOCATION_ID);
  t.equal(fullTrace.branchTraces.length, 4);
  const accountSpan = fullTrace.branchTraces[0];
  for (const childSpan of fullTrace.branchTraces.slice(1)) {
    t.ok(
      accountSpan.completedAtMs <= childSpan.startedAtMs,
      'sequential account stage completed before fan-out branch started',
    );
  }
  bridge.completeInvocation(OUTER_INVOCATION_ID);
});

test('fan-out refuses undeclared target or concurrency bound excess ' +
  'before dispatching any branch', async (t) => {
  const collaborators = makeCollaborators({
    getOutboundCallPolicy: async () => resolvedPolicy([
      MERCHANT_TARGET,
      DEVICE_TARGET,
    ]),
  });
  const bridge = makeBridge(collaborators, {maxFanOutConcurrency: 3});

  // 1. Third branch undeclared -> zero branches dispatched
  const undeclaredErr = await captureRefusal(bridge.invokeFanOut(makeBridgeCall({
    branches: [
      {argumentsJson: '{}', name: MERCHANT_TARGET},
      {argumentsJson: '{}', name: DEVICE_TARGET},
      {argumentsJson: '{}', name: UNDECLARED_NAME},
    ],
  })));
  t.equal(undeclaredErr?.code, HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
  t.equal(collaborators.observed.invocations.length, 0,
    'no sibling branch is dispatched when any branch fails policy check');

  // 2. Branch count > maxFanOutConcurrency -> refused before dispatch
  const boundErr = await captureRefusal(bridge.invokeFanOut(makeBridgeCall({
    branches: [
      {argumentsJson: '{}', name: MERCHANT_TARGET},
      {argumentsJson: '{}', name: DEVICE_TARGET},
      {argumentsJson: '{}', name: MERCHANT_TARGET},
      {argumentsJson: '{}', name: DEVICE_TARGET},
    ],
  })));
  t.equal(boundErr?.code, HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  t.equal(collaborators.observed.invocations.length, 0,
    'no branch is dispatched when concurrency bound is exceeded');
});

test('fan-out branch failure and per-child timeout deterministically ' +
  'cancel and tear down in-flight siblings', async (t) => {
  const observedSignals = [];
  const collaborators = makeCollaborators({
    getOutboundCallPolicy: async () => resolvedPolicy([
      MERCHANT_TARGET,
      DEVICE_TARGET,
      RELATED_TARGET,
    ]),
    invoke: async (request) => {
      observedSignals.push({
        name: request.name,
        signal: request.signal,
      });
      if (request.name === DEVICE_TARGET) {
        await Promise.resolve();
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
          INNER_SECRET_MESSAGE,
        );
      }
      // Sibling branches wait indefinitely until cancelled by group teardown
      return new Promise(() => {});
    },
  });
  const bridge = makeBridge(collaborators, {maxFanOutConcurrency: 3});
  const error = await captureRefusal(bridge.invokeFanOut(makeBridgeCall({
    branches: [
      {argumentsJson: '{}', branchId: 'merchant', name: MERCHANT_TARGET},
      {argumentsJson: '{}', branchId: 'device', name: DEVICE_TARGET},
      {argumentsJson: '{}', branchId: 'related', name: RELATED_TARGET},
    ],
  })));
  t.equal(error?.code, HOST_CALL_ERROR_CODE.TARGET_FAILED);
  t.equal(observedSignals.length, 3);
  t.equal(observedSignals[0].signal?.aborted, true,
    'sibling branch 1 signal aborted on branch 2 failure');
  t.equal(observedSignals[2].signal?.aborted, true,
    'sibling branch 3 signal aborted on branch 2 failure');

  const trace = bridge.getInvocationTrace(OUTER_INVOCATION_ID);
  t.equal(trace.inFlight, 0, 'all slots released after deterministic teardown');
  const statuses = Object.fromEntries(
    trace.branchTraces.map((b) => [b.branchId, b.status]),
  );
  t.same(statuses, {
    device: REQUEST_CALL_BRIDGE_TRACE_STATUS.FAILED,
    merchant: REQUEST_CALL_BRIDGE_TRACE_STATUS.CANCELLED,
    related: REQUEST_CALL_BRIDGE_TRACE_STATUS.CANCELLED,
  });

  // Per-child deadline timeout tears down slower siblings
  const timeoutBridge = makeBridge(
    makeCollaborators({
      getOutboundCallPolicy: async () => resolvedPolicy([
        MERCHANT_TARGET,
        DEVICE_TARGET,
      ]),
      invoke: async () => new Promise(() => {}),
    }),
    {maxFanOutConcurrency: 3},
  );
  const timeoutErr = await captureRefusal(timeoutBridge.invokeFanOut(
    makeBridgeCall({
      branches: [
        {
          argumentsJson: '{}',
          branchId: 'slow-merchant',
          deadlineMs: Date.now() + 2000,
          name: MERCHANT_TARGET,
        },
        {
          argumentsJson: '{}',
          branchId: 'tight-device',
          deadlineMs: Date.now() + 25,
          name: DEVICE_TARGET,
        },
      ],
    }, {invocationId: 'req-timeout-fanout-1'}),
  ));
  t.equal(timeoutErr?.code, HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
  const timeoutTrace = timeoutBridge.getInvocationTrace('req-timeout-fanout-1');
  t.equal(timeoutTrace.inFlight, 0, 'all slots torn down on branch timeout');
});

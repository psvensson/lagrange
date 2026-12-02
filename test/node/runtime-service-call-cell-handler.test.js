import assert from 'node:assert/strict';
import {test} from 'node:test';

import {RuntimeServiceHandler} from
  '../../src/node/runtime-service-handler.js';
import {handleCallCellInvocation} from
  '../../src/node/runtime-service-call-cell-handler.js';
import {RUNTIME_KIND} from '../../src/constants/index.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  HEALTH_STATUS,
  RuntimeDriver,
  VALIDATION_STATUS,
} from '../../src/runtime/runtime-driver.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
  CALL_OUTCOME_CLASS,
  CallCellRoutingError,
  createCallRoutingFailure,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';

const NODE_ID = 'node-a';
const REPLICA_ID = 'call-service-r1';
const SERVICE_ID = 'call-service';
const TENANT_ID = 'tenant-a';
const CALL_ARGUMENTS = JSON.stringify({topN: 3});
const CALL_RESULT = JSON.stringify({kept: []});
const CUSTOM_BATCH_BYTE_BOUND = 2048;
const TEST_PARTITION_ID = 'tbl-ratings-p1';
const TEST_ACTIVE_STATUS = 'active';
const TEST_SELECT_AST_TYPE = 'SELECT';
const TEST_RATINGS_TABLE = 'ratings';
const TEST_RENDERED_SQL =
  'SELECT movie_id, rating_sum, rating_count FROM ratings';
const TEST_DECLARED_STATEMENT =
  'SELECT movie_id, SUM(rating) AS rating_sum, COUNT(*) AS rating_count ' +
  'FROM ratings GROUP BY movie_id ORDER BY movie_id ASC';
const TEST_DATA_LOCAL_INVOCATION_ID = 'call-invocation-data-local-bytes';
const TEST_DATA_LOCAL_INTENT_DIGEST = 'intent-digest-data-local-bytes';
const CALL_BATCH = Object.freeze([
  Object.freeze({
    columns: Object.freeze([
      Object.freeze({
        name: 'id',
        val: Object.freeze({tag: 'integer', val: 1n}),
      }),
    ]),
  }),
]);

function createCallRoute(overrides = {}) {
  return {
    bindingVersionId: 'binding-version-call',
    name: 'top-scores',
    nodeId: NODE_ID,
    replicaId: REPLICA_ID,
    serviceId: SERVICE_ID,
    tenantId: TENANT_ID,
    ...overrides,
  };
}

function createCallPayload(overrides = {}) {
  return {
    batch: CALL_BATCH,
    call: {
      arguments: CALL_ARGUMENTS,
      name: 'top-scores',
    },
    invocation: {
      deadlineMs: Date.now() + 30_000,
      id: 'call-invocation-1',
      intentDigest: 'intent-digest-1',
    },
    operation: CALL_CELL_ROUTE_OPERATION,
    route: createCallRoute(),
    type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    ...overrides,
  };
}

function createCallEnvelope(payload = createCallPayload()) {
  return {
    metadata: {roles: ['service-caller']},
    operation: CALL_CELL_ROUTE_OPERATION,
    payload,
    principal: 'principal-a',
    tenantId: TENANT_ID,
  };
}

function createHandlerFixture(options = {}) {
  const invocations = [];
  const handler = {
    callBindingRouteResolver: options.callBindingRouteResolver || {
      assertSelectedRoute(_call, route) {
        return route;
      },
    },
    localReplicas: options.localReplicas === undefined ?
      new Map([[
        REPLICA_ID,
        {
          entityId: SERVICE_ID,
          replicaHandle: {serviceId: REPLICA_ID},
          status: ReplicaStatus.ACTIVE,
        },
      ]]) :
      options.localReplicas,
    nodeId: options.nodeId || NODE_ID,
    serviceRuntimeLifecycle: 'serviceRuntimeLifecycle' in options ?
      options.serviceRuntimeLifecycle :
      {
        async health() {
          return {status: 'healthy'};
        },
        async invoke(_handle, invocation) {
          invocations.push(invocation);
          return {
            partials: [{key: 'partial:1', partial: '{"id":"1"}'}],
            result: CALL_RESULT,
          };
        },
      },
  };
  return {handler, invocations};
}

test('call Cell handler rejects an invalid payload without throwing',
  async () => {
    const {handler} = createHandlerFixture();
    const envelope = createCallEnvelope(
      createCallPayload({call: {arguments: CALL_ARGUMENTS}}),
    );
    const response = await handleCallCellInvocation(handler, envelope);
    assert.equal(response.processed, false);
    assert.equal(response.handlerProcessed, true);
    assert.deepEqual(response.partials, []);
    assert.equal(
      response.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
    );
    assert.equal(
      response.invocationOutcome.classification,
      CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
    );
    assert.equal(response.invocationOutcome.invoked, false);
  },
);

test('call Cell handler reports a stale route target as retryable',
  async () => {
    const {handler} = createHandlerFixture({
      localReplicas: new Map(),
    });
    const response = await handleCallCellInvocation(
      handler,
      createCallEnvelope(),
    );
    assert.equal(response.processed, false);
    assert.equal(
      response.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    );
    assert.equal(
      response.invocationOutcome.classification,
      CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    );
    assert.equal(response.invocationOutcome.invoked, false);
  },
);

test('call Cell handler reports an expired deadline before routing',
  async () => {
    const {handler} = createHandlerFixture();
    const payload = createCallPayload();
    payload.invocation.deadlineMs = Date.now() - 1;
    const response = await handleCallCellInvocation(
      handler,
      createCallEnvelope(payload),
    );
    assert.equal(response.processed, false);
    assert.equal(
      response.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    );
    assert.equal(response.invocationOutcome.invoked, false);
  },
);

test('call Cell handler returns the processed result and partials',
  async () => {
    const {handler, invocations} = createHandlerFixture();
    const response = await handleCallCellInvocation(
      handler,
      createCallEnvelope(),
    );
    assert.equal(response.processed, true);
    assert.equal(response.handlerProcessed, true);
    assert.equal(response.componentResult, CALL_RESULT);
    assert.deepEqual(
      response.partials,
      [{key: 'partial:1', partial: '{"id":"1"}'}],
    );
    assert.equal(response.invocationOutcome.invoked, true);
    assert.equal(response.invocationOutcome.code, null);
    assert.equal(invocations.length, 1);
    const invocation = invocations[0];
    assert.deepEqual(invocation.args, [CALL_BATCH, CALL_ARGUMENTS]);
    assert.equal(invocation.exportName, 'run');
    assert.equal(invocation.invocationId, 'call-invocation-1');
    assert.equal(invocation.intentDigest, 'intent-digest-1');
    assert.equal(invocation.invocationServiceId, SERVICE_ID);
    assert.equal(invocation.tenantId, TENANT_ID);
    assert.equal(typeof invocation.assertCurrentTarget, 'function');
  },
);

test('call Cell handler wraps invoke failures in a typed failure envelope',
  async () => {
    const {handler} = createHandlerFixture({
      serviceRuntimeLifecycle: {
        async health() {
          return {status: 'healthy'};
        },
        async invoke() {
          throw new Error('component exploded');
        },
      },
    });
    const response = await handleCallCellInvocation(
      handler,
      createCallEnvelope(),
    );
    assert.equal(response.processed, false);
    assert.equal(response.handlerProcessed, true);
    assert.equal(
      response.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
    );
    assert.equal(response.invocationOutcome.invoked, true);
    assert.equal(
      response.invocationOutcome.message,
      'component exploded',
    );
  },
);

test('runtime-service-handler dispatches call cell envelopes to the ' +
  'call handler', async () => {
  const {handler, invocations} = createHandlerFixture();
  const runtimeServiceHandler = new RuntimeServiceHandler({
    callBindingRouteResolver: handler.callBindingRouteResolver,
    nodeId: NODE_ID,
    serviceRuntimeLifecycle: handler.serviceRuntimeLifecycle,
  });
  runtimeServiceHandler.localReplicas = handler.localReplicas;
  const envelope = createCallEnvelope();
  const response = await runtimeServiceHandler.handleMessage(envelope);
  assert.equal(response.processed, true);
  assert.equal(response.componentResult, CALL_RESULT);
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0].exportName, 'run');
});

test('call Cell handler marks a typed retryable failure raised after the ' +
  'invocation started as invoked (uncertain, never retry-safe)', async () => {
  const {handler} = createHandlerFixture({
    serviceRuntimeLifecycle: {
      async health() {
        return {status: 'healthy'};
      },
      async invoke() {
        throw new CallCellRoutingError(
          CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          'target moved while the component was running',
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      },
    },
  });
  const response = await handleCallCellInvocation(
    handler, createCallEnvelope());
  const outcome = response.invocationOutcome;
  assert.equal(outcome.code, CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE);
  assert.equal(outcome.invoked, true);
  const surfaced = createCallRoutingFailure(outcome.code, outcome.message, {
    classification: outcome.classification,
    invoked: outcome.invoked,
  });
  assert.equal(publicCallOutcomeOf(surfaced).outcomeClass,
    CALL_OUTCOME_CLASS.OUTCOME_UNCERTAIN);
  assert.equal(publicCallOutcomeOf(surfaced).retrySafe, false);
});

test('call Cell handler refuses a route of another tenant as an ' +
  'authorization failure before anything runs', async () => {
  const {handler, invocations} = createHandlerFixture();
  const payload = createCallPayload({
    route: createCallRoute({tenantId: 'tenant-other'}),
  });
  const response = await handleCallCellInvocation(
    handler, createCallEnvelope(payload));
  const outcome = response.invocationOutcome;
  assert.equal(outcome.code, CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED);
  assert.equal(outcome.classification,
    CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL);
  assert.equal(outcome.invoked, false);
  assert.equal(invocations.length, 0);
});

test('call Cell handler attributes data-local shard partition reads to the ' +
  'issuing service', async () => {
  const recordedAccesses = [];
  const {handler, invocations} = createHandlerFixture();
  handler.partitionServicesProvider = () => new Map([[
    'tbl-ratings-p1',
    {
      isStopped: false,
      status: 'active',
      executeQuery: async () => ({
        rows: [{movie_id: 50, rating_sum: 20, rating_count: 4}],
        success: true,
      }),
    },
  ]]);
  handler.cdcIntegrationService = {
    sqlQueryEngine: {
      parse: () => ({type: 'SELECT', from: {name: 'ratings'}, where: null}),
      queryExecutor: {
        buildSelectSQL: () =>
          'SELECT movie_id, rating_sum, rating_count FROM ratings',
      },
      recordServicePartitionAccess(options, partitionIds, accessKind) {
        recordedAccesses.push({options, partitionIds, accessKind});
      },
    },
  };
  const payload = createCallPayload({
    batch: undefined,
    invocation: {
      callCell: {batchRowBound: 4096},
      deadlineMs: Date.now() + 30_000,
      id: 'call-invocation-data-local',
      intentDigest: 'intent-digest-data-local',
    },
    partitionId: 'tbl-ratings-p1',
    route: createCallRoute({
      statement:
        'SELECT movie_id, SUM(rating) AS rating_sum, COUNT(*) AS rating_count ' +
        'FROM ratings GROUP BY movie_id ORDER BY movie_id ASC',
    }),
  });
  const response = await handleCallCellInvocation(
    handler,
    createCallEnvelope(payload),
  );
  assert.equal(response.processed, true);
  assert.equal(invocations.length, 1);
  assert.deepEqual(recordedAccesses, [{
    options: {issuingServiceId: SERVICE_ID},
    partitionIds: ['tbl-ratings-p1'],
    accessKind: 'r',
  }]);
});

test('call Cell handler forwards batchByteBound as resultMaxBytes on ' +
  'data-local shard reads', async () => {
  let capturedOptions = null;
  const {handler} = createHandlerFixture();
  handler.partitionServicesProvider = () => new Map([[
    TEST_PARTITION_ID,
    {
      isStopped: false,
      status: TEST_ACTIVE_STATUS,
      executeQuery: async (_sql, _params, options) => {
        capturedOptions = options;
        return {
          rows: [{movie_id: 50, rating_sum: 20, rating_count: 4}],
          success: true,
        };
      },
    },
  ]]);
  handler.cdcIntegrationService = {
    sqlQueryEngine: {
      parse: () => ({
        type: TEST_SELECT_AST_TYPE,
        from: {name: TEST_RATINGS_TABLE},
        where: null,
      }),
      queryExecutor: {
        buildSelectSQL: () => TEST_RENDERED_SQL,
      },
    },
  };
  const payload = createCallPayload({
    batch: undefined,
    invocation: {
      callCell: {
        batchRowBound: 4096,
        batchByteBound: CUSTOM_BATCH_BYTE_BOUND,
      },
      deadlineMs: Date.now() + 30_000,
      id: TEST_DATA_LOCAL_INVOCATION_ID,
      intentDigest: TEST_DATA_LOCAL_INTENT_DIGEST,
    },
    partitionId: TEST_PARTITION_ID,
    route: createCallRoute({
      statement: TEST_DECLARED_STATEMENT,
    }),
  });
  const response = await handleCallCellInvocation(
    handler,
    createCallEnvelope(payload),
  );
  assert.equal(response.processed, true);
  assert.equal(capturedOptions?.resultMaxBytes, CUSTOM_BATCH_BYTE_BOUND);
});

test('call Cell handler sets durableFence=false and ServiceRuntimeLifecycle executes ' +
  'run and reduce without querying or writing wasm_operations', async () => {
  const journalQueries = [];
  const driverInvocations = [];

  class StubCallCellDriver extends RuntimeDriver {
    constructor() {
      super(RUNTIME_KIND.WASM_COMPONENT);
    }

    validate() {
      return {status: VALIDATION_STATUS.VALID};
    }

    async health() {
      return {status: HEALTH_STATUS.HEALTHY};
    }

    async invoke(_replicaContext, invocation) {
      driverInvocations.push(invocation);
      if (invocation.exportName === 'reduce') {
        return {partials: [], result: JSON.stringify({reduced: true})};
      }
      return {
        delegationUsage: {consumedCalls: 1, consumedPartialBytes: 16},
        partials: [{key: 'partial:1', partial: '{"v":1}'}],
        result: CALL_RESULT,
      };
    }
  }

  const registry = new RuntimeDriverRegistry();
  registry.register(new StubCallCellDriver());
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setQueryExecutorFactory(() => ({
    async executeInternal(sql, params) {
      journalQueries.push({params, sql});
      throw new Error(`unexpected wasm_operations journal access: ${sql}`);
    },
    async executeRequest() {
      return {rows: [], success: true};
    },
  }));

  const replicaHandle = {
    entityId: SERVICE_ID,
    runtime_kind: RUNTIME_KIND.WASM_COMPONENT,
    runtime_ref: 'registry.example.test/acme/call-cell:1.0.0',
    serviceId: REPLICA_ID,
    service_id: SERVICE_ID,
    tenantId: TENANT_ID,
  };
  const {handler} = createHandlerFixture({
    localReplicas: new Map([[
      REPLICA_ID,
      {
        entityId: SERVICE_ID,
        replicaHandle,
        status: ReplicaStatus.ACTIVE,
      },
    ]]),
    serviceRuntimeLifecycle: lifecycle,
  });

  const runResponse = await handleCallCellInvocation(
    handler,
    createCallEnvelope(createCallPayload()),
  );
  assert.equal(runResponse.processed, true);
  assert.equal(runResponse.componentResult, CALL_RESULT);
  assert.deepEqual(runResponse.partials, [{key: 'partial:1', partial: '{"v":1}'}]);
  assert.deepEqual(runResponse.delegationUsage, {consumedCalls: 1, consumedPartialBytes: 16});
  assert.equal(runResponse.invocationOutcome.invoked, true);
  assert.equal(runResponse.invocationOutcome.replayed, false);

  const reduceResponse = await handleCallCellInvocation(
    handler,
    createCallEnvelope(createCallPayload({
      batch: undefined,
      invocation: {
        deadlineMs: Date.now() + 30_000,
        exportName: 'reduce',
        id: 'call-invocation-1#reduce',
        intentDigest: 'intent-digest-1',
      },
      partials: [['k1', 1]],
    })),
  );
  assert.equal(reduceResponse.processed, true);
  assert.equal(reduceResponse.componentResult, JSON.stringify({reduced: true}));
  assert.equal(reduceResponse.invocationOutcome.invoked, true);
  assert.equal(reduceResponse.invocationOutcome.replayed, false);

  assert.equal(driverInvocations.length, 2);
  assert.equal(driverInvocations[0].exportName, 'run');
  assert.equal(driverInvocations[0].durableFence, false);
  assert.equal(driverInvocations[1].exportName, 'reduce');
  assert.equal(driverInvocations[1].durableFence, false);
  assert.equal(
    journalQueries.length,
    0,
    'Call Cell run and reduce must perform zero wasm_operations queries or writes',
  );
});

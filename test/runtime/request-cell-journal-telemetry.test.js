/**
 * Request Cell invocation-journal telemetry (quest
 * scenario-b-warm-path-phase-telemetry): the real invocation owner times its
 * claim INSERT, driver run and settlement UPDATE, and the real receiver
 * classifies each delivery's ingress. The journal executor and the runtime
 * driver are the substituted ports; each advances the shared telemetry clock
 * by a known amount so every timing assertion is exact. The journal
 * statements each invocation issues are asserted unchanged by recording.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {RUNTIME_KIND} from '../../src/constants/index.js';
import {WASM_OPERATION_STATE} from '../../src/constants/wasm-meta.js';
import {createCallCellTelemetryStore} from '../../src/diagnostics/call-cell-telemetry.js';
import {configureSharedSyncSectionClock} from '../../src/diagnostics/event-loop-gap-watchdog.js';
import {
  createRequestCellJournalTelemetrySink,
} from '../../src/diagnostics/request-cell-journal-telemetry.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {createRequestCellInvocationOwner} from
  '../../src/runtime/request-cell-invocation-owner.js';
import {HEALTH_STATUS, RuntimeDriver, VALIDATION_STATUS} from
  '../../src/runtime/runtime-driver.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {
  REQUEST_CELL_ROUTE_ERROR_CODE,
  REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  REQUEST_CELL_ROUTE_OPERATION,
  RequestCellRoutingError,
} from '../../src/service/request-cell-routing-contract.js';

ConfigurationManager.getInstance().initialize();
LoggingService.getInstance().initialize({level: 'error'});

const INSERT_MS = 7;
const DRIVER_MS = 11;
const UPDATE_MS = 13;
const NODE_ID = 'executing-node';
const SERVICE_ID = 'journal-svc';
const REPLICA_ID = 'journal-svc-r1';
const TENANT_ID = 'tenant-journal';

function virtualClock() {
  let nowMs = 5000;
  configureSharedSyncSectionClock(() => nowMs);
  return {advance: (ms) => {
    nowMs += ms;
  }};
}

function journalExecutor(clock, {completedRow = null} = {}) {
  const statements = [];
  return {
    statements,
    async executeInternal(sql, _params) {
      statements.push(sql.split(' ')[0]);
      if (sql.startsWith('INSERT')) {
        clock.advance(INSERT_MS);
        return completedRow ?
          {error: 'UNIQUE constraint failed: wasm_operations.operation_id', success: false} :
          {affectedRows: 1, success: true};
      }
      if (sql.startsWith('SELECT')) return {rows: [completedRow], success: true};
      clock.advance(UPDATE_MS);
      return {affectedRows: 1, success: true};
    },
  };
}

function fencedInvocation(id, records) {
  return {
    intentDigest: `${id}-intent`,
    invocationId: id,
    now: () => 1000,
    ...(records ? {onInvocationJournalTelemetry: (record) => records.push(record)} : {}),
    tenantId: TENANT_ID,
  };
}

async function invokeFenced(executor, invocation, driver) {
  const owner = {_queryExecutorFactory: () => executor, emit() {}};
  const invocationOwner = createRequestCellInvocationOwner({
    QUERY_EXECUTOR_FACTORY_EVENT: Object.freeze({EXECUTOR_INJECTED: 'executor_injected'}),
    WASM_OPERATION_STATE,
  });
  return invocationOwner.invokeWithDurableFence(
    owner, {service_id: SERVICE_ID, tenantId: TENANT_ID}, SERVICE_ID, invocation, driver);
}

test('the owner times the claim INSERT, driver and settlement UPDATE of each outcome',
  async () => {
    const clock = virtualClock();
    try {
      const records = [];
      const completedExecutor = journalExecutor(clock);
      const outcome = await invokeFenced(completedExecutor, fencedInvocation('inv-ok', records),
        async () => {
          clock.advance(DRIVER_MS);
          return {body: 'ok', headers: [], status: 200};
        });
      assert.equal(outcome.journaled, true);
      assert.deepEqual(completedExecutor.statements, ['INSERT', 'UPDATE']);
      assert.deepEqual(records[0], {
        claimInsertMs: INSERT_MS, driverMs: DRIVER_MS, kind: 'claimed',
        settlement: 'completed', settleUpdateMs: UPDATE_MS,
        totalMs: INSERT_MS + DRIVER_MS + UPDATE_MS,
      });

      const failedExecutor = journalExecutor(clock);
      await assert.rejects(
        invokeFenced(failedExecutor, fencedInvocation('inv-fail', records), async () => {
          clock.advance(DRIVER_MS);
          throw new RequestCellRoutingError(
            REQUEST_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED, 'guest trapped', {invoked: true});
        }),
        {code: REQUEST_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED},
      );
      assert.deepEqual(failedExecutor.statements, ['INSERT', 'UPDATE']);
      assert.deepEqual(records[1], {
        claimInsertMs: INSERT_MS, driverMs: DRIVER_MS, kind: 'claimed',
        settlement: 'failed', settleUpdateMs: UPDATE_MS,
        totalMs: INSERT_MS + DRIVER_MS + UPDATE_MS,
      });

      const replayExecutor = journalExecutor(clock, {completedRow: {
        command: `invoke:${SERVICE_ID}:inv-replay-intent`, created_at: 1000,
        operation_id: 'op-replayed', result: '{"status":200}',
        state: WASM_OPERATION_STATE.COMPLETED, updated_at: 1000,
      }});
      const replay = await invokeFenced(replayExecutor, fencedInvocation('inv-replay', records),
        async () => assert.fail('a replayed outcome never runs the driver'));
      assert.equal(replay.replayed, true);
      assert.deepEqual(records[2], {
        claimInsertMs: INSERT_MS, driverMs: null, kind: 'claimed', settlement: null,
        settleUpdateMs: null, totalMs: INSERT_MS,
      });
    } finally {
      configureSharedSyncSectionClock(null);
    }
  });

test('a waiter joining an in-flight invocation is counted and writes nothing', async () => {
  const clock = virtualClock();
  try {
    const records = [];
    const executor = journalExecutor(clock);
    const owner = {_queryExecutorFactory: () => executor, emit() {}};
    const invocationOwner = createRequestCellInvocationOwner({
      QUERY_EXECUTOR_FACTORY_EVENT: Object.freeze({EXECUTOR_INJECTED: 'executor_injected'}),
      WASM_OPERATION_STATE,
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const driver = async () => {
      await gate;
      return {body: 'joined', headers: [], status: 200};
    };
    const definition = {service_id: SERVICE_ID, tenantId: TENANT_ID};
    const first = invocationOwner.invokeWithDurableFence(
      owner, definition, SERVICE_ID, fencedInvocation('inv-join', records), driver);
    const second = invocationOwner.invokeWithDurableFence(
      owner, definition, SERVICE_ID, fencedInvocation('inv-join', records), driver);
    release();
    assert.deepEqual(await second, await first);
    assert.deepEqual(executor.statements, ['INSERT', 'UPDATE'], 'one journal pair for both');
    assert.deepEqual(records.map((record) => record.kind), ['joined', 'claimed']);
  } finally {
    configureSharedSyncSectionClock(null);
  }
});

test('recording leaves outcomes and journal statements unchanged', async () => {
  const clock = virtualClock();
  try {
    const driver = async () => ({body: 'same', headers: [], status: 200});
    const measuredExecutor = journalExecutor(clock);
    const bareExecutor = journalExecutor(clock);
    const measured = await invokeFenced(
      measuredExecutor, fencedInvocation('inv-same', []), driver);
    const bare = await invokeFenced(bareExecutor, fencedInvocation('inv-same', null), driver);
    assert.deepEqual(measured, bare);
    assert.deepEqual(measuredExecutor.statements, bareExecutor.statements);
  } finally {
    configureSharedSyncSectionClock(null);
  }
});

class StubRequestCellDriver extends RuntimeDriver {
  constructor(clock) {
    super(RUNTIME_KIND.WASM_COMPONENT);
    this.clock = clock;
  }

  validate() {
    return {status: VALIDATION_STATUS.VALID};
  }

  async health() {
    return {status: HEALTH_STATUS.HEALTHY};
  }

  async invoke() {
    this.clock.advance(DRIVER_MS);
    return {body: 'routed', headers: [], status: 200};
  }
}

function serviceEnvelope(id, route) {
  return {
    metadata: {roles: ['service-caller']},
    operation: REQUEST_CELL_ROUTE_OPERATION,
    payload: {
      invocation: {deadlineMs: Date.now() + 30_000, id, intentDigest: `${id}-intent`},
      request: {body: '{}', headers: [], method: 'POST', path: '/decide', url: '/decide'},
      route,
      type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: 'principal-journal',
    tenantId: TENANT_ID,
  };
}

test('the receiver classifies each delivery\'s ingress and records the journal pair ' +
  'into the node store', async () => {
  const clock = virtualClock();
  try {
    const registry = new RuntimeDriverRegistry();
    registry.register(new StubRequestCellDriver(clock));
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);
    const executor = journalExecutor(clock);
    lifecycle.setQueryExecutorFactory(() => executor);
    const store = createCallCellTelemetryStore();
    const route = {
      bindingVersionId: 'bv-journal', nodeId: NODE_ID, replicaId: REPLICA_ID,
      serviceId: SERVICE_ID, tenantId: TENANT_ID,
    };
    const handler = new RuntimeServiceHandler({
      cdcIntegrationService: {sqlQueryEngine: {callCellTelemetry: store}},
      nodeId: NODE_ID,
      requestBindingRouteResolver: {assertSelectedRoute: () => route},
      serviceRuntimeLifecycle: lifecycle,
    });
    handler.localReplicas.set(REPLICA_ID, {
      entityId: SERVICE_ID,
      replicaHandle: {
        entityId: SERVICE_ID, runtime_kind: RUNTIME_KIND.WASM_COMPONENT,
        runtime_ref: 'registry.example.test/acme/request-cell:1.0.0',
        serviceId: REPLICA_ID, service_id: SERVICE_ID, tenantId: TENANT_ID,
      },
      status: ReplicaStatus.ACTIVE,
    });

    const local = await handler.handleMessage(
      {messageId: 'm-1', payload: serviceEnvelope('inv-local', route), sourceNodeId: NODE_ID});
    const forwarded = await handler.handleMessage(
      {messageId: 'm-2', payload: serviceEnvelope('inv-fwd', route), sourceNodeId: 'ingress-7'});
    const direct = await handler.handleMessage(serviceEnvelope('inv-direct', route));
    for (const response of [local, forwarded, direct]) {
      assert.equal(response.processed, true, JSON.stringify(response));
    }

    const {requestCells} = store.snapshot({includeRaftDurability: false});
    assert.equal(requestCells.claimedInvocations, 3);
    assert.equal(requestCells.completedSettlements, 3);
    assert.equal(requestCells.ingressLocal, 1);
    assert.equal(requestCells.ingressForwarded, 1);
    assert.equal(requestCells.ingressUnknown, 1, 'an envelope without a sender is unknown');
    assert.equal(requestCells.histograms.claimInsertMs.sumMs, 3 * INSERT_MS);
    assert.equal(requestCells.histograms.driverMs.sumMs, 3 * DRIVER_MS);
    assert.equal(requestCells.histograms.settleUpdateMs.sumMs, 3 * UPDATE_MS);
    assert.equal(requestCells.histograms.totalMs.sumMs, 3 * (INSERT_MS + DRIVER_MS + UPDATE_MS));
  } finally {
    configureSharedSyncSectionClock(null);
  }
});

test('the ingress sink classifies by node identity and is absent without a store', () => {
  const store = createCallCellTelemetryStore();
  createRequestCellJournalTelemetrySink(store, 'n1', 'n1')({kind: 'joined'});
  createRequestCellJournalTelemetrySink(store, 'n1', 'n2')({kind: 'joined'});
  createRequestCellJournalTelemetrySink(store, null, 'n2')({kind: 'joined'});
  const {requestCells} = store.snapshot({includeRaftDurability: false});
  assert.deepEqual(
    [requestCells.ingressLocal, requestCells.ingressForwarded, requestCells.ingressUnknown],
    [1, 1, 1],
  );
  assert.equal(createRequestCellJournalTelemetrySink(null, 'n1', 'n1'), null);
  assert.equal(createRequestCellJournalTelemetrySink(undefined, 'n1', 'n1'), null);
});

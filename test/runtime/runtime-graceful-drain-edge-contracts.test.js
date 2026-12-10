/**
 * Real-component adversarial edge-contract witnesses for Track B (F1–F5):
 *   F1: Pre-execution TOCTOU closure across Request Cell
 *       `resolveRuntimeAccessTables` await and whole-node `driver.shutdown()`.
 *   F2: Request Cell drain-timeout `INVOCATION_AMBIGUOUS` / HTTP 503 /
 *       durable fence `CANCELLED` + `safeToRetry: false` (no duplicate retry,
 *       no ghost `FAILED` row) + default drain timeout stretching to active
 *       `activeDeadlineMs` / `wall_time_ms` up to 300s.
 *   F3: Production `SQLQueryEngine` + `RuntimeReplicaStateProjectionOwner`
 *       commits `REMOVING` on `services-p1` BEFORE worker termination and
 *       bounds hung `services-p1` writes without stalling worker teardown.
 *   F4: Drain timeout during `readInvocationContexts` and `writeEffects`
 *       cancels immediately with `Component instance drain timed out` and
 *       never posts to a terminated worker or leaks wall-budget timers.
 *   F5: Concurrent `driver.stop()` coalescing + listener delivery + cleanup
 *       in `finally`, mid-drain fault `_running` preservation, and forced
 *       worker cleanup when an error fires after `beginDrain` before stop.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {
  UNIFIED_SERVICE_TYPE,
  WASM_OPERATION_STATE,
} from '../../src/constants/index.js';
import {
  STATE_PROJECTION_EVENT,
} from '../../src/constants/runtime.js';
import {RuntimeServiceHandler} from
  '../../src/node/runtime-service-handler.js';
import {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
} from '../../src/query/runtime-replica-state-projection-owner.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  ExecutorOutcomeEmitter,
  OUTCOME_EVENT_NAME,
} from '../../src/rebalancer/executor-outcome-emitter.js';
import {
  EXECUTOR_OUTCOME_TYPE,
} from '../../src/rebalancer/executor-outcome-constants.js';
import {
  ReplicaOperationField,
} from '../../src/rebalancer/replica-operation-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {
  CELL_DRAIN_OUTCOME,
  DEFAULT_CELL_DRAIN_TIMEOUT_MS,
  MAX_CELL_DRAIN_TIMEOUT_MS,
  createDrainTimeoutError,
  raceWithInvocationAbort,
  resolveCellStopOptions,
  resolveEffectiveDrainTimeoutMs,
  runInvocationWithinWallBudget,
} from '../../src/runtime/wasi-component-cell-drain.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from
  '../../src/service/adapters/runtime-service-adapter.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  RequestCellRoutingError,
} from '../../src/service/request-cell-routing-contract.js';
import {ServiceLifecycleManager} from
  '../../src/service/service-lifecycle-manager.js';
import {
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createActualRow,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {
  STARTUP_WITNESS_CELL_BUDGETS,
  STARTUP_WITNESS_COMPONENT_BYTES,
} from './wasi-component-startup-witness-fixture.js';
import {
  createMockMessageRouter,
  createMockSystemCache,
} from '../query/sql-query-engine-test-support.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';

const HOST_CALL_WORKER_PATH = fileURLToPath(
  new URL('./helpers/drain-witness-cell-worker.js', import.meta.url),
);
const NODE_A = 'edge-drain-node-a';
const TENANT_ID = 'tenant-a';
const WAIT_TIMEOUT_MS = 4_000;
const POLL_INTERVAL_MS = 10;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, reject, resolve};
}

function sha256Hex(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

async function waitFor(predicate, description, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

async function awaitEnteredOrEarlyExit(enteredPromise, operationPromise, label) {
  const outcome = await Promise.race([
    enteredPromise.then(() => ({entered: true})),
    operationPromise.then(
      (result) => ({entered: false, result}),
      (error) => ({entered: false, error}),
    ),
  ]);
  if (!outcome.entered) {
    assert.fail(
      `${label} exited before entering host call: ` +
        `${outcome.error ? outcome.error.message : JSON.stringify(outcome.result)}`,
    );
  }
}

function buildRequestDeploymentRows() {
  const rows = createDeploymentRows();
  return {
    artifact: rows.artifact,
    bindingRow: rows.bindingRow,
    definition: rows.definition,
  };
}

function buildRequestEnvelope(route, invocationId, body = {payload: 'edge'}) {
  return {
    metadata: {roles: ['application']},
    payload: {
      invocation: {
        deadlineMs: Date.now() + 25_000,
        id: invocationId,
        intentDigest: sha256Hex(JSON.stringify({body, invocationId})),
        kind: 'request',
      },
      request: {
        body: JSON.stringify(body),
        headers: {'content-type': 'application/json'},
        method: 'POST',
        path: '/cell',
        query: {},
      },
      route,
    },
    principal: 'app-user',
    tenantId: TENANT_ID,
    type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  };
}

function createHungHostCallRuntime(artifact) {
  const hostCallEntered = deferred();
  const cellRuntime = new WasiComponentCellRuntime({
    maxQueueDepth: 4,
    maxSlotsPerService: 1,
    minWarmSlots: 1,
    workerPath: HOST_CALL_WORKER_PATH,
  });
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  driver.setRequestCallBridge(async () => {
    hostCallEntered.resolve();
    await new Promise(() => {});
  });
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  return {cellRuntime, driver, hostCallEntered, lifecycle};
}

describe('Track B adversarial review edge contracts (F1–F5)', () => {
  it('F1: closes pre-execution TOCTOU across resolveRuntimeAccessTables ' +
    'and whole-node driver.shutdown() without resurrecting ghost FAILED rows', async () => {
    const rows = buildRequestDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const journal = new MemoryInvocationJournal();
    const projectedStatuses = [];
    const policyEntered = deferred();
    const releasePolicy = deferred();

    const cellRuntime = new WasiComponentCellRuntime({
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      workerPath: HOST_CALL_WORKER_PATH,
    });
    const driver = new WasmComponentDriver({
      artifactLoader: async () => rows.artifact,
      componentRuntime: cellRuntime,
    });
    const registry = new RuntimeDriverRegistry();
    registry.register(driver);
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);
    lifecycle.setStateProjectionWriter(async (_serviceId, stateRow) => {
      projectedStatuses.push(stateRow.status);
    });
    lifecycle.setQueryExecutorFactory(() => ({
      executeInternal: (sql, params) => journal.execute(sql, params),
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => {
        policyEntered.resolve();
        await releasePolicy.promise;
        return {policy: {tables: []}, status: 'resolved'};
      },
    }));

    const handle = {
      ...rows.definition,
      entityId,
      nodeId: NODE_A,
      replicaId: replicaR1,
      serviceId: replicaR1,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      tenantId: TENANT_ID,
    };

    try {
      await lifecycle.prepare(handle, {nodeId: NODE_A});
      await lifecycle.start(handle);

      // Start fenced Request Cell invocation that pauses inside resolveRuntimeAccessTables.
      const invokePromise = lifecycle.invoke(handle, {
        args: [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/edge-drain'})],
        deadlineMs: Date.now() + 20_000,
        intentDigest: sha256Hex('toctou-access-policy'),
        invocationId: 'inv-toctou-policy-1',
        tenantId: TENANT_ID,
      });
      await policyEntered.promise;

      // Complete full stop() while invocation is suspended inside resolveRuntimeAccessTables.
      await lifecycle.stop(handle, {drainTimeoutMs: 500});
      releasePolicy.resolve();

      await assert.rejects(
        () => invokePromise,
        (error) =>
          error?.code === REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
          error?.classification === REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
          error?.invoked === false &&
          error?.preserveReplicaState === true,
      );

      // Durable fence row must be CANCELLED + safeToRetry=true (NOT FAILED).
      const journalRows = [...journal.rows.values()];
      assert.equal(journalRows.length, 1);
      assert.equal(journalRows[0].state, WASM_OPERATION_STATE.CANCELLED);
      assert.equal(JSON.parse(journalRows[0].error).safeToRetry, true);

      // No ghost FAILED row may be projected after STOPPED.
      assert.deepEqual(
        projectedStatuses,
        ['created', 'active', ReplicaStatus.REMOVING, 'stopped'],
        'pre-execution TOCTOU refusal must never resurrect a ghost FAILED services row',
      );

      // Part B: whole-node driver.shutdown() synchronously sets _draining
      // before first await and clears _draining on completion.
      const replicaR2 = `${entityId}-r2`;
      const handle2 = {...handle, replicaId: replicaR2, serviceId: replicaR2};
      await lifecycle.prepare(handle2, {nodeId: NODE_A});
      await lifecycle.start(handle2);

      const runtimeShutdownGate = deferred();
      const origRuntimeShutdown = cellRuntime.shutdown.bind(cellRuntime);
      cellRuntime.shutdown = async () => {
        await runtimeShutdownGate.promise;
        return origRuntimeShutdown();
      };
      const shutdownPromise = driver.shutdown();
      assert.equal(
        driver._draining.has(replicaR2),
        true,
        'driver.shutdown() must synchronously close admission before first await',
      );
      await assert.rejects(
        () => driver.invoke(handle2, {args: ['{}']}),
        (error) =>
          error?.preExecution === true &&
          error?.draining === true &&
          error?.preserveReplicaState === true,
      );
      runtimeShutdownGate.resolve();
      await shutdownPromise;
      assert.equal(driver._draining.size, 0, 'driver.shutdown() must clear _draining');
      assert.equal(driver._requestCells.size, 0);
    } finally {
      releasePolicy.resolve();
      await cellRuntime.shutdown().catch(() => {});
    }
  });

  it('F2: maps Request Cell drain timeout to INVOCATION_AMBIGUOUS (HTTP 503, ' +
    'CANCELLED + safeToRetry:false, no ghost FAILED) and stretches default drain ' +
    'timeout to active invocation deadlines up to 300s', async () => {
    // Part A: dynamic default drain timeout stretches to active deadlines up to 300s.
    const now = 1_000_000;
    const defaultStop = resolveCellStopOptions({}, null);
    assert.equal(defaultStop.explicit, false);
    assert.equal(defaultStop.drainTimeoutMs, DEFAULT_CELL_DRAIN_TIMEOUT_MS);
    const sixtySecEntry = {
      cell: {budgets: {wall_time_ms: 60_000}},
      isSlotPool: true,
      slots: [{activeDeadlineMs: now + 60_000, busy: true}],
    };
    assert.equal(
      resolveEffectiveDrainTimeoutMs(sixtySecEntry, defaultStop, now),
      60_000,
      'default drain must stretch to cover active 60s invocation deadline',
    );
    const overMaxEntry = {
      cell: {budgets: {wall_time_ms: 300_000}},
      isSlotPool: true,
      slots: [{activeDeadlineMs: now + 999_999, busy: true}],
    };
    assert.equal(
      resolveEffectiveDrainTimeoutMs(overMaxEntry, defaultStop, now),
      MAX_CELL_DRAIN_TIMEOUT_MS,
      'default drain must cap at canonical 300s wall_time_ms ceiling',
    );
    const explicitStop = resolveCellStopOptions({drainTimeoutMs: 150}, null);
    assert.equal(
      resolveEffectiveDrainTimeoutMs(sixtySecEntry, explicitStop, now),
      150,
      'explicit drainTimeoutMs override must still be honored verbatim',
    );

    // Part B: Request Cell drain timeout through real ExecutorOutcomeEmitter.
    const rows = createDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const journal = new MemoryInvocationJournal();
    const projectedStatuses = [];
    const {
      hostCallEntered,
      lifecycle,
    } = createHungHostCallRuntime(rows.artifact);
    lifecycle.setStateProjectionWriter(async (_serviceId, stateRow) => {
      projectedStatuses.push(stateRow.status);
    });
    lifecycle.setQueryExecutorFactory(() => ({
      executeInternal: (sql, params) => journal.execute(sql, params),
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => ({
        policy: {tables: []},
        status: 'resolved',
      }),
    }));
    const lifecycleManager = new ServiceLifecycleManager();
    lifecycleManager.registerAdapter(new RuntimeServiceAdapter({
      serviceRuntimeLifecycle: lifecycle,
    }));

    const outcomes = [];
    const emitter = new ExecutorOutcomeEmitter({
      logger: {debug() {}, error() {}, info() {}, warn() {}},
    });
    emitter.on(OUTCOME_EVENT_NAME, (outcome) => outcomes.push(outcome));

    const systemTableCache = new MutableSystemTableCache(rows);
    systemTableCache.set(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, entityId, rows.definition);
    const handler = new RuntimeServiceHandler({
      cdcIntegrationService: {},
      executorOutcomeEmitter: emitter,
      nodeId: NODE_A,
      replicaDrainTimeoutMs: 120,
      serviceLifecycleManager: lifecycleManager,
      serviceRuntimeLifecycle: lifecycle,
      systemTableCache,
    });
    handler.initialize();

    const handle = {
      ...rows.definition,
      entityId,
      nodeId: NODE_A,
      replicaId: replicaR1,
      serviceId: replicaR1,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      tenantId: TENANT_ID,
    };

    try {
      await lifecycleManager.createReplica(handle, {nodeId: NODE_A});
      await lifecycleManager.startReplica(handle, {nodeId: NODE_A});
      systemTableCache.set(
        SYSTEM_TABLE_NAME.SERVICES,
        replicaR1,
        createActualRow(entityId, replicaR1, NODE_A, 'active'),
      );
      handler.localReplicas.set(replicaR1, {
        entityId,
        replicaHandle: handle,
        replicaId: replicaR1,
        status: ReplicaStatus.ACTIVE,
      });

      const route = handler.requestBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaR1,
        method: 'POST',
        path: '/cell',
        securityContext: {
          principal: 'app-user',
          roles: ['application'],
          tenantId: TENANT_ID,
        },
      });
      const hungPromise = handler.handleRequestCellInvocation(
        buildRequestEnvelope(route, 'req-drain-timeout-1', {hostCall: true}),
      );
      await awaitEnteredOrEarlyExit(
        hostCallEntered.promise, hungPromise, 'req-drain-timeout-1',
      );

      await handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-req-drain-timeout',
        [ReplicaOperationField.REASON]: 'replace_source_removal',
        [ReplicaOperationField.REPLICA_ID]: replicaR1,
      });
      await waitFor(
        () => outcomes.some(
          (entry) =>
            entry.operationId === 'op-req-drain-timeout' &&
            entry.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'Request Cell REMOVE_REPLICA must complete at drainTimeoutMs',
      );

      const hungResponse = await hungPromise;
      assert.equal(hungResponse.processed, false);
      assert.equal(
        hungResponse.invocationOutcome.code,
        REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
      );
      assert.equal(
        hungResponse.invocationOutcome.classification,
        REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
      );
      assert.equal(
        new RequestCellRoutingError(
          hungResponse.invocationOutcome.code,
          hungResponse.invocationOutcome.message,
        ).httpStatus,
        503,
      );
      assert.equal(hungResponse.invocationOutcome.invoked, true);

      // Durable fence row must be CANCELLED + safeToRetry=false (never FAILED).
      const journalRows = [...journal.rows.values()];
      assert.equal(journalRows.length, 1);
      assert.equal(journalRows[0].state, WASM_OPERATION_STATE.CANCELLED);
      const storedError = JSON.parse(journalRows[0].error);
      assert.equal(storedError.code, REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);
      assert.equal(storedError.classification, REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      assert.equal(storedError.safeToRetry, false);

      // Real ExecutorOutcomeEmitter preserved drainOutcome.
      const removeOutcome = outcomes.find(
        (entry) => entry.operationId === 'op-req-drain-timeout',
      );
      assert.equal(removeOutcome.drainOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      assert.equal(removeOutcome.drainOutcome?.remainingInFlight, 1);

      // No ghost FAILED services row projected.
      assert.deepEqual(
        projectedStatuses,
        ['created', 'active', ReplicaStatus.REMOVING, 'stopped'],
      );

      // Replaying the same invocationId on a replacement replica r2 sharing
      // the durable journal must refuse as INVOCATION_AMBIGUOUS without re-running.
      const replicaR2 = `${entityId}-r2`;
      const handle2 = {...handle, replicaId: replicaR2, serviceId: replicaR2};
      await lifecycleManager.createReplica(handle2, {nodeId: NODE_A});
      await lifecycleManager.startReplica(handle2, {nodeId: NODE_A});
      systemTableCache.set(
        SYSTEM_TABLE_NAME.SERVICES,
        replicaR2,
        createActualRow(entityId, replicaR2, NODE_A, 'active'),
      );
      handler.localReplicas.set(replicaR2, {
        entityId,
        replicaHandle: handle2,
        replicaId: replicaR2,
        status: ReplicaStatus.ACTIVE,
      });
      const routeR2 = handler.requestBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaR2,
        method: 'POST',
        path: '/cell',
        securityContext: {
          principal: 'app-user',
          roles: ['application'],
          tenantId: TENANT_ID,
        },
      });
      const replayResponse = await handler.handleRequestCellInvocation(
        buildRequestEnvelope(routeR2, 'req-drain-timeout-1', {hostCall: true}),
      );
      assert.equal(replayResponse.processed, false);
      assert.equal(
        replayResponse.invocationOutcome.code,
        REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
        'retrying an ambiguous drain-timed-out invocation must never re-execute',
      );
      assert.equal(
        replayResponse.invocationOutcome.classification,
        REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
      );
    } finally {
      await lifecycle.shutdown().catch(() => {});
      handler.shutdown();
    }
  });

  it('F3: production SQLQueryEngine + RuntimeReplicaStateProjectionOwner commits ' +
    'REMOVING on services-p1 BEFORE worker termination and bounds hung writes', async () => {
    const rows = buildRequestDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const timeline = [];
    let hangRemoving = false;

    const cellRuntime = new WasiComponentCellRuntime({
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      workerPath: HOST_CALL_WORKER_PATH,
    });
    const origTerminate = cellRuntime.terminateCellState.bind(cellRuntime);
    cellRuntime.terminateCellState = async (state) => {
      timeline.push(`worker:terminate:${state?.cell?.serviceId}`);
      return origTerminate(state);
    };
    const driver = new WasmComponentDriver({
      artifactLoader: async () => rows.artifact,
      componentRuntime: cellRuntime,
    });
    const registry = new RuntimeDriverRegistry();
    registry.register(driver);
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);

    const servicesOwner = {
      async insertService(row) {
        timeline.push(`servicesOwner:insert:${row.status}`);
        return {success: true};
      },
      async removeService(serviceId) {
        timeline.push(`servicesOwner:delete:${serviceId}`);
        return {success: true};
      },
      async updateService(serviceId, _expectedIdentity, data) {
        timeline.push(`servicesOwner:update:${data.status}:start`);
        if (data.status === ReplicaStatus.REMOVING) {
          if (hangRemoving) {
            await new Promise(() => {});
          }
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        timeline.push(`servicesOwner:update:${data.status}:committed`);
        return {partitionResult: {affectedRows: 1}, success: true};
      },
    };

    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: createMockMessageRouter(),
      nodeId: NODE_A,
      runtimeReplicaStateProjectionServicesOwner: servicesOwner,
      serviceRuntimeLifecycle: lifecycle,
      systemCache: createMockSystemCache([], [], null),
    });

    const handle = {
      ...rows.definition,
      entityId,
      nodeId: NODE_A,
      replicaId: replicaR1,
      serviceId: replicaR1,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      tenantId: TENANT_ID,
    };

    try {
      await lifecycle.prepare(handle, {nodeId: NODE_A});
      await lifecycle.start(handle);
      // Wait for retained ACTIVE projection to flush before stop.
      await waitFor(
        () => timeline.includes('servicesOwner:update:active:committed'),
        'ACTIVE projection must flush before testing REMOVING order',
      );
      const stoppedApplied = new Promise((resolve) => {
        const onApplied = (event) => {
          if (event.serviceId === replicaR1 && event.status === 'stopped') {
            engine.runtimeReplicaStateProjectionOwner.removeListener(
              RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
              onApplied,
            );
            resolve();
          }
        };
        engine.runtimeReplicaStateProjectionOwner.on(
          RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
          onApplied,
        );
      });

      await lifecycle.stop(handle, {drainTimeoutMs: 500});
      await stoppedApplied;

      const removingCommittedIdx = timeline.indexOf(
        `servicesOwner:update:${ReplicaStatus.REMOVING}:committed`,
      );
      const workerTerminateIdx = timeline.indexOf(`worker:terminate:${replicaR1}`);
      const stoppedDeleteIdx = timeline.indexOf(`servicesOwner:delete:${replicaR1}`);
      assert.ok(removingCommittedIdx >= 0, 'REMOVING update must commit on servicesOwner');
      assert.ok(workerTerminateIdx >= 0, 'worker termination must run');
      assert.ok(stoppedDeleteIdx >= 0, 'STOPPED delete must run after termination');
      assert.ok(
        removingCommittedIdx < workerTerminateIdx,
        `REMOVING commit (${removingCommittedIdx}) must strictly precede ` +
          `worker termination (${workerTerminateIdx}): ${JSON.stringify(timeline)}`,
      );
      assert.ok(
        workerTerminateIdx < stoppedDeleteIdx,
        'STOPPED delete must run after worker termination without overwriting REMOVING',
      );

      // Part B: Hung services-p1 REMOVING write is bounded and still tears down workers.
      const replicaR2 = `${entityId}-r2`;
      const handle2 = {...handle, replicaId: replicaR2, serviceId: replicaR2};
      engine.runtimeReplicaStateProjectionOwner.removingProjectionWaitBoundMs = 80;
      const projectionFailures = [];
      lifecycle.on(STATE_PROJECTION_EVENT.STATE_PROJECTION_FAILED, (event) => {
        projectionFailures.push(event);
      });
      await lifecycle.prepare(handle2, {nodeId: NODE_A});
      await lifecycle.start(handle2);
      hangRemoving = true;
      const stopStarted = Date.now();
      await lifecycle.stop(handle2, {drainTimeoutMs: 200});
      const stopElapsed = Date.now() - stopStarted;
      assert.ok(stopElapsed < 1_000, `hung REMOVING must respect wait bound (${stopElapsed}ms)`);
      assert.equal(cellRuntime.instanceCount, 0, 'worker must still terminate after wait bound');
      assert.ok(
        projectionFailures.some(
          (event) => event.serviceId === replicaR2 && event.status === ReplicaStatus.REMOVING,
        ),
        'expired REMOVING projection wait bound must emit STATE_PROJECTION_FAILED',
      );
    } finally {
      await cellRuntime.shutdown().catch(() => {});
      await engine.shutdown();
    }
  });

  it('F4: cancels in-flight readInvocationContexts and writeEffects immediately ' +
    'on drain timeout and never posts to a terminated worker', async () => {
    const runtime = new WasiComponentCellRuntime({
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      workerPath: HOST_CALL_WORKER_PATH,
    });
    const cell = Object.freeze({
      budgets: {
        ...STARTUP_WITNESS_CELL_BUDGETS,
        wall_time_ms: 60_000,
      },
      bytes: STARTUP_WITNESS_COMPONENT_BYTES,
      capabilities: [],
      exportName: 'run',
      serviceId: 'f4-read-write-cancel-cell',
      world: 'request-cell',
    });

    try {
      // Phase 1: Drain timeout during hung readContexts.
      await runtime.start(cell);
      const readEntered = deferred();
      const cancelReasons = [];
      const readInvokeOutcome = runtime.invoke(
        cell.serviceId,
        [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/f4'})],
        async () => {
          readEntered.resolve();
          await new Promise(() => {});
        },
        async () => {},
        (reason) => cancelReasons.push(reason),
      ).then(
        (value) => ({rejected: false, value}),
        (error) => ({error, rejected: true}),
      );
      await readEntered.promise;

      const stopStarted = Date.now();
      let readDrainOutcome = null;
      await runtime.stop(cell.serviceId, {
        drainTimeoutMs: 120,
        onDrainOutcome: (outcome) => {
          readDrainOutcome = outcome;
        },
      });
      const stopElapsed = Date.now() - stopStarted;
      assert.ok(stopElapsed < 1_500, `drain during readContexts must not hang (${stopElapsed}ms)`);
      assert.equal(readDrainOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      const readResult = await readInvokeOutcome;
      assert.equal(readResult.rejected, true);
      assert.match(readResult.error?.message, /drain timed out/i);
      assert.equal(readResult.error?.drainTimedOut, true);
      assert.equal(readResult.error?.preserveReplicaState, true);
      assert.ok(cancelReasons.length >= 1, 'cancelOperation must fire when drain times out in read');

      // Phase 2: Drain timeout during hung writeEffects.
      await runtime.start(cell);
      const writeEntered = deferred();
      const writeCancelReasons = [];
      const writeInvokeOutcome = runtime.invoke(
        cell.serviceId,
        [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/f4-write'})],
        async () => [],
        async () => {
          writeEntered.resolve();
          await new Promise(() => {});
        },
        (reason) => writeCancelReasons.push(reason),
      ).then(
        (value) => ({rejected: false, value}),
        (error) => ({error, rejected: true}),
      );
      await writeEntered.promise;

      await runtime.stop(cell.serviceId, {drainTimeoutMs: 120});
      const writeResult = await writeInvokeOutcome;
      assert.equal(writeResult.rejected, true);
      assert.match(writeResult.error?.message, /drain timed out/i);
      assert.equal(writeResult.error?.drainTimedOut, true);
      assert.equal(writeResult.error?.preserveReplicaState, true);
      assert.ok(
        writeCancelReasons.length >= 1,
        'cancelOperation must fire when drain times out in writeEffects',
      );

      // Phase 3: Pre-aborted signal must not invoke operation() or leak
      // UnhandledPromiseRejection in either runInvocationWithinWallBudget or
      // direct raceWithInvocationAbort calls.
      const unhandledRejections = [];
      const onUnhandled = (reason) => unhandledRejections.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const preAborted = new AbortController();
        preAborted.abort(createDrainTimeoutError());
        let opRan = false;
        const preAbortCancelReasons = [];
        await assert.rejects(
          () => runInvocationWithinWallBudget({
            abortSignal: preAborted.signal,
            cancelMessage: 'wall budget exhausted',
            cancelOperation: (msg) => preAbortCancelReasons.push(msg),
            createTimeoutError: () => new Error('wall timeout'),
            operation: async () => {
              opRan = true;
              throw new Error('operation should never have started');
            },
            remainingMs: 5_000,
          }),
          (error) =>
            /drain timed out/i.test(error?.message) &&
            error?.drainTimedOut === true,
        );
        const directCancelReasons = [];
        const abandonedRejectingPromise = Promise.reject(
          new Error('late rejection on abandoned promise'),
        );
        await assert.rejects(
          () => raceWithInvocationAbort(
            abandonedRejectingPromise,
            preAborted.signal,
            (msg) => directCancelReasons.push(msg),
          ),
          (error) =>
            /drain timed out/i.test(error?.message) &&
            error?.drainTimedOut === true,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(opRan, false, 'pre-aborted signal must prevent operation() from running');
        assert.equal(preAbortCancelReasons.length, 1);
        assert.equal(directCancelReasons.length, 1);
        assert.deepEqual(
          unhandledRejections,
          [],
          'pre-aborted race must never leak UnhandledPromiseRejection',
        );
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      await runtime.shutdown().catch(() => {});
    }
  });

  it('F5: coalesces concurrent driver.stop() calls cleanly, delivers drainOutcome ' +
    'to all waiters, cleans state even if a listener throws, and cleans workers on ' +
    'post-beginDrain stop failures', async () => {
    const rows = buildRequestDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const {
      cellRuntime,
      driver,
      hostCallEntered,
      lifecycle,
    } = createHungHostCallRuntime(rows.artifact);
    lifecycle.setQueryExecutorFactory(() => ({
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => ({policy: {tables: []}, status: 'resolved'}),
    }));

    const handle = {
      ...rows.definition,
      entityId,
      nodeId: NODE_A,
      replicaId: replicaR1,
      serviceId: replicaR1,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      tenantId: TENANT_ID,
    };

    try {
      await lifecycle.prepare(handle, {nodeId: NODE_A});
      await lifecycle.start(handle);

      const inFlight = driver.invoke(handle, {
        args: [JSON.stringify({body: '{"hostCall":true}', headers: {}, method: 'POST', path: '/f5'})],
      }).catch((error) => error);
      await awaitEnteredOrEarlyExit(
        hostCallEntered.promise, inFlight, 'f5-concurrent-stop-call',
      );

      // Two concurrent driver.stop() calls: first graceful, second forced.
      // Both must receive ABORTED outcome and neither may resolve before maps clear.
      const outcomes1 = [];
      const outcomes2 = [];
      const stop1 = driver.stop(handle, {
        drainTimeoutMs: 10_000,
        onDrainOutcome: (outcome) => outcomes1.push(outcome),
      });
      const stop2 = driver.stop(handle, {
        force: true,
        onDrainOutcome: (outcome) => outcomes2.push(outcome),
      });
      await Promise.all([stop1, stop2]);
      await inFlight;

      assert.equal(outcomes1.length, 1);
      assert.equal(outcomes2.length, 1);
      assert.equal(outcomes1[0].outcome, CELL_DRAIN_OUTCOME.ABORTED);
      assert.equal(outcomes2[0].outcome, CELL_DRAIN_OUTCOME.ABORTED);
      assert.equal(driver._requestCells.has(replicaR1), false);
      assert.equal(driver._running.has(replicaR1), false);
      assert.equal(driver._draining.has(replicaR1), false);
      assert.equal(cellRuntime.instanceCount, 0);

      // Listener throwing must NOT skip #clearRequestCellState.
      const replicaR2 = `${entityId}-r2`;
      const handle2 = {...handle, replicaId: replicaR2, serviceId: replicaR2};
      await lifecycle.prepare(handle2, {nodeId: NODE_A});
      await lifecycle.start(handle2);
      await assert.rejects(
        () => driver.stop(handle2, {
          onDrainOutcome: () => {
            throw new Error('listener boom');
          },
        }),
        /listener boom/u,
      );
      assert.equal(driver._requestCells.has(replicaR2), false);
      assert.equal(driver._draining.has(replicaR2), false);
      assert.equal(cellRuntime.instanceCount, 0);

      // Post-beginDrain failure before driver.stop() must still force worker cleanup.
      const replicaR3 = `${entityId}-r3`;
      const handle3 = {...handle, replicaId: replicaR3, serviceId: replicaR3};
      await lifecycle.prepare(handle3, {nodeId: NODE_A});
      await lifecycle.start(handle3);
      const origRemoveEndpoint = lifecycle._removeEndpoint.bind(lifecycle);
      lifecycle._removeEndpoint = async () => {
        throw new Error('unexpected endpoint failure');
      };
      await assert.rejects(
        () => lifecycle.stop(handle3),
        /unexpected endpoint failure/u,
      );
      lifecycle._removeEndpoint = origRemoveEndpoint;
      assert.equal(
        cellRuntime.instanceCount,
        0,
        'handleStopFailure must force-cleanup draining workers on post-beginDrain errors',
      );
      assert.equal(driver._draining.has(replicaR3), false);
    } finally {
      await cellRuntime.shutdown().catch(() => {});
    }
  });

  it('F6: preserves explicit:false across scheduleRuntimeCellStop -> ' +
    'executeRuntimeCellStop so WasiComponentCellRuntime.stop(serviceId) stretches ' +
    'default drain timeout to active invocation deadlines', async () => {
    const resolvedOnce = resolveCellStopOptions({}, null);
    const resolvedTwice = resolveCellStopOptions(resolvedOnce, null);
    assert.equal(resolvedOnce.explicit, false);
    assert.equal(resolvedTwice.explicit, false);
    assert.equal(resolvedTwice.drainTimeoutMs, DEFAULT_CELL_DRAIN_TIMEOUT_MS);

    const runtime = new WasiComponentCellRuntime({
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
      workerPath: HOST_CALL_WORKER_PATH,
    });
    const cell = Object.freeze({
      budgets: {
        ...STARTUP_WITNESS_CELL_BUDGETS,
        wall_time_ms: 60_000,
      },
      bytes: STARTUP_WITNESS_COMPONENT_BYTES,
      capabilities: [],
      exportName: 'run',
      serviceId: 'f6-default-drain-stretch-cell',
      world: 'request-cell',
    });

    try {
      // Part A: Production stop(serviceId) with NO explicit drainTimeoutMs must
      // stretch boundMs past DEFAULT_CELL_DRAIN_TIMEOUT_MS to cover the active
      // invocation's remaining deadline (~25s) and let the invocation finish cleanly.
      await runtime.start(cell);
      const readEntered = deferred();
      const releaseRead = deferred();
      const invokePromise = runtime.invoke(
        cell.serviceId,
        [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/f6'})],
        async () => {
          readEntered.resolve();
          await releaseRead.promise;
          return [];
        },
        async () => {},
        () => {},
        {deadlineMs: Date.now() + 25_000},
      );
      await readEntered.promise;

      let stretchedOutcome = null;
      const stopPromise = runtime.stop(cell.serviceId, {
        onDrainOutcome: (outcome) => {
          stretchedOutcome = outcome;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      releaseRead.resolve();

      const [invokeResult] = await Promise.all([invokePromise, stopPromise]);
      assert.ok(invokeResult, 'in-flight invocation must complete cleanly during stretched drain');
      assert.equal(stretchedOutcome?.outcome, CELL_DRAIN_OUTCOME.DRAINED);
      assert.equal(stretchedOutcome?.remainingInFlight, 0);
      assert.ok(
        stretchedOutcome.boundMs > DEFAULT_CELL_DRAIN_TIMEOUT_MS,
        `default stop boundMs (${stretchedOutcome.boundMs}ms) must stretch past ` +
          `DEFAULT_CELL_DRAIN_TIMEOUT_MS (${DEFAULT_CELL_DRAIN_TIMEOUT_MS}ms)`,
      );
      assert.ok(stretchedOutcome.boundMs <= MAX_CELL_DRAIN_TIMEOUT_MS);

      // Part B: Explicit {drainTimeoutMs} and {force: true} overrides remain verbatim.
      await runtime.start(cell);
      const explicitEntered = deferred();
      const explicitInvoke = runtime.invoke(
        cell.serviceId,
        [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/f6-explicit'})],
        async () => {
          explicitEntered.resolve();
          await new Promise(() => {});
        },
        async () => {},
        () => {},
        {deadlineMs: Date.now() + 25_000},
      ).catch((error) => error);
      await explicitEntered.promise;

      let explicitOutcome = null;
      await runtime.stop(cell.serviceId, {
        drainTimeoutMs: 120,
        onDrainOutcome: (outcome) => {
          explicitOutcome = outcome;
        },
      });
      await explicitInvoke;
      assert.equal(explicitOutcome?.boundMs, 120);
      assert.equal(explicitOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);

      await runtime.start(cell);
      const forcedEntered = deferred();
      const forcedInvoke = runtime.invoke(
        cell.serviceId,
        [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/f6-force'})],
        async () => {
          forcedEntered.resolve();
          await new Promise(() => {});
        },
        async () => {},
        () => {},
        {deadlineMs: Date.now() + 25_000},
      ).catch((error) => error);
      await forcedEntered.promise;

      let forcedOutcome = null;
      await runtime.stop(cell.serviceId, {
        force: true,
        onDrainOutcome: (outcome) => {
          forcedOutcome = outcome;
        },
      });
      await forcedInvoke;
      assert.equal(forcedOutcome?.boundMs, 0);
      assert.equal(forcedOutcome?.outcome, CELL_DRAIN_OUTCOME.FORCED);
    } finally {
      await runtime.shutdown().catch(() => {});
    }
  });
});

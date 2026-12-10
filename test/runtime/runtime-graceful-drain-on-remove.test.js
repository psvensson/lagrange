/**
 * Witness W4: Graceful Make-Before-Break unpublish + bounded in-flight
 * execution drain on runtime-service stop / replacement (REMOVE_REPLICA).
 *
 * Proves:
 *   1. Make-Before-Break ordering: services row transitions to REMOVING
 *      and endpoint is removed BEFORE worker termination; STOPPED (row delete)
 *      is projected AFTER drain & worker termination.
 *   2. In-flight execution custody: a Call Cell or Request Cell invocation
 *      provably executing inside a live WASM worker (blocking on an active
 *      hostCallResponder) completes cleanly with its exact payload and NEVER
 *      fails with `Component instance stopped`.
 *   3. Pre-execution refusal during drain: newly arriving invocations AND
 *      already-queued unstarted pool waiters fail fast with `invoked: false`,
 *      retryable `TARGET_STALE` classification (and safeToRetry durable fence
 *      for Request Cells) so routers transparently re-route to an active
 *      replacement replica.
 *   4. Bounded drain timeout & forced shutdown preemption: hung in-flight
 *      invocations never stall REMOVE_REPLICA past drainTimeoutMs, and
 *      whole-node shutdown() preempts any active drain immediately.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {
  RUNTIME_KIND,
  UNIFIED_SERVICE_TYPE,
  WASM_OPERATION_STATE,
} from '../../src/constants/index.js';
import {LIFECYCLE_EVENT} from '../../src/constants/runtime.js';
import {CELL_DRAIN_OUTCOME} from '../../src/runtime/wasi-component-cell-drain.js';
import {
  bindDeploymentArtifact,
  buildBindingRow,
  canonicalJson,
  normalizeDeploymentBinding,
  projectBinding,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  buildActivatedRequestBindingServiceDefinition,
  buildRequestBindingServiceDefinition,
} from
  '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {RuntimeServiceHandler} from
  '../../src/node/runtime-service-handler.js';
import {projectRuntimeReplicaServicesRow} from
  '../../src/query/runtime-replica-state-projection.js';
import {EXECUTOR_OUTCOME_TYPE} from
  '../../src/rebalancer/executor-outcome-constants.js';
import {
  ExecutorOutcomeEmitter,
  OUTCOME_EVENT_NAME,
} from '../../src/rebalancer/executor-outcome-emitter.js';
import {
  ReplicaOperationField,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from
  '../../src/service/adapters/runtime-service-adapter.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
  CALL_OUTCOME_CLASS,
  CallCellRoutingError,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  REQUEST_CELL_ROUTE_OPERATION,
} from '../../src/service/request-cell-routing-contract.js';
import {ServiceLifecycleManager} from
  '../../src/service/service-lifecycle-manager.js';
import {
  COMPONENT_RESPONSE,
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createActualRow,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {
  STARTUP_WITNESS_COMPONENT_BYTES,
} from './wasi-component-startup-witness-fixture.js';

const HOST_CALL_WORKER_PATH = fileURLToPath(
  new URL('./helpers/drain-witness-cell-worker.js', import.meta.url),
);

const NODE_A = 'drain-node-a';
const NODE_B = 'drain-node-b';
const TENANT_ID = 'tenant-drain';
const CALL_BINDING_NAME = 'drain-call-op';
const CALL_DECLARED_SQL = 'SELECT id FROM items';
const REPLACE_SOURCE_REMOVAL_REASON = 'replace_source_removal';
const SHORT_DRAIN_TIMEOUT_MS = 150;
const LONG_DRAIN_TIMEOUT_MS = 30_000;
const IN_FLIGHT_DELAY_MS = 220;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, reject, resolve};
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(10);
  }
  assert.fail(message);
}

function buildCallDeploymentRows() {
  const bytes = STARTUP_WITNESS_COMPONENT_BYTES;
  const manifest = {
    artifact: {
      digest: `sha256:${'1'.repeat(64)}`,
      media_type: 'application/wasm',
      ref: 'registry.example.test/acme/drain-call-cell:1.0.0',
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'call_v1', name: 'run'}],
    name: 'drain-call-cell',
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: `service-package-${'2'.repeat(64)}`,
    payloadDigest: sha256(bytes),
  };
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        context_bytes: 65_536,
        cpu_time_ms: 5_000,
        input_bytes: 65_536,
        memory_bytes: 64 * 1024 * 1024,
        output_bytes: 65_536,
        wall_time_ms: 10_000,
      },
      name: CALL_BINDING_NAME,
      schema_version: 2,
      source: {
        kind: 'call',
        name: CALL_BINDING_NAME,
        statement: CALL_DECLARED_SQL,
      },
      target: {
        export_name: 'run',
        manifest_digest: artifact.manifestDigest,
        package_id: artifact.packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(
    declaration,
    {principal: 'app-user', roles: ['application'], tenantId: TENANT_ID},
    1,
  );
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(compiled, binding);
  return {artifact, binding, bindingRow, declaration, definition};
}

function createTrackingServicesOwner(cache, events) {
  const rows = new Map();
  const initialServices = cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || [];
  for (const row of initialServices) {
    rows.set(row.service_id, {...row});
  }
  return {
    rows,
    async updateService(serviceId, expectedIdentity, data) {
      const existing = rows.get(serviceId);
      if (!existing ||
          existing.service_type !== expectedIdentity.service_type ||
          existing.node_id !== expectedIdentity.node_id) {
        return {affectedRows: 0, partitionResult: {affectedRows: 0}, success: true};
      }
      const next = {...existing, ...data};
      rows.set(serviceId, next);
      cache.set(SYSTEM_TABLE_NAME.SERVICES, serviceId, next);
      events.push(`projection:${data.status}:${serviceId}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
    async insertService(row) {
      rows.set(row.service_id, {...row});
      cache.set(SYSTEM_TABLE_NAME.SERVICES, row.service_id, {...row});
      events.push(`projection:${row.status}:${row.service_id}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
    async removeService(serviceId) {
      rows.delete(serviceId);
      cache.delete(SYSTEM_TABLE_NAME.SERVICES, serviceId);
      events.push(`projection:stopped:${serviceId}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
  };
}

function createNodeRuntimeHarness({
  artifact,
  cache,
  definition,
  events,
  journal = null,
  nodeId = NODE_A,
  poolOptions = {},
  replicaDrainTimeoutMs,
  requestCallBridge = null,
  servicesOwner,
  workerPath = HOST_CALL_WORKER_PATH,
}) {
  const cellRuntime = new WasiComponentCellRuntime({
    maxQueueDepth: 8,
    maxSlotsPerService: 2,
    minWarmSlots: 1,
    workerPath,
    ...poolOptions,
  });
  const originalTerminateCellState =
    cellRuntime.terminateCellState.bind(cellRuntime);
  cellRuntime.terminateCellState = async (state) => {
    events.push(`worker:terminated:${state?.cell?.serviceId}`);
    return originalTerminateCellState(state);
  };
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  if (requestCallBridge) {
    driver.setRequestCallBridge(requestCallBridge);
  }
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setStateProjectionWriter(async (serviceId, stateRow) => {
    await projectRuntimeReplicaServicesRow(
      servicesOwner, nodeId, serviceId, stateRow,
    );
  });
  lifecycle.setEndpointRemover(async (serviceId) => {
    events.push(`endpoint:removed:${serviceId}`);
  });
  if (journal) {
    lifecycle.setQueryExecutorFactory(() => ({
      executeInternal: (sql, params) => journal.execute(sql, params),
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => ({
        policy: {tables: []},
        status: 'resolved',
      }),
    }));
  } else {
    lifecycle.setQueryExecutorFactory(() => ({
      executeRequest: async () => ({rows: [], success: true}),
      getRuntimeAccessPolicy: async () => ({
        policy: {tables: []},
        status: 'resolved',
      }),
    }));
  }
  const lifecycleManager = new ServiceLifecycleManager();
  lifecycleManager.registerAdapter(new RuntimeServiceAdapter({
    serviceRuntimeLifecycle: lifecycle,
  }));
  const outcomes = [];
  const executorOutcomeEmitter = new ExecutorOutcomeEmitter({
    logger: {debug() {}, error() {}, info() {}, warn() {}},
  });
  executorOutcomeEmitter.on(OUTCOME_EVENT_NAME, (outcome) => {
    outcomes.push(outcome);
  });
  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: {},
    executorOutcomeEmitter,
    nodeId,
    ...(replicaDrainTimeoutMs !== undefined ? {replicaDrainTimeoutMs} : {}),
    serviceLifecycleManager: lifecycleManager,
    serviceRuntimeLifecycle: lifecycle,
    systemTableCache: cache,
  });
  handler.initialize();
  cache.set(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, definition.service_id, definition);
  const stopEvents = [];
  lifecycle.on(LIFECYCLE_EVENT.STOP_SUCCESS, (event) => {
    stopEvents.push(event);
  });
  return {
    cellRuntime,
    driver,
    handler,
    lifecycle,
    lifecycleManager,
    outcomes,
    stopEvents,
  };
}

function buildCallEnvelope(route, invocationId, batch = []) {
  return {
    metadata: {roles: ['application']},
    operation: CALL_CELL_ROUTE_OPERATION,
    payload: {
      batch,
      call: {
        arguments: JSON.stringify({topN: 2}),
        name: CALL_BINDING_NAME,
      },
      invocation: {
        callCell: {
          emitBudget: 2,
          nestedCallBudget: 2,
        },
        deadlineMs: Date.now() + 10_000,
        exportName: 'run',
        id: invocationId,
        intentDigest: sha256(invocationId),
      },
      route,
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: 'app-user',
    tenantId: TENANT_ID,
  };
}

function buildRequestEnvelope(route, invocationId) {
  return {
    metadata: {roles: ['application']},
    operation: REQUEST_CELL_ROUTE_OPERATION,
    payload: {
      invocation: {
        deadlineMs: Date.now() + 10_000,
        id: invocationId,
        intentDigest: sha256(invocationId),
      },
      request: {
        body: {item: invocationId},
        headers: {},
        method: 'POST',
        path: '/cell',
        query: {},
      },
      route,
      type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: 'app-user',
    tenantId: 'tenant-a',
  };
}

async function startPlacedReplica(harness, entityId, replicaId, definition, nodeId) {
  const replicaHandle = {
    ...definition,
    entityId,
    nodeId,
    replicaId,
    runtimeConfig: definition.runtime_config ?? null,
    runtimeKind: definition.runtime_kind,
    runtimeRef: definition.runtime_ref,
    serviceId: replicaId,
    serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
  };
  await harness.lifecycleManager.createReplica(replicaHandle, {nodeId});
  await harness.lifecycleManager.startReplica(replicaHandle, {nodeId});
  harness.handler.localReplicas.set(replicaId, {
    entityId,
    replicaHandle,
    replicaId,
    status: ReplicaStatus.ACTIVE,
  });
  return replicaHandle;
}

async function awaitEnteredOrEarlyExit(enteredPromise, invokePromise, label) {
  await Promise.race([
    enteredPromise,
    invokePromise.then((response) => {
      throw new Error(
        `${label} exited before entering host call: ${JSON.stringify(response)}`,
      );
    }),
  ]);
}

describe('W4: Graceful Make-Before-Break unpublish + bounded in-flight drain', () => {
  it('unpublishes REMOVING + endpoint BEFORE terminating worker, completes ' +
    'in-flight Call Cell host call cleanly, and rejects concurrent new call ' +
    'pre-execution as retryable TARGET_STALE', async () => {
    const rows = buildCallDeploymentRows();
    const {artifact, definition} = rows;
    const entityId = definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const replicaR2 = `${entityId}-r2`;
    const events = [];
    const hostCallEntered = deferred();
    const releaseHostCall = deferred();

    const cache = new MutableSystemTableCache(rows);
    // Replacement replica r2 is ALREADY ACTIVE before replace_source_removal.
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      replicaR2,
      createActualRow(definition, replicaR2, NODE_B),
    );
    const servicesOwner = createTrackingServicesOwner(cache, events);
    const harness = createNodeRuntimeHarness({
      artifact,
      cache,
      definition,
      events,
      nodeId: NODE_A,
      requestCallBridge: async () => {
        hostCallEntered.resolve();
        await releaseHostCall.promise;
        events.push(`hostCall:resolved:${replicaR1}`);
        return JSON.stringify({childValue: 'preserved-custody'});
      },
      servicesOwner,
    });

    try {
      await startPlacedReplica(harness, entityId, replicaR1, definition, NODE_A);
      const routeR1 = harness.handler.callBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaR1,
        invocationId: 'call-in-flight-1',
        name: CALL_BINDING_NAME,
        securityContext: {principal: 'app-user', roles: ['application'], tenantId: TENANT_ID},
      });
      assert.equal(routeR1.replicaId, replicaR1);

      // Start invocation 1 and wait until it is provably executing inside the
      // worker thread blocked on the live hostCallResponder.
      const inFlightPromise = harness.handler.handleCallCellInvocation(
        buildCallEnvelope(routeR1, 'call-in-flight-1'),
      );
      await awaitEnteredOrEarlyExit(
        hostCallEntered.promise, inFlightPromise, 'call-in-flight-1',
      );
      const pool = harness.cellRuntime.cells.get(replicaR1);
      assert.ok(pool, 'pool must exist while invocation 1 is in flight');
      assert.equal(pool.slots.some((slot) => slot.busy), true);
      assert.equal(pool.slots.some((slot) => slot.pending.size > 0), true);

      // Trigger REMOVE_REPLICA (reason: replace_source_removal) while in-flight!
      const removeAck = await harness.handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-replace-remove-r1',
        [ReplicaOperationField.REASON]: REPLACE_SOURCE_REMOVAL_REASON,
        [ReplicaOperationField.REPLICA_ID]: replicaR1,
      });
      assert.equal(removeAck.status, ReplicaOperationResponseStatus.INITIATED);

      // Wait until Make-Before-Break unpublish (REMOVING + endpoint removal)
      // has run while invocation 1 is STILL in flight.
      await waitFor(
        () =>
          events.includes(`projection:removing:${replicaR1}`) &&
          events.includes(`endpoint:removed:${replicaR1}`),
        'services.status=removing and endpoint removal must happen BEFORE worker drain finishes',
      );
      assert.equal(
        events.includes(`worker:terminated:${replicaR1}`),
        false,
        'worker MUST NOT terminate while invocation 1 is still in flight',
      );
      assert.equal(
        cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1)?.status,
        ReplicaStatus.REMOVING,
      );

      // Router immediately stops routing to r1 and picks already-ACTIVE r2.
      const rerouted = harness.handler.callBindingRouteResolver.resolve({
        invocationId: 'call-during-drain-2',
        name: CALL_BINDING_NAME,
        securityContext: {principal: 'app-user', roles: ['application'], tenantId: TENANT_ID},
      });
      assert.equal(rerouted.replicaId, replicaR2);

      // A second invocation dispatched to stale r1 during drain fails fast
      // pre-execution with retryable TARGET_STALE (invoked: false).
      const secondResponse = await harness.handler.handleCallCellInvocation(
        buildCallEnvelope(routeR1, 'call-during-drain-2'),
      );
      assert.equal(secondResponse.processed, false);
      assert.equal(secondResponse.invocationOutcome.invoked, false);
      assert.equal(
        secondResponse.invocationOutcome.classification,
        CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      );
      assert.equal(
        secondResponse.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      );

      // Hook right inside the post-drain / pre-worker-termination window to
      // prove ZERO TOCTOU admission race between drain completion and worker
      // termination: both handler and direct lifecycle invocations arriving
      // in that window MUST fail fast pre-execution and NEVER enter the worker.
      let toctouChecked = false;
      let toctouHandlerOutcome = null;
      let toctouDirectError = null;
      const prevTerminate = harness.cellRuntime.terminateCellState.bind(
        harness.cellRuntime,
      );
      harness.cellRuntime.terminateCellState = async (state) => {
        if (!toctouChecked && state?.cell?.serviceId === replicaR1) {
          toctouChecked = true;
          toctouHandlerOutcome = await harness.handler.handleCallCellInvocation(
            buildCallEnvelope(routeR1, 'call-toctou-window-3'),
          );
          try {
            await harness.lifecycle.invoke(
              {...definition, nodeId: NODE_A, replicaId: replicaR1, serviceId: replicaR1},
              {args: [[], '{}'], durableFence: false, exportName: 'run'},
            );
          } catch (error) {
            toctouDirectError = error;
          }
        }
        return prevTerminate(state);
      };

      // Simulate ~220ms real in-flight completion delay then release host call.
      await sleep(IN_FLIGHT_DELAY_MS);
      releaseHostCall.resolve();

      // In-flight invocation 1 MUST complete cleanly with exact payload.
      const firstResponse = await inFlightPromise;
      assert.equal(
        firstResponse.processed,
        true,
        `expected in-flight call to complete cleanly, got: ${JSON.stringify(firstResponse.invocationOutcome)}`,
      );
      assert.equal(firstResponse.invocationOutcome.code, null);
      assert.equal(firstResponse.invocationOutcome.invoked, true);
      const parsedResult = JSON.parse(firstResponse.componentResult);
      assert.equal(parsedResult.ok, true);
      assert.deepEqual(
        JSON.parse(parsedResult.hostResponse),
        {childValue: 'preserved-custody'},
      );

      // Wait for REMOVE_REPLICA completion and verify final teardown order.
      await waitFor(
        () => harness.outcomes.some(
          (entry) =>
            entry.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'REMOVE_REPLICA must complete after in-flight drain finishes',
      );
      assert.equal(toctouChecked, true, 'post-drain pre-termination window must be probed');
      assert.equal(toctouHandlerOutcome.processed, false);
      assert.equal(toctouHandlerOutcome.invocationOutcome.invoked, false);
      assert.equal(
        toctouHandlerOutcome.invocationOutcome.classification,
        CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      );
      assert.equal(
        toctouHandlerOutcome.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      );
      assert.equal(toctouDirectError?.preExecution, true);
      assert.equal(toctouDirectError?.draining, true);
      assert.equal(toctouDirectError?.preserveReplicaState, true);

      const removeCompleted = harness.outcomes.find(
        (entry) =>
          entry.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
      );
      assert.equal(
        removeCompleted.drainOutcome?.outcome,
        CELL_DRAIN_OUTCOME.DRAINED,
        'real ExecutorOutcomeEmitter must preserve drainOutcome on REMOVE_COMPLETED',
      );
      assert.equal(removeCompleted.drainOutcome?.remainingInFlight, 0);
      assert.equal(
        harness.stopEvents.at(-1)?.drainOutcome?.outcome,
        CELL_DRAIN_OUTCOME.DRAINED,
      );
      assert.equal(
        harness.handler.getLocalReplica(replicaR1)?.status,
        ReplicaStatus.REMOVED,
      );
      assert.equal(harness.cellRuntime.instanceCount, 0);
      assert.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1), null);

      const removingIdx = events.indexOf(`projection:removing:${replicaR1}`);
      const endpointIdx = events.indexOf(`endpoint:removed:${replicaR1}`);
      const hostCallIdx = events.indexOf(`hostCall:resolved:${replicaR1}`);
      const terminatedIdx = events.indexOf(`worker:terminated:${replicaR1}`);
      const stoppedIdx = events.indexOf(`projection:stopped:${replicaR1}`);
      assert.ok(removingIdx >= 0, 'REMOVING projection must be recorded');
      assert.ok(endpointIdx >= 0, 'endpoint removal must be recorded');
      assert.ok(hostCallIdx >= 0, 'in-flight host call must resolve');
      assert.ok(terminatedIdx >= 0, 'worker termination must occur after drain');
      assert.ok(stoppedIdx >= 0, 'STOPPED projection must delete services row');
      assert.ok(removingIdx < terminatedIdx, 'REMOVING must precede worker termination');
      assert.ok(endpointIdx < terminatedIdx, 'endpoint removal must precede worker termination');
      assert.ok(hostCallIdx < terminatedIdx, 'in-flight execution must finish before worker termination');
      assert.ok(terminatedIdx < stoppedIdx, 'worker termination must precede final STOPPED deletion');
    } finally {
      releaseHostCall.resolve();
      await harness.lifecycle.shutdown().catch(() => {});
      harness.handler.shutdown();
    }
  });

  it('rejects queued unstarted Request Cell waiters pre-execution with ' +
    'retryable TARGET_STALE and safeToRetry durable fence while draining ' +
    'active Request Cell invocation cleanly', async () => {
    const rows = createDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const replicaR2 = `${entityId}-r2`;
    const events = [];
    const journal = new MemoryInvocationJournal();
    const hostCallEntered = deferred();
    const releaseHostCall = deferred();

    const cache = new MutableSystemTableCache(rows);
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      replicaR2,
      createActualRow(rows.definition, replicaR2, NODE_B),
    );
    const servicesOwner = createTrackingServicesOwner(cache, events);
    const harness = createNodeRuntimeHarness({
      artifact: rows.artifact,
      cache,
      definition: rows.definition,
      events,
      journal,
      nodeId: NODE_A,
      poolOptions: {
        maxQueueDepth: 4,
        maxSlotsPerService: 1,
        minWarmSlots: 1,
      },
      requestCallBridge: async () => {
        hostCallEntered.resolve();
        await releaseHostCall.promise;
        return JSON.stringify({ok: 'req-child'});
      },
      servicesOwner,
    });

    try {
      await startPlacedReplica(harness, entityId, replicaR1, rows.definition, NODE_A);
      const routeR1 = harness.handler.requestBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaR1,
        invocationId: 'req-in-flight-1',
        method: 'POST',
        path: '/cell',
        securityContext: {principal: 'app-user', roles: ['application'], tenantId: 'tenant-a'},
      });

      const req1Promise = harness.handler.handleRequestCellInvocation(
        buildRequestEnvelope(routeR1, 'req-in-flight-1'),
      );
      await awaitEnteredOrEarlyExit(
        hostCallEntered.promise, req1Promise, 'req-in-flight-1',
      );

      // Queue Request 2 BEFORE REMOVE_REPLICA arrives: it passes handler
      // admission and enters pool.waiters without starting component execution.
      const req2Promise = harness.handler.handleRequestCellInvocation(
        buildRequestEnvelope(routeR1, 'req-queued-2'),
      );
      const pool = harness.cellRuntime.cells.get(replicaR1);
      await waitFor(
        () => pool.waiters.length === 1,
        'Request 2 must be queued in pool.waiters before REMOVE_REPLICA starts',
      );

      // Start REMOVE_REPLICA while Request 1 is running and Request 2 is queued.
      await harness.handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-remove-req-r1',
        [ReplicaOperationField.REASON]: REPLACE_SOURCE_REMOVAL_REASON,
        [ReplicaOperationField.REPLICA_ID]: replicaR1,
      });

      // Queued waiter Request 2 must fail fast pre-execution (invoked: false,
      // retryable TARGET_STALE) and leave durable fence CANCELLED + safeToRetry.
      const req2Response = await req2Promise;
      assert.equal(req2Response.processed, false);
      assert.equal(req2Response.invocationOutcome.invoked, false);
      assert.equal(
        req2Response.invocationOutcome.classification,
        REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      );
      assert.equal(
        req2Response.invocationOutcome.code,
        REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      );
      const req2JournalRow = [...journal.rows.values()].find(
        (op) => op.idempotency_key === 'req-queued-2',
      );
      assert.equal(req2JournalRow?.state, WASM_OPERATION_STATE.CANCELLED);
      assert.equal(JSON.parse(req2JournalRow.error).safeToRetry, true);

      // Release Request 1 and verify it completes cleanly.
      releaseHostCall.resolve();
      const req1Response = await req1Promise;
      assert.equal(req1Response.processed, true);
      assert.equal(req1Response.componentResponse.status, 200);
      assert.deepEqual(
        JSON.parse(req1Response.componentResponse.body),
        {hostResponse: JSON.stringify({ok: 'req-child'}), ok: true},
      );

      await waitFor(
        () => harness.outcomes.some(
          (entry) =>
            entry.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'Request Cell REMOVE_REPLICA must complete after drain',
      );
      assert.equal(harness.cellRuntime.instanceCount, 0);
      assert.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1), null);
    } finally {
      releaseHostCall.resolve();
      await harness.lifecycle.shutdown().catch(() => {});
      harness.handler.shutdown();
    }
  });

  it('drains a genuine production wasi-component-cell-worker Request Cell ' +
    'in-flight execution without Component instance stopped', async () => {
    const rows = createDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaR1 = `${entityId}-r1`;
    const events = [];
    const journal = new MemoryInvocationJournal();
    const readEntered = deferred();
    const releaseRead = deferred();

    const cache = new MutableSystemTableCache(rows);
    const servicesOwner = createTrackingServicesOwner(cache, events);
    const cellRuntime = new WasiComponentCellRuntime({
      maxQueueDepth: 4,
      maxSlotsPerService: 1,
      minWarmSlots: 1,
    });
    const driver = new WasmComponentDriver({
      artifactLoader: async () => rows.artifact,
      componentRuntime: cellRuntime,
    });
    const registry = new RuntimeDriverRegistry();
    registry.register(driver);
    registry.freeze();
    const lifecycle = new ServiceRuntimeLifecycle(registry);
    lifecycle.setStateProjectionWriter(async (serviceId, stateRow) => {
      await projectRuntimeReplicaServicesRow(
        servicesOwner, NODE_A, serviceId, stateRow,
      );
    });
    lifecycle.setEndpointRemover(async (serviceId) => {
      events.push(`endpoint:removed:${serviceId}`);
    });
    lifecycle.setQueryExecutorFactory(() => ({
      executeInternal: (sql, params) => journal.execute(sql, params),
      executeRequest: async () => {
        readEntered.resolve();
        await releaseRead.promise;
        return {rows: [], success: true};
      },
      getRuntimeAccessPolicy: async () => ({
        policy: {tables: [{context: 'items', read: true, slot: 0, table: 'items'}]},
        status: 'resolved',
      }),
    }));
    const replicaHandle = {
      ...rows.definition,
      entityId,
      nodeId: NODE_A,
      replicaId: replicaR1,
      runtimeConfig: rows.definition.runtime_config ?? null,
      runtimeKind: rows.definition.runtime_kind,
      runtimeRef: rows.definition.runtime_ref,
      serviceId: replicaR1,
      serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    };

    try {
      await lifecycle.prepare(replicaHandle, {nodeId: NODE_A});
      await lifecycle.start(replicaHandle);
      const invokePromise = lifecycle.invoke(replicaHandle, {
        args: ['{}'],
        deadlineMs: Date.now() + 10_000,
        intentDigest: 'real-worker-intent',
        invocationId: 'real-worker-invocation-1',
        invocationServiceId: entityId,
        tenantId: 'tenant-a',
      });
      await awaitEnteredOrEarlyExit(
        readEntered.promise, invokePromise, 'real-worker-invocation-1',
      );
      const stopPromise = lifecycle.stop(replicaHandle);
      await waitFor(
        () => events.includes(`projection:removing:${replicaR1}`),
        'REMOVING must project before drain completes',
      );
      releaseRead.resolve();
      const result = await invokePromise;
      await stopPromise;
      assert.deepEqual(
        JSON.parse(result.value),
        {
          body: COMPONENT_RESPONSE.body,
          headers: COMPONENT_RESPONSE.headers.map((entry) => [...entry]),
          status: COMPONENT_RESPONSE.status,
        },
      );
      assert.equal(cellRuntime.instanceCount, 0);
      assert.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1), null);
    } finally {
      releaseRead.resolve();
      await lifecycle.shutdown().catch(() => {});
    }
  });

  it('bounds drain wait to drainTimeoutMs on a hung invocation and allows ' +
    'whole-node shutdown() to preempt an active drain immediately', async () => {
    const rows = buildCallDeploymentRows();
    const {artifact, definition} = rows;
    const entityId = definition.service_id;
    const replicaHung = `${entityId}-r1`;
    const replicaShutdown = `${entityId}-r2`;
    const events = [];
    const hungEntered = deferred();
    const shutdownEntered = deferred();
    const neverResolves = new Promise(() => {});

    const cache = new MutableSystemTableCache(rows);
    const servicesOwner = createTrackingServicesOwner(cache, events);
    const harness = createNodeRuntimeHarness({
      artifact,
      cache,
      definition,
      events,
      nodeId: NODE_A,
      replicaDrainTimeoutMs: SHORT_DRAIN_TIMEOUT_MS,
      requestCallBridge: async ({invocation}) => {
        if (invocation.invocationId === 'hung-call-1') {
          hungEntered.resolve();
        } else {
          shutdownEntered.resolve();
        }
        return neverResolves;
      },
      servicesOwner,
    });

    try {
      // Part A: Bounded drain timeout safety (150ms bound).
      await startPlacedReplica(harness, entityId, replicaHung, definition, NODE_A);
      const routeHung = harness.handler.callBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaHung,
        invocationId: 'hung-call-1',
        name: CALL_BINDING_NAME,
        securityContext: {principal: 'app-user', roles: ['application'], tenantId: TENANT_ID},
      });
      const hungPromise = harness.handler.handleCallCellInvocation(
        buildCallEnvelope(routeHung, 'hung-call-1'),
      );
      await awaitEnteredOrEarlyExit(
        hungEntered.promise, hungPromise, 'hung-call-1',
      );

      const startedAtMs = Date.now();
      await harness.handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-remove-hung-r1',
        [ReplicaOperationField.REASON]: REPLACE_SOURCE_REMOVAL_REASON,
        [ReplicaOperationField.REPLICA_ID]: replicaHung,
      });
      await waitFor(
        () => harness.outcomes.some(
          (entry) =>
            entry.operationId === 'op-remove-hung-r1' &&
            entry.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'hung replica REMOVE_REPLICA must complete at drainTimeoutMs bound',
      );
      const elapsedMs = Date.now() - startedAtMs;
      assert.ok(
        elapsedMs >= SHORT_DRAIN_TIMEOUT_MS - 25,
        `drain should wait up to bound (${elapsedMs}ms)`,
      );
      assert.ok(
        elapsedMs < 1_500,
        `drain must terminate promptly at bound (${elapsedMs}ms)`,
      );
      const hungResponse = await hungPromise;
      assert.equal(hungResponse.processed, false);
      assert.equal(hungResponse.invocationOutcome.invoked, true);
      assert.equal(
        hungResponse.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
        'drain-timed-out Call Cell invocation must surface INVOCATION_AMBIGUOUS',
      );
      assert.equal(
        hungResponse.invocationOutcome.classification,
        CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
      );
      const publicOutcome = publicCallOutcomeOf(new CallCellRoutingError(
        hungResponse.invocationOutcome.code,
        hungResponse.invocationOutcome.message,
        {
          classification: hungResponse.invocationOutcome.classification,
          invoked: hungResponse.invocationOutcome.invoked,
        },
      ));
      assert.equal(
        publicOutcome.outcomeClass,
        CALL_OUTCOME_CLASS.OUTCOME_UNCERTAIN,
        'drain-timed-out Call Cell must classify as OUTCOME_UNCERTAIN, not terminal app failure',
      );
      assert.equal(publicOutcome.retrySafe, false);
      assert.match(
        hungResponse.invocationOutcome.message,
        /drain timed out/i,
        'unresolved invocation must receive an explicit drain-timeout failure',
      );
      const timedOutOutcome = harness.outcomes.find(
        (entry) => entry.operationId === 'op-remove-hung-r1',
      );
      assert.equal(
        timedOutOutcome.drainOutcome?.outcome,
        CELL_DRAIN_OUTCOME.TIMED_OUT,
        'real ExecutorOutcomeEmitter must preserve TIMED_OUT drainOutcome',
      );
      assert.equal(timedOutOutcome.drainOutcome?.remainingInFlight, 1);
      const timedOutStopEvent = harness.stopEvents.find(
        (event) => event.serviceId === replicaHung,
      );
      assert.equal(
        timedOutStopEvent?.drainOutcome?.outcome,
        CELL_DRAIN_OUTCOME.TIMED_OUT,
      );
      assert.equal(harness.cellRuntime.instanceCount, 0);
      assert.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaHung), null);

      // Part B: Whole-node shutdown() preempts a long active drain immediately.
      const handleShutdown = await startPlacedReplica(
        harness, entityId, replicaShutdown, definition, NODE_A,
      );
      const routeShutdown = harness.handler.callBindingRouteResolver.resolve({
        expectedNodeId: NODE_A,
        expectedReplicaId: replicaShutdown,
        invocationId: 'shutdown-call-1',
        name: CALL_BINDING_NAME,
        securityContext: {principal: 'app-user', roles: ['application'], tenantId: TENANT_ID},
      });
      const stuckPromise = harness.handler.handleCallCellInvocation(
        buildCallEnvelope(routeShutdown, 'shutdown-call-1'),
      );
      await awaitEnteredOrEarlyExit(
        shutdownEntered.promise, stuckPromise, 'shutdown-call-1',
      );

      const longStopPromise = harness.lifecycle.stop(handleShutdown, {
        drainTimeoutMs: LONG_DRAIN_TIMEOUT_MS,
      });
      await waitFor(
        () => events.includes(`projection:removing:${replicaShutdown}`),
        'long graceful stop must enter draining state before shutdown preemption',
      );
      const shutdownStartedAtMs = Date.now();
      await harness.lifecycle.shutdown();
      await longStopPromise;
      const shutdownElapsedMs = Date.now() - shutdownStartedAtMs;
      assert.ok(
        shutdownElapsedMs < 1_500,
        `whole-node shutdown must preempt long drain immediately (${shutdownElapsedMs}ms)`,
      );
      const stuckResponse = await stuckPromise;
      assert.equal(stuckResponse.processed, false);
      const abortedStopEvent = harness.stopEvents.find(
        (event) => event.serviceId === replicaShutdown,
      );
      assert.equal(
        abortedStopEvent?.drainOutcome?.outcome,
        CELL_DRAIN_OUTCOME.ABORTED,
        'forced whole-node shutdown preemption must surface explicit ABORTED drain outcome',
      );
      assert.equal(harness.cellRuntime.instanceCount, 0);
    } finally {
      await harness.lifecycle.shutdown().catch(() => {});
      harness.handler.shutdown();
    }
  });
});

/**
 * End-to-end discriminating witnesses for timed-out / interrupted runtime
 * drain semantics across all three audit gaps (Requirement #4):
 *   - GAP #3: Whole-node shutdown (`force: true`) & explicit `drainTimeoutMs: 0`
 *     with in-flight Request Cell and Call Cell invocations preserve explicit
 *     `INVOCATION_AMBIGUOUS` / `outcome_uncertain` / HTTP 503 safe replay.
 *   - GAP #2: Nested child Call Cell drain timeout propagates
 *     `HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN` across `RequestCellCallBridge`
 *     out of BOTH parent Request Cell (HTTP 503, `wasm_operations` `cancelled`)
 *     and parent Call Cell (`outcome_uncertain`, replay `'uncertain'`).
 *   - GAP #1: Local-owner, remote-owner (authenticated `ReplicaDispatchService`),
 *     duplicate `REMOVE_REPLICA` RPC reply, and `ServiceRuntimeLifecycle.stop()`
 *     journal all retain explicit non-silent drain-timeout attribution.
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
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_OPERATION_HANDOFF_MODE,
  ControlPlaneField,
  ControlPlaneMessageType,
} from '../../src/control-plane/control-plane-constants.js';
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
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {EXECUTOR_OUTCOME_TYPE} from
  '../../src/rebalancer/executor-outcome-constants.js';
import {ExecutorOutcomeEmitter} from
  '../../src/rebalancer/executor-outcome-emitter.js';
import {
  OPERATION_TRANSITION_REASON,
  REBALANCE_COORDINATOR_EVENT,
} from '../../src/rebalancer/rebalancer-constants.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {
  CELL_DRAIN_OUTCOME,
  resolveCellStopOptions,
} from '../../src/runtime/wasi-component-cell-drain.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from
  '../../src/service/adapters/runtime-service-adapter.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  publicCallOutcomeOf,
} from '../../src/service/call-cell-routing-contract.js';
import {createCallCellRoutingSurface} from
  '../../src/service/call-cell-routing-surface.js';
import {DirectCallReplayCoordinator} from
  '../../src/service/call-direct-invocation-replay.js';
import {createRequestCellCallBridge} from
  '../../src/service/request-cell-call-bridge.js';
import {RequestCellHttpAdapter} from
  '../../src/service/request-cell-http-adapter.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/request-cell-routing-contract.js';
import {ServiceDispatcher} from '../../src/service/service-dispatcher.js';
import {ServiceLifecycleManager} from
  '../../src/service/service-lifecycle-manager.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createService} from
  '../control-plane/replica-dispatch-node-state-update-test-support.js';
import {
  createMockControlPlaneReadinessService,
  createTestCoordinator,
} from '../rebalancer/test-helpers.js';
import {STARTUP_WITNESS_COMPONENT_BYTES} from
  './wasi-component-startup-witness-fixture.js';
import {
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createActualRow,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';

const WITNESS_WORKER = fileURLToPath(
  new URL('./helpers/drain-witness-cell-worker.js', import.meta.url),
);
const TENANT_ID = 'tenant-a';
const PRINCIPAL = 'app-user';
const ROLES = Object.freeze(['application']);
const NODE_A = 'drain-e2e-node-a';
const NODE_B = 'drain-e2e-node-b';
const SILENT_LOGGER = {debug() {}, error() {}, info() {}, warn() {}};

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

function buildCallDeploymentBundle(name, digitChar = '3') {
  const bytes = STARTUP_WITNESS_COMPONENT_BYTES;
  const manifest = {
    artifact: {
      digest: `sha256:${digitChar.repeat(64)}`,
      media_type: 'application/wasm',
      ref: `registry.example.test/e2e/${name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'call_v1', name: 'run'}],
    name,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes,
    manifest,
    manifestDigest: sha256Hex(canonicalJson(manifest)),
    packageId: `service-package-${digitChar.repeat(64)}`,
    payloadDigest: sha256Hex(bytes),
  };
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        context_bytes: 65_536, cpu_time_ms: 5_000, input_bytes: 65_536,
        memory_bytes: 64 * 1024 * 1024, output_bytes: 65_536, wall_time_ms: 10_000,
      },
      name,
      schema_version: 2,
      source: {kind: 'call', name, statement: 'SELECT id FROM items'},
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
    {principal: PRINCIPAL, roles: ROLES, tenantId: TENANT_ID},
    1,
  );
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(compiled, binding);
  return {artifact, bindingRow, definition, serviceId: definition.service_id};
}

function createInMemoryReduceCoordinator() {
  const results = new Map();
  return {
    results,
    async seedInvocation(invocationId, _slotIds, admissionMeta) {
      if (!results.has(invocationId)) {
        results.set(invocationId, {
          invocation_id: invocationId,
          result_json: '',
          source_snapshot_json: admissionMeta ? JSON.stringify({admissionMeta}) : '{}',
        });
      }
    },
    async acquireReduceLease() {},
    async publishPartial() {},
    async resolveCompletePartialSet(invocationId) {
      return {partials: [], witness: {invocationId}};
    },
    async publishFinalSnapshot(invocationId, resultJson, witness) {
      results.set(invocationId, {
        invocation_id: invocationId,
        result_json: resultJson,
        source_snapshot_json: JSON.stringify(witness),
      });
    },
    async readResultRow(invocationId) {
      return results.get(invocationId) || null;
    },
    async updateResultWitness(invocationId, witness) {
      const existing = results.get(invocationId) || {
        invocation_id: invocationId, result_json: '',
      };
      results.set(invocationId, {
        ...existing,
        source_snapshot_json: JSON.stringify(witness),
      });
    },
  };
}

function createRuntimeStack({
  artifact,
  cache,
  definition,
  executorOutcomeEmitter = new ExecutorOutcomeEmitter({logger: SILENT_LOGGER}),
  journal = new MemoryInvocationJournal(),
  nodeId = NODE_A,
  replicaDrainTimeoutMs = 120,
  requestCallBridge = null,
  requestCallBridgeLifecycle = null,
}) {
  const cellRuntime = new WasiComponentCellRuntime({
    maxQueueDepth: 8, maxSlotsPerService: 2, minWarmSlots: 1, workerPath: WITNESS_WORKER,
  });
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  if (requestCallBridge) {
    driver.setRequestCallBridge(requestCallBridge, requestCallBridgeLifecycle);
  }
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setQueryExecutorFactory(() => ({
    executeInternal: (sql, params) => journal.execute(sql, params),
    executeRequest: async () => ({rows: [], success: true}),
    getRuntimeAccessPolicy: async () => ({policy: {tables: []}, status: 'resolved'}),
  }));
  const manager = new ServiceLifecycleManager({
    logger: SILENT_LOGGER,
    serviceRuntimeLifecycle: lifecycle,
  });
  manager.registerAdapter(new RuntimeServiceAdapter({
    logger: SILENT_LOGGER,
    serviceRuntimeLifecycle: lifecycle,
  }));
  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: {},
    executorOutcomeEmitter,
    logger: SILENT_LOGGER,
    nodeId,
    replicaDrainTimeoutMs,
    serviceLifecycleManager: manager,
    serviceRuntimeLifecycle: lifecycle,
    systemTableCache: cache,
  });
  if (requestCallBridgeLifecycle) {
    handler.requestCallBridge = requestCallBridgeLifecycle;
  }
  handler.initialize();
  cache.set(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, definition.service_id, definition);
  return {cache, cellRuntime, driver, handler, journal, lifecycle, manager};
}

async function startTestReplica(stack, entityId, replicaId, definition, nodeId) {
  const handle = {
    ...definition,
    entityId,
    nodeId,
    replicaId,
    serviceId: replicaId,
    serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    tenantId: TENANT_ID,
  };
  await stack.manager.createReplica(handle, {nodeId});
  await stack.manager.startReplica(handle, {nodeId});
  stack.cache.set(
    SYSTEM_TABLE_NAME.SERVICES,
    replicaId,
    createActualRow(definition, replicaId, nodeId),
  );
  stack.handler.localReplicas.set(replicaId, {
    entityId, replicaHandle: handle, replicaId, status: ReplicaStatus.ACTIVE,
  });
  return handle;
}

function createHttpAdapterForHandler(handler) {
  const dispatcher = new ServiceDispatcher({
    authenticate: (_env, ctx) => ctx.securityContext,
    authorize: () => {},
    leaderResolver: (_env, ctx) => ({
      targetAddress: ctx.selectedRoute.targetAddress,
      targetNodeId: ctx.selectedRoute.targetNodeId,
    }),
    logger: SILENT_LOGGER,
    messageRouter: {
      async deliver(_address, envelope) {
        return buildDeliveryEnvelope(
          {acknowledged: true},
          await handler.handleRequestCellInvocation(envelope),
        );
      },
    },
  });
  return new RequestCellHttpAdapter({
    authenticateRequest: async () => ({
      principal: PRINCIPAL, roles: ROLES, tenantId: TENANT_ID,
    }),
    deadlineMs: 20_000,
    maxAttempts: 2,
    routeResolver: handler.requestBindingRouteResolver,
    serviceDispatcher: dispatcher,
  });
}

function createCallInvokerForHandler(handler, cache, reduceCoordinator) {
  const surface = createCallCellRoutingSurface({
    deadlineMs: 20_000,
    logger: SILENT_LOGGER,
    maxAttempts: 2,
    messageRouter: {
      async deliver(_address, envelope) {
        return buildDeliveryEnvelope(
          {acknowledged: true},
          await handler.handleCallCellInvocation(envelope),
        );
      },
    },
    routeResolver: handler.callBindingRouteResolver,
    systemTableCache: cache,
  });
  return new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        boundParameters: [],
        parametersDigest: null,
        shards: [{partitionId: 'items-p1'}],
        tableName: 'items',
      }),
    },
    batchRowBound: 100,
    directCallReplay: new DirectCallReplayCoordinator({reduceCoordinator}),
    logger: SILENT_LOGGER,
    partitionTopology: {
      resolveShardHost: () => ({hostNodeId: handler.nodeId, partitionVersion: 1}),
    },
    reduceCoordinator,
    routeResolver: handler.callBindingRouteResolver,
    statementAdapter: {
      async invoke(req) {
        return surface.statementAdapter.invoke({...req, batch: [], partitionFence: undefined});
      },
    },
  });
}

function createFakeReply() {
  const out = {body: null, headers: {}, statusCode: 200};
  const reply = {
    code(code) {
      out.statusCode = code;
      return reply;
    },
    header(k, v) {
      out.headers[k] = v;
      return reply;
    },
    send(body) {
      out.body = body;
      return body;
    },
  };
  return {out, reply};
}

function assertDrainTimedOutOperation(operation) {
  assert.equal(operation.workflowStep, WORKFLOW_STEP.REMOVED);
  assert.match(operation.errorMessage, /runtime_drain_timed_out.*outcome_uncertain/u);
  const lastStep = operation.stepsHistory.at(-1);
  assert.equal(lastStep?.reason, OPERATION_TRANSITION_REASON.DRAIN_TIMED_OUT_FORCED_REMOVAL);
  assert.equal(lastStep?.drainOutcome?.remainingInFlight, 1);
}

async function waitFor(predicate, label, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

async function awaitEnteredOrFail(enteredPromise, operationPromise, label) {
  const outcome = await Promise.race([
    enteredPromise.then(() => ({entered: true})),
    operationPromise.then(
      (result) => ({entered: false, result}),
      (error) => ({entered: false, error}),
    ),
  ]);
  if (!outcome.entered) {
    assert.fail(
      `${label} settled before entering host call: ` +
        `${outcome.error ? outcome.error.message : JSON.stringify(outcome.result)}`,
    );
  }
}

describe('Requirement #4 end-to-end timed-out drain attribution (GAP #1, #2, #3)', () => {
  it('GAP #3: whole-node shutdown and explicit drainTimeoutMs:0 with in-flight ' +
    'invocations preserve INVOCATION_AMBIGUOUS / outcome_uncertain / HTTP 503 replay', async () => {
    const zeroOpts = resolveCellStopOptions({drainTimeoutMs: 0}, null);
    assert.deepEqual(zeroOpts, {drainTimeoutMs: 0, explicit: true, force: false});

    // 1. Explicit drainTimeoutMs: 0 (without force) on busy cell -> TIMED_OUT, never DRAINED.
    const rows = createDeploymentRows();
    const zeroEntered = deferred();
    const zeroCache = new MutableSystemTableCache(rows);
    const zeroStack = createRuntimeStack({
      artifact: rows.artifact,
      cache: zeroCache,
      definition: rows.definition,
      requestCallBridge: async () => {
        zeroEntered.resolve();
        await new Promise(() => {});
      },
    });
    const zeroReplica = `${rows.definition.service_id}-r0`;
    const reqEntered = deferred();
    const reqJournal = new MemoryInvocationJournal();
    const reqCache = new MutableSystemTableCache(rows);
    const reqStack = createRuntimeStack({
      artifact: rows.artifact,
      cache: reqCache,
      definition: rows.definition,
      journal: reqJournal,
      replicaDrainTimeoutMs: 30_000,
      requestCallBridge: async () => {
        reqEntered.resolve();
        await new Promise(() => {});
      },
    });
    const replayCache = new MutableSystemTableCache(rows);
    const replayStack = createRuntimeStack({
      artifact: rows.artifact,
      cache: replayCache,
      definition: rows.definition,
      journal: reqJournal,
      nodeId: NODE_B,
      replicaDrainTimeoutMs: 30_000,
    });
    const callBundle = buildCallDeploymentBundle('shutdown-call-op');
    const callCache = new MutableSystemTableCache({
      bindingRow: callBundle.bindingRow,
      definition: callBundle.definition,
    });
    const callEntered = deferred();
    const callStack = createRuntimeStack({
      artifact: callBundle.artifact,
      cache: callCache,
      definition: callBundle.definition,
      replicaDrainTimeoutMs: 30_000,
      requestCallBridge: async () => {
        callEntered.resolve();
        await new Promise(() => {});
      },
    });

    try {
      const zeroHandle = await startTestReplica(
        zeroStack, rows.definition.service_id, zeroReplica, rows.definition, NODE_A,
      );
      const zeroInvoke = zeroStack.driver.invoke(zeroHandle, {
        args: [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/cell'})],
      }).then(() => null, (err) => err);
      await awaitEnteredOrFail(zeroEntered.promise, zeroInvoke, 'GAP3-zero');
      let zeroOutcome = null;
      await zeroStack.lifecycle.stop(zeroHandle, {
        drainTimeoutMs: 0,
        onDrainOutcome: (outcome) => {
          zeroOutcome = outcome;
        },
      });
      const zeroErr = await zeroInvoke;
      assert.equal(zeroOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      assert.equal(zeroOutcome?.remainingInFlight, 1);
      assert.equal(zeroErr?.drainTimedOut, true);
      assert.equal(zeroErr?.preserveReplicaState, true);

      // 2. Whole-node shutdown with in-flight Request Cell + replay on replacement node.
      const reqReplica = `${rows.definition.service_id}-r1`;
      await startTestReplica(
        reqStack, rows.definition.service_id, reqReplica, rows.definition, NODE_A,
      );
      const httpAdapter = createHttpAdapterForHandler(reqStack.handler);
      const {out, reply} = createFakeReply();
      const reqPromise = httpAdapter.handle({
        body: {shutdown: true},
        headers: {'idempotency-key': 'idem-gap3-shutdown'},
        method: 'POST',
        query: {},
        url: '/cell',
      }, reply);
      await awaitEnteredOrFail(reqEntered.promise, reqPromise, 'GAP3-req');
      await reqStack.lifecycle.shutdown();
      const reqBody = await reqPromise;
      assert.equal(out.statusCode, 503);
      assert.equal(reqBody.code, REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);
      assert.equal(reqBody.classification, REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      assert.equal(reqBody.invoked, true);
      const journalRow = [...reqJournal.rows.values()][0];
      assert.equal(journalRow?.state, WASM_OPERATION_STATE.CANCELLED);
      assert.equal(JSON.parse(journalRow.error).safeToRetry, false);

      const reqReplica2 = `${rows.definition.service_id}-r2`;
      await startTestReplica(
        replayStack, rows.definition.service_id, reqReplica2, rows.definition, NODE_B,
      );
      const replayAdapter = createHttpAdapterForHandler(replayStack.handler);
      const {out: replayOut, reply: replayReply} = createFakeReply();
      const replayBody = await replayAdapter.handle({
        body: {shutdown: true},
        headers: {'idempotency-key': 'idem-gap3-shutdown'},
        method: 'POST',
        query: {},
        url: '/cell',
      }, replayReply);
      assert.equal(replayOut.statusCode, 503, 'replay on replacement node must refuse with 503');
      assert.equal(replayBody.code, REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);

      // 3. Whole-node shutdown with in-flight Call Cell.
      const callReplica = `${callBundle.serviceId}-r1`;
      await startTestReplica(
        callStack, callBundle.serviceId, callReplica, callBundle.definition, NODE_A,
      );
      const reduceCoordinator = createInMemoryReduceCoordinator();
      const callInvoker = createCallInvokerForHandler(
        callStack.handler, callCache, reduceCoordinator,
      );
      const callPromise = callInvoker.invoke({
        argumentsJson: '{}',
        deadlineMs: Date.now() + 20_000,
        invocationKey: 'gap3-call-shutdown',
        name: 'shutdown-call-op',
        securityContext: Object.freeze({principal: PRINCIPAL, roles: ROLES, tenantId: TENANT_ID}),
      }).then(() => null, (err) => err);
      await awaitEnteredOrFail(callEntered.promise, callPromise, 'GAP3-call');
      await callStack.lifecycle.shutdown();
      const callErr = await callPromise;
      assert.equal(callErr?.code, CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);
      assert.equal(callErr?.classification, CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      assert.equal(callErr?.invoked, true);
      assert.equal(publicCallOutcomeOf(callErr).outcomeClass, 'outcome_uncertain');
      assert.equal(publicCallOutcomeOf(callErr).retrySafe, false);
      const replayRow = [...reduceCoordinator.results.values()][0];
      assert.equal(JSON.parse(replayRow.source_snapshot_json).admissionMeta?.status, 'uncertain');
    } finally {
      for (const stack of [zeroStack, reqStack, replayStack, callStack]) {
        await stack.lifecycle.shutdown().catch(() => {});
        stack.handler.shutdown();
      }
    }
  });

  it('GAP #2: nested child Call Cell drain timeout propagates TARGET_OUTCOME_UNCERTAIN ' +
    'to both parent Request Cell (HTTP 503 + cancelled) and parent Call Cell ' +
    '(outcome_uncertain + uncertain replay)', async () => {
    const childBundle = buildCallDeploymentBundle('delayed-child');
    const childCache = new MutableSystemTableCache({
      bindingRow: childBundle.bindingRow,
      definition: childBundle.definition,
    });
    let childEntered = deferred();
    const childStack = createRuntimeStack({
      artifact: childBundle.artifact,
      cache: childCache,
      definition: childBundle.definition,
      replicaDrainTimeoutMs: 120,
      requestCallBridge: async () => {
        childEntered.resolve();
        await new Promise(() => {});
      },
    });
    const childReduce = createInMemoryReduceCoordinator();
    const childInvoker = createCallInvokerForHandler(childStack.handler, childCache, childReduce);
    const bridgeErrors = [];
    const realBridge = createRequestCellCallBridge({
      callCellInvoker: childInvoker,
      logger: SILENT_LOGGER,
      runtimeAccessPolicyOwner: {
        async getOutboundCallPolicy() {
          return {calls: ['delayed-child'], status: 'resolved'};
        },
      },
    });
    const bridgedDelegate = async (bridgeCall) => {
      try {
        return await realBridge.invoke(bridgeCall);
      } catch (error) {
        bridgeErrors.push({code: error?.code, retryable: error?.retryable});
        throw error;
      }
    };
    bridgedDelegate.completeInvocation = realBridge.completeInvocation;

    const reqRows = createDeploymentRows();
    const reqJournal = new MemoryInvocationJournal();
    const reqCache = new MutableSystemTableCache(reqRows);
    const reqProjectedStatuses = [];
    const reqStack = createRuntimeStack({
      artifact: reqRows.artifact,
      cache: reqCache,
      definition: reqRows.definition,
      journal: reqJournal,
      replicaDrainTimeoutMs: 5_000,
      requestCallBridge: bridgedDelegate,
      requestCallBridgeLifecycle: realBridge,
    });
    reqStack.lifecycle.setStateProjectionWriter(async (_sid, row) => {
      reqProjectedStatuses.push(row.status);
    });

    const parentCallBundle = buildCallDeploymentBundle('parent-call-op', '4');
    const parentCallCache = new MutableSystemTableCache({
      bindingRow: parentCallBundle.bindingRow,
      definition: parentCallBundle.definition,
    });
    const parentCallStack = createRuntimeStack({
      artifact: parentCallBundle.artifact,
      cache: parentCallCache,
      definition: parentCallBundle.definition,
      replicaDrainTimeoutMs: 5_000,
      requestCallBridge: bridgedDelegate,
      requestCallBridgeLifecycle: realBridge,
    });

    try {
      // 3A: Parent Request Cell -> Child Call Cell drain timeout.
      const childR1 = `${childBundle.serviceId}-r1`;
      const childHandle1 = await startTestReplica(
        childStack, childBundle.serviceId, childR1, childBundle.definition, NODE_A,
      );
      const parentReqReplica = `${reqRows.definition.service_id}-r1`;
      await startTestReplica(
        reqStack, reqRows.definition.service_id, parentReqReplica, reqRows.definition, NODE_A,
      );
      const httpAdapter = createHttpAdapterForHandler(reqStack.handler);
      const {out: reqOut, reply: reqReply} = createFakeReply();
      const parentReqPromise = httpAdapter.handle({
        body: {nested: true},
        headers: {'idempotency-key': 'idem-gap2-nested-req'},
        method: 'POST',
        query: {},
        url: '/cell',
      }, reqReply);
      await awaitEnteredOrFail(childEntered.promise, parentReqPromise, 'GAP2-parent-req');
      await childStack.lifecycle.stop(childHandle1, {drainTimeoutMs: 120});
      childCache.delete(SYSTEM_TABLE_NAME.SERVICES, childR1);
      childStack.handler.localReplicas.delete(childR1);
      const parentReqBody = await parentReqPromise;
      assert.equal(bridgeErrors[0]?.code, HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN);
      assert.equal(bridgeErrors[0]?.retryable, false);
      assert.equal(reqOut.statusCode, 503);
      assert.equal(parentReqBody.code, REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);
      assert.equal(parentReqBody.classification, REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      assert.equal(parentReqBody.invoked, true);
      const reqJournalRow = [...reqJournal.rows.values()][0];
      assert.equal(reqJournalRow?.state, WASM_OPERATION_STATE.CANCELLED);
      assert.equal(JSON.parse(reqJournalRow.error).safeToRetry, false);
      assert.equal(
        reqProjectedStatuses.includes(ReplicaStatus.FAILED),
        false,
        'healthy parent Request Cell replica must not be marked FAILED on child drain timeout',
      );

      // 3B: Parent Call Cell -> Child Call Cell drain timeout.
      childEntered = deferred();
      const childR2 = `${childBundle.serviceId}-r2`;
      const childHandle2 = await startTestReplica(
        childStack, childBundle.serviceId, childR2, childBundle.definition, NODE_A,
      );
      const parentCallReplica = `${parentCallBundle.serviceId}-r1`;
      await startTestReplica(
        parentCallStack, parentCallBundle.serviceId, parentCallReplica,
        parentCallBundle.definition, NODE_A,
      );
      const parentReduce = createInMemoryReduceCoordinator();
      const parentCallInvoker = createCallInvokerForHandler(
        parentCallStack.handler, parentCallCache, parentReduce,
      );
      const parentCallPromise = parentCallInvoker.invoke({
        argumentsJson: '{}',
        deadlineMs: Date.now() + 20_000,
        invocationKey: 'gap2-nested-call',
        name: 'parent-call-op',
        securityContext: Object.freeze({principal: PRINCIPAL, roles: ROLES, tenantId: TENANT_ID}),
      }).then(() => null, (err) => err);
      await awaitEnteredOrFail(childEntered.promise, parentCallPromise, 'GAP2-parent-call');
      await childStack.lifecycle.stop(childHandle2, {drainTimeoutMs: 120});
      const parentCallErr = await parentCallPromise;
      assert.equal(parentCallErr?.code, CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS);
      assert.equal(parentCallErr?.classification, CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS);
      assert.equal(parentCallErr?.invoked, true);
      assert.equal(publicCallOutcomeOf(parentCallErr).outcomeClass, 'outcome_uncertain');
      assert.equal(publicCallOutcomeOf(parentCallErr).retrySafe, false);
      const parentReplayRow = [...parentReduce.results.values()][0];
      assert.equal(
        JSON.parse(parentReplayRow.source_snapshot_json).admissionMeta?.status,
        'uncertain',
      );
    } finally {
      for (const stack of [childStack, reqStack, parentCallStack]) {
        await stack.lifecycle.shutdown().catch(() => {});
        stack.handler.shutdown();
      }
    }
  });

  it('GAP #1: stop journal, local owner, duplicate REMOVE_REPLICA RPC reply, and ' +
    'authenticated remote-owner wake all preserve drain-timeout attribution', async () => {
    const now = Date.now();
    const rows = createDeploymentRows();
    const entityId = rows.definition.service_id;
    const replicaId = `${entityId}-r1`;
    const journalWrites = [];
    const entered = deferred();
    const cache = new MutableSystemTableCache(rows);
    // 1. Local-owner REMOVE with live timed-out drain + stop journal persistence +
    //    duplicate REMOVE_REPLICA RPC reply preserving drainOutcome.
    const localOp = {
      completedAt: null,
      createdAt: now,
      entityId,
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      errorMessage: null,
      operationId: 'op-gap1-local',
      partitionId: entityId,
      replicaId,
      sourceNodeId: NODE_A,
      status: ReplicaStatus.REMOVING,
      stepsHistory: [{step: WORKFLOW_STEP.STOPPING, timestamp: now}],
      targetNodeId: NODE_A,
      type: OperationType.REMOVE,
      updatedAt: now,
      workflowStep: WORKFLOW_STEP.STOPPING,
    };
    const localCoord = createTestCoordinator({
      cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(localOp, null)]},
      nodeId: NODE_A,
    });
    const localEvents = [];
    localCoord.on(REBALANCE_COORDINATOR_EVENT.OPERATION_COMPLETED, (e) => localEvents.push(e));
    const stack = createRuntimeStack({
      artifact: rows.artifact,
      cache,
      definition: rows.definition,
      executorOutcomeEmitter: localCoord.executorOutcomeEmitter,
      nodeId: NODE_A,
      replicaDrainTimeoutMs: 100,
      requestCallBridge: async () => {
        entered.resolve();
        await new Promise(() => {});
      },
    });
    stack.lifecycle.setOperationWriter(async (sql, params) => {
      journalWrites.push({params, sql});
    });

    // 2. Remote-owner REMOVE (executor NODE_A, owner NODE_B) wired via real ReplicaDispatchService.
    const remoteOp = {
      completedAt: null,
      createdAt: now,
      entityId: 'rt-svc-remote-gap1',
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      errorMessage: null,
      operationId: 'op-gap1-remote',
      partitionId: 'rt-svc-remote-gap1',
      replicaId: 'rt-svc-remote-gap1-r1',
      sourceNodeId: NODE_B,
      status: ReplicaStatus.REMOVING,
      stepsHistory: [{step: WORKFLOW_STEP.STOPPING, timestamp: now}],
      targetNodeId: NODE_A,
      type: OperationType.REMOVE,
      updatedAt: now,
      workflowStep: WORKFLOW_STEP.STOPPING,
    };
    const remoteOwnerCoord = createTestCoordinator({
      cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(remoteOp, null)]},
      nodeId: NODE_B,
    });
    const remoteOwnerEvents = [];
    remoteOwnerCoord.on(
      REBALANCE_COORDINATOR_EVENT.OPERATION_COMPLETED,
      (e) => remoteOwnerEvents.push(e),
    );
    const remoteOwnerIngress = createService({
      cdcIntegrationService: {
        updateSystemTableRow: async () => ({success: true}),
        upsertSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: createMockControlPlaneReadinessService({
        defaultRepairEligible: true,
      }),
      nodeId: NODE_B,
      rebalanceCoordinator: remoteOwnerCoord,
    });
    const sentWakes = [];
    const executorNodeCoord = createTestCoordinator({
      cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(remoteOp, null)]},
      messageRouter: {
        getConnectionState: () => 'connected',
        isOutboundQueueAvailable: () => true,
        pingNode: async () => true,
        async deliver(destination, payload) {
          if (payload?.type === ControlPlaneMessageType.REPLICA_OPERATION_DISPATCH) {
            sentWakes.push({destination, payload});
            await remoteOwnerIngress.handleReplicaOperationDispatch(
              payload,
              Object.freeze({isCurrent: () => true, senderNodeId: NODE_A}),
            );
          }
          return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
        },
      },
      nodeId: NODE_A,
    });

    // 3. Duplicate REMOVE_REPLICA RPC response completion path.
    const dupOp = {
      ...remoteOp,
      operationId: 'op-gap1-dup-rpc',
      sourceNodeId: NODE_B,
      targetNodeId: NODE_A,
    };
    const dupOwnerCoord = createTestCoordinator({
      cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(dupOp, null)]},
      nodeId: NODE_B,
    });

    try {
      const handle = await startTestReplica(stack, entityId, replicaId, rows.definition, NODE_A);
      const inFlight = stack.driver.invoke(handle, {
        args: [JSON.stringify({body: '{}', headers: {}, method: 'POST', path: '/cell'})],
      }).catch(() => {});
      await awaitEnteredOrFail(entered.promise, inFlight, 'GAP1-local');

      const initReply = await stack.handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: localOp.operationId,
        [ReplicaOperationField.REPLICA_ID]: replicaId,
      });
      assert.equal(initReply.status, ReplicaOperationResponseStatus.INITIATED);

      await waitFor(() => localEvents.length === 1, 'local owner operationCompleted');
      await inFlight;

      // Verify ServiceRuntimeLifecycle.stop() persisted drainOutcome in wasm_operations result.
      const completedJournalWrite = journalWrites.find(
        (entry) => entry.params?.[0] === WASM_OPERATION_STATE.COMPLETED &&
          entry.params?.some((p) => typeof p === 'string' && p.includes('drainOutcome')),
      );
      assert.ok(completedJournalWrite, 'stop() must persist drainOutcome in wasm_operations');
      const parsedJournalResult = JSON.parse(
        completedJournalWrite.params.find((p) => typeof p === 'string' && p.includes('drainOutcome')),
      );
      assert.equal(parsedJournalResult.drainOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      assert.equal(parsedJournalResult.drainOutcome?.remainingInFlight, 1);

      // Verify local owner persisted non-null error_message, explicit step reason, stats & event.
      assert.equal(localEvents[0].drainTimedOut, true);
      assert.equal(localEvents[0].drainOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      assert.match(localEvents[0].errorMessage, /runtime_drain_timed_out.*outcome_uncertain/u);
      assert.equal(localCoord.stats.operationsDrainTimedOut, 1);
      assertDrainTimedOutOperation(await localCoord.getOperation(localOp.operationId));

      // Verify duplicate REMOVE_REPLICA RPC reply carries drainOutcome and coordinator persists it.
      const dupReply = await stack.handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-gap1-dup-rpc',
        [ReplicaOperationField.REPLICA_ID]: replicaId,
        [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.REMOVE_REPLICA,
      });
      assert.equal(dupReply.status, ReplicaOperationResponseStatus.COMPLETED);
      assert.equal(dupReply.drainOutcome?.outcome, CELL_DRAIN_OUTCOME.TIMED_OUT);
      assert.equal(dupReply.drainOutcome?.remainingInFlight, 1);
      const dupOpClone = structuredClone(dupOp);
      await dupOwnerCoord.workflowOwner._handleDispatchResponse(
        dupOpClone, dupReply, false,
      );
      // Once SERVICES row absence is observed during STOPPING reconciliation,
      // retained drainOutcome from the COMPLETED RPC reply is persisted.
      await dupOwnerCoord.workflowOwner.reconcileStoppingOperationProgress(dupOpClone);
      assertDrainTimedOutOperation(await dupOwnerCoord.getOperation(dupOp.operationId));

      // Verify remote-owner fail-closed authentication rejects spoofed sender.
      const spoofedAdmitted = await remoteOwnerCoord.admitTargetRuntimeRemoveDrainOutcome(
        {
          drainOutcome: {boundMs: 120, elapsedMs: 121, outcome: 'timed_out', remainingInFlight: 1},
          operationId: remoteOp.operationId,
          outcomeType: EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
          replicaId: remoteOp.replicaId,
          sourceNodeId: NODE_A,
          workflowStep: WORKFLOW_STEP.REMOVED,
        },
        remoteOp.operationId,
        Object.freeze({isCurrent: () => true, senderNodeId: 'spoofed-node'}),
      );
      assert.equal(spoofedAdmitted, false, 'wrong-sender remote drain wake must be refused');

      // Verify authenticated remote-owner wake flows end-to-end NODE_A -> NODE_B.
      const remoteOutcome = {
        drainOutcome: {boundMs: 120, elapsedMs: 121, outcome: 'timed_out', remainingInFlight: 1},
        operationId: remoteOp.operationId,
        outcomeType: EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        replicaId: remoteOp.replicaId,
        timestamp: Date.now(),
        workflowStep: WORKFLOW_STEP.REMOVED,
      };
      assert.equal(
        executorNodeCoord.workflowOwner.resolveRemoteOwnerHandoffModeForExecutorOutcome(
          remoteOp, remoteOutcome,
        ),
        CONTROL_PLANE_OPERATION_HANDOFF_MODE.TARGET_EXECUTOR_OUTCOME,
      );
      const wakeDispatched =
        await executorNodeCoord.workflowOwner.reconcileExecutorOutcome(remoteOutcome);
      assert.equal(wakeDispatched, true);
      assert.equal(sentWakes.length, 1);
      assert.ok(
        sentWakes[0].payload[ControlPlaneField.TARGET_RUNTIME_REMOVE_DRAIN_OUTCOME],
        'wake payload must carry targetRuntimeRemoveDrainOutcome',
      );
      await waitFor(() => remoteOwnerEvents.length === 1, 'remote owner operationCompleted');
      assert.equal(remoteOwnerEvents[0].drainTimedOut, true);
      assert.equal(remoteOwnerCoord.stats.operationsDrainTimedOut, 1);
      assertDrainTimedOutOperation(await remoteOwnerCoord.getOperation(remoteOp.operationId));
    } finally {
      await stack.lifecycle.shutdown().catch(() => {});
      stack.handler.shutdown();
      await localCoord.shutdown();
      await remoteOwnerCoord.shutdown();
      await executorNodeCoord.shutdown();
      await dupOwnerCoord.shutdown();
      remoteOwnerIngress.shutdown?.();
    }
  });
});

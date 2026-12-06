/**
 * Quest runtime-service-activation-store-unavailable-deferral: a request-cell
 * activation whose artifact load meets the artifact payload store's typed
 * retryable STORE_UNAVAILABLE outcome is a typed creation deferral (store
 * code, retry-after hint), retried only by the ADD's creation custody; every
 * other load failure stays a permanent CREATE failure.
 *
 * REAL: RuntimeServiceHandler (public CREATE admission and the generic
 * create), ServiceLifecycleManager, RuntimeServiceAdapter,
 * ServiceRuntimeLifecycle, WasmComponentDriver and WasiComponentCellRuntime,
 * ServiceLifecycleCommandOwner.loadComponentArtifact,
 * loadComponentPayloadThroughStore, the artifact payload store with its
 * owner-fact reader and readOwnerFact, the production artifact table schemas
 * on in-memory SQLite; for the owner witness the real RebalanceCoordinator
 * and OperationWorkflowOwner consuming the node's own executor outcome.
 * SUBSTITUTED: the store's owner-fact reader port (readLeaderRows: a
 * caught-up leader double over the same database, scripted here to answer
 * one unavailable owner fact), the catalog owner (the bindable artifact), the
 * service-definition read and the runtime query executor.
 * Services-row witnesses: the lifecycle's state projection writer is wired as
 * production wires it (SQLQueryEngine._wireStateProjectionWriter: the real
 * RuntimeReplicaStateProjectionOwner and projectRuntimeReplicaServicesRow
 * through the real ServicesOwner); only the control-plane gateway under the
 * ServicesOwner is a double that applies each mutation to the services table
 * of the coordinator's system-table cache, the table every owner reads. The
 * lifecycle operation journal, which production does not wire, is wired for
 * one witness over the wasm_operations schema on SQLite.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {UNIFIED_SERVICE_TYPE, WORKFLOW_STEP} from '../../src/constants/index.js';
import {RUNTIME_REPLICA_STATUS} from '../../src/constants/runtime.js';
import {WASM_OPERATION_STATE} from '../../src/constants/wasm-meta.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
} from '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {ServicesOwner} from '../../src/control-plane/owners/services-owner.js';
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
  RuntimeReplicaStateProjectionOwner,
} from '../../src/query/runtime-replica-state-projection-owner.js';
import {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
} from '../../src/rebalancer/executor-outcome-constants.js';
import {OUTCOME_EVENT_NAME} from '../../src/rebalancer/executor-outcome-emitter.js';
import {REBALANCE_COORDINATOR_EVENT} from '../../src/rebalancer/rebalancer-constants.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from '../../src/service/adapters/runtime-service-adapter.js';
import {ARTIFACT_PAYLOAD_ERROR_CODE} from '../../src/service/artifact-payload-store.js';
import {EXTERNAL_SERVICE_MEDIA_TYPE} from '../../src/service/external-service-manifest.js';
import {
  SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
  ServiceLifecycleCommandOwner,
} from '../../src/service/service-lifecycle-command-owner.js';
import {ServiceLifecycleManager} from '../../src/service/service-lifecycle-manager.js';
import {createMockCache} from '../rebalancer/mock-system-table-cache.js';
import {createTestCoordinator} from '../rebalancer/test-helpers.js';
import {
  MemoryInvocationJournal,
  SqliteInvocationJournal,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {createPayloadStoreFixture} from '../test-helpers/artifact-payload-store-fixture.js';

const NODE_ID = 'activation-node';
const OPERATION_ID = 'add-activation-store-unavailable';
// One chunk per payload: an activation reads one lookup, one payload row and
// one chunk batch.
const ONE_CHUNK_BYTES = 64 * 1024;
const HINT_MS = 250;
const PAYLOADS_TABLE = 'artifact_payloads';
const CHUNKS_TABLE = 'artifact_payload_chunks';
const OTHER_MEDIA_TYPE = 'application/octet-stream';
const OWNER_WAIT_TURNS = 200;
const OWNER_WAIT_STEP_MS = 5;
const SERVICES_TABLE = 'services';
const REMOTE_OWNER_ID = 'owner-node';

// The owner fact the reader port answers while the chunks leader re-elects
// (measured instance: a not-leader/timeout refusal of the owner-fact read).
function unavailableAnswer(retryAfterMs) {
  return {
    error: 'leader settling',
    failureCode: OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
    ...(retryAfterMs === undefined ? {} : {retryAfterMs}),
    success: false,
  };
}

// The store over one database. `script` answers the next owner-fact reads
// before the caught-up leader double does: a function (tableName) returns a
// gateway answer, or undefined to let the read through. Every read reaching
// the port is counted per table.
function activationStore() {
  const script = [];
  const reads = [];
  const fixture = createPayloadStoreFixture({
    chunkSizeBytes: ONE_CHUNK_BYTES,
    wrapReader: (reader) => async (tableName, sql, params, readOptions) => {
      reads.push(tableName);
      const step = script.shift();
      const answer = step ? await step(tableName) : undefined;
      return answer ?? reader(tableName, sql, params, readOptions);
    },
  });
  return {fixture, reads, script};
}

async function sealArtifact(store, artifact,
  mediaType = EXTERNAL_SERVICE_MEDIA_TYPE.WASM_COMPONENT) {
  await store.fixture.store.putPayload({
    artifactDigest: artifact.artifactDigest,
    bytes: artifact.bytes,
    mediaType,
    payloadDigest: artifact.payloadDigest,
  });
  store.reads.length = 0;
}

// The control-plane gateway under the ServicesOwner: each services mutation
// is applied to the services table of `cache` (identity-qualified UPDATE,
// INSERT of a new key, DELETE).
function servicesTableGateway(cache) {
  const matches = (row, where) =>
    Object.entries(where).every(([field, value]) => row?.[field] === value);
  return {
    async deleteSystemTableRow(_tableName, where) {
      const row = cache.get(SERVICES_TABLE, where.service_id);
      if (!matches(row, where)) return {partitionResult: {affectedRows: 0}, success: true};
      cache.delete(SERVICES_TABLE, where.service_id);
      return {partitionResult: {affectedRows: 1}, success: true};
    },
    async insertSystemTableRow(_tableName, row) {
      if (cache.get(SERVICES_TABLE, row.service_id)) {
        return {error: 'UNIQUE constraint failed: services.service_id', success: false};
      }
      cache.upsert(SERVICES_TABLE, row);
      return {partitionResult: {affectedRows: 1}, success: true};
    },
    async updateSystemTableRow(_tableName, where, data) {
      const row = cache.get(SERVICES_TABLE, where.service_id);
      if (!matches(row, where)) return {partitionResult: {affectedRows: 0}, success: true};
      cache.merge(SERVICES_TABLE, where.service_id, data);
      return {partitionResult: {affectedRows: 1}, success: true};
    },
  };
}

// The production projection wiring over `cache`; `settle()` resolves once
// every accepted projection has been applied or has failed.
function servicesProjection(cache) {
  const owner = new RuntimeReplicaStateProjectionOwner({
    hostNodeId: NODE_ID,
    servicesOwner: new ServicesOwner({
      controlPlaneSystemTableGateway: servicesTableGateway(cache),
      systemTableCache: cache,
    }),
  });
  const counts = {accepted: 0, settled: 0};
  owner.on(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.ACCEPTED, () => {
    counts.accepted += 1;
  });
  for (const eventName of [
    RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
    RUNTIME_REPLICA_STATE_PROJECTION_EVENT.FAILED,
  ]) {
    owner.on(eventName, () => {
      counts.settled += 1;
    });
  }
  return {
    counts,
    owner,
    async settle() {
      for (let turn = 0; turn < OWNER_WAIT_TURNS && counts.settled < counts.accepted;
        turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, OWNER_WAIT_STEP_MS));
      }
      assert.equal(counts.settled, counts.accepted, 'every projection settled');
    },
  };
}

function activationNode({
  executorOutcomeEmitter = null,
  lifecycleJournal = null,
  servicesCache = null,
} = {}) {
  const rows = createDeploymentRows();
  const {bytes: _bytes, payloadDigest: _payloadDigest, ...bindable} = rows.artifact;
  const store = activationStore();
  const commandOwner = new ServiceLifecycleCommandOwner({
    artifactPayloadStore: store.fixture.store,
    artifactResolver: {
      async loadComponentPayload() {
        throw new Error('the activation never reads the external source');
      },
    },
    catalogOwner: {
      async getBindableArtifact() {
        return bindable;
      },
    },
    signaturePolicy: SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
  });
  const cellRuntime = new WasiComponentCellRuntime();
  const driver = new WasmComponentDriver({
    artifactLoader: (target, loadOptions) =>
      commandOwner.loadComponentArtifact(target, loadOptions),
    componentRuntime: cellRuntime,
  });
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  const journal = new MemoryInvocationJournal();
  lifecycle.setQueryExecutorFactory(() => journal.createExecutor());
  const projection = servicesCache ? servicesProjection(servicesCache) : null;
  lifecycle.setStateProjectionWriter(projection ?
    (serviceId, stateRow, context) => projection.owner.submit(serviceId, stateRow, context) :
    async () => {});
  if (lifecycleJournal) {
    lifecycle.setOperationWriter(lifecycleJournal.createExecutor());
  }
  const manager = new ServiceLifecycleManager();
  manager.registerAdapter(new RuntimeServiceAdapter({serviceRuntimeLifecycle: lifecycle}));
  const definitionRow = {
    ...rows.definition,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: 'active',
  };
  const serviceId = rows.definition.service_id;
  const outcomes = [];
  const emitter = executorOutcomeEmitter ?? {
    emitOutcome(outcomeType, operationId, workflowStep, options) {
      outcomes.push({options, outcomeType, operationId, workflowStep});
    },
  };
  if (executorOutcomeEmitter) {
    executorOutcomeEmitter.on(OUTCOME_EVENT_NAME, (outcome) => outcomes.push({
      options: outcome,
      outcomeType: outcome[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE],
      operationId: outcome[EXECUTOR_OUTCOME_FIELD.OPERATION_ID],
      workflowStep: outcome[EXECUTOR_OUTCOME_FIELD.WORKFLOW_STEP],
    }));
  }
  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: {
      async readAuthoritativeRows(_tableName, _sql, [id]) {
        return {rows: id === serviceId ? [definitionRow] : [], success: true};
      },
    },
    executorOutcomeEmitter: emitter,
    nodeId: NODE_ID,
    serviceLifecycleManager: manager,
    systemTableCache: {
      get(_tableName, id) {
        return id === serviceId ? definitionRow : null;
      },
    },
  });
  handler.initialize();
  return {
    artifact: rows.artifact,
    cellRuntime,
    driver,
    handler,
    outcomes,
    projection,
    replicaId: `${serviceId}-r1`,
    serviceId,
    store,
  };
}

// One public CREATE: admitted, its scheduled generic create awaited.
async function dispatchCreate(node, options = {}) {
  const scheduled = [];
  const create = node.handler.createReplicaAsync.bind(node.handler);
  node.handler.createReplicaAsync = (params, entry) => {
    const running = create(params, entry);
    scheduled.push(running);
    return running;
  };
  try {
    const admission = await node.handler.handleCreateReplica({
      entityId: node.serviceId,
      operationId: options.operationId ?? OPERATION_ID,
      replicaId: options.replicaId ?? node.replicaId,
    });
    assert.equal(admission.status, 'initiated', 'the CREATE is admitted');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(scheduled.length, 1, 'the CREATE schedules one generic create');
    await scheduled[0];
  } finally {
    node.handler.createReplicaAsync = create;
  }
  return node.outcomes.at(-1);
}

function readsPerTable(reads) {
  return {
    [CHUNKS_TABLE]: reads.filter((table) => table === CHUNKS_TABLE).length,
    [PAYLOADS_TABLE]: reads.filter((table) => table === PAYLOADS_TABLE).length,
  };
}

async function stopCell(node) {
  await node.cellRuntime.stop(node.replicaId).catch(() => {});
}

test('an owner-fact refusal of the activation load is a typed retryable ' +
  'creation deferral carrying the store code and the retry-after hint', async () => {
  const node = activationNode();
  await sealArtifact(node.store, node.artifact);
  node.store.script.push(() => unavailableAnswer(HINT_MS));
  const outcome = await dispatchCreate(node);
  assert.equal(outcome.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED);
  assert.equal(outcome.workflowStep, WORKFLOW_STEP.FAILED);
  assert.match(outcome.options.errorMessage,
    /artifact_payload_store_unavailable: the artifact payload owner fact is unavailable/u);
  assert.equal(outcome.options.deferRetry, true, 'a deferral, not a permanent failure');
  assert.equal(outcome.options.errorCode, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    'the store code, carried typed');
  assert.equal(outcome.options.retryAfterMs, HINT_MS, 'the owner fact\'s retry-after hint');
  assert.equal(node.handler.localReplicas.get(node.replicaId).deferRetry, true,
    'the local memo is a deferral');
  assert.deepEqual(node.store.reads, [PAYLOADS_TABLE],
    'one owner-fact read, the refused one: no retry at the node');
  assert.equal(node.cellRuntime.instanceCount, 0);
});

test('a hintless refusal defers without inventing a hint', async () => {
  const node = activationNode();
  await sealArtifact(node.store, node.artifact);
  node.store.script.push(() => unavailableAnswer(undefined));
  const outcome = await dispatchCreate(node);
  assert.equal(outcome.options.deferRetry, true);
  assert.equal(outcome.options.errorCode, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE);
  assert.equal(Object.hasOwn(outcome.options, 'retryAfterMs'), false);
});

test('a refusal of the chunk-range read (the measured instance) defers the same way',
  async () => {
    const node = activationNode();
    await sealArtifact(node.store, node.artifact);
    node.store.script.push(
      () => undefined,
      () => undefined,
      (tableName) => (tableName === CHUNKS_TABLE ? unavailableAnswer(HINT_MS) : undefined),
    );
    const outcome = await dispatchCreate(node);
    assert.deepEqual(node.store.reads, [PAYLOADS_TABLE, PAYLOADS_TABLE, CHUNKS_TABLE]);
    assert.equal(outcome.options.deferRetry, true);
    assert.equal(outcome.options.retryAfterMs, HINT_MS);
  });

test('the re-dispatched CREATE of the same operation activates the replica once ' +
  'the owner fact answers, with one owner-fact read per table and CREATE', async () => {
  const node = activationNode();
  await sealArtifact(node.store, node.artifact);
  node.store.script.push(() => unavailableAnswer(HINT_MS));
  const deferred = await dispatchCreate(node);
  assert.equal(deferred.options.deferRetry, true);
  node.store.reads.length = 0;
  const activated = await dispatchCreate(node);
  try {
    assert.equal(activated.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE);
    assert.equal(activated.workflowStep, WORKFLOW_STEP.ACTIVE);
    assert.equal(node.handler.localReplicas.get(node.replicaId).status, ReplicaStatus.ACTIVE);
    assert.equal(node.cellRuntime.instanceCount, 1, 'one live request cell');
    assert.deepEqual(readsPerTable(node.store.reads),
      {[CHUNKS_TABLE]: 1, [PAYLOADS_TABLE]: 2},
      'lookup and payload row, then one chunk batch');
  } finally {
    await stopCell(node);
  }
});

// The permanent load failures, each produced by the real store or loader.
const PERMANENT_REFUSALS = Object.freeze([
  Object.freeze({
    code: ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
    prepare: async () => {},
  }),
  Object.freeze({
    code: ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
    prepare: (node) => sealArtifact(node.store, node.artifact, OTHER_MEDIA_TYPE),
  }),
  Object.freeze({
    code: ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_UNSEALED,
    prepare: async (node) => {
      await sealArtifact(node.store, node.artifact);
      // The lookup answers SEALED; the payload row read then finds it
      // reclaiming.
      node.store.script.push(() => undefined, () => {
        node.store.fixture.database.prepare(
          `UPDATE ${PAYLOADS_TABLE} SET state = 'RECLAIMING'`).run();
        return undefined;
      });
    },
  }),
  Object.freeze({
    code: ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
    prepare: async (node) => {
      await sealArtifact(node.store, node.artifact);
      // Same length, one byte changed: only the digest can tell.
      const {database} = node.store.fixture;
      const row = database.prepare(`SELECT chunk_bytes_base64 FROM ${CHUNKS_TABLE}`).get();
      const tampered = Buffer.from(row.chunk_bytes_base64, 'base64');
      tampered[0] ^= 1;
      database.prepare(`UPDATE ${CHUNKS_TABLE} SET chunk_bytes_base64 = ?`)
        .run(tampered.toString('base64'));
    },
  }),
]);

test('every other load failure stays a permanent CREATE failure, as at base',
  async () => {
    for (const refusal of PERMANENT_REFUSALS) {
      const node = activationNode();
      await refusal.prepare(node);
      const outcome = await dispatchCreate(node);
      assert.equal(outcome.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED,
        refusal.code);
      assert.ok(outcome.options.errorMessage.includes(refusal.code), refusal.code);
      assert.deepEqual(Object.keys(outcome.options).sort(), ['errorMessage', 'replicaId'],
        `${refusal.code}: no deferral, no code, no hint`);
      assert.equal(node.handler.localReplicas.get(node.replicaId).deferRetry, undefined,
        `${refusal.code}: a permanent local memo`);
    }
  });

// Load failures that look like the store's refusal but are not the store's
// typed error: only the class and its code decide, never the text.
const NON_STORE_SHAPES = Object.freeze([
  ['an Error whose text and code name the store code', () => Object.assign(
    new Error(`${ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE}: the owner fact is unavailable`),
    {code: ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE})],
  ['a plain object with the store code', () => ({
    code: ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
    detail: {retryAfterMs: HINT_MS},
    message: 'artifact payload store unavailable',
  })],
]);

test('a non-store failure carrying the store code or text stays permanent ' +
  'with a FAILED services row', async () => {
  for (const [name, make] of NON_STORE_SHAPES) {
    const cache = createMockCache();
    const node = activationNode({servicesCache: cache});
    node.driver.setArtifactLoader(async () => {
      throw make();
    });
    const outcome = await dispatchCreate(node);
    await node.projection.settle();
    node.projection.owner.shutdown();
    assert.deepEqual(Object.keys(outcome.options).sort(), ['errorMessage', 'replicaId'],
      `${name}: no deferral, no code, no hint`);
    assert.equal(servicesRow(cache, node.replicaId)?.status, RUNTIME_REPLICA_STATUS.FAILED,
      `${name}: the FAILED row, as at base`);
  }
});

function localRuntimeAdd(serviceId, replicaId, ownerNodeId = NODE_ID) {
  const now = Date.now();
  return {
    completedAt: null,
    createdAt: now,
    entityId: serviceId,
    entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    errorMessage: null,
    operationId: OPERATION_ID,
    partitionId: serviceId,
    replicaId,
    sourceNodeId: ownerNodeId,
    status: ReplicaStatus.CREATING,
    stepsHistory: [{step: WORKFLOW_STEP.CREATING, timestamp: now}],
    targetNodeId: NODE_ID,
    type: OperationType.ADD,
    updatedAt: now,
    workflowStep: WORKFLOW_STEP.CREATING,
  };
}

async function settleOwner(coordinator, failures) {
  for (let turn = 0; turn < OWNER_WAIT_TURNS; turn += 1) {
    if (failures.length > 0 ||
        coordinator.workflowOwner.hasActiveTransitionRetryGrace(OPERATION_ID)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, OWNER_WAIT_STEP_MS));
  }
}

test('a locally owned runtime-service ADD that receives the node\'s typed ' +
  'deferral is deferred by its owner (DEFER_RETRY), not failed', async () => {
  const probe = activationNode();
  const operation = localRuntimeAdd(probe.serviceId, probe.replicaId);
  const coordinator = createTestCoordinator({
    cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(operation, null)]},
    nodeId: NODE_ID,
  });
  const failures = [];
  coordinator.on(REBALANCE_COORDINATOR_EVENT.OPERATION_FAILED,
    (event) => failures.push(event));
  try {
    const node = activationNode({executorOutcomeEmitter: coordinator.executorOutcomeEmitter});
    await sealArtifact(node.store, node.artifact);
    node.store.script.push(() => unavailableAnswer(HINT_MS));
    const outcome = await dispatchCreate(node);
    await settleOwner(coordinator, failures);
    assert.deepEqual(failures.map((event) => event.operationId), [],
      'the owner did not fail the ADD');
    const durable = await coordinator.getOperation(OPERATION_ID);
    assert.equal(durable.workflowStep, WORKFLOW_STEP.CREATING);
    assert.equal(durable.completedAt, null);
    assert.equal(durable.errorMessage, null);
    assert.equal(coordinator.workflowOwner.hasActiveTransitionRetryGrace(OPERATION_ID), true,
      'the creation custody owns the retry (the re-dispatch of the CREATE)');
    assert.equal(outcome.options[EXECUTOR_OUTCOME_FIELD.DEFER_RETRY], true,
      'the node emitted the typed deferral to its own owner');
  } finally {
    await coordinator.shutdown();
  }
});

function servicesRow(cache, replicaId) {
  return cache.get(SERVICES_TABLE, replicaId) ?? null;
}

// Records each message the coordinator delivers (target, message type).
function recordDeliveries(coordinator) {
  const deliveries = [];
  const router = coordinator.messageRouter;
  const deliver = router.deliver.bind(router);
  router.deliver = (target, payload, ...rest) => {
    deliveries.push([target, payload?.type ?? payload?.messageType ?? null]);
    return deliver(target, payload, ...rest);
  };
  return deliveries;
}

test('a deferred activation publishes no terminal services row; a permanent ' +
  'refusal keeps its FAILED row', async () => {
  const deferredCache = createMockCache();
  const deferred = activationNode({servicesCache: deferredCache});
  await sealArtifact(deferred.store, deferred.artifact);
  deferred.store.script.push(() => unavailableAnswer(HINT_MS));
  const deferredOutcome = await dispatchCreate(deferred);
  await deferred.projection.settle();
  assert.equal(deferredOutcome.options.deferRetry, true);
  assert.equal(servicesRow(deferredCache, deferred.replicaId), null,
    'the row keeps its state at prepare start: absent, nothing projected');

  const permanentCache = createMockCache();
  const permanent = activationNode({servicesCache: permanentCache});
  const permanentOutcome = await dispatchCreate(permanent);
  await permanent.projection.settle();
  assert.equal(Object.hasOwn(permanentOutcome.options, 'deferRetry'), false);
  const failedRow = servicesRow(permanentCache, permanent.replicaId);
  assert.equal(failedRow?.status, RUNTIME_REPLICA_STATUS.FAILED, 'control: as at base');
  assert.match(failedRow.error_message, /artifact_payload_missing/u);
  assert.equal(failedRow.node_id, NODE_ID);
  deferred.projection.owner.shutdown();
  permanent.projection.owner.shutdown();
});

test('a locally owned ADD survives a status reconcile of the projected services ' +
  'row while its retry grace is armed', async (t) => {
  const probe = activationNode();
  const operation = localRuntimeAdd(probe.serviceId, probe.replicaId);
  const coordinator = createTestCoordinator({
    cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(operation, null)]},
    nodeId: NODE_ID,
  });
  const failures = [];
  coordinator.on(REBALANCE_COORDINATOR_EVENT.OPERATION_FAILED,
    (event) => failures.push(event));
  const node = activationNode({
    executorOutcomeEmitter: coordinator.executorOutcomeEmitter,
    servicesCache: coordinator.systemTableCache,
  });
  try {
    await sealArtifact(node.store, node.artifact);
    node.store.script.push(() => unavailableAnswer(HINT_MS));
    await dispatchCreate(node);
    await node.projection.settle();
    await settleOwner(coordinator, failures);
    assert.equal(coordinator.workflowOwner.hasActiveTransitionRetryGrace(OPERATION_ID), true);
    const row = servicesRow(coordinator.systemTableCache, node.replicaId);
    const deliveries = recordDeliveries(coordinator);
    const reconciled = await coordinator.workflowOwner.reconcileOperationLifecycle(
      await coordinator.getOperation(OPERATION_ID), {cause: 'progress'});
    t.diagnostic(`local owner: row ${row?.status ?? 'absent'}, reconcile ` +
      `${JSON.stringify(reconciled)}, deliveries ${JSON.stringify(deliveries)}`);
    assert.deepEqual(failures.map((event) => event.errorMessage ?? event.operationId), [],
      `the reconcile did not fail the ADD (row ${row?.status ?? 'absent'}, ` +
      `reconcile ${JSON.stringify(reconciled)})`);
    assert.equal(row, null, 'the reconcile reads no services row');
    assert.equal(reconciled, 'waiting');
    assert.deepEqual(deliveries, [], 'no dispatch beside the armed retry');
    const durable = await coordinator.getOperation(OPERATION_ID);
    assert.equal(durable.workflowStep, WORKFLOW_STEP.CREATING);
    assert.equal(durable.completedAt, null);
  } finally {
    node.projection.owner.shutdown();
    await coordinator.shutdown();
  }
});

test('the re-dispatched CREATE activates over the real projection and a wired ' +
  'operation journal holding the deferred attempt', async () => {
  const cache = createMockCache();
  const lifecycleJournal = new SqliteInvocationJournal();
  const node = activationNode({lifecycleJournal, servicesCache: cache});
  const journalRows = () => lifecycleJournal.partition.db
    .prepare('SELECT command, state, idempotency_key FROM wasm_operations ORDER BY created_at, rowid')
    .all();
  try {
    await sealArtifact(node.store, node.artifact);
    node.store.script.push(() => unavailableAnswer(HINT_MS));
    const deferred = await dispatchCreate(node);
    await node.projection.settle();
    assert.equal(deferred.options.deferRetry, true);
    const afterDeferral = journalRows();
    assert.equal(servicesRow(cache, node.replicaId), null, 'nothing projected for the deferral');
    const activated = await dispatchCreate(node);
    await node.projection.settle();
    assert.equal(activated.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE);
    assert.equal(node.cellRuntime.instanceCount, 1);
    assert.equal(servicesRow(cache, node.replicaId)?.status, RUNTIME_REPLICA_STATUS.ACTIVE);
    assert.deepEqual(afterDeferral.map((row) => [row.command, row.state, row.idempotency_key]),
      [['prepare', WASM_OPERATION_STATE.FAILED, null]],
      'the deferred attempt: one keyless prepare operation');
    assert.deepEqual(journalRows().map((row) => [row.command, row.state]).slice(0, 2),
      [['prepare', WASM_OPERATION_STATE.FAILED], ['prepare', WASM_OPERATION_STATE.COMPLETED]],
      'the re-dispatch journals a new prepare operation; nothing replays the first');
  } finally {
    node.projection.owner.shutdown();
    await stopCell(node);
  }
});

test('measured, not repaired here: what the remote owner of the ADD reads and ' +
  'does for a deferred target', async (t) => {
  const probe = activationNode();
  const operation = localRuntimeAdd(probe.serviceId, probe.replicaId, REMOTE_OWNER_ID);
  const owner = createTestCoordinator({
    cacheData: {replicaOperations: [buildCanonicalReplicaOperationRow(operation, null)]},
    nodeId: REMOTE_OWNER_ID,
  });
  const failures = [];
  owner.on(REBALANCE_COORDINATOR_EVENT.OPERATION_FAILED, (event) => failures.push(event));
  // The target node projects into the shared services table; its own
  // outcome goes to its own (absent) coordinator.
  const node = activationNode({servicesCache: owner.systemTableCache});
  try {
    await sealArtifact(node.store, node.artifact);
    node.store.script.push(() => unavailableAnswer(HINT_MS));
    await dispatchCreate(node);
    await node.projection.settle();
    const read = await owner.workflowOwner.getReconciledReplicaStatus(
      node.replicaId, operation.partitionId, NODE_ID,
      {entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        ignoreUnclaimedPreRuntimeFailedCreate: true});
    const deliveries = recordDeliveries(owner);
    const reconciled = await owner.workflowOwner.reconcileOperationLifecycle(
      await owner.getOperation(OPERATION_ID), {cause: 'progress'});
    const durable = await owner.getOperation(OPERATION_ID);
    t.diagnostic(`remote owner: read ${JSON.stringify(read)}, reconcile ` +
      `${JSON.stringify(reconciled)}, deliveries ${JSON.stringify(deliveries)}`);
    assert.deepEqual({
      failed: failures.length,
      read,
      reconciled,
      deliveries,
      workflowStep: durable.workflowStep,
    }, {
      failed: 0,
      read: null,
      reconciled: 'waiting',
      deliveries: [],
      workflowStep: WORKFLOW_STEP.CREATING,
    }, 'the remote owner reads no row and waits; it neither fails nor re-dispatches');
  } finally {
    node.projection.owner.shutdown();
    await owner.shutdown();
  }
});

test('a second replica sharing the same immutable artifact reuses the live ' +
  'prepared cell materialization after the owner-fact sealed check, still ' +
  'honors owner-fact unavailability and absence, and fetches chunks again ' +
  'once live cells are stopped', async () => {
  const node = activationNode();
  const replica1 = `${node.serviceId}-r1`;
  const replica2 = `${node.serviceId}-r2`;
  const replica3 = `${node.serviceId}-r3`;
  const replica4 = `${node.serviceId}-r4`;
  try {
    await sealArtifact(node.store, node.artifact);

    const first = await dispatchCreate(node, {
      operationId: `${OPERATION_ID}-r1`, replicaId: replica1,
    });
    assert.equal(first.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE);
    assert.ok(readsPerTable(node.store.reads)[CHUNKS_TABLE] >= 1,
      'cold first replica reads artifact_payload_chunks');

    node.store.reads.length = 0;
    const second = await dispatchCreate(node, {
      operationId: `${OPERATION_ID}-r2`, replicaId: replica2,
    });
    assert.equal(second.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE);
    assert.deepEqual(readsPerTable(node.store.reads), {
      [CHUNKS_TABLE]: 0,
      [PAYLOADS_TABLE]: 1,
    }, 'second replica checks artifact_payloads owner fact and skips chunk transfer');

    node.store.reads.length = 0;
    node.store.script.push(() => unavailableAnswer(HINT_MS));
    const deferred = await dispatchCreate(node, {
      operationId: `${OPERATION_ID}-r3-defer`, replicaId: replica3,
    });
    assert.equal(deferred.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED);
    assert.equal(deferred.options.deferRetry, true,
      'owner-fact unavailability on artifact_payloads still defers');
    assert.equal(deferred.options.errorCode, ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE);

    node.store.reads.length = 0;
    node.store.fixture.database.prepare('DELETE FROM artifact_payloads').run();
    const missing = await dispatchCreate(node, {
      operationId: `${OPERATION_ID}-r3-missing`, replicaId: replica3,
    });
    assert.equal(missing.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED);
    assert.equal(missing.options.deferRetry, undefined,
      'missing sealed payload stays permanent even while earlier cells are live');
    assert.match(missing.options.errorMessage,
      new RegExp(ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING, 'u'));

    await node.driver.stop({serviceId: replica1});
    await node.driver.stop({serviceId: replica2});
    await sealArtifact(node.store, node.artifact);
    node.store.reads.length = 0;
    const coldAgain = await dispatchCreate(node, {
      operationId: `${OPERATION_ID}-r4`, replicaId: replica4,
    });
    assert.equal(coldAgain.outcomeType, EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE);
    assert.ok(readsPerTable(node.store.reads)[CHUNKS_TABLE] >= 1,
      'after stopping all live cells, no separate cache retains bytes and chunks are fetched');
  } finally {
    await node.driver.shutdown().catch(() => {});
  }
});

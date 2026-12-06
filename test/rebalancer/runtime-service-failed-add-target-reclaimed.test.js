/**
 * Quest runtime-service-failed-add-target-reclaimed: after a runtime-service
 * ADD ends FAILED, the FAILED services row of its target is retired through
 * the planner's existing REMOVE route, and the next ADD to that node passes
 * the topology guard. An ACTIVE target, or one a live operation owns, is never
 * removed; a partition failed-create target keeps its claim protection. The
 * cure REMOVE of a FAILED runtime row carries that exact row as its lifecycle
 * precondition: the runtime REMOVE owner stops nothing once a late CREATE made
 * the replica live again, and the REMOVE ends refused (corrective 1).
 *
 * REAL: RebalanceCoordinator (createPlacementBoundTestCoordinator: bound to
 * placement admission on a real replica_operations-p1 ledger) with its
 * OperationWorkflowOwner.decideFailedCreateTargetCleanup, REMOVE safety,
 * operation creation and topology guard; UnifiedRebalancer
 * (createTestRebalancer) with refreshFailedCreateTargetCleanupDecisions,
 * getCurrentReplicas, its MovePlanner.calculateMoves and
 * executeMoveViaCoordinator. For the REMOVE owner: RuntimeServiceHandler,
 * ServiceLifecycleManager, RuntimeServiceAdapter, ServiceRuntimeLifecycle,
 * WasmComponentDriver, WasiComponentCellRuntime,
 * ServiceLifecycleCommandOwner with the artifact payload store, and the
 * production state projection wiring (RuntimeReplicaStateProjectionOwner,
 * projectRuntimeReplicaServicesRow, ServicesOwner).
 * SUBSTITUTED: the system-table cache (createMockCache) that every owner
 * reads, and the coordinator's own SQL store over it and the ledger file
 * (createTestCoordinator, placement-bound-coordinator-fixture.js);
 * the control-plane gateway under the ServicesOwner, which applies each
 * services mutation to that cache; the planner's target state (three nodes,
 * three replicas); the message router, which hands a REMOVE_REPLICA to the
 * node's handler and acknowledges every other delivery; the catalog owner and
 * the service-definition read of the node.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE, WORKFLOW_STEP} from '../../src/constants/index.js';
import {RUNTIME_REPLICA_STATUS} from '../../src/constants/runtime.js';
import {SERVICE_TYPE} from '../../src/constants/service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {ServicesOwner} from '../../src/control-plane/owners/services-owner.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {REPLICA_HANDLER_ERROR_MSG} from '../../src/node/replica-handler-constants.js';
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
  RuntimeReplicaStateProjectionOwner,
} from '../../src/query/runtime-replica-state-projection-owner.js';
import {
  ReplicaOperationField as FIELD,
  ReplicaOperationMessageType as MESSAGE,
  ReplicaOperationResponseStatus as ANSWER,
} from '../../src/rebalancer/replica-operation-constants.js';
import {buildCanonicalReplicaOperationRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {
  MOVE_REASON,
  REBALANCER_MOVE_TYPE as MOVE,
} from '../../src/rebalancer/rebalancer-constants.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from '../../src/service/adapters/runtime-service-adapter.js';
import {
  SERVICE_LIFECYCLE_DEFAULT_SIGNATURE_POLICY,
  ServiceLifecycleCommandOwner,
} from '../../src/service/service-lifecycle-command-owner.js';
import {ServiceLifecycleManager} from '../../src/service/service-lifecycle-manager.js';
import {EXTERNAL_SERVICE_MEDIA_TYPE} from '../../src/service/external-service-manifest.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  MemoryInvocationJournal,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {createPayloadStoreFixture} from '../test-helpers/artifact-payload-store-fixture.js';
import {createPlacementBoundTestCoordinator} from './placement-bound-coordinator-fixture.js';
import {createMockCache, createTestRebalancer} from './test-helpers.js';

const RUNTIME = UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE;
const SERVICES = SYSTEM_TABLE_NAME.SERVICES;
const COORDINATOR_NODE = 'node-1';
const NODES = Object.freeze(['node-1', 'node-2', 'node-3']);
const TARGET_NODE = 'node-3';
const FAILED_ADD_ID = 'add-runtime-target-failed';
const REMOVE_CAPTURE_TURNS = 400;
const WAIT_STEP_MS = 5;
const PARTITION_ID = 'orders-p1';
const PRECONDITION = FIELD.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;
// Four of the owner's dispatch-retry delays (250 ms): any armed retry of the
// refused REMOVE would deliver inside this window.
const RETRY_WINDOW_MS = 1000;
const SETTLED_REMOVE_STEPS = new Set([WORKFLOW_STEP.REMOVED, WORKFLOW_STEP.FAILED]);

function initializeEnvironment() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: COORDINATOR_NODE},
    logging: {level: 'error'}});
  LoggingService.getInstance().initialize({level: 'error'});
}

async function waitFor(predicate, message) {
  for (let turn = 0; turn < REMOVE_CAPTURE_TURNS && !predicate(); turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  assert.ok(predicate(), message);
}

function nodeRows() {
  return NODES.map((nodeId) => ({node_id: nodeId, status: 'active',
    address: `ws://${nodeId}:7000`}));
}

function runtimeRow(serviceId, index, nodeId, status) {
  const replicaId = `${serviceId}-r${index}`;
  return {service_id: replicaId, replica_id: replicaId, service_type: RUNTIME,
    node_id: nodeId, status, address: `cell://${nodeId}/${replicaId}`,
    created_at: 1, updated_at: 1};
}

// The ADD as its owner records it in replica_operations: terminal FAILED by
// default, or still CREATING.
function addOperation({entityType = RUNTIME, entityId, replicaId,
  operationId = FAILED_ADD_ID, status = ReplicaStatus.FAILED} = {}) {
  const terminal = status === ReplicaStatus.FAILED;
  const step = terminal ? WORKFLOW_STEP.FAILED : WORKFLOW_STEP.CREATING;
  return buildCanonicalReplicaOperationRow({
    completedAt: terminal ? 20 : null,
    createdAt: 10,
    entityId,
    entityType,
    errorMessage: terminal ? 'runtime create failed' : null,
    operationId,
    partitionId: entityId,
    replicaId,
    sourceNodeId: COORDINATOR_NODE,
    status,
    stepsHistory: [{step: WORKFLOW_STEP.CREATING, timestamp: 10},
      ...(terminal ? [{step, timestamp: 20}] : [])],
    targetNodeId: TARGET_NODE,
    type: OperationType.ADD,
    updatedAt: 20,
    workflowStep: step,
  }, null);
}

// The control-plane gateway under the ServicesOwner: each services mutation
// applied to the services table of `cache` (identity-qualified).
function servicesTableGateway(cache) {
  const matches = (row, where) =>
    Object.entries(where).every(([field, value]) => row?.[field] === value);
  const applied = (affectedRows) => ({partitionResult: {affectedRows}, success: true});
  return {
    async deleteSystemTableRow(_tableName, where) {
      if (!matches(cache.get(SERVICES, where.service_id), where)) return applied(0);
      cache.delete(SERVICES, where.service_id);
      return applied(1);
    },
    async insertSystemTableRow(_tableName, row) {
      if (cache.get(SERVICES, row.service_id)) {
        return {error: 'UNIQUE constraint failed: services.service_id', success: false};
      }
      cache.upsert(SERVICES, row);
      return applied(1);
    },
    async updateSystemTableRow(_tableName, where, data) {
      if (!matches(cache.get(SERVICES, where.service_id), where)) return applied(0);
      cache.merge(SERVICES, where.service_id, data);
      return applied(1);
    },
  };
}

// The runtime node hosting the target: the production lifecycle and its
// services projection, writing into the shared cache.
function runtimeNode(cache, rows, executorOutcomeEmitter) {
  const {bytes: _bytes, payloadDigest: _payloadDigest, ...bindable} = rows.artifact;
  // No payload is sealed: the activation load is a permanent refusal.
  const store = createPayloadStoreFixture();
  const commandOwner = new ServiceLifecycleCommandOwner({
    artifactPayloadStore: store.store,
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
  const registry = new RuntimeDriverRegistry();
  registry.register(new WasmComponentDriver({
    artifactLoader: (target) => commandOwner.loadComponentArtifact(target),
    componentRuntime: cellRuntime,
  }));
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  const journal = new MemoryInvocationJournal();
  lifecycle.setQueryExecutorFactory(() => journal.createExecutor());
  const projection = new RuntimeReplicaStateProjectionOwner({
    hostNodeId: TARGET_NODE,
    servicesOwner: new ServicesOwner({
      controlPlaneSystemTableGateway: servicesTableGateway(cache),
      systemTableCache: cache,
    }),
  });
  const counts = {accepted: 0, settled: 0};
  projection.on(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.ACCEPTED, () => {
    counts.accepted += 1;
  });
  for (const eventName of [RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
    RUNTIME_REPLICA_STATE_PROJECTION_EVENT.FAILED]) {
    projection.on(eventName, () => {
      counts.settled += 1;
    });
  }
  const projected = [];
  lifecycle.setStateProjectionWriter((serviceId, stateRow, context) => {
    projected.push([serviceId, stateRow?.status ?? null]);
    return projection.submit(serviceId, stateRow, context);
  });
  const manager = new ServiceLifecycleManager();
  manager.registerAdapter(new RuntimeServiceAdapter({serviceRuntimeLifecycle: lifecycle}));
  const serviceId = rows.definition.service_id;
  const definitionRow = {...rows.definition, service_type: RUNTIME, status: 'active'};
  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: {
      async readAuthoritativeRows(_tableName, _sql, [id]) {
        return {rows: id === serviceId ? [definitionRow] : [], success: true};
      },
    },
    executorOutcomeEmitter,
    nodeId: TARGET_NODE,
    serviceLifecycleManager: manager,
    systemTableCache: {
      get(_tableName, id) {
        return id === serviceId ? definitionRow : null;
      },
    },
  });
  handler.initialize();
  return {
    cellRuntime,
    handler,
    projected,
    async sealPayload() {
      await store.store.putPayload({artifactDigest: rows.artifact.artifactDigest,
        bytes: rows.artifact.bytes, mediaType: EXTERNAL_SERVICE_MEDIA_TYPE.WASM_COMPONENT,
        payloadDigest: rows.artifact.payloadDigest});
    },
    async settled() {
      await waitFor(() => counts.settled === counts.accepted, 'every projection settled');
    },
  };
}

// One CREATE of the ADD, its scheduled generic create awaited.
async function dispatchCreate(node, serviceId, replicaId) {
  const scheduled = [];
  const create = node.handler.createReplicaAsync.bind(node.handler);
  node.handler.createReplicaAsync = (params, entry) => {
    const running = create(params, entry);
    scheduled.push(running);
    return running;
  };
  let reply;
  try {
    reply = await node.handler.handleCreateReplica({entityId: serviceId,
      operationId: FAILED_ADD_ID, replicaId});
    await new Promise((resolve) => setImmediate(resolve));
    await Promise.all(scheduled);
  } finally {
    node.handler.createReplicaAsync = create;
  }
  await node.settled();
  return {reply, scheduled: scheduled.length};
}

// The router of the coordinator: a REMOVE_REPLICA is the node handler's;
// every other delivery is acknowledged.
function routerTo(nodeRef, deliveries) {
  return {
    getConnectionState: () => 'connected',
    async deliver(target, payload) {
      const type = payload?.[FIELD.TYPE] ?? null;
      deliveries.push({target, type, replicaId: payload?.[FIELD.REPLICA_ID] ?? null,
        reason: payload?.[FIELD.REASON] ?? null, precondition: payload?.[PRECONDITION] ?? null});
      Object.defineProperty(deliveries.at(-1), 'payload', {value: payload});
      if (type === MESSAGE.REMOVE_REPLICA && nodeRef.node) {
        return buildDeliveryEnvelope({acknowledged: true},
          await nodeRef.node.handler.handleRemoveReplica(payload));
      }
      return buildDeliveryEnvelope({acknowledged: true}, {status: 'completed'});
    },
    pingNode: async () => true,
    isOutboundQueueAvailable: () => true,
  };
}

function plannerOf({cache, coordinator, entityId, entityType = RUNTIME}) {
  return createTestRebalancer({entityId, entityType, nodeId: COORDINATOR_NODE,
    systemTableCache: cache, rebalanceCoordinator: coordinator});
}

// One planning turn as the rebalance loop runs it: the cleanup decisions are
// refreshed, then the planner calculates moves over the current replicas.
async function planTurn(rebalancer, targetNodes = NODES) {
  await rebalancer.refreshFailedCreateTargetCleanupDecisions();
  const moves = rebalancer.movePlanner.calculateMoves(
    rebalancer.getCurrentReplicas(),
    {targetReplicaCount: targetNodes.length, targetNodes: [...targetNodes], degraded: false},
  );
  return moves.map((move) => ({type: move.type, replicaId: move.replicaId ?? null,
    nodeId: move.nodeId ?? null, reason: move.reason ?? null, move}));
}

const shapes = (moves) => moves.map(({type, replicaId, nodeId}) =>
  `${type}:${replicaId ?? ''}@${nodeId ?? ''}`);

function admissionReasons(result) {
  return result?.admission?.blockingReasons ?? null;
}

async function runtimeWorld({targetStatus = ReplicaStatus.FAILED, operations,
  withTarget = true} = {}) {
  initializeEnvironment();
  const rows = createDeploymentRows();
  const serviceId = rows.definition.service_id;
  const failedReplicaId = `${serviceId}-r3`;
  const services = [runtimeRow(serviceId, 1, 'node-1', ReplicaStatus.ACTIVE),
    runtimeRow(serviceId, 2, 'node-2', ReplicaStatus.ACTIVE)];
  if (withTarget) services.push(runtimeRow(serviceId, 3, TARGET_NODE, targetStatus));
  const cache = createMockCache({nodes: nodeRows(), services,
    replicaOperations: operations ??
      [addOperation({entityId: serviceId, replicaId: failedReplicaId})]});
  const nodeRef = {node: null};
  const deliveries = [];
  const coordinator = await createPlacementBoundTestCoordinator({nodeId: COORDINATOR_NODE,
    systemTableCache: cache, messageRouter: routerTo(nodeRef, deliveries)});
  const rebalancer = plannerOf({cache, coordinator, entityId: serviceId});
  return {cache, coordinator, deliveries, failedReplicaId, nodeRef, rebalancer, rows,
    serviceId,
    async close() {
      rebalancer.shutdown();
      await coordinator.shutdown();
    }};
}

// Turn 1 of the cure: the node's own CREATE fails and projects the FAILED
// row, the planner plans its REMOVE, and the coordinator admits it (armed,
// not yet run by the owner's turn).
async function admitFailedRowCure(world) {
  const node = runtimeNode(world.cache, world.rows, world.coordinator.executorOutcomeEmitter);
  world.nodeRef.node = node;
  await dispatchCreate(node, world.serviceId, world.failedReplicaId);
  const remove = (await planTurn(world.rebalancer)).find((move) => move.type === MOVE.REMOVE);
  assert.equal(remove?.replicaId, world.failedReplicaId, 'turn 1 plans the cure REMOVE');
  const removal = await world.rebalancer.executeMoveViaCoordinator(remove.move);
  assert.equal(removal.success, true, 'the coordinator admits the REMOVE');
  return {node, remove, operationId: removal.operationId};
}

// The owner's turn on an armed REMOVE, awaited until the operation settles.
async function runOwnerTurn(coordinator, operationId) {
  await coordinator.executeOperation(await coordinator.getOperation(operationId));
  for (let turn = 0; turn < REMOVE_CAPTURE_TURNS; turn += 1) {
    const operation = await coordinator.getOperation(operationId);
    if (SETTLED_REMOVE_STEPS.has(operation?.workflowStep)) return operation;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  return coordinator.getOperation(operationId);
}

const removeDeliveries = (world) =>
  world.deliveries.filter((entry) => entry.type === MESSAGE.REMOVE_REPLICA);

const failedRowSummary = (failedRow) => ({status: failedRow?.status,
  node_id: failedRow?.node_id, service_type: failedRow?.service_type,
  previous_state: failedRow?.previous_state ?? null});

const removalSummary = (removal) => ({success: removal.success,
  skipped: removal.skipped ?? false, reason: removal.reason ?? null,
  operationId: removal.operationId ?? null});

const dispatchSummary = (dispatched) => ({success: dispatched?.success ?? null,
  status: dispatched?.status ?? null, deferred: dispatched?.deferred ?? null});

const removeOperationSummary = (removeOperation) => ({status: removeOperation?.status,
  workflowStep: removeOperation?.workflowStep});

const readmitSummary = (admitted) => ({success: admitted.success,
  reasons: admissionReasons(admitted), replicaId: admitted.replicaId ?? null});

const rowRetired = (cache, replicaId) => cache.get(SERVICES, replicaId) === null ||
  cache.get(SERVICES, replicaId) === undefined;

const lateCreateSummary = (node, late) => ({reply: late.reply?.status ?? null,
  projected: node.projected.map(([, status]) => status)});

const lateRemoveSummary = (cache, node, operation, failedReplicaId, projectedBefore) => ({
  workflowStep: operation?.workflowStep,
  status: operation?.status, error: operation?.errorMessage ?? null,
  row: cache.get(SERVICES, failedReplicaId)?.status ?? null,
  projected: node.projected.slice(projectedBefore).map(([, status]) => status)});

test('w1 w2: the FAILED target of a terminal runtime ADD is removed through the ' +
  'REMOVE owner, and the next ADD to its node passes the topology guard', async (t) => {
  const world = await runtimeWorld({withTarget: false});
  try {
    const {cache, coordinator, failedReplicaId, rebalancer, serviceId} = world;
    // The node's own CREATE fails permanently and projects the FAILED row.
    const node = runtimeNode(cache, world.rows, coordinator.executorOutcomeEmitter);
    world.nodeRef.node = node;
    await dispatchCreate(node, serviceId, failedReplicaId);
    const failedRow = cache.get(SERVICES, failedReplicaId);
    t.diagnostic(`failed row ${JSON.stringify(failedRowSummary(failedRow))}`);
    assert.equal(failedRow?.status, ReplicaStatus.FAILED, 'the projected FAILED row');
    assert.equal(failedRow.node_id, TARGET_NODE);

    // Before any REMOVE the re-ADD to the node is refused as occupied.
    const blocked = await rebalancer.executeMoveViaCoordinator({type: MOVE.ADD,
      nodeId: TARGET_NODE, reason: MOVE_REASON.INCREASE_REPLICA_COUNT});
    t.diagnostic(`re-ADD before the REMOVE: ${JSON.stringify(admissionReasons(blocked))}`);
    assert.deepEqual(admissionReasons(blocked), ['target_node_already_occupied'],
      'the FAILED row occupies the target node');

    // w1: the first planning turn plans the REMOVE of the FAILED row.
    const moves = await planTurn(rebalancer);
    t.diagnostic(`turn 1 terminal targets ${JSON.stringify(
      [...rebalancer.getTerminalFailedCreateTargetReplicaIds()])}`);
    t.diagnostic(`turn 1 moves ${JSON.stringify(shapes(moves))}`);
    const remove = moves.find((move) => move.type === MOVE.REMOVE);
    assert.ok(remove, 'turn 1 plans a REMOVE');
    assert.equal(remove.replicaId, failedReplicaId);
    assert.equal(remove.nodeId, TARGET_NODE);
    assert.equal(remove.reason, MOVE_REASON.REPLICA_FAILED);

    // The planned REMOVE through the coordinator to the node's REMOVE owner.
    const removal = await rebalancer.executeMoveViaCoordinator(remove.move);
    t.diagnostic(`REMOVE result ${JSON.stringify(removalSummary(removal))}`);
    assert.equal(removal.success, true, 'the coordinator admits the REMOVE');
    // The workflow owner's turn on the armed REMOVE (as the owner's dispatch
    // runs it): REMOVE safety, then the REMOVE_REPLICA to the target node.
    const dispatched = await coordinator.executeOperation(
      await coordinator.getOperation(removal.operationId));
    t.diagnostic(`REMOVE dispatch ${JSON.stringify(dispatchSummary(dispatched))}`);
    await waitFor(() => rowRetired(cache, failedReplicaId),
      'the REMOVE owner retires the services row');
    await node.settled();
    const removeDeliveries = world.deliveries.filter((entry) =>
      entry.type === MESSAGE.REMOVE_REPLICA);
    t.diagnostic(`REMOVE deliveries ${JSON.stringify(removeDeliveries)}`);
    assert.ok(removeDeliveries.every((entry) => entry.replicaId === failedReplicaId),
      'only the failed replica is named');
    const removeOperation = await coordinator.getOperation(removal.operationId);
    t.diagnostic(`REMOVE operation ${JSON.stringify(removeOperationSummary(removeOperation))}`);
    assert.equal(removeOperation?.workflowStep, WORKFLOW_STEP.REMOVED,
      'the node outcome settles the REMOVE');

    // w2: the next turn plans the ADD to the node, and the guard admits it.
    const next = await planTurn(rebalancer);
    t.diagnostic(`turn 2 moves ${JSON.stringify(shapes(next))}`);
    const add = next.find((move) => move.type === MOVE.ADD && move.nodeId === TARGET_NODE);
    assert.ok(add, 'turn 2 plans the ADD of the missing cell to the node');
    const admitted = await rebalancer.executeMoveViaCoordinator(add.move);
    t.diagnostic(`re-ADD after the REMOVE: ${JSON.stringify(readmitSummary(admitted))}`);
    assert.equal(admitted.success, true, 'the topology guard admits the next ADD');
    const created = await coordinator.getOperation(admitted.operationId);
    assert.notEqual(created.replicaId, failedReplicaId,
      'the successor is a new replica identity, never the removed one');
  } finally {
    await world.close();
  }
});

test('w3: a deferral leaves no row to retire (the next ADD is admitted at once), ' +
  'and the only non-terminal runtime row is a create still in progress', async (t) => {
  // The deferral's outcome after runtime-service-activation-store-unavailable-
  // deferral: the terminal FAILED ADD with no services row for its target.
  const absent = await runtimeWorld({withTarget: false});
  try {
    const moves = await planTurn(absent.rebalancer);
    t.diagnostic(`absent row, turn 1 moves ${JSON.stringify(shapes(moves))}`);
    assert.deepEqual(shapes(moves), [`${MOVE.ADD}:@${TARGET_NODE}`],
      'no row to retire; the missing cell is planned on the node');
    const admitted = await absent.rebalancer.executeMoveViaCoordinator(moves[0].move);
    t.diagnostic(`absent row, ADD ${JSON.stringify({success: admitted.success,
      reasons: admissionReasons(admitted)})}`);
    assert.equal(admitted.success, true, 'nothing occupies the node: the guard admits');
  } finally {
    await absent.close();
  }
  assert.ok(!Object.values(RUNTIME_REPLICA_STATUS).includes(ReplicaStatus.CREATING),
    'no runtime lifecycle writes a creating row');

  // The one writer of a created row: a CREATE whose prepare succeeded; the
  // same CREATE's start then projects its terminal-or-live state.
  const world = await runtimeWorld({withTarget: false, operations: []});
  const node = runtimeNode(world.cache, world.rows, {emitOutcome() {}});
  try {
    await node.sealPayload();
    await dispatchCreate(node, world.serviceId, world.failedReplicaId);
    t.diagnostic(`one successful CREATE projects ${JSON.stringify(
      node.projected.map(([, status]) => status))}`);
    assert.deepEqual(node.projected.map(([, status]) => status),
      [RUNTIME_REPLICA_STATUS.CREATED, RUNTIME_REPLICA_STATUS.ACTIVE],
      'created is the in-progress state between prepare and start of one CREATE');
  } finally {
    await node.cellRuntime.stop(world.failedReplicaId).catch(() => {});
    await world.close();
  }

  // A created row (a create still in progress) is never removed by the
  // cleanup, with or without the terminal ADD.
  for (const operations of [undefined, []]) {
    const created = await runtimeWorld({targetStatus: RUNTIME_REPLICA_STATUS.CREATED,
      operations});
    try {
      const moves = await planTurn(created.rebalancer);
      t.diagnostic(`created row, terminal ADD ${operations === undefined}: ` +
        `${JSON.stringify(shapes(moves))}`);
      assert.ok(!moves.some((move) => move.type === MOVE.REMOVE),
        'a created row is not removed');
    } finally {
      await created.close();
    }
  }
});

test('w4: an ACTIVE target, and a FAILED target a live operation owns, are not ' +
  'planned for removal', async (t) => {
  const active = await runtimeWorld({targetStatus: ReplicaStatus.ACTIVE});
  try {
    const moves = await planTurn(active.rebalancer);
    t.diagnostic(`ACTIVE target, terminal ADD: ${JSON.stringify(shapes(moves))}`);
    assert.ok(!moves.some((move) => move.type === MOVE.REMOVE),
      'an ACTIVE exact target is not removed');
  } finally {
    await active.close();
  }

  const serviceId = createDeploymentRows().definition.service_id;
  const owned = await runtimeWorld({operations: [addOperation({entityId: serviceId,
    replicaId: `${serviceId}-r3`, status: ReplicaStatus.CREATING})]});
  try {
    const moves = await planTurn(owned.rebalancer);
    t.diagnostic(`FAILED target owned by a live ADD: ${JSON.stringify(shapes(moves))}`);
    assert.ok(!moves.some((move) => move.type === MOVE.REMOVE),
      'a target a non-terminal operation owns is not removed');
  } finally {
    await owned.close();
  }
});

test('w5: a partition FAILED ADD target without a claim stays protected', async (t) => {
  initializeEnvironment();
  const targetId = `${PARTITION_ID}-r3`;
  const partitionRow = (index, nodeId, status) => ({
    service_id: `${PARTITION_ID}-r${index}`, replica_id: `${PARTITION_ID}-r${index}`,
    partition_id: PARTITION_ID, group_id: null, node_id: nodeId,
    service_type: SERVICE_TYPE.PARTITION, status, raft_role: 'follower',
    address: `ws://${nodeId}:7000`, created_at: 1, updated_at: 1});
  const cache = createMockCache({nodes: nodeRows(), services: [
    partitionRow(1, 'node-1', ReplicaStatus.ACTIVE),
    partitionRow(2, 'node-2', ReplicaStatus.ACTIVE),
    partitionRow(3, TARGET_NODE, ReplicaStatus.FAILED),
  ], replicaOperations: [addOperation({entityType: SERVICE_TYPE.PARTITION,
    entityId: PARTITION_ID, replicaId: targetId})]});
  const coordinator = await createPlacementBoundTestCoordinator({nodeId: COORDINATOR_NODE,
    systemTableCache: cache});
  const rebalancer = plannerOf({cache, coordinator, entityId: PARTITION_ID,
    entityType: SERVICE_TYPE.PARTITION});
  try {
    const moves = await planTurn(rebalancer);
    t.diagnostic('partition target, terminal ADD without claim: ' +
      `${JSON.stringify({terminal: [...rebalancer.getTerminalFailedCreateTargetReplicaIds()],
        claims: rebalancer.getTerminalFailedCreateTargetClaims(targetId).length,
        moves: shapes(moves)})}`);
    assert.deepEqual([...rebalancer.getTerminalFailedCreateTargetReplicaIds()], [targetId],
      'the partition target stays a terminal failed-create target');
    assert.ok(!moves.some((move) => move.type === MOVE.REMOVE && move.replicaId === targetId),
      'an unclaimed partition target is not removed');
  } finally {
    rebalancer.shutdown();
    await coordinator.shutdown();
  }
});

test('w6: a late duplicate CREATE lands after the cure REMOVE is planned and before ' +
  'it executes: the live replica is not stopped, the REMOVE ends refused without ' +
  'retry, and the next turn decides anew', async (t) => {
  const world = await runtimeWorld({withTarget: false});
  let node;
  try {
    const {cache, coordinator, failedReplicaId, serviceId} = world;
    const cure = await admitFailedRowCure(world);
    node = cure.node;
    t.diagnostic(`cure precondition ${JSON.stringify(cure.remove.move[PRECONDITION] ?? null)}`);
    // The late duplicate CREATE of the failed ADD, its payload now loadable.
    await node.sealPayload();
    const late = await dispatchCreate(node, serviceId, failedReplicaId);
    t.diagnostic(`late CREATE ${JSON.stringify(lateCreateSummary(node, late))}`);
    assert.equal(cache.get(SERVICES, failedReplicaId)?.status, ReplicaStatus.ACTIVE,
      'the late CREATE made the target live again');
    const projectedBefore = node.projected.length;

    const operation = await runOwnerTurn(coordinator, cure.operationId);
    await node.settled();
    t.diagnostic(`REMOVE ${JSON.stringify(lateRemoveSummary(cache, node, operation,
      failedReplicaId, projectedBefore))}`);
    assert.equal(cache.get(SERVICES, failedReplicaId)?.status, ReplicaStatus.ACTIVE,
      'the live replica is not stopped');
    assert.deepEqual(node.projected.slice(projectedBefore), [], 'nothing is stopped');
    assert.equal(operation?.workflowStep, WORKFLOW_STEP.FAILED, 'the REMOVE ends terminal');
    assert.ok(String(operation.errorMessage).includes(
      REPLICA_HANDLER_ERROR_MSG.REMOVE_CLEANUP_PRECONDITION_REFUSED), 'refused typed');

    // No retry; the next turn reads the live row and decides anew.
    await new Promise((resolve) => setTimeout(resolve, RETRY_WINDOW_MS));
    const next = await planTurn(world.rebalancer);
    t.diagnostic(`turn 2 moves ${JSON.stringify(shapes(next))}, REMOVE deliveries ` +
      `${JSON.stringify(removeDeliveries(world))}`);
    assert.deepEqual(shapes(next), [], 'three live replicas: nothing to cure');
    assert.equal(removeDeliveries(world).length, 1, 'no REMOVE attempt after the refusal');
  } finally {
    await node?.cellRuntime.stop(world.failedReplicaId).catch(() => {});
    await world.close();
  }
});

test('w7: an ordinary REMOVE of an ACTIVE replica carries no precondition and stops ' +
  'it as before', async (t) => {
  const world = await runtimeWorld({withTarget: false, operations: []});
  const {cache, coordinator, serviceId} = world;
  const replicaId = world.failedReplicaId;
  const node = runtimeNode(cache, world.rows, coordinator.executorOutcomeEmitter);
  world.nodeRef.node = node;
  try {
    await node.sealPayload();
    await dispatchCreate(node, serviceId, replicaId);
    assert.equal(cache.get(SERVICES, replicaId)?.status, ReplicaStatus.ACTIVE);
    // The node leaves the target: the planner drains its ACTIVE replica.
    const moves = await planTurn(world.rebalancer,
      NODES.filter((nodeId) => nodeId !== TARGET_NODE));
    t.diagnostic(`node out of target: ${JSON.stringify(moves.map(({type, replicaId: id,
      nodeId, reason}) => ({type, id, nodeId, reason})))}`);
    const remove = moves.find((move) => move.type === MOVE.REMOVE &&
      move.replicaId === replicaId);
    assert.ok(remove, 'the ACTIVE replica is planned for removal');
    assert.equal(remove.move[PRECONDITION], undefined, 'no precondition is carried');
    const removal = await world.rebalancer.executeMoveViaCoordinator(remove.move);
    assert.equal(removal.success, true, 'the coordinator admits the REMOVE');
    const operation = await runOwnerTurn(coordinator, removal.operationId);
    await waitFor(() => !cache.get(SERVICES, replicaId), 'the ACTIVE replica is retired');
    await node.settled();
    t.diagnostic(`ordinary REMOVE ${JSON.stringify({workflowStep: operation?.workflowStep,
      deliveries: removeDeliveries(world)})}`);
    assert.equal(operation?.workflowStep, WORKFLOW_STEP.REMOVED, 'the REMOVE settles');
    assert.deepEqual(removeDeliveries(world).map((entry) => entry.precondition), [null]);
  } finally {
    await node.cellRuntime.stop(replicaId).catch(() => {});
    await world.close();
  }
});

test('w8: a duplicate delivery of the cure REMOVE after the row is gone settles as ' +
  'on main', async (t) => {
  const world = await runtimeWorld({withTarget: false});
  try {
    const cure = await admitFailedRowCure(world);
    const operation = await runOwnerTurn(world.coordinator, cure.operationId);
    await waitFor(() => !world.cache.get(SERVICES, world.failedReplicaId),
      'the cure retires the FAILED row');
    await cure.node.settled();
    assert.equal(operation?.workflowStep, WORKFLOW_STEP.REMOVED, 'the cure REMOVE settles');
    const [delivered] = removeDeliveries(world);
    const {[PRECONDITION]: precondition, ...withoutPrecondition} = delivered.payload;
    const duplicate = await cure.node.handler.handleRemoveReplica(delivered.payload);
    const mainShape = await cure.node.handler.handleRemoveReplica(withoutPrecondition);
    t.diagnostic(`duplicate after the row is gone ${JSON.stringify({precondition,
      duplicate: duplicate?.status, withoutPrecondition: mainShape?.status})}`);
    assert.equal(duplicate?.status, mainShape?.status, 'the answer of a REMOVE without it');
    assert.ok([ANSWER.COMPLETED, ANSWER.NOT_FOUND].includes(duplicate?.status),
      'the duplicate settles');
    assert.equal((await world.coordinator.getOperation(cure.operationId))?.workflowStep,
      WORKFLOW_STEP.REMOVED, 'the settled REMOVE stays settled');
  } finally {
    await world.close();
  }
});

test('w9: a precondition naming another replica stops nothing; the exact one ' +
  'retires the FAILED row', async (t) => {
  const world = await runtimeWorld({withTarget: false});
  const node = runtimeNode(world.cache, world.rows, {emitOutcome() {}});
  try {
    const {cache, failedReplicaId, serviceId} = world;
    await dispatchCreate(node, serviceId, failedReplicaId);
    const projectedBefore = node.projected.length;
    const request = (operationId, rowId) => ({[FIELD.TYPE]: MESSAGE.REMOVE_REPLICA,
      [FIELD.OPERATION_ID]: operationId, [FIELD.ENTITY_TYPE]: RUNTIME,
      [FIELD.ENTITY_ID]: serviceId, [FIELD.REPLICA_ID]: failedReplicaId,
      [PRECONDITION]: {service_id: rowId, status: ReplicaStatus.FAILED}});
    const foreign = await node.handler.handleRemoveReplica(
      request('remove-foreign-row', `${serviceId}-r2`));
    await node.settled();
    t.diagnostic(`foreign precondition ${JSON.stringify({answer: foreign?.status,
      error: foreign?.error ?? null, row: cache.get(SERVICES, failedReplicaId)?.status ?? null,
      projected: node.projected.slice(projectedBefore).map(([, status]) => status)})}`);
    assert.equal(foreign?.status, ANSWER.ERROR, 'refused');
    assert.equal(foreign.error, REPLICA_HANDLER_ERROR_MSG.REMOVE_CLEANUP_PRECONDITION_REFUSED);
    assert.equal(cache.get(SERVICES, failedReplicaId)?.status, ReplicaStatus.FAILED,
      'the FAILED row is not stopped');
    assert.deepEqual(node.projected.slice(projectedBefore), [], 'nothing is stopped');
    const exact = await node.handler.handleRemoveReplica(
      request('remove-exact-row', failedReplicaId));
    await waitFor(() => !cache.get(SERVICES, failedReplicaId), 'the exact row is retired');
    await node.settled();
    t.diagnostic(`exact precondition ${JSON.stringify({answer: exact?.status})}`);
    assert.equal(exact?.status, ANSWER.INITIATED, 'the exact FAILED row is admitted');
  } finally {
    await world.close();
  }
});

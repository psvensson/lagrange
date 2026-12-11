/**
 * Fix 4A witness: RuntimeServiceHandler.localReplicas vs SERVICES split-brain
 * elimination on non-preserved invoke() failure, authoritative cure-REMOVE
 * precondition revalidation, typed retryable deferral on authority
 * unavailability (zero fallback), w6 safety, and listener cleanup on shutdown.
 *
 * REAL: RuntimeServiceHandler, ServiceLifecycleManager, RuntimeServiceAdapter,
 * ServiceRuntimeLifecycle, WasmComponentDriver, WasiComponentCellRuntime,
 * RuntimeReplicaStateProjectionOwner, ServicesOwner, MovePlanner
 * (withRuntimeFailedRowPrecondition), ExecutorOutcomeEmitter.
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  attachSqlRuntimeToStartupOwner,
} from '../../src/bootstrap/shared/startup-sql-runtime-handoff.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE, WORKFLOW_STEP} from '../../src/constants/index.js';
import {
  RUNTIME_REPLICA_STATUS,
  STATE_PROJECTION_EVENT,
} from '../../src/constants/runtime.js';
import {ServicesOwner} from '../../src/control-plane/owners/services-owner.js';
import {REPLICA_HANDLER_ERROR_MSG} from '../../src/node/replica-handler-constants.js';
import {
  REPLICA_REMOVAL_AUTHORITY_DEFERRED,
} from '../../src/node/replica-removal-debt-errors.js';
import {RuntimeServiceHandler} from '../../src/node/runtime-service-handler.js';
import {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
  RuntimeReplicaStateProjectionOwner,
} from '../../src/query/runtime-replica-state-projection-owner.js';
import {EXECUTOR_OUTCOME_TYPE} from '../../src/rebalancer/executor-outcome-constants.js';
import {
  ExecutorOutcomeEmitter,
  OUTCOME_EVENT_NAME,
} from '../../src/rebalancer/executor-outcome-emitter.js';
import {MovePlanner} from '../../src/rebalancer/move-planner.js';
import {REBALANCER_MOVE_TYPE} from '../../src/rebalancer/rebalancer-constants.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from '../../src/service/adapters/runtime-service-adapter.js';
import {ServiceLifecycleManager} from '../../src/service/service-lifecycle-manager.js';
import {
  MemoryInvocationJournal,
  MutableSystemTableCache,
  createDeploymentRows,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';

const HOST_CALL_WORKER_PATH = fileURLToPath(
  new URL('../runtime/helpers/drain-witness-cell-worker.js', import.meta.url),
);
const NODE_A = 'reclaim-node-a';
const PRECONDITION_FIELD = ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;
const WAIT_TIMEOUT_MS = 4_000;
const POLL_MS = 10;

async function waitFor(predicate, label, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function createServicesStoreGateway(cache, definitionRow) {
  const state = {mode: 'ready'};
  const matches = (row, where) =>
    Object.entries(where).every(([field, value]) => row?.[field] === value);
  const applied = (affectedRows) => ({partitionResult: {affectedRows}, success: true});
  return {
    state,
    gateway: {
      async deleteSystemTableRow(_tableName, where) {
        const current = cache.get(SYSTEM_TABLE_NAME.SERVICES, where.service_id);
        if (!matches(current, where)) return applied(0);
        cache.delete(SYSTEM_TABLE_NAME.SERVICES, where.service_id);
        return applied(1);
      },
      async insertSystemTableRow(_tableName, row) {
        if (cache.get(SYSTEM_TABLE_NAME.SERVICES, row.service_id)) {
          return {error: 'UNIQUE constraint failed: services.service_id', success: false};
        }
        cache.set(SYSTEM_TABLE_NAME.SERVICES, row.service_id, {...row});
        return applied(1);
      },
      async readAuthoritativeRows(tableName, _sql, [id]) {
        if (tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS) {
          return {rows: id === definitionRow.service_id ? [definitionRow] : [], success: true};
        }
        if (tableName === SYSTEM_TABLE_NAME.SERVICES) {
          if (state.mode === 'unavailable') {
            return {error: 'services-p1 leader unavailable', success: false};
          }
          if (state.mode === 'throw') {
            throw new Error('services-p1 transport disconnected');
          }
          const row = cache.get(SYSTEM_TABLE_NAME.SERVICES, id);
          return {rows: row ? [{...row}] : [], success: true};
        }
        return {rows: [], success: true};
      },
      async updateSystemTableRow(_tableName, where, data) {
        const current = cache.get(SYSTEM_TABLE_NAME.SERVICES, where.service_id);
        if (!matches(current, where)) return applied(0);
        cache.set(SYSTEM_TABLE_NAME.SERVICES, where.service_id, {...current, ...data});
        return applied(1);
      },
    },
  };
}

function createHarness({directProjectionWriter = false} = {}) {
  const rows = createDeploymentRows();
  const entityId = rows.definition.service_id;
  const definitionRow = {
    ...rows.definition,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: 'active',
  };
  const cache = new MutableSystemTableCache(rows);
  cache.set(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, entityId, definitionRow);
  const {gateway, state: gatewayState} = createServicesStoreGateway(cache, definitionRow);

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
  const journal = new MemoryInvocationJournal();
  lifecycle.setQueryExecutorFactory(() => ({
    executeInternal: (sql, params) => journal.execute(sql, params),
    executeRequest: async () => ({rows: [], success: true}),
    getRuntimeAccessPolicy: async () => ({policy: {tables: []}, status: 'resolved'}),
  }));

  const servicesOwner = new ServicesOwner({
    controlPlaneSystemTableGateway: gateway,
    systemTableCache: cache,
  });
  const projectionOwner = new RuntimeReplicaStateProjectionOwner({
    hostNodeId: NODE_A,
    servicesOwner,
  });
  const projectionCounts = {accepted: 0, settled: 0};
  projectionOwner.on(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.ACCEPTED, () => {
    projectionCounts.accepted += 1;
  });
  for (const ev of [
    RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
    RUNTIME_REPLICA_STATE_PROJECTION_EVENT.FAILED,
  ]) {
    projectionOwner.on(ev, () => {
      projectionCounts.settled += 1;
    });
  }

  if (directProjectionWriter) {
    lifecycle.setStateProjectionWriter(async (serviceId, stateRow) => {
      if (stateRow.status === RUNTIME_REPLICA_STATUS.STOPPED) {
        cache.delete(SYSTEM_TABLE_NAME.SERVICES, serviceId);
        return;
      }
      const existing = cache.get(SYSTEM_TABLE_NAME.SERVICES, serviceId) || {
        created_at: Date.now(),
        service_id: serviceId,
      };
      cache.set(SYSTEM_TABLE_NAME.SERVICES, serviceId, {...existing, ...stateRow});
    });
  } else {
    lifecycle.setStateProjectionWriter((serviceId, stateRow, context) => (
      stateRow?.status === ReplicaStatus.REMOVING ?
        projectionOwner.submitAndWait(serviceId, stateRow, context) :
        projectionOwner.submit(serviceId, stateRow, context)
    ));
  }

  const manager = new ServiceLifecycleManager();
  manager.registerAdapter(new RuntimeServiceAdapter({serviceRuntimeLifecycle: lifecycle}));

  const outcomes = [];
  const emitter = new ExecutorOutcomeEmitter({
    logger: {debug() {}, error() {}, info() {}, warn() {}},
  });
  emitter.on(OUTCOME_EVENT_NAME, (outcome) => outcomes.push(outcome));

  const handler = new RuntimeServiceHandler({
    cdcIntegrationService: directProjectionWriter ? {} : {
      sqlQueryEngine: {runtimeReplicaStateProjectionOwner: projectionOwner},
    },
    controlPlaneSystemTableGateway: gateway,
    executorOutcomeEmitter: emitter,
    nodeId: NODE_A,
    serviceLifecycleManager: manager,
    serviceRuntimeLifecycle: lifecycle,
    systemTableCache: cache,
  });
  handler.initialize();

  return {
    cache,
    entityId,
    gatewayState,
    handler,
    lifecycle,
    outcomes,
    projectionOwner,
    async waitProjectionsSettled() {
      if (directProjectionWriter) return;
      await waitFor(
        () => projectionCounts.settled === projectionCounts.accepted,
        'all runtime replica state projections settled',
      );
    },
    async close() {
      handler.shutdown();
      projectionOwner.shutdown();
      await lifecycle.shutdown().catch(() => {});
    },
  };
}

function planCureRemoveMove(cache, entityId) {
  const currentReplicas = (cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || [])
    .filter((row) =>
      row.service_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
      row.service_id.startsWith(`${entityId}-r`));
  const planner = new MovePlanner({
    entityId,
    entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    moveStateProvider: {
      getAvailableNodes: () => [
        {node_id: NODE_A}, {node_id: 'reclaim-node-b'}, {node_id: 'reclaim-node-c'},
      ],
      getCurrentReplicas: () => currentReplicas,
      getFailedCreateTargetCleanupPrecondition: () => null,
      getGlobalTopologyBlockingInFlightOperations: () => [],
      getHealthyReplicas: (replicas) =>
        replicas.filter((replica) => replica.status === ReplicaStatus.ACTIVE),
      getInFlightOperations: () => [],
      getTerminalFailedCreateTargetClaims: () => [],
      getTerminalFailedCreateTargetReplicaIds: () => new Set(),
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      hasPendingAddForNode: () => false,
      hasPendingMove: () => false,
    },
  });
  const moves = planner.calculateMoves(currentReplicas, {
    degraded: false,
    targetNodes: [NODE_A, 'reclaim-node-b', 'reclaim-node-c'],
    targetReplicaCount: 3,
  });
  return moves.find((move) => move.type === REBALANCER_MOVE_TYPE.REMOVE) || null;
}

describe('Fix 4A: RuntimeServiceHandler failed-invoke reclaim & authoritative revalidation', () => {
  for (const mode of [
    {directProjectionWriter: false, label: 'production retained RuntimeReplicaStateProjectionOwner'},
    {directProjectionWriter: true, label: 'direct STATE_PROJECTION_EVENT.STATE_PROJECTED writer'},
  ]) {
    it('synchronizes localReplicas on non-preserved invoke() fault and lets cure REMOVE ' +
      `reclaim SERVICES (${mode.label})`, async () => {
      const h = createHarness({directProjectionWriter: mode.directProjectionWriter});
      const replicaId = `${h.entityId}-r1`;
      try {
        const createReply = await h.handler.handleCreateReplica({
          [ReplicaOperationField.ENTITY_ID]: h.entityId,
          [ReplicaOperationField.OPERATION_ID]: 'op-create-r1',
          [ReplicaOperationField.REPLICA_ID]: replicaId,
        });
        assert.equal(createReply.status, ReplicaOperationResponseStatus.INITIATED);
        await waitFor(
          () => h.outcomes.some(
            (o) => o.operationId === 'op-create-r1' &&
              o.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE,
          ),
          'CREATE_REPLICA reaches ACTIVE',
        );
        await h.waitProjectionsSettled();
        assert.equal(h.handler.getLocalReplica(replicaId)?.status, ReplicaStatus.ACTIVE);
        assert.equal(
          h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaId)?.status,
          ReplicaStatus.ACTIVE,
        );

        // Trigger genuine non-preserved invoke() fault (input budget fault on
        // minWarmSlots:1 with no surviving pool activity stops runtime & projects FAILED).
        const handle = h.handler.getLocalReplica(replicaId).replicaHandle;
        await assert.rejects(
          () => h.lifecycle.invoke(handle, {
            args: [JSON.stringify({
              body: 'x'.repeat(256 * 1024),
              headers: {},
              method: 'POST',
              path: '/boom',
            })],
            deadlineMs: Date.now() + 10_000,
            durableFence: false,
          }),
          /input_bytes budget exhausted/u,
        );
        await h.waitProjectionsSettled();

        assert.equal(
          h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaId)?.status,
          ReplicaStatus.FAILED,
          'SERVICES row transitions to failed on non-preserved invoke() fault',
        );
        assert.equal(
          h.handler.getLocalReplica(replicaId)?.status,
          ReplicaStatus.FAILED,
          'localReplicas memo synchronizes to failed with zero split-brain',
        );

        // Real MovePlanner attaches failedCreateTargetLifecyclePrecondition via
        // withRuntimeFailedRowPrecondition.
        const cureMove = planCureRemoveMove(h.cache, h.entityId);
        assert.ok(cureMove, 'MovePlanner plans cure REMOVE for FAILED runtime replica');
        assert.deepEqual(cureMove[PRECONDITION_FIELD], {
          service_id: replicaId,
          status: ReplicaStatus.FAILED,
        });

        const removeReply = await h.handler.handleRemoveReplica({
          [ReplicaOperationField.ENTITY_ID]: h.entityId,
          [ReplicaOperationField.OPERATION_ID]: 'op-cure-remove-r1',
          [ReplicaOperationField.REASON]: cureMove.reason,
          [ReplicaOperationField.REPLICA_ID]: replicaId,
          [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.REMOVE_REPLICA,
          [PRECONDITION_FIELD]: cureMove[PRECONDITION_FIELD],
        });
        assert.equal(removeReply.status, ReplicaOperationResponseStatus.INITIATED);

        await waitFor(
          () => h.outcomes.some(
            (o) => o.operationId === 'op-cure-remove-r1' &&
              o.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED &&
              o.workflowStep === WORKFLOW_STEP.REMOVED,
          ),
          'cure REMOVE_REPLICA settles REMOVED',
        );
        await h.waitProjectionsSettled();
        assert.equal(
          h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaId),
          null,
          'cure REMOVE deletes the failed SERVICES row',
        );
        assert.equal(h.handler.getLocalReplica(replicaId)?.status, ReplicaStatus.REMOVED);
      } finally {
        await h.close();
      }
    });
  }

  it('revalidates cure-REMOVE against authoritative SERVICES when localReplicas is stale ' +
    'ACTIVE, defers retryably on authority unavailability (zero fallback), and enforces w6',
  async () => {
    const h = createHarness({directProjectionWriter: false});
    const replicaR1 = `${h.entityId}-r1`;
    const replicaR2 = `${h.entityId}-r2`;
    try {
      // 1. Create r1 -> ACTIVE.
      await h.handler.handleCreateReplica({
        [ReplicaOperationField.ENTITY_ID]: h.entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-create-r1',
        [ReplicaOperationField.REPLICA_ID]: replicaR1,
      });
      await waitFor(
        () => h.handler.getLocalReplica(replicaR1)?.status === ReplicaStatus.ACTIVE,
        'r1 reaches ACTIVE',
      );
      await h.waitProjectionsSettled();

      // Simulate external SERVICES.status = 'failed' without delivering any event
      // to RuntimeServiceHandler (localReplicas remains stale 'active').
      const rowBefore = h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1);
      h.cache.set(SYSTEM_TABLE_NAME.SERVICES, replicaR1, {
        ...rowBefore,
        status: ReplicaStatus.FAILED,
      });
      assert.equal(h.handler.getLocalReplica(replicaR1)?.status, ReplicaStatus.ACTIVE);

      const cureRequest = (operationId, targetReplicaId) => ({
        [ReplicaOperationField.ENTITY_ID]: h.entityId,
        [ReplicaOperationField.OPERATION_ID]: operationId,
        [ReplicaOperationField.REASON]: 'replica_failed',
        [ReplicaOperationField.REPLICA_ID]: targetReplicaId,
        [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.REMOVE_REPLICA,
        [PRECONDITION_FIELD]: {service_id: targetReplicaId, status: ReplicaStatus.FAILED},
      });

      // 2a. Authority returns {success: false} -> typed retryable deferral (ZERO fallback).
      h.gatewayState.mode = 'unavailable';
      const deferredUnavailable = await h.handler.handleRemoveReplica(
        cureRequest('op-cure-defer-unavail', replicaR1),
      );
      assert.equal(deferredUnavailable.status, ReplicaOperationResponseStatus.ERROR);
      assert.equal(deferredUnavailable.errorCode, REPLICA_REMOVAL_AUTHORITY_DEFERRED);
      assert.equal(deferredUnavailable.deferRetry, true);
      assert.equal(h.handler.getLocalReplica(replicaR1)?.status, ReplicaStatus.ACTIVE);

      // 2b. Authority throws -> typed retryable deferral (ZERO fallback).
      h.gatewayState.mode = 'throw';
      const deferredThrown = await h.handler.handleRemoveReplica(
        cureRequest('op-cure-defer-throw', replicaR1),
      );
      assert.equal(deferredThrown.status, ReplicaOperationResponseStatus.ERROR);
      assert.equal(deferredThrown.errorCode, REPLICA_REMOVAL_AUTHORITY_DEFERRED);
      assert.equal(deferredThrown.deferRetry, true);

      // 2c. Authority recovers and confirms SERVICES.status = 'failed' -> admits & cleans up!
      h.gatewayState.mode = 'ready';
      const admitted = await h.handler.handleRemoveReplica(
        cureRequest('op-cure-converge', replicaR1),
      );
      assert.equal(admitted.status, ReplicaOperationResponseStatus.INITIATED);
      await waitFor(
        () => h.outcomes.some(
          (o) => o.operationId === 'op-cure-converge' &&
            o.outcomeType === EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'stale-active localReplicas converges and removes externally-failed SERVICES row',
      );
      await h.waitProjectionsSettled();
      assert.equal(h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR1), null);
      assert.equal(h.handler.getLocalReplica(replicaR1)?.status, ReplicaStatus.REMOVED);

      // 3. w6 safety: when authoritative SERVICES.status is ACTIVE, cure REMOVE refuses
      // permanently with REMOVE_CLEANUP_PRECONDITION_REFUSED and leaves live replica untouched.
      await h.handler.handleCreateReplica({
        [ReplicaOperationField.ENTITY_ID]: h.entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-create-r2',
        [ReplicaOperationField.REPLICA_ID]: replicaR2,
      });
      await waitFor(
        () => h.handler.getLocalReplica(replicaR2)?.status === ReplicaStatus.ACTIVE,
        'r2 reaches ACTIVE',
      );
      await h.waitProjectionsSettled();

      const refused = await h.handler.handleRemoveReplica(
        cureRequest('op-cure-w6-refuse', replicaR2),
      );
      assert.equal(refused.status, ReplicaOperationResponseStatus.ERROR);
      assert.equal(refused.error, REPLICA_HANDLER_ERROR_MSG.REMOVE_CLEANUP_PRECONDITION_REFUSED);
      assert.notEqual(refused.deferRetry, true);
      assert.equal(
        h.cache.get(SYSTEM_TABLE_NAME.SERVICES, replicaR2)?.status,
        ReplicaStatus.ACTIVE,
      );
      assert.equal(h.handler.getLocalReplica(replicaR2)?.status, ReplicaStatus.ACTIVE);
      const r2Handle = h.handler.getLocalReplica(replicaR2).replicaHandle;
      assert.deepEqual(await h.lifecycle.health(r2Handle), {status: HEALTH_STATUS.HEALTHY});

      // 4. R13: shutdown() detaches lifecycle & projection listeners (zero listener leak).
      const projectedBefore = h.lifecycle.listenerCount(STATE_PROJECTION_EVENT.STATE_PROJECTED);
      const appliedBefore = h.projectionOwner.listenerCount(
        RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
      );
      assert.equal(projectedBefore, 1);
      assert.ok(appliedBefore >= 1);
      h.handler.shutdown();
      assert.equal(h.lifecycle.listenerCount(STATE_PROJECTION_EVENT.STATE_PROJECTED), 0);
      assert.equal(
        h.projectionOwner.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        appliedBefore - 1,
      );
    } finally {
      await h.close();
    }
  });

  it('rebinds RuntimeServiceHandler state projection owner across bootstrap engine_1 -> ' +
    'steady-state engine_2 swap via attachSqlRuntimeToStartupOwner',
  async () => {
    const h = createHarness({directProjectionWriter: false});
    const replicaId = `${h.entityId}-r1`;
    const servicesOwner2 = new ServicesOwner({
      controlPlaneSystemTableGateway: h.handler.controlPlaneSystemTableGateway,
      systemTableCache: h.cache,
    });
    const projectionOwner2 = new RuntimeReplicaStateProjectionOwner({
      hostNodeId: NODE_A,
      servicesOwner: servicesOwner2,
    });
    try {
      await h.handler.handleCreateReplica({
        [ReplicaOperationField.ENTITY_ID]: h.entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-create-handoff-r1',
        [ReplicaOperationField.REPLICA_ID]: replicaId,
      });
      await waitFor(
        () => h.handler.getLocalReplica(replicaId)?.status === ReplicaStatus.ACTIVE,
        'r1 reaches ACTIVE on bootstrap engine_1',
      );
      await h.waitProjectionsSettled();

      const engine1ListenersBefore = h.projectionOwner.listenerCount(
        RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
      );
      assert.equal(
        projectionOwner2.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        0,
      );

      // Swap bootstrap engine_1 -> steady-state engine_2 via the production startup handoff.
      const engine1 = {runtimeReplicaStateProjectionOwner: h.projectionOwner};
      const engine2 = {runtimeReplicaStateProjectionOwner: projectionOwner2};
      const cdcService = {
        nodeId: NODE_A,
        sqlQueryEngine: engine1,
        setSqlQueryEngine(nextEngine) {
          this.sqlQueryEngine = nextEngine;
        },
        setSystemTableCache() {},
      };
      const startupOwner = {
        cdcIntegrationService: cdcService,
        runtimeServiceHandler: h.handler,
        sqlQueryEngine: engine1,
      };
      attachSqlRuntimeToStartupOwner({
        owner: startupOwner,
        sqlQueryEngine: engine2,
        systemTableCache: h.cache,
      });
      // Second attach is idempotent (must not duplicate the listener on engine_2).
      attachSqlRuntimeToStartupOwner({
        owner: startupOwner,
        sqlQueryEngine: engine2,
        systemTableCache: h.cache,
      });

      assert.equal(
        h.projectionOwner.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        engine1ListenersBefore - 1,
        'abandoned bootstrap engine_1 projection owner listener must be detached',
      );
      assert.equal(
        projectionOwner2.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        1,
        'steady-state engine_2 projection owner must have exactly one handler listener',
      );

      // Spurious APPLIED(FAILED) from abandoned engine_1 must NOT affect localReplicas.
      h.projectionOwner.emit(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED, {
        serviceId: replicaId,
        status: RUNTIME_REPLICA_STATUS.FAILED,
      });
      assert.equal(
        h.handler.getLocalReplica(replicaId)?.status,
        ReplicaStatus.ACTIVE,
        'abandoned engine_1 events must be ignored after handoff',
      );

      // Steady-state engine_2 APPLIED(FAILED) updates localReplicas to FAILED.
      const applied2 = new Promise((resolve) => {
        projectionOwner2.once(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED, resolve);
      });
      projectionOwner2.submit(replicaId, {
        address: `${NODE_A}/runtime/${replicaId}`,
        node_id: NODE_A,
        service_id: replicaId,
        service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        status: RUNTIME_REPLICA_STATUS.FAILED,
      });
      await applied2;
      assert.equal(
        h.handler.getLocalReplica(replicaId)?.status,
        ReplicaStatus.FAILED,
        'engine_2 APPLIED(FAILED) must synchronize localReplicas to FAILED',
      );

      // shutdown() detaches from engine_2 and subsequent rebind after shutdown stays detached.
      h.handler.shutdown();
      assert.equal(
        projectionOwner2.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        0,
        'shutdown() must detach listener from steady-state engine_2 projection owner',
      );
      h.handler.setStateProjectionOwner(projectionOwner2);
      assert.equal(
        projectionOwner2.listenerCount(RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED),
        0,
        'stopped handler must not re-attach projection listener',
      );
    } finally {
      projectionOwner2.shutdown();
      await h.close();
    }
  });
});

import {test} from '../../src/test-helpers/tap.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {CONTROL_PLANE_OPERATION_HANDOFF_MODE, ControlPlaneField} from
  '../../src/control-plane/control-plane-constants.js';
import {RECONCILE_REASON} from '../../src/workflow/reconcile-queue-constants.js';
import {
  ERRORS,
  SERVICE_STATUS,
  STATE,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {TRANSPORT_EVENT} from '../../src/constants/transport.js';
import {OperationType} from '../../src/rebalancer/replica-status.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';

const OPERATION_DISPATCH_RETRY_REFRESH_ROW_BEFORE_DISPATCH =
  'refreshRowBeforeDispatch';

async function waitForStartupReplay(service) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await service.nodeReadyRetryQueue.drain();
  if (Array.isArray(service.operationDispatchQueues)) {
    await Promise.all(
      service.operationDispatchQueues.map((queue) => queue.drain()),
    );
  }
}

export function registerReplicaDispatchNodeStateOperationDispatchRetryTests({
  createService,
  initEnv,
  READY_NODE_CAPABILITIES_JSON,
}) {
  test('ReplicaDispatchService defers retryable replica operation dispatch ' +
    'failures back onto the owner queue', async (t) => {
    initEnv();

    const scheduled = [];
    const enqueues = [];
    const now = Date.now();
    const retryableError = new Error(ERRORS.WRITE_CUTOVER_PAUSED);
    retryableError.failureCode =
      PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED;
    retryableError.deferRetry = true;
    retryableError.retryAfterMs = 123;
    const operationRow = {
      operation_id: 'op-retryable-dispatch-1',
      type: OperationType.ADD,
      partition_id: 'replica_operations-p1',
      entity_type: 'partition',
      entity_id: 'replica_operations-p1',
      replica_id: 'replica_operations-p1-r4',
      source_node_id: 'node-1',
      target_node_id: 'node-2',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      steps_history: '[]',
    };

    let dispatchCalls = 0;
    const service = createService({
      cacheNodes: [{
        node_id: 'node-2',
        status: SERVICE_STATUS.ACTIVE,
        connection_state: STATE.READY,
        capabilities: READY_NODE_CAPABILITIES_JSON,
        last_heartbeat: now,
        ready_lease_expires_at: now + 30000,
      }],
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        async dispatchOperation() {
          dispatchCalls += 1;
          throw retryableError;
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn() {},
    });

    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(operationId, reason, context) {
        enqueues.push({operationId, reason, context});
        return true;
      },
      shutdown() {},
    };

    try {
      await service.reconcileOperationDispatch(
        operationRow.operation_id,
        {row: operationRow},
      );

      t.equal(
        dispatchCalls,
        1,
        'dispatch should attempt the operation once before deferring',
      );
      t.equal(
        scheduled.length,
        1,
        'retryable dispatch failure should arm one deferred retry timer',
      );
      t.equal(
        scheduled[0].delayMs,
        123,
        'retryable dispatch deferral should honor retryAfterMs',
      );
      t.equal(
        service.operationDispatchDeferredRetries.size,
        1,
        'deferred retry state should be retained until the timer fires',
      );

      scheduled[0].callback();

      t.same(
        enqueues,
        [{
          operationId: operationRow.operation_id,
          reason: RECONCILE_REASON.RETRYABLE_OPERATION_DISPATCH,
          context: {row: operationRow, deferredRetryProvenance: true},
        }],
        'deferred retry should re-enter the canonical operation owner queue with the last dispatch row',
      );
      t.equal(
        service.operationDispatchDeferredRetries.size,
        0,
        'deferred retry state should clear after re-enqueue',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });

  test('ReplicaDispatchService preserves refresh-row metadata across ' +
    'retryable replica operation dispatch failures', async (t) => {
    initEnv();

    const scheduled = [];
    const enqueues = [];
    const now = Date.now();
    const retryableError =
      new Error('control plane pressure while claiming dispatch transition');
    retryableError.retryAfterMs = 123;
    const operationRow = {
      operation_id: 'op-retryable-dispatch-refresh-1',
      type: OperationType.REPLACE,
      partition_id: 'control_plane_publications-p1',
      entity_type: 'partition',
      entity_id: 'control_plane_publications-p1',
      replica_id: 'control_plane_publications-p1-r4',
      source_node_id: 'node-1',
      target_node_id: 'node-2',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      steps_history: '[]',
    };

    const service = createService({
      cacheNodes: [{
        node_id: 'node-2',
        status: SERVICE_STATUS.ACTIVE,
        connection_state: STATE.READY,
        capabilities: READY_NODE_CAPABILITIES_JSON,
        last_heartbeat: now,
        ready_lease_expires_at: now + 30000,
      }],
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        async dispatchOperation() {
          throw retryableError;
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn() {},
    });

    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(operationId, reason, context) {
        enqueues.push({operationId, reason, context});
        return true;
      },
      shutdown() {},
    };

    try {
      await service.reconcileOperationDispatch(
        operationRow.operation_id,
        {
          row: operationRow,
          [OPERATION_DISPATCH_RETRY_REFRESH_ROW_BEFORE_DISPATCH]: true,
        },
      );

      t.equal(
        scheduled.length,
        1,
        'retryable dispatch failure should arm one deferred retry timer',
      );
      t.equal(
        service.operationDispatchDeferredRetries.get(
          operationRow.operation_id,
        )?.[OPERATION_DISPATCH_RETRY_REFRESH_ROW_BEFORE_DISPATCH],
        true,
        'deferred retry state should retain refresh-row metadata',
      );

      scheduled[0].callback();

      t.same(
        enqueues,
        [{
          operationId: operationRow.operation_id,
          reason: RECONCILE_REASON.RETRYABLE_OPERATION_DISPATCH,
          context: {
            row: operationRow,
            deferredRetryProvenance: true,
            [OPERATION_DISPATCH_RETRY_REFRESH_ROW_BEFORE_DISPATCH]: true,
          },
        }],
        'deferred retry should re-enter with refresh-row metadata intact',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });

  test('ReplicaDispatchService defers one retry when dispatch wake-up arrives ' +
    'before the authoritative operation row is visible',
  async (t) => {
    initEnv();

    const scheduled = [];
    const now = Date.now();
    const operationRow = {
      operation_id: 'op-dispatch-visibility-lag-1',
      type: OperationType.REPLACE,
      partition_id: 'replica_operations-p1',
      entity_type: 'partition',
      entity_id: 'replica_operations-p1',
      replica_id: 'replica_operations-p1-r4',
      source_node_id: 'node-2',
      target_node_id: 'node-1',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      steps_history: '[]',
    };
    const dispatchOptions = [];
    let dispatchCalls = 0;
    let authoritativeReadCalls = 0;

    const service = createService({
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync(nodeId) {
          return {
            nodeId,
            observedAt: new Date(now).toISOString(),
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
            reasons: [],
          };
        },
      },
      rebalanceCoordinator: {
        repository: {
          async queryAuthoritativeOperationById() {
            authoritativeReadCalls += 1;
            return null;
          },
        },
        async dispatchOperation(operation, options) {
          dispatchOptions.push(options);
          dispatchCalls += 1;
          return {success: dispatchCalls > 1};
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn() {},
    });

    try {
      await service.dispatchOperationRow(operationRow);

      t.equal(
        dispatchCalls,
        1,
        'dispatch should still attempt the coordinator owner path once',
      );
      t.equal(
        authoritativeReadCalls,
        1,
        'dispatch should consult the authoritative operation row before dropping one unsuccessful wake-up',
      );
      t.equal(
        scheduled.length,
        1,
        'visibility lag should arm one deferred retry instead of recording a terminal dispatch failure',
      );
      t.equal(
        scheduled[0].delayMs,
        service.operationDispatchRetryAfterMs,
        'visibility-lag retry should honor the operation dispatch retry budget',
      );
      t.equal(
        service.operationDispatchDeferredRetries.size,
        1,
        'the deferred retry state should retain the direct wake-up row until visibility converges',
      );
      t.equal(
        service.dispatchFailureSignaturesByOperationId.size,
        0,
        'visibility lag should not record one dropped dispatch failure signature',
      );
      scheduled[0].callback();
      await Promise.all(service.operationDispatchQueues.map((queue) =>
        queue.awaitCurrentWorkIdle()));
      t.equal(dispatchOptions[1]?.routineCreateRearmWake, true,
        'the cache-visibility retry reaches the workflow receipt check through the owner queue');
      t.same(dispatchOptions[1].dispatchWake,
        {reasons: [RECONCILE_REASON.DISPATCH_VISIBILITY_RETRY], handoffMode: null});

      const id = operationRow.operation_id;
      service.deferOperationDispatchRetry(id, service.buildReplicaOperationVisibilityLagError(id),
        operationRow);
      const transportError = Object.assign(new Error(ERRORS.WRITE_CUTOVER_PAUSED), {
        failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED, deferRetry: true,
      });
      service.deferOperationDispatchRetry(id, transportError, operationRow);
      service.operationDispatchDeferredRetries.get(id).timeoutHandle.callback();
      await Promise.all(service.operationDispatchQueues.map((queue) =>
        queue.awaitCurrentWorkIdle()));
      t.notOk(dispatchOptions[2]?.routineCreateRearmWake,
        'a mixed retry retains explicit recovery even when visibility also lagged');

      const creating = {...operationRow, workflow_step: WORKFLOW_STEP.CREATING, status: 'creating'};
      for (const [mode, reusable] of [
        [CONTROL_PLANE_OPERATION_HANDOFF_MODE.INITIAL_DISPATCH, true],
        [CONTROL_PLANE_OPERATION_HANDOFF_MODE.TARGET_EXECUTOR_OUTCOME, false],
      ]) {
        await service.handleReplicaOperationDispatch({
          [ControlPlaneField.OPERATION_ID]: creating.operation_id,
          [ControlPlaneField.OPERATION_ROW]: creating,
          [ControlPlaneField.HANDOFF_MODE]: mode,
        });
        await Promise.all(service.operationDispatchQueues.map((queue) =>
          queue.awaitCurrentWorkIdle()));
        t.equal(dispatchOptions.at(-1)?.routineCreateRearmWake === true, reusable,
          `the remote ${mode} ingress preserves its delivery intent`);
        t.same(dispatchOptions.at(-1).dispatchWake,
          {reasons: [RECONCILE_REASON.MESSAGE_DISPATCH_REQUEST], handoffMode: mode});
      }
    } finally {
      service.stop();
    }
  });

  test('ReplicaDispatchService preserves canonical visibility retry metadata ' +
    'when authoritative dispatch visibility lags',
  async (t) => {
    initEnv();

    const OPERATION_ID = 'op-dispatch-visibility-fallback-1';
    const ORIGINAL_RETRY_DELAY_MS = 1000;
    const CANONICAL_RETRY_DELAY_MS = 125;
    const originalOperationRow = {
      operation_id: OPERATION_ID,
      type: OperationType.REPLACE,
      partition_id: 'sql_transactions-p1',
      replica_id: 'sql_transactions-p1-r4',
      source_node_id: 'node-1',
      target_node_id: 'node-2',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: Date.now() - 1000,
      updated_at: Date.now(),
      completed_at: null,
      error_message: null,
      steps_history: '[]',
      entity_type: 'partition',
      entity_id: 'sql_transactions-p1',
    };
    const visibilityFallbackOperation = {
      operationId: OPERATION_ID,
      type: OperationType.REPLACE,
      partitionId: 'sql_transactions-p1',
      entityType: 'partition',
      entityId: 'sql_transactions-p1',
      replicaId: 'sql_transactions-p1-r4',
      sourceNodeId: 'node-1',
      targetNodeId: 'node-2',
      status: 'pending',
      workflowStep: WORKFLOW_STEP.PENDING,
      createdAt: originalOperationRow.created_at,
      updatedAt: originalOperationRow.updated_at + 25,
      completedAt: null,
      errorMessage: null,
      stepsHistory: [{
        step: WORKFLOW_STEP.PENDING,
        timestamp: originalOperationRow.updated_at,
        sourceReplicaId: 'sql_transactions-p1-r1',
      }],
    };
    let dispatchCalls = 0;
    let authoritativeReadCalls = 0;
    let visibilityObservationCalls = 0;
    const scheduled = [];

    const service = createService({
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync(nodeId) {
          return {
            nodeId,
            observedAt: new Date(originalOperationRow.updated_at).toISOString(),
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
            reasons: [],
          };
        },
      },
      operationDispatchRetryAfterMs: ORIGINAL_RETRY_DELAY_MS,
      rebalanceCoordinator: {
        repository: {
          async queryAuthoritativeOperationById() {
            authoritativeReadCalls += 1;
            return null;
          },
          async getOperationByIdVisibilityObservation(observedOperationId) {
            visibilityObservationCalls += 1;
            t.equal(
              observedOperationId,
              OPERATION_ID,
              'visibility recovery should query the same operation id',
            );
            return {
              operation: {...visibilityFallbackOperation},
              deferredOutcome: {
                retryAfterMs: CANONICAL_RETRY_DELAY_MS,
              },
            };
          },
        },
        async dispatchOperation() {
          dispatchCalls += 1;
          return {success: false};
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn() {},
    });

    try {
      await service.dispatchOperationRow(originalOperationRow);

      t.equal(
        dispatchCalls,
        1,
        'dispatch should still attempt the coordinator owner path once',
      );
      t.equal(
        visibilityObservationCalls,
        1,
        'visibility recovery should consult the canonical repository visibility observation',
      );
      t.equal(
        authoritativeReadCalls,
        0,
        'canonical visibility recovery should replace the raw authoritative row miss path when available',
      );
      t.equal(
        scheduled.length,
        1,
        'visibility recovery should still arm one deferred retry',
      );
      t.equal(
        scheduled[0].delayMs,
        CANONICAL_RETRY_DELAY_MS,
        'the deferred retry should honor the canonical visibility retry delay',
      );
      t.equal(
        service.operationDispatchDeferredRetries.get(OPERATION_ID)?.row
          ?.steps_history,
        JSON.stringify(visibilityFallbackOperation.stepsHistory),
        'the deferred retry should retain the canonical visibility fallback row, not the stale wake-up payload',
      );
    } finally {
      service.stop();
    }
  });

  test('ReplicaDispatchService suppresses stale dispatch failures when the ' +
    'authoritative operation row already advanced',
  async (t) => {
    initEnv();

    const staleUpdatedAt = Date.now();
    const operationId = 'op-dispatch-authoritative-advance-1';
    const AUTHORITATIVE_ADVANCED_STATUS = 'failed';
    const operationRow = {
      operation_id: operationId,
      type: OperationType.REPLACE,
      partition_id: 'replica_operations-p1',
      entity_type: 'partition',
      entity_id: 'replica_operations-p1',
      replica_id: 'replica_operations-p1-r4',
      source_node_id: 'node-2',
      target_node_id: 'node-1',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: staleUpdatedAt - 1000,
      updated_at: staleUpdatedAt,
      steps_history: '[]',
    };
    const authoritativeOperation = {
      operationId,
      type: OperationType.REPLACE,
      partitionId: 'replica_operations-p1',
      entityType: 'partition',
      entityId: 'replica_operations-p1',
      replicaId: 'replica_operations-p1-r4',
      sourceNodeId: 'node-2',
      targetNodeId: 'node-1',
      status: AUTHORITATIVE_ADVANCED_STATUS,
      workflowStep: WORKFLOW_STEP.FAILED,
      createdAt: staleUpdatedAt - 1000,
      updatedAt: staleUpdatedAt + 500,
      completedAt: null,
      errorMessage: null,
      stepsHistory: [],
    };
    const OPERATION_NOT_DISPATCHABLE_REASON = 'operation_not_dispatchable';
    let dispatchCalls = 0;
    let authoritativeReadCalls = 0;
    const scheduled = [];

    const service = createService({
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync(nodeId) {
          return {
            nodeId,
            observedAt: new Date(staleUpdatedAt).toISOString(),
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
            reasons: [],
          };
        },
      },
      rebalanceCoordinator: {
        repository: {
          async queryAuthoritativeOperationById(observedOperationId) {
            authoritativeReadCalls += 1;
            t.equal(
              observedOperationId,
              operationId,
              'authoritative suppression should inspect the same operation id',
            );
            return {...authoritativeOperation};
          },
        },
        async dispatchOperation() {
          dispatchCalls += 1;
          return {
            success: false,
            skipped: true,
            reason: OPERATION_NOT_DISPATCHABLE_REASON,
          };
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn() {},
    });

    try {
      await service.dispatchOperationRow(operationRow);

      t.equal(
        dispatchCalls,
        1,
        'dispatch should still attempt one owner-lane execution against the queued stale row',
      );
      t.equal(
        authoritativeReadCalls,
        1,
        'stale-row suppression should read the authoritative operation row once',
      );
      t.equal(
        scheduled.length,
        0,
        'authoritative progression should not arm another deferred retry',
      );
      t.equal(
        service.operationDispatchDeferredRetries.size,
        0,
        'authoritative progression should clear any deferred dispatch retry state',
      );
      t.equal(
        service.dispatchFailureSignaturesByOperationId.size,
        0,
        'authoritative progression should not record a generic dispatch failure signature',
      );
    } finally {
      service.stop();
    }
  });

  test('ReplicaDispatchService retries SENDING operations for ready target nodes',
    async (t) => {
      initEnv();

      const now = Date.now();
      const enqueueCalls = [];
      const readyNode = {
        node_id: 'node-1',
        node_address: 'localhost:8081',
        status: SERVICE_STATUS.ACTIVE,
        connection_state: STATE.READY,
        capabilities: READY_NODE_CAPABILITIES_JSON,
        last_heartbeat: now,
        ready_lease_expires_at: now + 30000,
        created_at: now - 5000,
      };
      const service = createService({
        cacheNodes: [readyNode],
        cacheReplicaOperations: [{
          operation_id: 'replace-op-ready-sending-1',
          partition_id: 'control_plane_publications-p1',
          source_node_id: 'node-2',
          target_node_id: 'node-1',
          workflow_step: WORKFLOW_STEP.SENDING,
          type: OperationType.REPLACE,
        }],
        cdcIntegrationService: {
          updateSystemTableRow: async () => ({success: true}),
          upsertSystemTableRow: async () => ({success: true}),
        },
        controlPlaneReadinessService: {
          getNodeReadinessSync() {
            return {
              dimensions: {
                [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
                [CONTROL_PLANE_READINESS_DIMENSION
                  .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
              },
            };
          },
        },
        rebalanceCoordinator: {
          resolveOperationOwnerNodeId(operation) {
            if (operation?.type === OperationType.REPLACE &&
                operation?.partition_id === 'control_plane_publications-p1') {
              return operation.target_node_id;
            }
            return operation?.source_node_id || null;
          },
        },
      });
      await waitForStartupReplay(service);
      service.clearNodeReadyRetryWatermark('node-1');
      const originalQueue = service.operationDispatchQueue;
      service.operationDispatchQueue = {
        enqueue(...args) {
          enqueueCalls.push(args);
          return true;
        },
        shutdown() {},
      };

      try {
        const retried = await service.retryPendingDispatchesForReadyNode({
          nodeId: 'node-1',
          nodeRow: readyNode,
        });

        t.equal(retried, true, 'ready-node retry should run for ready targets');
        t.same(
          enqueueCalls,
          [[
            'replace-op-ready-sending-1',
            RECONCILE_REASON.NODE_READY_DISPATCH_RETRY,
            {
              row: {
                operation_id: 'replace-op-ready-sending-1',
                partition_id: 'control_plane_publications-p1',
                source_node_id: 'node-2',
                target_node_id: 'node-1',
                workflow_step: WORKFLOW_STEP.SENDING,
                type: OperationType.REPLACE,
              },
              readyNodeId: 'node-1',
              readyNodeRow: readyNode,
            },
          ]],
          'ready-node retries should re-enter locally owned SENDING operations',
        );
      } finally {
        service.operationDispatchQueue = originalQueue;
        service.stop();
      }
    });

  test('ReplicaDispatchService retries CREATING system-table operations for ' +
    'ready target nodes',
  async (t) => {
    initEnv();

    const READY_TARGET_NODE_ID = 'node-1';
    const SOURCE_NODE_ID = 'node-2';
    const OPERATION_ID = 'replace-op-ready-creating-1';
    const PARTITION_ID = 'sql_write_operations-p1';
    const REPLICA_ID = 'sql_write_operations-p1-r5';
    const OPERATION_STATUS = 'creating';
    const now = Date.now();
    const enqueueCalls = [];
    const readyNode = {
      node_id: READY_TARGET_NODE_ID,
      node_address: 'localhost:8081',
      status: SERVICE_STATUS.ACTIVE,
      connection_state: STATE.READY,
      capabilities: READY_NODE_CAPABILITIES_JSON,
      last_heartbeat: now,
      ready_lease_expires_at: now + 30000,
      created_at: now - 5000,
    };
    const operationRow = {
      operation_id: OPERATION_ID,
      partition_id: PARTITION_ID,
      source_node_id: SOURCE_NODE_ID,
      target_node_id: READY_TARGET_NODE_ID,
      replica_id: REPLICA_ID,
      status: OPERATION_STATUS,
      workflow_step: WORKFLOW_STEP.CREATING,
      type: OperationType.REPLACE,
    };
    const service = createService({
      cacheNodes: [readyNode],
      cacheReplicaOperations: [operationRow],
      cdcIntegrationService: {
        updateSystemTableRow: async () => ({success: true}),
        upsertSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        resolveOperationOwnerNodeId(operation) {
          if (
            operation?.type === OperationType.REPLACE &&
            operation?.partition_id === PARTITION_ID
          ) {
            return operation.target_node_id;
          }
          return operation?.source_node_id || null;
        },
      },
    });
    await waitForStartupReplay(service);
    service.clearNodeReadyRetryWatermark(READY_TARGET_NODE_ID);
    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(...args) {
        enqueueCalls.push(args);
        return true;
      },
      shutdown() {},
    };

    try {
      const retried = await service.retryPendingDispatchesForReadyNode({
        nodeId: READY_TARGET_NODE_ID,
        nodeRow: readyNode,
      });

      t.equal(
        retried,
        true,
        'ready-node retry should run for CREATING target rearm rows',
      );
      t.same(
        enqueueCalls,
        [[
          OPERATION_ID,
          RECONCILE_REASON.NODE_READY_DISPATCH_RETRY,
          {
            row: operationRow,
            readyNodeId: READY_TARGET_NODE_ID,
            readyNodeRow: readyNode,
          },
        ]],
        'ready-node retries should re-enter target-owned CREATING system-table operations',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });

  test('ReplicaDispatchService retries ACTIVE priority REPLACE source-removal ' +
    'operations for ready source nodes',
  async (t) => {
    initEnv();

    const READY_SOURCE_NODE_ID = 'node-2';
    const OWNER_NODE_ID = 'node-1';
    const OPERATION_ID = 'replace-op-ready-active-1';
    const PARTITION_ID = 'control_plane_publications-p1';
    const now = Date.now();
    const enqueueCalls = [];
    const readyNode = {
      node_id: READY_SOURCE_NODE_ID,
      node_address: 'localhost:8082',
      status: SERVICE_STATUS.ACTIVE,
      connection_state: STATE.READY,
      capabilities: READY_NODE_CAPABILITIES_JSON,
      last_heartbeat: now,
      ready_lease_expires_at: now + 30000,
      created_at: now - 5000,
    };
    const service = createService({
      cacheNodes: [readyNode],
      cacheReplicaOperations: [{
        operation_id: OPERATION_ID,
        partition_id: PARTITION_ID,
        source_node_id: READY_SOURCE_NODE_ID,
        target_node_id: OWNER_NODE_ID,
        workflow_step: WORKFLOW_STEP.ACTIVE,
        type: OperationType.REPLACE,
      }],
      cdcIntegrationService: {
        updateSystemTableRow: async () => ({success: true}),
        upsertSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        resolveOperationOwnerNodeId(operation) {
          if (operation?.type === OperationType.REPLACE &&
                operation?.partition_id === PARTITION_ID) {
            return operation.target_node_id;
          }
          return operation?.source_node_id || null;
        },
      },
    });
    await waitForStartupReplay(service);
    service.clearNodeReadyRetryWatermark(READY_SOURCE_NODE_ID);
    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(...args) {
        enqueueCalls.push(args);
        return true;
      },
      shutdown() {},
    };

    try {
      const retried = await service.retryPendingDispatchesForReadyNode({
        nodeId: READY_SOURCE_NODE_ID,
        nodeRow: readyNode,
      });

      t.equal(
        retried,
        true,
        'ready-node retry should run for ready source-removal nodes',
      );
      t.same(
        enqueueCalls,
        [[
          OPERATION_ID,
          RECONCILE_REASON.NODE_READY_DISPATCH_RETRY,
          {
            row: {
              operation_id: OPERATION_ID,
              partition_id: PARTITION_ID,
              source_node_id: READY_SOURCE_NODE_ID,
              target_node_id: OWNER_NODE_ID,
              workflow_step: WORKFLOW_STEP.ACTIVE,
              type: OperationType.REPLACE,
            },
            readyNodeId: READY_SOURCE_NODE_ID,
            readyNodeRow: readyNode,
          },
        ]],
        'ready-node retries should re-enter locally owned ACTIVE source-removal operations',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });

  test('ReplicaDispatchService retries ACTIVE priority REPLACE source-removal ' +
    'operations for ready owner nodes',
  async (t) => {
    initEnv();

    const READY_OWNER_NODE_ID = 'node-1';
    const SOURCE_NODE_ID = 'node-2';
    const OPERATION_ID = 'replace-op-ready-active-owner-1';
    const PARTITION_ID = 'control_plane_publications-p1';
    const now = Date.now();
    const enqueueCalls = [];
    const readyNode = {
      node_id: READY_OWNER_NODE_ID,
      node_address: 'localhost:8081',
      status: SERVICE_STATUS.ACTIVE,
      connection_state: STATE.READY,
      capabilities: READY_NODE_CAPABILITIES_JSON,
      last_heartbeat: now,
      ready_lease_expires_at: now + 30000,
      created_at: now - 5000,
    };
    const operationRow = {
      operation_id: OPERATION_ID,
      partition_id: PARTITION_ID,
      source_node_id: SOURCE_NODE_ID,
      target_node_id: READY_OWNER_NODE_ID,
      workflow_step: WORKFLOW_STEP.ACTIVE,
      type: OperationType.REPLACE,
    };
    const service = createService({
      cacheNodes: [readyNode],
      cacheReplicaOperations: [operationRow],
      cdcIntegrationService: {
        updateSystemTableRow: async () => ({success: true}),
        upsertSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        resolveOperationOwnerNodeId(operation) {
          if (operation?.type === OperationType.REPLACE &&
                operation?.partition_id === PARTITION_ID) {
            return operation.target_node_id;
          }
          return operation?.source_node_id || null;
        },
      },
    });
    await waitForStartupReplay(service);
    service.clearNodeReadyRetryWatermark(READY_OWNER_NODE_ID);
    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(...args) {
        enqueueCalls.push(args);
        return true;
      },
      shutdown() {},
    };

    try {
      const retried = await service.retryPendingDispatchesForReadyNode({
        nodeId: READY_OWNER_NODE_ID,
        nodeRow: readyNode,
      });

      t.equal(
        retried,
        true,
        'ready-node retry should run for ready owner nodes',
      );
      t.same(
        enqueueCalls,
        [[
          OPERATION_ID,
          RECONCILE_REASON.NODE_READY_DISPATCH_RETRY,
          {
            row: operationRow,
            readyNodeId: READY_OWNER_NODE_ID,
            readyNodeRow: readyNode,
          },
        ]],
        'ready owner retries should re-enter target-owned ACTIVE source-removal operations',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });

  test('ReplicaDispatchService peer reconnect cancels armed retry timers and ' +
    'immediately wakes both target-bound ADD and ACTIVE REPLACE source_node_id',
  async (t) => {
    initEnv();

    const scheduled = [];
    const enqueues = [];
    const listeners = new Map();
    const messageRouter = {
      on(eventName, listener) {
        if (!listeners.has(eventName)) listeners.set(eventName, []);
        listeners.get(eventName).push(listener);
      },
      off(eventName, listener) {
        const list = listeners.get(eventName) || [];
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      },
      emit(eventName, payload) {
        for (const listener of listeners.get(eventName) || []) {
          listener(payload);
        }
      },
    };
    const now = Date.now();
    const addRow = {
      operation_id: 'op-reconnect-wake-add-1',
      type: OperationType.ADD,
      partition_id: 'replica_operations-p1',
      entity_type: 'partition',
      entity_id: 'replica_operations-p1',
      replica_id: 'replica_operations-p1-r4',
      source_node_id: 'node-1',
      target_node_id: 'node-2',
      status: 'pending',
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: now,
      updated_at: now,
      steps_history: '[]',
    };
    const activeReplaceRow = {
      operation_id: 'op-reconnect-wake-active-replace-1',
      type: OperationType.REPLACE,
      partition_id: 'replica_operations-p1',
      entity_type: 'partition',
      entity_id: 'replica_operations-p1',
      replica_id: 'replica_operations-p1-r5',
      source_node_id: 'node-3',
      target_node_id: 'node-1',
      status: 'active',
      workflow_step: WORKFLOW_STEP.ACTIVE,
      created_at: now,
      updated_at: now,
      steps_history: '[]',
    };
    const service = createService({
      messageRouter,
      cacheNodes: [
        {
          node_id: 'node-2',
          status: SERVICE_STATUS.ACTIVE,
          connection_state: STATE.READY,
          capabilities: READY_NODE_CAPABILITIES_JSON,
          last_heartbeat: now,
          ready_lease_expires_at: now + 30000,
        },
        {
          node_id: 'node-3',
          status: SERVICE_STATUS.ACTIVE,
          connection_state: STATE.READY,
          capabilities: READY_NODE_CAPABILITIES_JSON,
          last_heartbeat: now,
          ready_lease_expires_at: now + 30000,
        },
      ],
      cdcIntegrationService: {
        upsertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
      controlPlaneReadinessService: {
        getNodeReadinessSync() {
          return {
            dimensions: {
              [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
              [CONTROL_PLANE_READINESS_DIMENSION
                .CONTROL_PLANE_RECOVERY_ELIGIBLE]: true,
            },
          };
        },
      },
      rebalanceCoordinator: {
        async dispatchOperation(op) {
          const deadNode = op.operation_id === activeReplaceRow.operation_id ?
            'node-3' :
            'node-2';
          throw new Error(`No connection to ${deadNode}`);
        },
        isOperationLocallyOwned() {
          return true;
        },
      },
      setTimeoutFn(callback, delayMs) {
        const handle = {callback, delayMs, cleared: false};
        scheduled.push(handle);
        return handle;
      },
      clearTimeoutFn(handle) {
        if (handle) handle.cleared = true;
      },
    });
    const originalQueue = service.operationDispatchQueue;
    service.operationDispatchQueue = {
      enqueue(operationId, reason, context) {
        enqueues.push({operationId, reason, context});
        return true;
      },
      shutdown() {},
    };

    try {
      await service.reconcileOperationDispatch(
        addRow.operation_id,
        {row: addRow},
      );
      await service.reconcileOperationDispatch(
        activeReplaceRow.operation_id,
        {row: activeReplaceRow},
      );
      t.equal(scheduled.length, 2, 'both failed dispatches arm deferred retry timers');
      const [addTimer, replaceTimer] = scheduled;

      // Unrelated peer reconnect leaves both timers armed.
      messageRouter.emit(TRANSPORT_EVENT.CONNECTION_ESTABLISHED, {nodeId: 'node-9'});
      t.equal(addTimer.cleared, false, 'unrelated peer does not cancel ADD timer');
      t.equal(replaceTimer.cleared, false, 'unrelated peer does not cancel REPLACE timer');
      t.equal(enqueues.length, 0, 'unrelated peer enqueues no wakes');

      // Reconnecting node-2 wakes only the target-bound ADD operation.
      messageRouter.emit(TRANSPORT_EVENT.CONNECTION_ESTABLISHED, {nodeId: 'node-2'});
      t.equal(addTimer.cleared, true, 'target_node_id reconnect cancels armed ADD timer');
      t.equal(replaceTimer.cleared, false, 'target_node_id reconnect leaves ACTIVE REPLACE timer armed');
      t.same(
        enqueues.map((entry) => entry.operationId),
        [addRow.operation_id],
        'target_node_id reconnect immediately wakes waiting ADD operation',
      );

      // Reconnecting node-3 wakes the ACTIVE REPLACE source-removal operation.
      messageRouter.emit(TRANSPORT_EVENT.NODE_CONNECTED, {nodeId: 'node-3'});
      t.equal(
        replaceTimer.cleared,
        true,
        'source_node_id reconnect cancels armed ACTIVE REPLACE timer',
      );
      t.same(
        enqueues.map((entry) => entry.operationId),
        [addRow.operation_id, activeReplaceRow.operation_id],
        'source_node_id reconnect immediately wakes waiting ACTIVE REPLACE operation',
      );
      t.equal(
        service.operationDispatchDeferredRetries.size,
        0,
        'all woken operations clear their deferred retry entries',
      );
    } finally {
      service.operationDispatchQueue = originalQueue;
      service.stop();
    }
  });
}

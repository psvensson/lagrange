/**
 * Deterministic binding scenario for the runtime-service placement reservation.
 *
 * Three non-priority REPLACEs fill the ordinary share of the plain ADD lane
 * while priority recovery holds one global slot. Repeated ordinary churn is
 * rejected, but a genuine runtime-service ADD crosses the real coordinator,
 * in-process router, runtime handler, lifecycle, services projection, and
 * UnifiedRebalancer replica read model.
 */

import {createHash} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';

import {test} from '../../src/test-helpers/tap.js';
import {RuntimeServiceRebalancerOwner} from
  '../../src/bootstrap/shared/runtime-service-rebalancer-setup.js';
import {RuntimeServiceHandlerSetup} from
  '../../src/bootstrap/shared/runtime-service-handler-setup.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {RUNTIME_KIND, RUNTIME_REPLICA_STATUS} from
  '../../src/constants/runtime.js';
import {canonicalJson, deriveBindingDeclarationDigest} from
  '../../src/control-plane/owners/deployment-binding-contract.js';
import {deriveRequestServiceDefinitionId} from
  '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {projectRuntimeReplicaServicesRow} from
  '../../src/query/runtime-replica-state-projection.js';
import {
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OperationType, ReplicaStatus} from
  '../../src/rebalancer/replica-status.js';
import {
  REBALANCE_COORDINATOR_EVENT,
  REBALANCER_SKIP_REASON,
} from '../../src/rebalancer/rebalancer-constants.js';
import {EntityType, MoveType} from
  '../../src/rebalancer/unified-rebalancer.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from
  '../../src/service/adapters/runtime-service-adapter.js';
import {ServiceLifecycleManager} from
  '../../src/service/service-lifecycle-manager.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {
  createMockCache,
  createMockControlPlaneReadinessService,
  createTestCoordinator,
  createTestRebalancer,
} from './test-helpers.js';
import {
  REQUEST_CELL_PLACEMENT_SCENARIO,
} from './minimal-deployment-request-cell-placement-scenario.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const FIXED_NOW_MS = 1_900_000_000_000;
const NODE_ID = 'node-runtime-create-lane';
const BINDING_VERSION_ID = `binding-version-${'a'.repeat(64)}`;
const SERVICE_ENTITY_ID = deriveRequestServiceDefinitionId(
  BINDING_VERSION_ID,
);
const ARTIFACT_DIGEST = `sha256:${'c'.repeat(64)}`;
const RUNTIME_REF =
  `registry.example.test/acme/orders:1.0.0@${ARTIFACT_DIGEST}`;
const REPLICA_ID = `${SERVICE_ENTITY_ID}-r1`;
const OPERATION_ID = 'op-runtime-create-lane';
const HANDLER_ADDRESS = `${NODE_ID}/service/runtime-service-handler`;
const RUNTIME_PACKAGE_ID = `service-package-${'c'.repeat(64)}`;
const RUNTIME_EXPORT_NAME = 'run';
const RUNTIME_COMPONENT_BYTES = Buffer.from(
  'formation-runtime-service-create-lane',
);
const RUNTIME_PAYLOAD_DIGEST = `sha256:${createHash('sha256')
  .update(RUNTIME_COMPONENT_BYTES)
  .digest('hex')}`;
const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 0,
  cpu_time_ms: 50,
  input_bytes: 4096,
  memory_bytes: 64 * 1024 * 1024,
  output_bytes: 4096,
  wall_time_ms: 100,
});
const RUNTIME_MANIFEST = Object.freeze({
  artifact: Object.freeze({
    digest: ARTIFACT_DIGEST,
    media_type: 'application/wasm',
    ref: 'registry.example.test/acme/orders:1.0.0',
    type: 'oci',
  }),
  capabilities: Object.freeze([]),
  exports: Object.freeze([Object.freeze({
    interface: 'request_v1',
    name: RUNTIME_EXPORT_NAME,
  })]),
  name: 'formation-runtime-service-create-lane',
  runtime: Object.freeze({kind: RUNTIME_KIND.WASM_COMPONENT}),
  schema_version: 3,
  version: '1.0.0',
});
const RUNTIME_MANIFEST_DIGEST = `sha256:${createHash('sha256')
  .update(canonicalJson(RUNTIME_MANIFEST))
  .digest('hex')}`;

const QUIET_LOGGER = Object.freeze({
  debug() {},
  error() {},
  info() {},
  warn() {},
});

function buildChurnOperation(index) {
  const partitionId = `movie-spread-p${index}`;
  return {
    operation_id: `op-spread-replace-${index}`,
    type: OperationType.REPLACE,
    partition_id: partitionId,
    replica_id: `${partitionId}-r2`,
    source_node_id: NODE_ID,
    // Same-node REPLACE/self-move churn is one of the ordinary consumers of
    // this lane. Keeping both owner fields local also makes the shared test
    // SQL fixture faithfully select the row despite its source/target AND
    // simplification of production's owner-query OR predicate.
    target_node_id: NODE_ID,
    status: 'creating',
    workflow_step: 'CREATING',
    created_at: FIXED_NOW_MS,
    updated_at: FIXED_NOW_MS,
    completed_at: null,
    error_message: null,
    steps_history: '[]',
    entity_type: EntityType.PARTITION,
    entity_id: partitionId,
  };
}

function attachServiceDefinition(cache) {
  const declaration = {
    budgets: RUNTIME_BUDGETS,
    capabilities: [],
    name: 'formation-runtime-service-create-lane',
    schema_version: 2,
    source: {kind: 'request', method: 'POST', path: '/orders'},
    target: {
      export_name: RUNTIME_EXPORT_NAME,
      manifest_digest: RUNTIME_MANIFEST_DIGEST,
      package_id: RUNTIME_PACKAGE_ID,
    },
  };
  const bindingDigest = deriveBindingDeclarationDigest(declaration);
  const definition = Object.freeze({
    service_id: SERVICE_ENTITY_ID,
    status: 'active',
    replica_count: 0,
    runtime_kind: RUNTIME_KIND.WASM_COMPONENT,
    runtime_ref: RUNTIME_REF,
    runtime_config: JSON.stringify({export_name: RUNTIME_EXPORT_NAME}),
    resource_budget: JSON.stringify(RUNTIME_BUDGETS),
    binding_version_id: BINDING_VERSION_ID,
    binding_digest: bindingDigest,
    binding_projection: JSON.stringify({
      binding_digest: bindingDigest,
      binding_version_id: BINDING_VERSION_ID,
      declaration,
      tenant_id: 'tenant-a',
    }),
  });
  const bindingRow = Object.freeze({
    binding_version_id: BINDING_VERSION_ID,
    source_kind: 'request',
  });
  const baseGet = cache.get.bind(cache);
  const baseFilter = cache.filter.bind(cache);
  cache.get = (tableName, key) => {
    if (
      tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS &&
      key === SERVICE_ENTITY_ID
    ) {
      return definition;
    }
    return baseGet(tableName, key);
  };
  cache.filter = (tableName, predicate) => {
    if (tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS) {
      return [definition].filter(predicate);
    }
    if (tableName === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) {
      return [bindingRow].filter(predicate);
    }
    return baseFilter(tableName, predicate);
  };
  cache.requestBindingDefinition = definition;
  return cache;
}

function createServicesProjectionOwner(cache) {
  return {
    async updateService(serviceId, _expectedIdentity, updateData) {
      if (!serviceId || !cache.get(SYSTEM_TABLE_NAME.SERVICES, serviceId)) {
        return {success: true, partitionResult: {affectedRows: 0}};
      }
      cache.merge(SYSTEM_TABLE_NAME.SERVICES, serviceId, updateData);
      return {success: true, partitionResult: {affectedRows: 1}};
    },
    async insertService(row) {
      cache.upsert(SYSTEM_TABLE_NAME.SERVICES, row);
      return {success: true, partitionResult: {affectedRows: 1}};
    },
    async removeService(serviceId) {
      cache.delete(SYSTEM_TABLE_NAME.SERVICES, serviceId);
      return {success: true, partitionResult: {affectedRows: 1}};
    },
    async getService(serviceId) {
      const row = cache.get(SYSTEM_TABLE_NAME.SERVICES, serviceId);
      return {success: true, rows: row ? [row] : []};
    },
  };
}

function waitForMatchingEvent(emitter, eventName, predicate) {
  return new Promise((resolve) => {
    const listener = (event) => {
      if (!predicate(event)) return;
      emitter.removeListener(eventName, listener);
      resolve(event);
    };
    emitter.on(eventName, listener);
  });
}

function createPlacementComponentRuntime() {
  const draining = new Set();
  const generations = new Map();
  const running = new Set();
  let nextGeneration = 1;
  return {
    beginDrain(serviceId) {
      if (running.has(serviceId)) {
        draining.add(serviceId);
      }
    },
    async health(serviceId) {
      return running.has(serviceId) && !draining.has(serviceId);
    },
    async invoke(serviceId) {
      throw new Error(
        `Placement component runtime double does not support invoke(${serviceId})`,
      );
    },
    isDraining(serviceId) {
      return draining.has(serviceId);
    },
    // The driver triggers the runtime's component derivation at prepare and
    // releases it at stop; this placement fake derives nothing.
    prepareComponent() {
      return Promise.resolve({files: {}, outcome: 'derived'});
    },
    releaseComponent() {},
    async shutdown() {
      running.clear();
      draining.clear();
      generations.clear();
    },
    async start(cell) {
      if (!running.has(cell.serviceId)) {
        draining.delete(cell.serviceId);
        const generation = nextGeneration;
        nextGeneration += 1;
        generations.set(
          cell.serviceId,
          `placement-generation-${generation}`,
        );
      }
      running.add(cell.serviceId);
    },
    async stop(serviceId) {
      running.delete(serviceId);
      draining.delete(serviceId);
      generations.delete(serviceId);
    },
    witness(serviceId) {
      if (!running.has(serviceId) || draining.has(serviceId)) {
        return null;
      }
      return Object.freeze({
        componentInvocationCount: 0,
        generation: generations.get(serviceId),
        serviceId,
      });
    },
  };
}

test('post-formation runtime-service create keeps its reserved admission turn ' +
  'while the shared empty-read backoff is armed', async (t) => {
  const coordinator = createTestCoordinator({
    cacheData: {replicaOperations: []},
    enableTimeouts: false,
    nodeId: NODE_ID,
  });
  coordinator.workflowOwner.incompleteOperationQueryEmptyBackoffMs = 60_000;
  coordinator.workflowOwner.lastEmptyIncompleteOperationQueryAtMs =
    FIXED_NOW_MS;

  try {
    await coordinator.ensureConcurrentOperationBudgetAllowed(
      OperationType.ADD,
      {
        entityId: SERVICE_ENTITY_ID,
        entityType: EntityType.RUNTIME_SERVICE,
        partitionId: SERVICE_ENTITY_ID,
      },
    );
    t.pass(
      'the genuine create reaches its authoritative reserved-slot read',
    );
  } finally {
    await coordinator.shutdown();
  }
});

async function assertOrdinaryChurnRemainsRejected(t, coordinator) {
  for (const partitionId of ['movie-spread-p4', 'movie-spread-p5']) {
    let rejection = null;
    try {
      await coordinator.ensureConcurrentOperationBudgetAllowed(
        OperationType.REPLACE,
        {
          partitionId,
          entityType: EntityType.PARTITION,
          entityId: partitionId,
        },
      );
    } catch (error) {
      rejection = error;
    }
    t.equal(
      rejection?.rebalanceSkipReason,
      REBALANCER_SKIP_REASON.BUDGET_EXCEEDED,
      `${partitionId} churn cannot consume the runtime-placement slot`,
    );
  }
}

async function runPlacementScenario(t, finiteAuthorityFailure = false) {
  const originalDateNow = Date.now;
  const authority = {held: finiteAuthorityFailure, reads: 0, now: FIXED_NOW_MS};
  Date.now = () => authority.now;

  let coordinator = null;
  let messageRouter = null;
  let placementOwner = null;
  let runtimeServiceHandler = null;

  try {
    const systemTableCache = attachServiceDefinition(createMockCache({
      nodes: [{
        node_id: NODE_ID,
        status: 'active',
        connection_state: 'ready',
        ready_lease_expires_at: FIXED_NOW_MS + 60_000,
      }],
      replicaOperations: [1, 2, 3].map(buildChurnOperation),
    }));
    const cdcIntegrationService = {
      async insertSystemTableRow() {
        return {success: true, partitionResult: {affectedRows: 1}};
      },
      async updateSystemTableRow() {
        return {success: true, partitionResult: {affectedRows: 1}};
      },
    };
    const controlPlaneReadinessService =
      createMockControlPlaneReadinessService({systemTableCache});
    controlPlaneReadinessService.membershipPublicationService = {
      getLatestClusterPublicationSync() {
        return {
          status: 'PUBLISHED',
          priorityPartitionSummary: {satisfied: false},
        };
      },
    };

    messageRouter = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: NODE_ID, inProcess: true});
    await messageRouter.initialize({startServer: false});
    messageRouter.logger = QUIET_LOGGER;

    const deliveries = [];
    const realDeliver = messageRouter.deliver.bind(messageRouter);
    messageRouter.deliver = async (target, request, options) => {
      deliveries.push({target, request, options});
      return realDeliver(target, request, options);
    };

    coordinator = createTestCoordinator({
      nodeId: NODE_ID,
      systemTableCache,
      cdcIntegrationService,
      messageRouter,
      controlPlaneReadinessService,
      enableTimeouts: false,
      ...controlledRetryScheduler(finiteAuthorityFailure),
    });
    coordinator.config.maxConcurrentAdds = 5;
    coordinator.isPlacementAdmissionManagedEntityType = () => false;
    coordinator.logger = QUIET_LOGGER;
    coordinator.workflowOwner.logger = QUIET_LOGGER;

    t.equal(
      coordinator.getReservedPriorityRecoveryAddSlots({
        partitionId: SERVICE_ENTITY_ID,
      }),
      1,
      'unsatisfied priority recovery holds one global ADD slot',
    );
    t.equal(
      coordinator.getConcurrentAddBudgetLimit({
        partitionId: SERVICE_ENTITY_ID,
      }),
      4,
      'four non-priority ADD slots remain after the recovery reservation',
    );
    t.equal(
      await coordinator.getConcurrentAddCount({
        partitionId: SERVICE_ENTITY_ID,
      }),
      3,
      'the authoritative budget owner observes all three churn operations',
    );
    t.equal(
      await coordinator.canStartAddOperation({
        partitionId: 'movie-spread-boundary',
        isRuntimeServicePlacement: false,
      }),
      false,
      'the real admission helper closes the ordinary lane at that boundary',
    );

    await assertOrdinaryChurnRemainsRejected(t, coordinator);

    await coordinator.ensureConcurrentOperationBudgetAllowed(
      OperationType.REPLACE,
      {
        partitionId: SERVICE_ENTITY_ID,
        entityType: EntityType.RUNTIME_SERVICE,
        entityId: SERVICE_ENTITY_ID,
      },
    );
    t.pass(
      'runtime affinity REPLACE reaches the same reserved placement lane as ADD',
    );

    const loadedArtifactTargets = [];
    const wasmDriver = new WasmComponentDriver({
      artifactLoader: async (target) => {
        loadedArtifactTargets.push(target);
        return {
          artifactDigest: ARTIFACT_DIGEST,
          bytes: RUNTIME_COMPONENT_BYTES,
          manifest: RUNTIME_MANIFEST,
          manifestDigest: RUNTIME_MANIFEST_DIGEST,
          packageId: RUNTIME_PACKAGE_ID,
          payloadDigest: RUNTIME_PAYLOAD_DIGEST,
        };
      },
      componentRuntime: createPlacementComponentRuntime(),
    });
    const runtimeDriverRegistry = new RuntimeDriverRegistry();
    runtimeDriverRegistry.register(wasmDriver);
    runtimeDriverRegistry.freeze();

    const runtimeLifecycle =
      new ServiceRuntimeLifecycle(runtimeDriverRegistry);

    const servicesProjectionOwner =
      createServicesProjectionOwner(systemTableCache);
    let resolveActiveProjection;
    const activeProjection = new Promise((resolve) => {
      resolveActiveProjection = resolve;
    });
    runtimeLifecycle.setStateProjectionWriter(async (serviceId, stateRow) => {
      await projectRuntimeReplicaServicesRow(
        servicesProjectionOwner,
        NODE_ID,
        serviceId,
        stateRow,
      );
      if (stateRow.status === RUNTIME_REPLICA_STATUS.ACTIVE) {
        resolveActiveProjection({serviceId, stateRow});
      }
    });

    const serviceLifecycleManager = new ServiceLifecycleManager({
      logger: QUIET_LOGGER,
    });
    serviceLifecycleManager.registerAdapter(new RuntimeServiceAdapter({
      serviceRuntimeLifecycle: runtimeLifecycle,
    }));

    ({runtimeServiceHandler} = RuntimeServiceHandlerSetup.create({
      nodeId: NODE_ID,
      messageRouter,
      cdcIntegrationService,
      systemTableCache,
      serviceLifecycleManager,
      executorOutcomeEmitter: coordinator.executorOutcomeEmitter,
      controlPlaneSystemTableGateway: {
        async readAuthoritativeRows(table, _sql, [id]) {
          authority.reads++;
          if (authority.held) throw new Error('finite definition authority failure');
          const row = systemTableCache.get(table, id);
          return {success: true, rows: row ? [row] : []};
        },
      },
    }));
    runtimeServiceHandler.logger = QUIET_LOGGER;

    let runtimeRebalancer = null;
    placementOwner = new RuntimeServiceRebalancerOwner({
      nodeId: NODE_ID,
      systemTableCache,
      cdcIntegrationService,
      tablePolicyService: {},
      messageRouter,
      rebalanceCoordinator: coordinator,
      serviceDefinitionsOwner: {
        reconcileRequestBinding: async () => ({
          serviceDefinition: systemTableCache.requestBindingDefinition,
        }),
      },
      createRebalancer: (options) => {
        runtimeRebalancer = createTestRebalancer({
          ...options,
          controlPlaneReadinessService,
          nowFn: () => FIXED_NOW_MS,
        });
        runtimeRebalancer.logger = QUIET_LOGGER;
        return runtimeRebalancer;
      },
    });
    placementOwner.setLeader(true);
    await placementOwner.waitForBindingRefresh();
    t.ok(runtimeRebalancer,
      'the request lineage is admitted by the existing placement owner');
    t.equal(runtimeRebalancer.entityId, SERVICE_ENTITY_ID,
      'the placement owner preserves the deterministic Binding service id');
    t.equal(runtimeRebalancer.entityType, EntityType.RUNTIME_SERVICE,
      'the placement owner uses the shared runtime_service rebalancer');
    t.equal(
      REQUEST_CELL_PLACEMENT_SCENARIO,
      'minimal-deployment-request-cell-placement',
      'the production-path proof is bound to the named Quest scenario',
    );

    const createOperation = coordinator.createOperation.bind(coordinator);
    coordinator.createOperation = (move) => createOperation({
      ...move,
      operationIntentId: OPERATION_ID,
    });

    const moveResult = await runtimeRebalancer.executeMoveViaCoordinator({
      type: MoveType.ADD,
      partitionId: SERVICE_ENTITY_ID,
      entityType: EntityType.RUNTIME_SERVICE,
      entityId: SERVICE_ENTITY_ID,
      nodeId: NODE_ID,
      replicaId: REPLICA_ID,
    });

    t.equal(moveResult.success, true,
      'runtime-service ADD is scheduled through UnifiedRebalancer');
    t.equal(moveResult.operationId, OPERATION_ID,
      'the real coordinator returns the fixed operation identity');

    const persistedRow = systemTableCache.get(
      SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
      OPERATION_ID,
    );
    t.ok(persistedRow, 'the coordinator persisted a replica_operations row');
    t.equal(persistedRow.entity_type, EntityType.RUNTIME_SERVICE,
      'persistence preserves the runtime-service entity type');
    t.equal(persistedRow.entity_id, SERVICE_ENTITY_ID,
      'persistence preserves the runtime-service entity identity');
    t.equal(persistedRow.replica_id, REPLICA_ID,
      'persistence preserves the canonical replica identity');
    t.equal(persistedRow.created_at, FIXED_NOW_MS,
      'operation persistence uses the deterministic timestamp');

    const persistedOperation = coordinator.rowToOperation(persistedRow);
    t.equal(persistedOperation.entityType, EntityType.RUNTIME_SERVICE,
      'the real row translator restores runtime-service dispatch routing');

    const operationCompleted = waitForMatchingEvent(
      coordinator,
      REBALANCE_COORDINATOR_EVENT.OPERATION_COMPLETED,
      (event) => event?.operation?.operationId === OPERATION_ID,
    );
    const dispatchResult = await coordinator.dispatchOperation(persistedRow);
    t.equal(dispatchResult.success, true,
      'public coordinator dispatch accepts the runtime create');

    if (finiteAuthorityFailure) {
      await releaseThroughRetainedRetry(t, {
        coordinator, authority, systemTableCache, loadedArtifactTargets, deliveries,
      });
    }

    const projected = await activeProjection;
    const completed = await operationCompleted;
    t.equal(loadedArtifactTargets.length, 1,
      'the placed request lineage loads its pinned Artifact once');
    t.equal(loadedArtifactTargets[0].packageId, RUNTIME_PACKAGE_ID,
      'the runtime owner receives the immutable Binding package identity');
    t.equal(projected.serviceId, REPLICA_ID,
      'real runtime lifecycle projects the replica identity ACTIVE');
    t.equal(completed.operation.workflowStep, 'ACTIVE',
      'executor outcome completes the coordinator-owned workflow');

    t.equal(deliveries[0].target, HANDLER_ADDRESS,
      'dispatch targets the registered runtime-service handler');
    t.equal(
      deliveries[0].request.type,
      ReplicaOperationMessageType.CREATE_REPLICA,
      'dispatch uses the real CREATE_REPLICA envelope',
    );

    const localReplica = runtimeServiceHandler.getLocalReplica(REPLICA_ID);
    t.equal(localReplica?.status, ReplicaStatus.ACTIVE,
      'the real runtime handler materializes an active local replica');

    const servicesRow = systemTableCache.get(
      SYSTEM_TABLE_NAME.SERVICES,
      REPLICA_ID,
    );
    t.equal(servicesRow?.service_type, EntityType.RUNTIME_SERVICE,
      'authoritative services projection records runtime_service');
    t.equal(servicesRow?.node_id, NODE_ID,
      'authoritative services projection records the target node');
    t.equal(servicesRow?.status, RUNTIME_REPLICA_STATUS.ACTIVE,
      'authoritative services projection reaches ACTIVE');

    const currentReplicas = runtimeRebalancer.getCurrentReplicas();
    t.equal(currentReplicas.length, 1,
      'UnifiedRebalancer now observes replicas > 0');
    t.equal(currentReplicas[0].service_id, REPLICA_ID,
      'the observed replica is the dispatched canonical replica');
    assertDeliveryAndRetryCompletion(t, {
      finiteAuthorityFailure, authority, systemTableCache, coordinator, deliveries,
    });
  } finally {
    if (placementOwner) placementOwner.shutdown();
    if (runtimeServiceHandler && messageRouter) {
      runtimeServiceHandler.unregisterFromRouter(messageRouter);
    }
    if (coordinator) await coordinator.shutdown();
    if (messageRouter) await messageRouter.shutdown();
    Date.now = originalDateNow;
  }

  t.end();
}

function controlledRetryScheduler(finiteAuthorityFailure) {
  return finiteAuthorityFailure ? {
    setTimeoutFn: (callback, delay) => ({callback, delay}),
    clearTimeoutFn() {},
  } : {};
}

function assertDeliveryAndRetryCompletion(t, {
  finiteAuthorityFailure, authority, systemTableCache, coordinator, deliveries,
}) {
  t.equal(deliveries.length, finiteAuthorityFailure ? 2 : 1,
    finiteAuthorityFailure ? 'the retained owner retries the same create once' :
      'the coordinator performs one runtime create delivery');
  if (!finiteAuthorityFailure) return;
  t.equal(authority.reads, 2, 'one authority read per owner-dispatched attempt');
  const terminal = systemTableCache.get(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, OPERATION_ID);
  t.equal(terminal.workflow_step, 'ACTIVE', 'the durable operation reaches ACTIVE');
  t.ok(terminal.completed_at, 'the durable operation records completion');
  t.equal(coordinator.workflowOwner.transitionRetryTimerByOperationId.size, 0,
    'the retry timer obligation drains');
  t.equal(coordinator.workflowOwner.transitionRetryOperationSnapshotByOperationId.size, 0,
    'retained operation retry custody drains');
  t.same(deliveries.map(({request}) => request.operationId), [OPERATION_ID, OPERATION_ID],
    'retry preserves the operation identity');
  t.same(deliveries.map(({request}) => request.replicaId), [REPLICA_ID, REPLICA_ID],
    'retry preserves the replica identity');
}

async function releaseThroughRetainedRetry(t, {
  coordinator, authority, systemTableCache, loadedArtifactTargets, deliveries,
}) {
  const owner = coordinator.workflowOwner;
  for (let turn = 0;
    turn < 20 && !owner.transitionRetryTimerByOperationId.has(OPERATION_ID); turn++) {
    await nextTurn();
  }
  const timer = owner.transitionRetryTimerByOperationId.get(OPERATION_ID);
  t.ok(timer?.callback, 'the actual workflow owner retains its transition retry');
  if (!timer?.callback) throw new Error('required retained transition retry missing');
  const held = systemTableCache.get(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, OPERATION_ID);
  t.equal(held.workflow_step, 'CREATING', 'finite refusal retains the durable creating step');
  t.equal(held.completed_at, null, 'finite refusal cannot terminally complete the operation');
  t.equal(loadedArtifactTargets.length, 0, 'no Artifact load while authority is unavailable');
  t.equal(authority.reads, 1, 'the held attempt consumed one authority read');
  authority.held = false;
  // Controlled scheduler negative: releasing the read alone does not run the
  // retained callback. No handler or durable terminal-state write drives progress.
  for (let turn = 0; turn < 20; turn++) await nextTurn();
  t.equal(deliveries.length, 1, 'withheld callback prevents resumed dispatch in the declared window');
  t.equal(loadedArtifactTargets.length, 0, 'withheld callback prevents runtime progress');
  t.equal(systemTableCache.get(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, OPERATION_ID).completed_at,
    null, 'withheld callback leaves the original operation nonterminal');
  authority.now += timer.delay;
  await timer.callback();
}

test('formation runtime-service create lane survives sustained REPLACE churn ' +
  'and reaches the authoritative replica read model', async (t) => {
  await runPlacementScenario(t);
});

test('the retained coordinator callback resumes runtime placement after finite authority refusal',
  async (t) => {
    await runPlacementScenario(t, true);
  });

/**
 * Deterministic correctness proof for canonical Layer 3 placement admission
 * ownership (Step 02 / Bug #3):
 *
 * Exercises real `decidePlacementAdmission` (replica_operations-p1 SQLite
 * apply) + real `RebalanceCoordinator` + real `RuntimeServiceRebalancerOwner`
 * + real `UnifiedRebalancer` + real `SystemTableCache` deploying all 5
 * Scenario B Bindings (1 request + 4 call, 3 replicas each = 15 runtime-service
 * ADDs across 3 nodes) concurrently while 15+ adaptive partition split/rebalance
 * copies remain active.
 *
 * Also proves:
 *  - Per-target runtime-service activation bound (`K_TGT = 3`,
 *    `RUNTIME_TARGET_AT_CAPACITY`), isolation from partition copy slots, and
 *    event-driven wake via `REPLICA_OPERATIONS` terminal transitions.
 *  - `REMOVE` and `KIND.FOUND` are never blocked by copy or runtime-service
 *    capacity saturation.
 *  - Fail-closed negative witnesses for `getConcurrentRemoveCount`,
 *    `queryIncompleteOperations`, and `getOrdinaryPriorityRecoverySerialGateSnapshot`.
 */

import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';

import {RuntimeServiceRebalancerOwner} from
  '../../src/bootstrap/shared/runtime-service-rebalancer-setup.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {CDC_OPERATION, WORKFLOW_STEP} from '../../src/constants/index.js';
import {RUNTIME_KIND} from '../../src/constants/runtime.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../../src/control-plane/control-plane-readiness-constants.js';
import {
  canonicalJson,
  deriveBindingDeclarationDigest,
} from '../../src/control-plane/owners/deployment-binding-contract.js';
import {deriveRequestServiceDefinitionId} from
  '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {buildReplicaInventorySnapshot} from
  '../../src/rebalancer/replica-inventory.js';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  INCOMPLETE_OPERATION_OBSERVATION_STATE,
  ReplicaOperationRepository,
} from '../../src/rebalancer/replica-operation-repository.js';
import {REPLICA_OPERATION_REPOSITORY_ERROR_CODE} from
  '../../src/rebalancer/replica-operation-repository-constants.js';
import {RUNTIME_TARGET_CLAIMS, runtimeTargetClaimsDigest} from
  '../../src/partition/partition-placement-admission-identity.js';
import {
  PLACEMENT_CLASS,
  PLACEMENT_COPY_CAPACITY,
  PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL,
  PLACEMENT_RUNTIME_SERVICE_CAPACITY,
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  buildPlacementAdmissionStatement,
  canonicalPlacementStatement,
} from '../../src/rebalancer/replica-placement-owner-admission-statement.js';
import {REBALANCER_SKIP_REASON} from '../../src/rebalancer/rebalancer-constants.js';
import {
  EntityType,
  MoveType,
  NodeStatus,
  TriggerType,
  UnifiedRebalancer,
} from '../../src/rebalancer/unified-rebalancer.js';
import {
  admitOnLeader,
  foundingStatement,
  ledgerRows,
  onLedgerLeader,
  stepLedgerRow,
} from '../partition/placement-admission-fixture.js';
import {
  attachAutoCommitLoop,
  createCoordinatorWithLedger,
} from '../partition/placement-create-with-ledger-fixture.js';
import {
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {unavailableRetainedRepairPorts} from
  '../test-helpers/retained-repair-ports.js';
import {
  createMockCdcService,
  createMockControlPlaneReadinessService,
  createMockControlPlaneSystemTableGateway,
  createMockCoordinator,
  createMockMessageRouter,
  createMockPolicyService,
  createObservationOnlyMutationPort,
  createTestCoordinator,
} from './test-helpers.js';

const CLUSTER_NODES = Object.freeze(['node-a', 'node-b', 'node-c']);
const ADAPTIVE_SPLIT_COPY_COUNT = 16;
const ADAPTIVE_COPY_LIMITS = Object.freeze({K_SRC: 8, K_TGT: 6});
const FORMATION_LATCH_EPOCH = 4;
const MEMBERSHIP_EPOCH = 7;
const FIXED_NOW_MS = 1_900_000_000_000;
const SCENARIO_B_BINDINGS = Object.freeze([
  Object.freeze({
    name: 'scenario-b-http-gateway',
    sourceKind: 'request',
    source: Object.freeze({kind: 'request', method: 'POST', path: '/api/orders'}),
    exportName: 'handle-request',
  }),
  Object.freeze({
    name: 'scenario-b-pricing-call',
    sourceKind: 'call',
    source: Object.freeze({kind: 'call', name: 'pricing'}),
    exportName: 'price-order',
  }),
  Object.freeze({
    name: 'scenario-b-inventory-call',
    sourceKind: 'call',
    source: Object.freeze({kind: 'call', name: 'inventory'}),
    exportName: 'reserve-stock',
  }),
  Object.freeze({
    name: 'scenario-b-payment-call',
    sourceKind: 'call',
    source: Object.freeze({kind: 'call', name: 'payment'}),
    exportName: 'authorize-payment',
  }),
  Object.freeze({
    name: 'scenario-b-audit-call',
    sourceKind: 'call',
    source: Object.freeze({kind: 'call', name: 'audit'}),
    exportName: 'record-audit',
  }),
]);
const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 0,
  cpu_time_ms: 50,
  input_bytes: 4096,
  memory_bytes: 64 * 1024 * 1024,
  output_bytes: 4096,
  wall_time_ms: 100,
});
const QUIET_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

beforeEach(() => {
  resetFixtureSingletons();
  ConfigurationManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: CLUSTER_NODES[0]},
    logging: {level: 'error'},
  });
  LoggingService.resetInstance();
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(clearFixtureSingletons);

function buildBindingFixture(spec, ordinal) {
  const hex = String(ordinal + 1).repeat(64).slice(0, 64);
  const bindingVersionId = `binding-version-${hex}`;
  const serviceId = deriveRequestServiceDefinitionId(bindingVersionId);
  const artifactDigest = `sha256:${String((ordinal + 3) % 9 + 1).repeat(64)}`;
  const packageId = `service-package-${hex}`;
  const manifest = {
    artifact: {
      digest: artifactDigest,
      media_type: 'application/wasm',
      ref: `registry.example.test/acme/${spec.name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{
      interface: spec.sourceKind === 'request' ? 'request_v1' : 'call_v1',
      name: spec.exportName,
    }],
    name: spec.name,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const manifestDigest = `sha256:${createHash('sha256')
    .update(canonicalJson(manifest))
    .digest('hex')}`;
  const declaration = {
    budgets: RUNTIME_BUDGETS,
    capabilities: [],
    name: spec.name,
    schema_version: 2,
    source: spec.source,
    target: {
      export_name: spec.exportName,
      manifest_digest: manifestDigest,
      package_id: packageId,
    },
  };
  const bindingDigest = deriveBindingDeclarationDigest(declaration);
  const serviceDefinition = Object.freeze({
    service_id: serviceId,
    status: 'active',
    replica_count: 0,
    runtime_kind: RUNTIME_KIND.WASM_COMPONENT,
    runtime_ref: `registry.example.test/acme/${spec.name}:1.0.0@${artifactDigest}`,
    runtime_config: JSON.stringify({export_name: spec.exportName}),
    resource_budget: JSON.stringify(RUNTIME_BUDGETS),
    binding_version_id: bindingVersionId,
    binding_digest: bindingDigest,
    binding_projection: JSON.stringify({
      binding_digest: bindingDigest,
      binding_version_id: bindingVersionId,
      declaration,
      tenant_id: 'tenant-scenario-b',
    }),
  });
  const bindingRow = Object.freeze({
    binding_version_id: bindingVersionId,
    source_kind: spec.sourceKind,
  });
  return {serviceId, serviceDefinition, bindingRow};
}

function buildClusterReadiness(systemTableCache, nodeIds) {
  const readinessByNodeId = Object.fromEntries(nodeIds.map((nodeId) => [
    nodeId,
    {
      nodeId,
      dimensions: {
        [CONTROL_PLANE_READINESS_DIMENSION.PROCESS_ALIVE]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.CLUSTER_MEMBER_HEALTHY]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.ROUTING_READY]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.LOAD_READY]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.PLACEMENT_ELIGIBLE]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_WRITABLE]: true,
        [CONTROL_PLANE_READINESS_DIMENSION.METADATA_PUBLICATION_HEALTHY]: true,
      },
    },
  ]));
  const livenessProjectionByNodeId = Object.fromEntries(
    nodeIds.map((nodeId) => [nodeId, Object.freeze({readyNow: true})]),
  );
  const readiness = createMockControlPlaneReadinessService({
    systemTableCache,
    readinessByNodeId,
    livenessProjectionByNodeId,
    now: () => FIXED_NOW_MS,
  });
  const baseAnswerCommittedNodes =
    readiness.answerCommittedNodes.bind(readiness);
  readiness.answerCommittedNodes = () => ({
    ...baseAnswerCommittedNodes(),
    formation: {state: 'FORMED', latchEpoch: FORMATION_LATCH_EPOCH},
  });
  readiness.membershipPublicationService = {
    getLatestClusterPublicationSync: () => ({
      status: 'PUBLISHED',
      publicationEpoch: MEMBERSHIP_EPOCH,
      publishedActiveNodeIds: [...nodeIds],
      priorityPartitionSummary: {satisfied: true},
    }),
    getLatestPublishedClusterPublicationSync: () => ({
      status: 'PUBLISHED',
      publicationEpoch: MEMBERSHIP_EPOCH,
      publishedActiveNodeIds: [...nodeIds],
      priorityPartitionSummary: {satisfied: true},
    }),
  };
  return readiness;
}

function buildAuthoritativeServicesGateway(cache) {
  return createMockControlPlaneSystemTableGateway({
    async executeQuery(sql, params = []) {
      const text = String(sql || '');
      if (text.includes('FROM services')) {
        const rows = cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || [];
        if (params.length >= 2) {
          const [serviceType, entityId] = params;
          return {
            success: true,
            rows: rows.filter(
              (row) =>
                row.service_type === serviceType &&
                (row.partition_id === entityId ||
                  String(row.service_id || '').startsWith(`${entityId}-`)),
            ),
          };
        }
        return {success: true, rows};
      }
      return {success: true, rows: []};
    },
  });
}

function seedNodesInCache(cache, nodeIds) {
  for (const nodeId of nodeIds) {
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.NODES, CDC_OPERATION.UPSERT, {
      node_id: nodeId,
      status: NodeStatus.ACTIVE,
      connection_state: 'ready',
      ready_lease_expires_at: FIXED_NOW_MS + 60_000,
    });
  }
}

async function seedAdaptivePartitionSplitCopies(leader, proposed, count, nodeIds) {
  const copyOpIds = [];
  for (let i = 0; i < count; i += 1) {
    const source = nodeIds[i % nodeIds.length];
    const target = nodeIds[(i + 1) % nodeIds.length];
    const partitionId = `adaptive-split-p${i + 1}`;
    const statement = buildPlacementAdmissionStatement(
      {
        partitionId,
        placementClass: PLACEMENT_CLASS.USER,
        repair: false,
        move: {
          type: OperationType.ADD,
          targetNodeId: target,
          copySourceNodeId: source,
        },
      },
      {
        sourceNodeId: source,
        repairWaitingSourceNodeIds: new Set(),
        formationLatchEpoch: FORMATION_LATCH_EPOCH,
        membershipPublicationEpoch: MEMBERSHIP_EPOCH,
        positions: {ledgerAppliedIndex: i + 1},
        kSrc: ADAPTIVE_COPY_LIMITS.K_SRC,
        kTgt: ADAPTIVE_COPY_LIMITS.K_TGT,
      },
    );
    const admitted = await admitOnLeader(
      leader,
      proposed,
      `adaptive-split-copy-${i + 1}`,
      statement,
    );
    assert.equal(
      admitted.answer.placementResult.outcome,
      PLACEMENT_OUTCOME.ADMITTED,
      `split copy ${i + 1} should admit under adaptive copy limits`,
    );
    copyOpIds.push(admitted.answer.placementResult.operationIds[0]);
  }
  return copyOpIds;
}

function mirrorLedgerRowToCache(cache, row) {
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    CDC_OPERATION.UPSERT,
    {...row},
  );
}

function completeRuntimeAddOnLedgerAndCache(leader, cache, operationRow) {
  assert.equal(
    stepLedgerRow(leader, operationRow.operation_id, WORKFLOW_STEP.ACTIVE),
    null,
  );
  const completedRow = leader.db
    .prepare('SELECT * FROM replica_operations WHERE operation_id = ?')
    .get(operationRow.operation_id);
  cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, {
    service_id: operationRow.replica_id,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    partition_id: operationRow.entity_id,
    node_id: operationRow.target_node_id,
    status: ReplicaStatus.ACTIVE,
  });
  mirrorLedgerRowToCache(cache, completedRow);
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('Scenario B: all 5 Bindings (1 request + 4 call, 15/15 replicas) converge ' +
  'during 16 active adaptive partition split copies with zero starvation', () =>
  onLedgerLeader(async (leader, proposed) => {
    const splitCopyIds = await seedAdaptivePartitionSplitCopies(
      leader,
      proposed,
      ADAPTIVE_SPLIT_COPY_COUNT,
      CLUSTER_NODES,
    );
    assert.equal(splitCopyIds.length, ADAPTIVE_SPLIT_COPY_COUNT);

    const stopAutoCommit = attachAutoCommitLoop(leader, proposed);
    const coordinator = createCoordinatorWithLedger(leader);
    const cache = coordinator.systemTableCache;
    seedNodesInCache(cache, CLUSTER_NODES);
    for (const row of ledgerRows(leader)) {
      mirrorLedgerRowToCache(cache, row);
    }

    const readiness = buildClusterReadiness(cache, CLUSTER_NODES);
    const mockCollaborators = createMockCoordinator({
      controlPlaneReadinessService: readiness,
    });
    coordinator.controlPlaneReadinessService = readiness;
    coordinator.controlPlaneSystemTableGateway =
      buildAuthoritativeServicesGateway(cache);
    coordinator.replicaInventoryBuilder = buildReplicaInventorySnapshot;
    coordinator.storageAccountingService =
      mockCollaborators.storageAccountingService;
    coordinator.storageAdmissionService =
      mockCollaborators.storageAdmissionService;
    coordinator.getMoveSafetyError = () => null;
    coordinator.logger = QUIET_LOGGER;

    const bindingFixtures = SCENARIO_B_BINDINGS.map(buildBindingFixture);
    const definitionByBindingId = new Map(
      bindingFixtures.map((fixture) => [
        fixture.bindingRow.binding_version_id,
        fixture.serviceDefinition,
      ]),
    );
    for (const fixture of bindingFixtures) {
      cache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
        CDC_OPERATION.UPSERT,
        fixture.bindingRow,
      );
      cache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
        CDC_OPERATION.UPSERT,
        fixture.serviceDefinition,
      );
    }

    const ownedRebalancers = new Map();
    const skipReasons = [];
    const owner = new RuntimeServiceRebalancerOwner({
      nodeId: CLUSTER_NODES[0],
      systemTableCache: cache,
      cdcIntegrationService: createMockCdcService(),
      tablePolicyService: createMockPolicyService(),
      messageRouter: createMockMessageRouter(),
      rebalanceCoordinator: coordinator,
      serviceDefinitionsOwner: {
        async reconcileRequestBinding(bindingRow) {
          return {
            serviceDefinition: definitionByBindingId.get(
              bindingRow.binding_version_id,
            ),
          };
        },
      },
      createRebalancer: (opts) => {
        const rebalancer = new UnifiedRebalancer({
          ...opts,
          controlPlaneReadinessService: readiness,
          sqlQueryEngine: {
            async executeQuery(sql) {
              const text = String(sql || '');
              if (text.includes('config_value') || text.includes('COUNT(*)')) {
                throw new Error('Layer 1 global SQL budget query must never run');
              }
              return {success: true, rows: []};
            },
          },
          controlPlaneSystemTableGateway: {
            async readAuthoritativeRows(tableName, sql) {
              const text = String(sql || '');
              if (
                tableName === SYSTEM_TABLE_NAME.CONFIG ||
                text.includes('COUNT(*)')
              ) {
                throw new Error('Layer 1 global gateway budget read must never run');
              }
              return {success: true, rows: []};
            },
            async executeQuery(sql) {
              const text = String(sql || '');
              if (text.includes('config_value') || text.includes('COUNT(*)')) {
                throw new Error('Layer 1 global gateway query must never run');
              }
              return {success: true, rows: []};
            },
          },
          nowFn: () => FIXED_NOW_MS,
        });
        rebalancer.logger = QUIET_LOGGER;
        rebalancer.interBatchDelayMs = 0;
        rebalancer.lastStateChangeTime = 0;
        rebalancer.clusterReadinessConfirmed = true;
        rebalancer.isStabilized = () => true;
        rebalancer.enqueueRebalanceCheck = () => true;
        ownedRebalancers.set(opts.entityId, rebalancer);
        return rebalancer;
      },
    });
    owner.logger = QUIET_LOGGER;

    try {
      owner.setLeader(true);
      await owner.waitForBindingRefresh();
      assert.equal(
        ownedRebalancers.size,
        SCENARIO_B_BINDINGS.length,
        'owner starts one UnifiedRebalancer for each of the 5 Scenario B Bindings',
      );

      let peakRuntimePerTarget = 0;
      for (let round = 0; round < 12; round += 1) {
        const roundResults = await Promise.all(
          [...ownedRebalancers.values()].map((rebalancer) =>
            rebalancer.rebalance(TriggerType.PERIODIC)),
        );
        for (const result of roundResults) {
          if (result.skipped && result.reason) {
            skipReasons.push(result.reason);
          }
        }

        const pendingRuntimeRows = ledgerRows(leader).filter(
          (row) =>
            row.entity_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
            row.workflow_step === WORKFLOW_STEP.PENDING,
        );
        for (const nodeId of CLUSTER_NODES) {
          const countOnNode = pendingRuntimeRows.filter(
            (row) => row.target_node_id === nodeId,
          ).length;
          peakRuntimePerTarget = Math.max(peakRuntimePerTarget, countOnNode);
          assert.ok(
            countOnNode <= PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
            `concurrent runtime activations on ${nodeId} (${countOnNode}) must ` +
              `never exceed K_TGT (${PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT})`,
          );
        }
        if (pendingRuntimeRows.length === 0) {
          break;
        }
        for (const row of pendingRuntimeRows) {
          completeRuntimeAddOnLedgerAndCache(leader, cache, row);
        }
      }

      // All 16 adaptive partition split copies remained active throughout!
      const stillActiveSplitCopies = ledgerRows(leader).filter(
        (row) =>
          row.entity_type === UNIFIED_SERVICE_TYPE.PARTITION &&
          row.workflow_step === WORKFLOW_STEP.PENDING,
      );
      assert.equal(
        stillActiveSplitCopies.length,
        ADAPTIVE_SPLIT_COPY_COUNT,
        'all 16 partition split copies remained in-flight while runtime services deployed',
      );

      // Zero BUDGET_EXCEEDED starvation!
      assert.equal(
        skipReasons.includes(REBALANCER_SKIP_REASON.BUDGET_EXCEEDED),
        false,
        'runtime services must never suffer Layer 1 BUDGET_EXCEEDED starvation',
      );
      assert.ok(
        peakRuntimePerTarget >= 1 &&
          peakRuntimePerTarget <= PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
        'per-target runtime activations stayed strictly within K_TGT',
      );

      // Every one of the 5 Bindings converged to 3/3 active replicas across 3 distinct nodes!
      let totalActiveRuntimeReplicas = 0;
      for (const fixture of bindingFixtures) {
        const rebalancer = ownedRebalancers.get(fixture.serviceId);
        const replicas = rebalancer.getCurrentReplicas().filter(
          (row) => row.status === ReplicaStatus.ACTIVE,
        );
        const distinctNodes = new Set(replicas.map((row) => row.node_id));
        assert.equal(
          replicas.length,
          3,
          `${fixture.serviceId} must converge to 3/3 active replicas`,
        );
        assert.equal(
          distinctNodes.size,
          3,
          `${fixture.serviceId} must spread across all 3 distinct nodes`,
        );
        totalActiveRuntimeReplicas += replicas.length;
      }
      assert.equal(
        totalActiveRuntimeReplicas,
        15,
        'all 5 Scenario B Bindings converged to 15/15 active replicas',
      );

      const runtimeLedgerRows = ledgerRows(leader).filter(
        (row) => row.entity_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      );
      assert.equal(runtimeLedgerRows.length, 15);
      assert.ok(
        runtimeLedgerRows.every((row) => row.operation_id.startsWith('pl-')),
        'every runtime-service ADD went through canonical Layer 3 PLACEMENT_ADMIT',
      );
    } finally {
      owner.shutdown();
      await stopAutoCommit();
    }
  }));

test('per-target runtime activation cap enforces RUNTIME_TARGET_AT_CAPACITY ' +
  'and wakes waiting rebalancers via REPLICA_OPERATIONS completion', () =>
  onLedgerLeader(async (leader, proposed) => {
    // Saturate node-b partition copy slots first (K_TGT = 3).
    for (let i = 0; i < PLACEMENT_COPY_CAPACITY.K_TGT; i += 1) {
      const copyStmt = buildPlacementAdmissionStatement(
        {
          partitionId: `sat-part-p${i + 1}`,
          placementClass: PLACEMENT_CLASS.USER,
          repair: false,
          move: {
            type: OperationType.ADD,
            targetNodeId: 'node-b',
            copySourceNodeId: 'node-a',
          },
        },
        {
          sourceNodeId: 'node-a',
          repairWaitingSourceNodeIds: new Set(),
          formationLatchEpoch: FORMATION_LATCH_EPOCH,
          membershipPublicationEpoch: MEMBERSHIP_EPOCH,
          positions: {ledgerAppliedIndex: i + 1},
          kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
          kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
        },
      );
      const res = await admitOnLeader(leader, proposed, `sat-copy-${i + 1}`, copyStmt);
      assert.equal(res.answer.placementResult.outcome, PLACEMENT_OUTCOME.ADMITTED);
    }

    const stopAutoCommit = attachAutoCommitLoop(leader, proposed);
    const coordinator = createCoordinatorWithLedger(leader);
    const cache = coordinator.systemTableCache;
    // Single-node ready cluster so all 5 runtime services contend on node-b.
    seedNodesInCache(cache, ['node-b']);
    const readiness = buildClusterReadiness(cache, ['node-b']);
    const mockCollaborators = createMockCoordinator({
      controlPlaneReadinessService: readiness,
    });
    coordinator.controlPlaneReadinessService = readiness;
    coordinator.controlPlaneSystemTableGateway =
      buildAuthoritativeServicesGateway(cache);
    coordinator.replicaInventoryBuilder = buildReplicaInventorySnapshot;
    coordinator.storageAccountingService =
      mockCollaborators.storageAccountingService;
    coordinator.storageAdmissionService =
      mockCollaborators.storageAdmissionService;
    coordinator.getMoveSafetyError = () => null;
    coordinator.logger = QUIET_LOGGER;

    const serviceIds = ['rt-wake-1', 'rt-wake-2', 'rt-wake-3', 'rt-wake-4', 'rt-wake-5'];
    for (const serviceId of serviceIds) {
      cache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
        CDC_OPERATION.UPSERT,
        {
          service_id: serviceId,
          status: 'active',
          runtime_kind: RUNTIME_KIND.NATIVE_JS,
          replica_count: 1,
        },
      );
    }

    const wakeCounts = new Map(serviceIds.map((id) => [id, 0]));
    const ownedRebalancers = new Map();
    const owner = new RuntimeServiceRebalancerOwner({
      nodeId: 'node-b',
      systemTableCache: cache,
      cdcIntegrationService: createMockCdcService(),
      tablePolicyService: createMockPolicyService(),
      messageRouter: createMockMessageRouter(),
      rebalanceCoordinator: coordinator,
      serviceDefinitionsOwner: {reconcileRequestBinding: async () => ({})},
      createRebalancer: (opts) => {
        const rebalancer = new UnifiedRebalancer({
          ...opts,
          controlPlaneReadinessService: readiness,
          sqlQueryEngine: {
            async executeQuery() {
              return {success: true, rows: []};
            },
          },
          nowFn: () => FIXED_NOW_MS,
        });
        rebalancer.logger = QUIET_LOGGER;
        rebalancer.interBatchDelayMs = 0;
        rebalancer.lastStateChangeTime = 0;
        rebalancer.clusterReadinessConfirmed = true;
        rebalancer.isStabilized = () => true;
        rebalancer.enqueueRebalanceCheck = () => {
          wakeCounts.set(opts.entityId, (wakeCounts.get(opts.entityId) || 0) + 1);
          return true;
        };
        ownedRebalancers.set(opts.entityId, rebalancer);
        return rebalancer;
      },
    });
    owner.logger = QUIET_LOGGER;

    try {
      owner.setLeader(true);
      await flushMicrotasks();
      for (const id of serviceIds) wakeCounts.set(id, 0);

      // Wave 1: all 5 services attempt to add on node-b (while 3 partition copies are active).
      const wave1 = [];
      for (const serviceId of serviceIds) {
        wave1.push(
          await ownedRebalancers.get(serviceId).rebalance(TriggerType.PERIODIC),
        );
      }
      const admittedWave1 = wave1.filter((r) => r.moves?.[0]?.success === true);
      const refusedWave1 = wave1.filter(
        (r) =>
          r.moves?.[0]?.skipped === true &&
          r.moves?.[0]?.admission?.decisionType ===
            PLACEMENT_REFUSAL.RUNTIME_TARGET_AT_CAPACITY,
      );
      assert.equal(
        admittedWave1.length,
        PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
        'exactly K_TGT (3) runtime-service ADDs admit on node-b despite saturated partition copies',
      );
      assert.equal(
        refusedWave1.length,
        serviceIds.length - PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
        'excess runtime-service ADDs on node-b receive RUNTIME_TARGET_AT_CAPACITY',
      );

      // Verify REPLICA_OPERATIONS-only wake path independently of SERVICES:
      // 1) A non-terminal CREATING update must NOT wake owned rebalancers.
      const pendingRuntime = ledgerRows(leader).filter(
        (row) =>
          row.entity_type === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
          row.workflow_step === WORKFLOW_STEP.PENDING,
      );
      assert.equal(pendingRuntime.length, PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT);
      assert.equal(
        stepLedgerRow(leader, pendingRuntime[0].operation_id, WORKFLOW_STEP.CREATING),
        null,
      );
      const creatingRow = leader.db
        .prepare('SELECT * FROM replica_operations WHERE operation_id = ?')
        .get(pendingRuntime[0].operation_id);
      mirrorLedgerRowToCache(cache, creatingRow);
      await flushMicrotasks();
      for (const serviceId of serviceIds) {
        assert.equal(
          wakeCounts.get(serviceId),
          0,
          `non-terminal CREATING row must not spuriously wake ${serviceId}`,
        );
      }

      // 2) Transition pendingRuntime[0] to terminal ACTIVE on REPLICA_OPERATIONS
      //    ONLY (before ANY SERVICES row upsert!) and prove immediate wake.
      assert.equal(
        stepLedgerRow(leader, pendingRuntime[0].operation_id, WORKFLOW_STEP.ACTIVE),
        null,
      );
      const terminalOnlyRow = leader.db
        .prepare('SELECT * FROM replica_operations WHERE operation_id = ?')
        .get(pendingRuntime[0].operation_id);
      mirrorLedgerRowToCache(cache, terminalOnlyRow);
      await flushMicrotasks();
      for (const serviceId of serviceIds) {
        assert.equal(
          wakeCounts.get(serviceId),
          1,
          `REPLICA_OPERATIONS terminal completion alone must wake ${serviceId} ` +
            'before any SERVICES upsert',
        );
      }

      // Now project the SERVICES row for pendingRuntime[0] and finish the rest.
      cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, {
        service_id: pendingRuntime[0].replica_id,
        service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        partition_id: pendingRuntime[0].entity_id,
        node_id: pendingRuntime[0].target_node_id,
        status: ReplicaStatus.ACTIVE,
      });
      for (const row of pendingRuntime.slice(1)) {
        completeRuntimeAddOnLedgerAndCache(leader, cache, row);
      }
      await flushMicrotasks();

      // Wave 2: the 2 waiting services now admit cleanly on node-b!
      const wave2 = [];
      for (const serviceId of serviceIds) {
        const res = await ownedRebalancers
          .get(serviceId)
          .rebalance(TriggerType.PERIODIC);
        if (res.moves?.length > 0) wave2.push(res);
      }
      assert.equal(
        wave2.filter((r) => r.moves[0].success === true).length,
        2,
        'the 2 waiting services admit immediately once slots clear',
      );
    } finally {
      owner.shutdown();
      await stopAutoCommit();
    }
  }));

test('REMOVE and KIND.FOUND are never blocked when both partition copies and ' +
  'runtime-service activations are saturated on the same target', () =>
  onLedgerLeader(async (leader, proposed) => {
    // Saturate partition K_TGT (3) and runtime K_TGT (3) on node-b.
    for (let i = 0; i < PLACEMENT_COPY_CAPACITY.K_TGT; i += 1) {
      const partStmt = buildPlacementAdmissionStatement(
        {
          partitionId: `sat-both-p${i + 1}`,
          placementClass: PLACEMENT_CLASS.USER,
          repair: false,
          move: {
            type: OperationType.ADD,
            targetNodeId: 'node-b',
            copySourceNodeId: 'node-a',
          },
        },
        {
          sourceNodeId: 'node-a',
          repairWaitingSourceNodeIds: new Set(),
          formationLatchEpoch: FORMATION_LATCH_EPOCH,
          membershipPublicationEpoch: MEMBERSHIP_EPOCH,
          positions: {ledgerAppliedIndex: i + 1},
          kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
          kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
        },
      );
      assert.equal(
        (await admitOnLeader(leader, proposed, `sat-part-${i}`, partStmt))
          .answer.placementResult.outcome,
        PLACEMENT_OUTCOME.ADMITTED,
      );
    }
    for (let i = 0; i < PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT; i += 1) {
      const rtStmt = canonicalPlacementStatement({
        transitionKind: PLACEMENT_TRANSITION_KIND.RUNTIME_SERVICE,
        entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        entityId: `sat-rt-${i}`,
        partitionId: `sat-rt-${i}`,
        placementClass: PLACEMENT_CLASS.SYSTEM,
        repair: false,
        kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
        kTgt: PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
        kSrcForClass: PLACEMENT_COPY_CAPACITY.K_SRC,
        dispatchHold: null,
        formationLatchEpoch: FORMATION_LATCH_EPOCH,
        foundingIntentId: null,
        sourceNodeId: 'node-a',
        membershipPublicationEpoch: null,
        positions: {
          ledgerAppliedIndex: 10 + i,
          [RUNTIME_TARGET_CLAIMS]: runtimeTargetClaimsDigest(`sat-rt-${i}`, 'node-b', []),
        },
        moves: [{
          type: OperationType.ADD,
          targetNodeId: 'node-b',
          replicaId: `sat-rt-${i}-r1`,
          sourceReplicaId: null,
          copySourceNodeId: null,
          targetNodeBootIncarnation: null,
          targetNodeStorageIncarnation: null,
        }],
      }).statement;
      assert.equal(
        (await admitOnLeader(leader, proposed, `sat-rt-${i}`, rtStmt))
          .answer.placementResult.outcome,
        PLACEMENT_OUTCOME.ADMITTED,
      );
    }

    // 1. KIND.FOUND targeting node-b admits.
    const found = await admitOnLeader(
      leader,
      proposed,
      'found-while-saturated',
      foundingStatement('orders-found-p1', CLUSTER_NODES),
    );
    assert.equal(found.answer.placementResult.outcome, PLACEMENT_OUTCOME.ADMITTED);

    // 2. Partition REMOVE targeting node-b admits.
    const partRemoveStmt = buildPlacementAdmissionStatement(
      {
        partitionId: 'orders-remove-p1',
        placementClass: PLACEMENT_CLASS.USER,
        repair: false,
        move: {
          type: OperationType.REMOVE,
          targetNodeId: 'node-b',
          replicaId: 'orders-remove-p1-r2',
          voterRetirement: {nodeBootIncarnation: 1, replicaCreatedAt: 1000},
        },
      },
      {
        sourceNodeId: 'node-a',
        repairWaitingSourceNodeIds: new Set(),
        formationLatchEpoch: FORMATION_LATCH_EPOCH,
        membershipPublicationEpoch: MEMBERSHIP_EPOCH,
        positions: {ledgerAppliedIndex: 20},
        kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
        kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
      },
    );
    const partRemove = await admitOnLeader(
      leader,
      proposed,
      'part-remove-while-saturated',
      partRemoveStmt,
    );
    assert.equal(
      partRemove.answer.placementResult.outcome,
      PLACEMENT_OUTCOME.ADMITTED,
    );

    // 3. Runtime-service REMOVE targeting node-b admits.
    const rtRemoveStmt = canonicalPlacementStatement({
      transitionKind: PLACEMENT_TRANSITION_KIND.RUNTIME_SERVICE,
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      entityId: 'rt-remove-svc',
      partitionId: 'rt-remove-svc',
      placementClass: PLACEMENT_CLASS.SYSTEM,
      repair: false,
      kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
      kTgt: PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT,
      kSrcForClass: PLACEMENT_COPY_CAPACITY.K_SRC,
      dispatchHold: null,
      formationLatchEpoch: FORMATION_LATCH_EPOCH,
      foundingIntentId: null,
      sourceNodeId: 'node-a',
      membershipPublicationEpoch: null,
      positions: {ledgerAppliedIndex: 21},
      moves: [{
        type: OperationType.REMOVE,
        targetNodeId: 'node-b',
        replicaId: 'rt-remove-svc-r1',
        sourceReplicaId: null,
        copySourceNodeId: null,
        targetNodeBootIncarnation: null,
        targetNodeStorageIncarnation: null,
      }],
    }).statement;
    const rtRemove = await admitOnLeader(
      leader,
      proposed,
      'rt-remove-while-saturated',
      rtRemoveStmt,
    );
    assert.equal(
      rtRemove.answer.placementResult.outcome,
      PLACEMENT_OUTCOME.ADMITTED,
    );
  }));

test('fail-closed negative witnesses: getConcurrentRemoveCount, ' +
  'queryIncompleteOperations, and getOrdinaryPriorityRecoverySerialGateSnapshot', async () => {
  // 1. getConcurrentRemoveCount must throw (never return 0) on read failure or malformed rows.
  for (const badResult of [
    {success: false, error: 'replica_operations leader unreachable'},
    {success: true, rows: null},
  ]) {
    const repo = new ReplicaOperationRepository({
      ...unavailableRetainedRepairPorts(),
      nodeId: 'node-a',
      logger: QUIET_LOGGER,
      systemTableCache: {get: () => null, getAll: () => [], filter: () => []},
      controlPlaneSystemTableGateway: {
        submitMutation: createObservationOnlyMutationPort('remove-count-witness'),
        readRows: async () => badResult,
        executeQuery: async () => badResult,
      },
    });
    await assert.rejects(
      () => repo.getConcurrentRemoveCount(),
      (error) =>
        error.code ===
          REPLICA_OPERATION_REPOSITORY_ERROR_CODE
            .CONCURRENT_REMOVE_COUNT_READ_UNAVAILABLE &&
        error.reasonCode ===
          REPLICA_OPERATION_REPOSITORY_ERROR_CODE
            .CONCURRENT_REMOVE_COUNT_READ_UNAVAILABLE,
      'getConcurrentRemoveCount must surface typed unavailability, never silent 0',
    );
  }

  // 2. queryIncompleteOperations on steady-state read failure/malformed rows must record
  //    deferred outcome and cause canStartAddOperation / canStartRemoveOperation to fail closed.
  for (const badResult of [
    {success: false, error: 'owner_read_failed'},
    {success: true, rows: null},
  ]) {
    const coordinator = createTestCoordinator({
      nodeId: 'node-a',
      enableTimeouts: false,
      cacheData: {replicaOperations: []},
      sqlQueryEngine: {
        executeQuery: async () => badResult,
      },
    });
    coordinator.logger = QUIET_LOGGER;
    coordinator.repository.logger = QUIET_LOGGER;
    try {
      const ops = await coordinator.queryIncompleteOperations();
      assert.deepEqual(ops, []);
      const outcome = coordinator.repository.getLastIncompleteOperationReadOutcome();
      assert.ok(
        outcome && outcome.completionState === 'operation_visibility_deferred',
        'failed or malformed incomplete-operation read must record deferred outcome',
      );
      const observation = coordinator.getIncompleteOperationObservation(ops);
      assert.equal(
        observation.state,
        INCOMPLETE_OPERATION_OBSERVATION_STATE.DEFERRED,
      );
      assert.equal(
        await coordinator.canStartAddOperation({
          partitionId: 'orders-p1',
          bypassEmptyQueryDelay: true,
        }),
        false,
        'canStartAddOperation must fail closed on unavailable incomplete-op read',
      );
      assert.equal(
        await coordinator.canStartRemoveOperation({
          partitionId: 'orders-p1',
          bypassEmptyQueryDelay: true,
        }),
        false,
        'canStartRemoveOperation must fail closed on unavailable incomplete-op read',
      );
    } finally {
      await coordinator.shutdown();
    }
  }

  // 3. getOrdinaryPriorityRecoverySerialGateSnapshot must fail closed on unavailable
  //    incomplete-operation observation AND on malformed/missing counts (never coerce to 0).
  const createSerialGateRebalancer = (coordinatorOverrides) => {
    const cache = {
      get: () => null,
      getAll: () => [],
      filter: () => [],
    };
    const readiness = createMockControlPlaneReadinessService({
      systemTableCache: cache,
    });
    readiness.membershipPublicationService = {
      getLatestClusterPublicationSync: () => ({
        status: 'PUBLISHED',
        publicationEpoch: 1,
        publishedActiveNodeIds: ['node-a', 'node-b'],
        priorityPartitionSummary: {
          satisfied: false,
          blockedPartitions: [{partitionId: 'sql_transactions-p1', spreadGap: 1}],
        },
      }),
    };
    const coordinator = {
      ...createMockCoordinator({controlPlaneReadinessService: readiness}),
      ...coordinatorOverrides,
    };
    const rebalancer = new UnifiedRebalancer({
      entityId: 'sql_transactions-p1',
      entityType: EntityType.PARTITION,
      nodeId: 'node-a',
      systemTableCache: cache,
      cdcIntegrationService: createMockCdcService(),
      tablePolicyService: createMockPolicyService(),
      messageRouter: createMockMessageRouter(),
      rebalanceCoordinator: coordinator,
      sqlQueryEngine: {executeQuery: async () => ({success: true, rows: []})},
      controlPlaneReadinessService: readiness,
    });
    rebalancer.logger = QUIET_LOGGER;
    return rebalancer;
  };

  const candidateMoves = [{
    type: MoveType.ADD,
    nodeId: 'node-b',
    replicaId: 'sql_transactions-p1-r2',
  }];

  // 3a. Deferred incomplete-operation observation -> fail closed.
  const deferredRebalancer = createSerialGateRebalancer({
    getConcurrentAddCountByPriorityClass: async () => ({
      ordinaryPriorityCount: 0,
      priorityCount: 0,
      emergencyPriorityCount: 0,
      nonPriorityCount: 0,
    }),
    getIncompleteOperationObservation: () => Object.freeze({
      state: INCOMPLETE_OPERATION_OBSERVATION_STATE.DEFERRED,
      operationCount: 0,
      deferredOutcome: {completionState: 'operation_visibility_deferred'},
      retryAfterMs: 250,
    }),
  });
  try {
    const snapshot = await deferredRebalancer
      .getOrdinaryPriorityRecoverySerialGateSnapshot(candidateMoves);
    assert.equal(snapshot.blocked, true);
    assert.equal(snapshot.ordinaryPriorityInFlightCount, null);
    assert.equal(snapshot.reason, 'incomplete_operation_authority_unavailable');
  } finally {
    deferredRebalancer.shutdown();
  }

  // 3b. Missing / NaN / negative / string counts -> fail closed (never coerce to 0).
  for (const malformedCounts of [
    null,
    {},
    {ordinaryPriorityCount: NaN},
    {ordinaryPriorityCount: -1},
    {ordinaryPriorityCount: '0'},
  ]) {
    const malformedRebalancer = createSerialGateRebalancer({
      getConcurrentAddCountByPriorityClass: async () => malformedCounts,
    });
    try {
      const snapshot = await malformedRebalancer
        .getOrdinaryPriorityRecoverySerialGateSnapshot(candidateMoves);
      assert.equal(snapshot.blocked, true);
      assert.equal(snapshot.ordinaryPriorityInFlightCount, null);
      assert.equal(snapshot.reason, 'malformed_count');
    } finally {
      malformedRebalancer.shutdown();
    }
  }
});

/**
 * Cheap deterministic lifecycle and concurrent-host activation witness for
 * Scenario B call-cell activation recovery (Section 4A).
 *
 * Exercises ONLY real production owners with deterministic clocks:
 *   - CallActivationLeaseOwner + CallBindingRouteResolver + CallCellInvoker
 *   - MovePlanner + UnifiedRebalancer
 *   - PLACEMENT_ADMIT (decidePlacementAdmission / RebalanceCoordinator)
 *   - OperationWorkflowRecoveryReconcile (handleObservedReplicaStateChange)
 *
 * Proves:
 *   1. Lifecycle & reclaim contract across 5 eligible nodes (base RF=3):
 *      initial demand on an excess host, simultaneous cross-node callers,
 *      early hit, inside/outside half-life renewal, no-traffic gap straddling
 *      expiry, and surplus reclamation back to base 3.
 *   2. Concurrent independent-host RUNTIME_SERVICE ADD admission:
 *      two disjoint excess hosts admit concurrently while same-host ADD,
 *      concurrent REMOVE/REPLACE, and K_TGT=3 capacity stay refused.
 *   3. UnifiedRebalancer independent-host RUNTIME_SERVICE ADD concurrency:
 *      disjoint pinned hosts dispatch in one cycle and mid-flight new-host
 *      pins proceed without waiting on unrelated hosts, while REMOVE/REPLACE
 *      stays serialized at 1 and covered targets defer cleanly (anti-spin).
 *   4. Event-driven CDC wakeup on SERVICES ACTIVE visibility:
 *      retained RUNTIME_SERVICE_CREATE_ACTIVE wakes on SERVICES CDC arrival
 *      instead of waiting for backoff, and CallCellInvoker wakes on local
 *      SERVICES ACTIVE CDC instead of sleeping the full retry interval.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {
  CDC_OPERATION,
  UNIFIED_SERVICE_TYPE,
} from '../../src/constants/index.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
} from '../../src/rebalancer/executor-outcome-constants.js';
import {MovePlanner} from '../../src/rebalancer/move-planner.js';
import {
  buildOperationTransitionOutcome,
} from '../../src/rebalancer/operation-workflow-transition-outcome.js';
import {
  REPLICA_OPERATION_UPDATE_DISPOSITION,
} from '../../src/rebalancer/replica-operation-update-disposition.js';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  decidePlacementAdmission,
} from '../../src/partition/partition-placement-admission-decision.js';
import {
  RUNTIME_CONCURRENT_ADD_POLICY,
  RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
  RUNTIME_TARGET_CLAIMS,
  runtimeTargetClaimsDigest,
} from '../../src/partition/partition-placement-admission-identity.js';
import {
  buildPlacementCommand,
} from '../../src/partition/partition-placement-admission-command.js';
import {
  PLACEMENT_ADMIT_TYPE,
} from '../../src/partition/partition-placement-admission-constants.js';
import {
  applyCommitted,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  PLACEMENT_STATEMENT_VALIDITY,
  buildPlacementAdmissionStatement,
  buildRuntimeServiceAdmissionStatement,
  canonicalPlacementStatement,
} from '../../src/rebalancer/replica-placement-owner-admission-statement.js';
import {
  CLUSTER_FORMAT_REVISION,
  CLUSTER_FORMAT_REVISION_FIELD,
  SUPPORT_ENVELOPE_REASON_CODE,
  assertCurrentClusterFormatDeclaration,
  resolveJoinSupportEnvelopeConflict,
} from '../../src/bootstrap/owners/support-envelope-owner.js';
import {
  PLACEMENT_CLASS,
  PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL,
  PLACEMENT_RUNTIME_SERVICE_CAPACITY,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  EntityType,
  TriggerType,
  UnifiedRebalancer,
} from '../../src/rebalancer/unified-rebalancer.js';
import {
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
  liveActivationPinNodeIds,
} from '../../src/service/call-activation-lease-owner.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/call-cell-routing-contract.js';
import {withNodeReadinessService} from '../helpers/readiness-service-fixture.js';
import {
  NODE,
  ledgerRows,
  onLedgerLeader,
  stepLedgerRow,
} from '../partition/placement-admission-fixture.js';
import {
  attachAutoCommitLoop,
  createCoordinatorWithLedger,
} from '../partition/placement-create-with-ledger-fixture.js';
import {buildReplicaInventorySnapshot} from
  '../../src/rebalancer/replica-inventory.js';
import {
  createMockControlPlaneSystemTableGateway,
  createTestCoordinator,
} from '../rebalancer/test-helpers.js';
import {
  buildBindingDeployment,
  createRuntimeReplicaRow,
} from './call-binding-fixture-helper.js';

const BASE_NOW_MS = 1_700_000_000_000;
const ACTIVATION_LEASE_MS = 120_000;
const BASE_TARGET_RF = 3;
const FIVE_NODES = Object.freeze([
  'node-1', 'node-2', 'node-3', 'node-4', 'node-5',
]);
const BASE_NODES = Object.freeze(['node-1', 'node-2', 'node-3']);
const EXCESS_HOST_A = 'node-4';
const EXCESS_HOST_B = 'node-5';
const SERVICE_ID = 'svc-risk-account';
const TENANT_ID = 'tenant-scenario-b';
const BINDING_NAME = 'score-accounts';
const DECLARED_STATEMENT = 'SELECT id, score FROM accounts';
const ARTIFACT_DIGEST = `sha256:${'a'.repeat(64)}`;
const PACKAGE_ID = `service-package-${'b'.repeat(64)}`;
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function buildFixture() {
  return buildBindingDeployment({
    artifactDigest: ARTIFACT_DIGEST,
    kind: 'call',
    name: BINDING_NAME,
    packageId: PACKAGE_ID,
    payloadLabel: 'scenario-b-lifecycle-witness',
    securityContext: SECURITY_CONTEXT,
    statement: DECLARED_STATEMENT,
  });
}

function seedCache(fixture, readyNodes) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    fixture.bindingRow,
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    {...fixture.definition, replica_count: BASE_TARGET_RF},
  );
  for (let i = 0; i < readyNodes.length; i += 1) {
    const nodeId = readyNodes[i];
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      {
        ...createRuntimeReplicaRow(
          fixture.definition.service_id,
          `${fixture.definition.service_id}-r${i + 1}`,
          nodeId,
          ReplicaStatus.ACTIVE,
        ),
        created_at: BASE_NOW_MS,
        updated_at: BASE_NOW_MS,
      },
    );
  }
  return cache;
}

function createSharedLeaseStore(caches) {
  const rows = new Map();
  let durableWrites = 0;
  function syncToCaches(row) {
    for (const cache of caches) {
      cache.applySystemTableChange(
        SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES,
        CDC_OPERATION.UPSERT,
        {...row},
      );
    }
  }
  async function executeInternal(sql) {
    await new Promise((resolve) => setImmediate(resolve));
    if (sql.startsWith('INSERT OR IGNORE')) {
      const m = /VALUES\s*\('([^']+)',\s*'([^']+)',\s*'([^']+)',\s*(\d+),\s*(\d+)\)/iu.exec(sql);
      if (!m) throw new Error(`unexpected INSERT: ${sql}`);
      const row = {
        lease_id: m[1],
        service_id: m[2],
        node_id: m[3],
        lease_expires_at: Number(m[4]),
        requested_at: Number(m[5]),
      };
      if (rows.has(row.lease_id)) return {affectedRows: 0, rows: [], success: true};
      rows.set(row.lease_id, row);
      durableWrites += 1;
      syncToCaches(row);
      return {affectedRows: 1, rows: [], success: true};
    }
    if (sql.startsWith('UPDATE')) {
      const m = /lease_expires_at = (\d+),\s*requested_at = (\d+)\s+WHERE lease_id = '([^']+)'\s+AND lease_expires_at < (\d+)/iu.exec(sql);
      if (!m) throw new Error(`unexpected UPDATE: ${sql}`);
      const existing = rows.get(m[3]);
      if (!existing || existing.lease_expires_at >= Number(m[4])) {
        return {affectedRows: 0, rows: [], success: true};
      }
      const next = {
        ...existing,
        lease_expires_at: Number(m[1]),
        requested_at: Number(m[2]),
      };
      rows.set(m[3], next);
      durableWrites += 1;
      syncToCaches(next);
      return {affectedRows: 1, rows: [], success: true};
    }
    if (sql.startsWith('SELECT')) {
      const m = /WHERE lease_id = '([^']+)'/iu.exec(sql);
      const row = m ? rows.get(m[1]) : null;
      return {rows: row ? [{...row}] : [], success: true};
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  return {
    executeInternal,
    getRow: (leaseId) => rows.get(leaseId) || null,
    getDurableWrites: () => durableWrites,
  };
}

function makePlannerForNodes(serviceId, currentReplicas) {
  return new MovePlanner({
    entityId: serviceId,
    entityType: EntityType.RUNTIME_SERVICE,
    moveStateProvider: {
      getAvailableNodes: () => FIVE_NODES.map((nodeId) => ({
        host_cpu_utilization_percent: 0,
        disk_usage_percent: 0,
        memory_usage_percent: 0,
        node_id: nodeId,
        status: 'active',
      })),
      getCurrentReplicas: () => currentReplicas,
      getGlobalTopologyBlockingInFlightOperations: () => [],
      getHealthyReplicas: (replicas) => replicas,
      getInFlightOperations: () => [],
      getPartitionDescriptorEpochEvidence: () => null,
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      hasPendingAddForNode: () => false,
      hasPendingMove: () => false,
    },
  });
}

function createMinimalCoordinatorStub() {
  return {
    acquireReduceLease: async () => {},
    publishFinalSnapshot: async () => {},
    publishPartial: async () => {},
    releaseReduceLease: async () => {},
    resolveCompletePartialSet: async () => ({
      partials: [['k', 1]],
      witness: {slots: [1]},
    }),
    seedInvocation: async () => {},
  };
}

function makeInvokerNode({
  cache,
  leaseStore,
  nowProvider,
  hostProvider,
  retryIntervalMs = 5,
  activationWaitMs = 5_000,
  onShardAttempt = null,
}) {
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const activationLeases = createCallActivationLeaseOwner({
    executeInternal: leaseStore.executeInternal,
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider,
  });
  const statementAdapter = {
    invoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {componentResult: '{"ok":true}', replicaId: req.expectedReplicaId};
      }
      if (onShardAttempt) onShardAttempt(req);
      const selected = routeResolver.resolve({
        hostNodeId: req.hostNodeId,
        invocationId: req.invocationId,
        name: req.name,
        securityContext: req.securityContext,
      });
      return {
        componentResult: '{"ok":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
        replicaId: selected.replicaId,
      };
    },
  };
  return new CallCellInvoker({
    activationLeases,
    activationRetryIntervalMs: retryIntervalMs,
    activationWaitMs,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        shards: [{partitionId: 'accounts-p1'}],
        tableName: 'accounts',
      }),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    nowProvider,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: hostProvider(),
        partitionId,
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createMinimalCoordinatorStub(),
    routeResolver,
    statementAdapter,
  });
}

async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function attachEmptyServicesInventory(coordinator) {
  coordinator.replicaInventoryBuilder = buildReplicaInventorySnapshot;
  coordinator.controlPlaneSystemTableGateway = createMockControlPlaneSystemTableGateway({
    async executeQuery(sql) {
      assert.match(sql, /FROM services/u);
      return {success: true, rows: []};
    },
  });
}

test('4A-1: 5-node RF3 activation lease lifecycle, cross-node coalescing, ' +
  'half-life renewal, gap expiry, and surplus reclamation', async () => {
  const fixture = buildFixture();
  const serviceId = fixture.definition.service_id;
  const cacheNodeA = seedCache(fixture, BASE_NODES);
  const cacheNodeB = seedCache(fixture, BASE_NODES);
  const leaseStore = createSharedLeaseStore([cacheNodeA, cacheNodeB]);
  let nowMs = BASE_NOW_MS;

  const invokerA = makeInvokerNode({
    cache: cacheNodeA,
    leaseStore,
    nowProvider: () => nowMs,
    hostProvider: () => EXCESS_HOST_A,
  });
  const invokerB = makeInvokerNode({
    cache: cacheNodeB,
    leaseStore,
    nowProvider: () => nowMs,
    hostProvider: () => EXCESS_HOST_A,
  });

  // Simultaneous cold callers across two publishing nodes hit EXCESS_HOST_A.
  let activatedRowPublished = false;
  const publishReplicaSoon = async () => {
    await flushMicrotasks(6);
    if (activatedRowPublished) return;
    activatedRowPublished = true;
    const row = {
      ...createRuntimeReplicaRow(
        serviceId, `${serviceId}-r4`, EXCESS_HOST_A, ReplicaStatus.ACTIVE,
      ),
      created_at: nowMs,
      updated_at: nowMs,
    };
    cacheNodeA.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, row);
    cacheNodeB.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, row);
  };

  const [resA, resB] = await Promise.all([
    invokerA.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT}),
    invokerB.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT}),
    publishReplicaSoon(),
  ]);
  assert.equal(resA, '{"ok":true}');
  assert.equal(resB, '{"ok":true}');
  const leaseId = buildActivationLeaseId(serviceId, EXCESS_HOST_A);
  assert.equal(leaseStore.getDurableWrites(), 1,
    'simultaneous cold misses across two publishing nodes produce 1 durable INSERT');
  assert.equal(leaseStore.getRow(leaseId)?.lease_expires_at, BASE_NOW_MS + ACTIVATION_LEASE_MS);

  // Early hit (T0 + 15s) and hit just inside half-life (T0 + 59.999s): 0 writes.
  nowMs = BASE_NOW_MS + 15_000;
  await invokerA.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT});
  nowMs = BASE_NOW_MS + 59_999;
  await invokerB.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT});
  await flushMicrotasks();
  assert.equal(leaseStore.getDurableWrites(), 1, 'hits before half-life emit 0 durable writes');

  // Simultaneous cross-node hits just past half-life (T0 + 60.001s): 1 durable UPDATE.
  nowMs = BASE_NOW_MS + 60_001;
  await Promise.all([
    invokerA.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT}),
    invokerB.invoke({argumentsJson: '{}', name: BINDING_NAME, securityContext: SECURITY_CONTEXT}),
  ]);
  await flushMicrotasks();
  assert.equal(leaseStore.getDurableWrites(), 2,
    'simultaneous cross-node hits past half-life coalesce into 1 durable UPDATE');
  const renewedExpiry = leaseStore.getRow(leaseId)?.lease_expires_at;
  assert.equal(renewedExpiry, BASE_NOW_MS + 60_001 + ACTIVATION_LEASE_MS);

  // No-traffic gap straddling expiry (like a 123s verification readback): pin lapses
  // and MovePlanner legitimately reclaims EXCESS_HOST_A back to base 3.
  const fourReplicas = [
    ...BASE_NODES.map((n, i) => createRuntimeReplicaRow(serviceId, `${serviceId}-r${i + 1}`, n, ReplicaStatus.ACTIVE)),
    createRuntimeReplicaRow(serviceId, `${serviceId}-r4`, EXCESS_HOST_A, ReplicaStatus.ACTIVE),
  ];
  const planner = makePlannerForNodes(serviceId, fourReplicas);
  const pinnedBeforeExpiry = liveActivationPinNodeIds({
    nowMs: renewedExpiry - 1,
    serviceId,
    systemTableCache: cacheNodeA,
  });
  assert.deepEqual(pinnedBeforeExpiry, [EXCESS_HOST_A]);
  const targetPinned = await planner.calculateTargetState(fourReplicas, {
    activationPinNodeIds: pinnedBeforeExpiry,
    spreadAcrossNodes: true,
    targetReplicaCount: BASE_TARGET_RF,
  });
  assert.equal(targetPinned.targetNodes.includes(EXCESS_HOST_A), true);

  const pinnedAfterGap = liveActivationPinNodeIds({
    nowMs: renewedExpiry + 1,
    serviceId,
    systemTableCache: cacheNodeA,
  });
  assert.deepEqual(pinnedAfterGap, [], 'expired lease drops pin cleanly');
  const targetReclaimed = await planner.calculateTargetState(fourReplicas, {
    activationPinNodeIds: pinnedAfterGap,
    spreadAcrossNodes: true,
    targetReplicaCount: BASE_TARGET_RF,
  });
  assert.equal(targetReclaimed.targetNodes.length, BASE_TARGET_RF,
    'surplus excess replica reclaims back to base RF=3 after idle expiry');
});

test('4A-2: PLACEMENT_ADMIT admits concurrent independent-host RUNTIME_SERVICE ADDs ' +
  'while keeping same-host ADD, concurrent REMOVE/REPLACE, and K_TGT=3 refused', async () => {
  await onLedgerLeader(async (leader, proposed) => {
    const stopAutoCommit = attachAutoCommitLoop(leader, proposed);
    try {
      const coordinator = createCoordinatorWithLedger(leader);
      attachEmptyServicesInventory(coordinator);

      const addHostA = await coordinator.createOperation({
        type: OperationType.ADD,
        entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        entityId: SERVICE_ID,
        partitionId: SERVICE_ID,
        nodeId: NODE.A,
        replicaId: `${SERVICE_ID}-r1`,
      });
      assert.equal(addHostA.targetNodeId, NODE.A);

      // Disjoint host NODE.B must admit concurrently without PARTITION_BUSY.
      const addHostB = await coordinator.createOperation({
        type: OperationType.ADD,
        entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        entityId: SERVICE_ID,
        partitionId: SERVICE_ID,
        nodeId: NODE.B,
        replicaId: `${SERVICE_ID}-r2`,
        operationIntentId: 'concurrent-disjoint-host-b',
      });
      assert.equal(addHostB.targetNodeId, NODE.B);

      // Same host NODE.A must remain strictly refused (topology guard or ledger PARTITION_BUSY).
      await assert.rejects(
        () => coordinator.createOperation({
          type: OperationType.ADD,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: SERVICE_ID,
          partitionId: SERVICE_ID,
          nodeId: NODE.A,
          replicaId: `${SERVICE_ID}-r3`,
          operationIntentId: 'duplicate-same-host-a',
        }),
        (error) => error.failureCode === PLACEMENT_REFUSAL.PARTITION_BUSY ||
          error.failureCode === PLACEMENT_REFUSAL.RUNTIME_CLAIMS_CHANGED ||
          error.admissionResult?.reason === 'target_node_already_occupied',
      );

      // Concurrent REMOVE while ADDs are incomplete must remain refused.
      await assert.rejects(
        () => coordinator.createOperation({
          type: OperationType.REMOVE,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: SERVICE_ID,
          partitionId: SERVICE_ID,
          nodeId: NODE.C,
          replicaId: `${SERVICE_ID}-r0`,
          operationIntentId: 'remove-during-add',
        }),
        (error) => error.failureCode === PLACEMENT_REFUSAL.PARTITION_BUSY,
      );

      // Direct PLACEMENT_ADMIT same-host ADD must refuse with PARTITION_BUSY
      // even when carrying the disjoint-host concurrent policy discriminator.
      const directSameHost = decidePlacementAdmission(leader.db, {
        command: {
          entryId: 'direct-same-host-a',
          partitionId: leader.partitionId,
          timestamp: BASE_NOW_MS,
        },
        index: 99,
        statement: buildRuntimeServiceAdmissionStatement({
          serviceId: SERVICE_ID,
          sourceNodeId: NODE.A,
          formationLatchEpoch: 1,
          membershipPublicationEpoch: null,
          positions: {ledgerAppliedIndex: 1},
          move: {
            type: OperationType.ADD,
            targetNodeId: NODE.A,
            replicaId: `${SERVICE_ID}-r99`,
            sourceReplicaId: null,
            copySourceNodeId: null,
            targetNodeBootIncarnation: null,
            targetNodeStorageIncarnation: null,
            [RUNTIME_CONCURRENT_ADD_POLICY]: RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
          },
        }),
      });
      assert.equal(directSameHost.result.outcome, PLACEMENT_OUTCOME.REFUSED);
      assert.equal(directSameHost.result.reason, PLACEMENT_REFUSAL.PARTITION_BUSY);

      // Concurrent auto-allocated disjoint-host ADDs (no explicit replicaId) must
      // both succeed via TARGET_CLAIM_TAKEN re-allocation with distinct replica IDs.
      const [autoC, autoD] = await Promise.all([
        coordinator.createOperation({
          type: OperationType.ADD,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: `${SERVICE_ID}-auto`,
          partitionId: `${SERVICE_ID}-auto`,
          nodeId: NODE.C,
        }),
        coordinator.createOperation({
          type: OperationType.ADD,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: `${SERVICE_ID}-auto`,
          partitionId: `${SERVICE_ID}-auto`,
          nodeId: NODE.D,
        }),
      ]);
      assert.notEqual(autoC.replicaId, autoD.replicaId,
        'concurrent auto-allocated disjoint-host ADDs obtain distinct replica IDs');

      // Per-target K_TGT=3 capacity across services must still enforce cap on NODE.A.
      for (let i = 1; i < PLACEMENT_RUNTIME_SERVICE_CAPACITY.K_TGT; i += 1) {
        await coordinator.createOperation({
          type: OperationType.ADD,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: `${SERVICE_ID}-sibling-${i}`,
          partitionId: `${SERVICE_ID}-sibling-${i}`,
          nodeId: NODE.A,
          replicaId: `${SERVICE_ID}-sibling-${i}-r1`,
        });
      }
      await assert.rejects(
        () => coordinator.createOperation({
          type: OperationType.ADD,
          entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
          entityId: `${SERVICE_ID}-overflow`,
          partitionId: `${SERVICE_ID}-overflow`,
          nodeId: NODE.A,
          replicaId: `${SERVICE_ID}-overflow-r1`,
        }),
        (error) => error.failureCode === PLACEMENT_REFUSAL.RUNTIME_TARGET_AT_CAPACITY,
      );

      stepLedgerRow(leader, addHostA.operationId, WORKFLOW_STEP.ACTIVE);
      stepLedgerRow(leader, addHostB.operationId, WORKFLOW_STEP.ACTIVE);
    } finally {
      stopAutoCommit();
    }
  });
});

test('4A-3: UnifiedRebalancer dispatches disjoint RUNTIME_SERVICE ADDs in one cycle ' +
  'and allows mid-flight new-host pins while preserving REMOVE serialization and anti-spin',
async () => {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    {service_id: SERVICE_ID, status: 'active', replica_count: BASE_TARGET_RF},
  );
  const currentReplicas = BASE_NODES.map((nodeId, idx) =>
    createRuntimeReplicaRow(SERVICE_ID, `${SERVICE_ID}-r${idx + 1}`, nodeId, ReplicaStatus.ACTIVE));
  let inFlightOps = [];
  const executedMoves = [];
  const rebalancer = new UnifiedRebalancer(withNodeReadinessService('UnifiedRebalancer', {
    cdcIntegrationService: {
      insertSystemTableRow: async () => ({success: true}),
      updateSystemTableRow: async () => ({success: true}),
    },
    entityId: SERVICE_ID,
    entityType: EntityType.RUNTIME_SERVICE,
    maxConcurrentMoves: 4,
    messageRouter: {
      deliver: async () => ({success: true}),
      register() {},
      send: async () => ({success: true}),
    },
    nodeId: 'planner-node',
    rebalanceCoordinator: {
      createOperation: async () => ({success: true}),
      getOperationsByEntity: async () => inFlightOps,
      waitForReplicaOperationCacheVisibility: async () => true,
    },
    systemTableCache: cache,
    tablePolicyService: {
      getMessageGroupPolicy: async () => ({targetReplicaCount: BASE_TARGET_RF}),
      getPolicyForPartition: () => ({
        minReplicaCount: BASE_TARGET_RF,
        targetReplicaCount: BASE_TARGET_RF,
      }),
    },
  }));
  rebalancer.setLeader(true);
  rebalancer.getPublishedActiveNodeIdSet = () => new Set(FIVE_NODES);
  rebalancer.getCurrentReplicas = () => currentReplicas;
  rebalancer.getAvailableNodes = () => FIVE_NODES.map((nodeId) => ({
    node_id: nodeId, status: 'active',
  }));
  rebalancer.movePlanner.applyPressureGating = async (moves) => moves;
  rebalancer.executeRebalancingMoves = async (moves) => {
    executedMoves.push(...moves);
    return moves.map((move) => ({success: true, operation: move.type, nodeId: move.nodeId}));
  };

  try {
    // Part A: Simultaneous pins on EXCESS_HOST_A and EXCESS_HOST_B execute in ONE cycle.
    rebalancer.movePlanner.calculateTargetState = async () => ({
      activationPinNodeIds: [EXCESS_HOST_A, EXCESS_HOST_B],
      targetNodes: [...FIVE_NODES],
      targetReplicaCount: 5,
    });
    rebalancer.movePlanner.calculateMoves = () => ([
      {type: OperationType.ADD, nodeId: EXCESS_HOST_A},
      {type: OperationType.ADD, nodeId: EXCESS_HOST_B},
    ]);
    const batchResult = await rebalancer.rebalance(TriggerType.PERIODIC, {
      activationPinNodeIds: [EXCESS_HOST_A, EXCESS_HOST_B],
      targetReplicaCount: BASE_TARGET_RF,
    });
    assert.equal(batchResult.success, true);
    assert.deepEqual(
      executedMoves.map((m) => m.nodeId),
      [EXCESS_HOST_A, EXCESS_HOST_B],
      'both independent excess hosts dispatch in one RUNTIME_SERVICE cycle',
    );

    // Part B: REMOVE leading move stays strictly serialized at 1 (never mixed with ADD).
    executedMoves.length = 0;
    rebalancer.movePlanner.calculateMoves = () => ([
      {type: OperationType.REMOVE, nodeId: 'node-1', replicaId: `${SERVICE_ID}-r1`},
      {type: OperationType.ADD, nodeId: EXCESS_HOST_A},
    ]);
    await rebalancer.rebalance(TriggerType.PERIODIC, {
      activationPinNodeIds: [EXCESS_HOST_A],
      targetReplicaCount: BASE_TARGET_RF,
    });
    assert.deepEqual(
      executedMoves.map((m) => m.type),
      [OperationType.REMOVE],
      'REMOVE stays strictly serialized at 1 and never mixes with ADD',
    );

    // Part C: Mid-flight ADD on EXCESS_HOST_A does not block a newly pinned ADD on EXCESS_HOST_B.
    executedMoves.length = 0;
    const nowInFlight = Date.now();
    inFlightOps = [{
      operationId: 'op-inflight-host-a',
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      entityId: SERVICE_ID,
      partitionId: SERVICE_ID,
      type: OperationType.ADD,
      targetNodeId: EXCESS_HOST_A,
      status: ReplicaStatus.PENDING,
      workflowStep: WORKFLOW_STEP.CREATING,
      createdAt: nowInFlight,
      updatedAt: nowInFlight,
    }];
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, CDC_OPERATION.UPSERT, {
      operation_id: 'op-inflight-host-a',
      entity_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      entity_id: SERVICE_ID,
      partition_id: SERVICE_ID,
      type: OperationType.ADD,
      target_node_id: EXCESS_HOST_A,
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.CREATING,
      created_at: nowInFlight,
      updated_at: nowInFlight,
    });
    rebalancer.movePlanner.calculateMoves = () => ([
      {type: OperationType.ADD, nodeId: EXCESS_HOST_B},
    ]);
    const midFlightResult = await rebalancer.rebalance(TriggerType.PERIODIC, {
      activationPinNodeIds: [EXCESS_HOST_A, EXCESS_HOST_B],
      targetReplicaCount: BASE_TARGET_RF,
    });
    assert.equal(midFlightResult.success, true);
    assert.deepEqual(
      executedMoves.map((m) => m.nodeId),
      [EXCESS_HOST_B],
      'mid-flight ADD on host A allows independent-host ADD on host B',
    );

    // Part D: Anti-spin — when no unserved independent-host ADD remains, defer cleanly.
    executedMoves.length = 0;
    rebalancer.movePlanner.calculateMoves = () => ([]);
    const coveredResult = await rebalancer.rebalance(TriggerType.PERIODIC, {
      activationPinNodeIds: [EXCESS_HOST_A],
      targetReplicaCount: BASE_TARGET_RF,
    });
    assert.equal(executedMoves.length, 0);
    assert.equal(coveredResult.skipped, true,
      'covered targets still skip cleanly without spinning');

    // Part E: checkRebalance topology-settling revalidation mirrors the same contract.
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES, CDC_OPERATION.UPSERT, {
      lease_id: buildActivationLeaseId(SERVICE_ID, EXCESS_HOST_A),
      service_id: SERVICE_ID,
      node_id: EXCESS_HOST_A,
      lease_expires_at: Date.now() + ACTIVATION_LEASE_MS,
      requested_at: Date.now(),
    });
    const coveredBlocker = await rebalancer.revalidateCriticalSystemTopologySettlingBlocker(null);
    assert.equal(coveredBlocker?.reason, 'topology_operations_in_flight',
      'covered in-flight ADD keeps topology_operations_in_flight anti-spin blocker');

    cache.applySystemTableChange(SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES, CDC_OPERATION.UPSERT, {
      lease_id: buildActivationLeaseId(SERVICE_ID, EXCESS_HOST_B),
      service_id: SERVICE_ID,
      node_id: EXCESS_HOST_B,
      lease_expires_at: Date.now() + ACTIVATION_LEASE_MS,
      requested_at: Date.now(),
    });
    const unservedBlocker = await rebalancer.revalidateCriticalSystemTopologySettlingBlocker(null);
    assert.equal(unservedBlocker, null,
      'unserved independent-host pin clears topology_operations_in_flight blocker');

    inFlightOps = [{
      operationId: 'op-inflight-remove',
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      entityId: SERVICE_ID,
      partitionId: SERVICE_ID,
      type: OperationType.REMOVE,
      targetNodeId: 'node-1',
      status: ReplicaStatus.REMOVING,
      workflowStep: WORKFLOW_STEP.REMOVING,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }];
    const removeBlocker = await rebalancer.revalidateCriticalSystemTopologySettlingBlocker(null);
    assert.equal(removeBlocker?.reason, 'topology_operations_in_flight',
      'in-flight REMOVE always preserves topology_operations_in_flight blocker');
  } finally {
    rebalancer.shutdown();
  }
});

test('4A-4a: SERVICES ACTIVE CDC wakes retained executor outcome immediately', async () => {
  const cache = new SystemTableCache();
  const targetReplicaId = `${SERVICE_ID}-r4`;
  const authoritativeRow = createRuntimeReplicaRow(
    SERVICE_ID, targetReplicaId, EXCESS_HOST_A, ReplicaStatus.ACTIVE,
  );
  const operation = {
    operationId: 'op-cdc-wake-r4',
    entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    entityId: SERVICE_ID,
    partitionId: SERVICE_ID,
    type: OperationType.ADD,
    sourceNodeId: 'coord-node',
    targetNodeId: EXCESS_HOST_A,
    replicaId: targetReplicaId,
    coordinatorNodeId: 'coord-node',
    ownerNodeId: 'coord-node',
    createdBy: 'coord-node',
    status: ReplicaStatus.PENDING,
    workflowStep: WORKFLOW_STEP.CREATING,
  };
  const coordinator = createTestCoordinator({
    nodeId: 'coord-node',
    systemTableCache: cache,
    cdcIntegrationService: {
      refreshTableFromAuthoritative: async () => ({
        rows: cache.getAll(SYSTEM_TABLE_NAME.SERVICES),
      }),
    },
  });
  const completedOpIds = [];
  coordinator.repository.getOperationByIdVisibilityObservation = async () => ({
    state: 'present',
    operation,
    deferredOutcome: null,
    retryAfterMs: null,
  });
  coordinator.workflowOwner.completeOperation = async (op) => {
    completedOpIds.push(op.operationId);
    return buildOperationTransitionOutcome({
      persisted: true,
      disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      operation: {
        ...op,
        workflowStep: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE,
        createdAt: BASE_NOW_MS,
        updatedAt: BASE_NOW_MS,
        completedAt: BASE_NOW_MS,
        stepsHistory: [],
      },
    });
  };
  const outcome = Object.freeze({
    [EXECUTOR_OUTCOME_FIELD.OPERATION_ID]: operation.operationId,
    [EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE]:
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE,
    [EXECUTOR_OUTCOME_FIELD.WORKFLOW_STEP]: WORKFLOW_STEP.ACTIVE,
    [EXECUTOR_OUTCOME_FIELD.REPLICA_ID]: targetReplicaId,
    [EXECUTOR_OUTCOME_FIELD.PARTITION_ID]: SERVICE_ID,
    [EXECUTOR_OUTCOME_FIELD.TIMESTAMP]: BASE_NOW_MS,
  });
  try {
    await coordinator.workflowOwner.reconcileExecutorOutcome(outcome);
    assert.deepEqual(completedOpIds, [],
      'must not complete before canonical SERVICES ACTIVE row is visible');
    assert.equal(
      coordinator.workflowOwner.executorOutcomeRetryTimerByOperationId.size,
      1,
      'deferred executor outcome arms retry timer while SERVICES row is absent',
    );
    // Deliver SERVICES ACTIVE CDC through real SystemTableCache subscription:
    // must wake & complete immediately (no 250ms timer wait!).
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      authoritativeRow,
    );
    await flushMicrotasks(12);
    assert.deepEqual(
      completedOpIds,
      [operation.operationId],
      'SERVICES ACTIVE CDC wakes retained executor outcome immediately without waiting for timer',
    );
    assert.equal(
      coordinator.workflowOwner.executorOutcomeRetryTimerByOperationId.size,
      0,
      'retry timer cleared upon event-driven completion',
    );
  } finally {
    await coordinator.shutdown();
  }
});

test('4A-4a-race: mid-flight and post-timer-arming SERVICES ACTIVE CDC wakes ' +
  'never orphan the retry timer or drop immediate redrive (CL-029)', async () => {
  // Case 1: SERVICES ACTIVE CDC arrives mid-flight while reconcileExecutorOutcome
  // is awaiting visibility RPC; the active redrive consumes the pending wake
  // immediately on return without waiting for the 250ms retry timer.
  const cache1 = new SystemTableCache();
  const targetReplicaId = `${SERVICE_ID}-r5`;
  const authoritativeRow = createRuntimeReplicaRow(
    SERVICE_ID, targetReplicaId, EXCESS_HOST_A, ReplicaStatus.ACTIVE,
  );
  const operation = {
    operationId: 'op-cdc-wake-inflight-r5',
    entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    entityId: SERVICE_ID,
    partitionId: SERVICE_ID,
    type: OperationType.ADD,
    sourceNodeId: 'coord-node',
    targetNodeId: EXCESS_HOST_A,
    replicaId: targetReplicaId,
    coordinatorNodeId: 'coord-node',
    ownerNodeId: 'coord-node',
    createdBy: 'coord-node',
    status: ReplicaStatus.PENDING,
    workflowStep: WORKFLOW_STEP.CREATING,
  };
  const coordinator1 = createTestCoordinator({
    nodeId: 'coord-node',
    systemTableCache: cache1,
    cdcIntegrationService: {
      refreshTableFromAuthoritative: async () => ({
        rows: cache1.getAll(SYSTEM_TABLE_NAME.SERVICES),
      }),
    },
  });
  const completedOpIds1 = [];
  let visibilityCalls = 0;
  let releaseFirstVisibility = null;
  const firstVisibilityEntered = new Promise((resolve) => {
    coordinator1.repository.getOperationByIdVisibilityObservation = async () => {
      visibilityCalls += 1;
      if (visibilityCalls === 1) {
        resolve();
        await new Promise((res) => {
          releaseFirstVisibility = res;
        });
      }
      return {
        state: 'present',
        operation,
        deferredOutcome: null,
        retryAfterMs: null,
      };
    };
  });
  coordinator1.workflowOwner.completeOperation = async (op) => {
    completedOpIds1.push(op.operationId);
    return buildOperationTransitionOutcome({
      persisted: true,
      disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      operation: {
        ...op,
        workflowStep: WORKFLOW_STEP.ACTIVE,
        status: ReplicaStatus.ACTIVE,
        createdAt: BASE_NOW_MS,
        updatedAt: BASE_NOW_MS,
        completedAt: BASE_NOW_MS,
        stepsHistory: [],
      },
    });
  };
  const outcome = Object.freeze({
    [EXECUTOR_OUTCOME_FIELD.OPERATION_ID]: operation.operationId,
    [EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE]:
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE,
    [EXECUTOR_OUTCOME_FIELD.WORKFLOW_STEP]: WORKFLOW_STEP.ACTIVE,
    [EXECUTOR_OUTCOME_FIELD.REPLICA_ID]: targetReplicaId,
    [EXECUTOR_OUTCOME_FIELD.PARTITION_ID]: SERVICE_ID,
    [EXECUTOR_OUTCOME_FIELD.TIMESTAMP]: BASE_NOW_MS,
  });
  try {
    coordinator1.workflowOwner.executorOutcomeRetryPayloadByOperationId.set(
      operation.operationId, outcome,
    );
    const redrivePromise =
      coordinator1.workflowOwner.redriveExecutorOutcomeReconcile(operation.operationId);
    await firstVisibilityEntered;
    assert.equal(
      coordinator1.workflowOwner.executorOutcomeRedriveInFlightByOperationId.has(
        operation.operationId,
      ),
      true,
      'redrive holds in-flight guard during async visibility RPC',
    );
    // Simulate first authoritative handoff returning false (stale RPC) while
    // SERVICES ACTIVE CDC arrives mid-flight before the first redrive releases!
    let refreshCount = 0;
    coordinator1.repository.refreshAuthoritativeReplicaCacheRow = async () => {
      refreshCount += 1;
      if (refreshCount === 1) {
        // Deliver SERVICES ACTIVE CDC while first redrive is still in flight;
        // pending wake must be recorded without destroying the retry timer,
        // and consumed atomically on return so pass 2 completes immediately.
        cache1.applySystemTableChange(
          SYSTEM_TABLE_NAME.SERVICES,
          CDC_OPERATION.UPSERT,
          authoritativeRow,
        );
        await flushMicrotasks(4);
        return false;
      }
      return true;
    };
    releaseFirstVisibility();
    await redrivePromise;
    assert.equal(refreshCount, 1, 'second pass observes SERVICES ACTIVE directly in cache');
    assert.deepEqual(
      completedOpIds1,
      [operation.operationId],
      'mid-flight SERVICES ACTIVE CDC wake immediately re-drives and completes without timer wait',
    );
    assert.equal(
      coordinator1.workflowOwner.executorOutcomeRetryTimerByOperationId.size,
      0,
      'zero timers left after immediate pending-wake completion',
    );
    assert.equal(
      coordinator1.workflowOwner.executorOutcomeRedriveInFlightByOperationId.size,
      0,
      'in-flight guard cleanly released',
    );
  } finally {
    await coordinator1.shutdown();
  }

  // Case 2: SERVICES ACTIVE CDC arrives repeatedly right after timer arming
  // while redrive is in flight and handoff stays unaligned: bounded wake-rerun
  // cap terminates cleanly AND preserves the armed retry timer (CL-029 owner
  // never orphaned with 0 active timers).
  const cache2 = new SystemTableCache();
  const coordinator2 = createTestCoordinator({
    nodeId: 'coord-node',
    systemTableCache: cache2,
    cdcIntegrationService: {
      refreshTableFromAuthoritative: async () => ({rows: []}),
    },
  });
  coordinator2.repository.getOperationByIdVisibilityObservation = async () => ({
    state: 'present',
    operation,
    deferredOutcome: null,
    retryAfterMs: null,
  });
  coordinator2.workflowOwner.confirmActiveReplicaTerminalHandoff = async () => false;
  try {
    coordinator2.workflowOwner.executorOutcomeRetryPayloadByOperationId.set(
      operation.operationId, outcome,
    );
    const origSchedule =
      coordinator2.workflowOwner.scheduleRetainedExecutorOutcomeRetry.bind(
        coordinator2.workflowOwner,
      );
    let scheduleCalls = 0;
    coordinator2.workflowOwner.scheduleRetainedExecutorOutcomeRetry = (p, obs) => {
      const result = origSchedule(p, obs);
      scheduleCalls += 1;
      // Fire a CDC wake right after timer arming while in-flight guard is held!
      coordinator2.workflowOwner.handleObservedReplicaStateChange(
        SYSTEM_TABLE_NAME.SERVICES,
        CDC_OPERATION.UPSERT,
        authoritativeRow,
      );
      return result;
    };
    await coordinator2.workflowOwner.redriveExecutorOutcomeReconcile(operation.operationId);
    await flushMicrotasks(8);
    assert.ok(
      scheduleCalls >= 2 && scheduleCalls <= 10,
      `bounded wake reruns capped cleanly (scheduleCalls=${scheduleCalls})`,
    );
    assert.equal(
      coordinator2.workflowOwner.executorOutcomeRetryPayloadByOperationId.has(
        operation.operationId,
      ),
      true,
      'retained payload preserved when authoritative handoff still lags',
    );
    assert.equal(
      coordinator2.workflowOwner.executorOutcomeRetryTimerByOperationId.has(
        operation.operationId,
      ),
      true,
      'active retry timer MUST remain armed after wake-rerun cap (CL-029 owner preserved)',
    );
    assert.equal(
      coordinator2.workflowOwner.executorOutcomeRedriveInFlightByOperationId.size,
      0,
      'in-flight guard cleanly released after cap',
    );
  } finally {
    await coordinator2.shutdown();
  }
});

test('4A-4b: CallCellInvoker wakes immediately on SERVICES ACTIVE CDC below retry ceiling ' +
  'and cleans up listeners on abort',
async () => {
  const fixture = buildFixture();
  const invokerCache = seedCache(fixture, BASE_NODES);
  const leaseStore = createSharedLeaseStore([invokerCache]);
  const invoker = makeInvokerNode({
    cache: invokerCache,
    leaseStore,
    nowProvider: () => Date.now(),
    hostProvider: () => EXCESS_HOST_A,
    retryIntervalMs: 2_000,
    activationWaitMs: 5_000,
  });
  const listenersBefore = invokerCache.cacheChangeListeners?.size ?? 0;
  const startedAt = Date.now();
  setTimeout(() => {
    invokerCache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      createRuntimeReplicaRow(
        fixture.definition.service_id,
        `${fixture.definition.service_id}-r4`,
        EXCESS_HOST_A,
        ReplicaStatus.ACTIVE,
      ),
    );
  }, 25);
  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result, '{"ok":true}');
  assert.ok(
    elapsedMs < 500,
    `CallCellInvoker must wake immediately on SERVICES ACTIVE CDC (took ${elapsedMs}ms vs 2000ms retry interval)`,
  );
  assert.equal(
    invokerCache.cacheChangeListeners?.size ?? 0,
    listenersBefore,
    'CDC wake listener is removed cleanly after activation settles',
  );

  // Cancellation during activation wait rejects promptly and leaves zero leaked listeners.
  const abortCache = seedCache(fixture, BASE_NODES);
  const abortInvoker = makeInvokerNode({
    cache: abortCache,
    leaseStore: createSharedLeaseStore([abortCache]),
    nowProvider: () => Date.now(),
    hostProvider: () => EXCESS_HOST_B,
    retryIntervalMs: 2_000,
    activationWaitMs: 5_000,
  });
  const abortListenersBefore = abortCache.cacheChangeListeners?.size ?? 0;
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('caller cancelled')), 20);
  await assert.rejects(
    () => abortInvoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
      signal: controller.signal,
    }),
    (error) => error?.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  );
  assert.equal(
    abortCache.cacheChangeListeners?.size ?? 0,
    abortListenersBefore,
    'CDC wake listener is removed cleanly after caller cancellation',
  );
});

test('4A-5: MovePlanner emits disjoint-host RUNTIME_SERVICE ADD while another ADD is in flight ' +
  'without duplicating same-host ADDs or relaxing REMOVE/REPLACE/PARTITION serialization', async () => {
  const baseReplicas = BASE_NODES.map((nodeId, idx) =>
    createRuntimeReplicaRow(SERVICE_ID, `${SERVICE_ID}-r${idx + 1}`, nodeId, ReplicaStatus.ACTIVE),
  );
  const availableNodes = FIVE_NODES.map((nodeId) => ({node_id: nodeId, status: 'active'}));
  const createPlanner = (entityType, entityId, inFlightOps) => new MovePlanner({
    entityId,
    entityType,
    moveStateProvider: {
      getAvailableNodes: () => availableNodes,
      getCurrentReplicas: () => baseReplicas,
      getHealthyReplicas: (replicas) => replicas.filter((r) => r.status === ReplicaStatus.ACTIVE),
      getInFlightOperations: () => inFlightOps,
      getTopologyBlockingInFlightOperations: () => inFlightOps,
      hasPendingAddForNode: (nodeId) => inFlightOps.some(
        (op) => op.type === OperationType.ADD && op.target_node_id === nodeId,
      ),
      hasPendingMove: () => false,
    },
  });

  const inFlightAddOnHostA = [{
    operation_id: 'op-rt-add-host-a',
    entity_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    entity_id: SERVICE_ID,
    partition_id: SERVICE_ID,
    type: OperationType.ADD,
    target_node_id: EXCESS_HOST_A,
    workflow_step: WORKFLOW_STEP.CREATING,
    status: ReplicaStatus.PENDING,
  }];
  const runtimePlanner = createPlanner(
    UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE, SERVICE_ID, inFlightAddOnHostA,
  );
  const policy = {
    activationPinNodeIds: [EXCESS_HOST_A, EXCESS_HOST_B],
    spreadAcrossNodes: true,
    targetReplicaCount: BASE_TARGET_RF,
  };
  const targetState = await runtimePlanner.calculateTargetState(baseReplicas, policy);
  const movesWhileAddInFlight = runtimePlanner.calculateMoves(baseReplicas, targetState);
  assert.deepEqual(
    movesWhileAddInFlight.map((m) => ({type: m.type, nodeId: m.nodeId})),
    [{type: 'add', nodeId: EXCESS_HOST_B}],
    'RUNTIME_SERVICE emits disjoint-host ADD for EXCESS_HOST_B while ADD on EXCESS_HOST_A is in flight',
  );

  // In-flight REMOVE or REPLACE keeps RUNTIME_SERVICE strictly serialized (no concurrent ADD).
  for (const blockingType of [OperationType.REMOVE, OperationType.REPLACE]) {
    const blockingOps = [{
      operation_id: `op-rt-${blockingType.toLowerCase()}`,
      entity_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      entity_id: SERVICE_ID,
      partition_id: SERVICE_ID,
      type: blockingType,
      target_node_id: EXCESS_HOST_A,
      replica_id: `${SERVICE_ID}-r1`,
      workflow_step: blockingType === OperationType.REMOVE ?
        WORKFLOW_STEP.STOPPING : WORKFLOW_STEP.CREATING,
      status: ReplicaStatus.PENDING,
    }];
    const blockedPlanner = createPlanner(
      UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE, SERVICE_ID, blockingOps,
    );
    const blockedTarget = await blockedPlanner.calculateTargetState(baseReplicas, policy);
    const blockedMoves = blockedPlanner.calculateMoves(baseReplicas, blockedTarget);
    assert.deepEqual(
      blockedMoves.filter((m) => m.type === 'add'),
      [],
      `in-flight ${blockingType} blocks concurrent RUNTIME_SERVICE ADDs`,
    );
  }

  // Non-priority user PARTITION remains strictly cleanup-only while an ADD is in flight.
  const partitionId = 'accounts-p1';
  const partitionReplicas = BASE_NODES.slice(0, 2).map((nodeId, idx) => ({
    partition_id: partitionId,
    replica_id: `${partitionId}-r${idx + 1}`,
    node_id: nodeId,
    status: ReplicaStatus.ACTIVE,
  }));
  const partitionInFlightAdd = [{
    operation_id: 'op-part-add',
    entity_type: UNIFIED_SERVICE_TYPE.PARTITION,
    entity_id: partitionId,
    partition_id: partitionId,
    type: OperationType.ADD,
    target_node_id: BASE_NODES[2],
    workflow_step: WORKFLOW_STEP.CREATING,
    status: ReplicaStatus.PENDING,
  }];
  const partitionPlanner = createPlanner(
    UNIFIED_SERVICE_TYPE.PARTITION, partitionId, partitionInFlightAdd,
  );
  const partitionTarget = await partitionPlanner.calculateTargetState(partitionReplicas, {
    spreadAcrossNodes: true,
    targetReplicaCount: 4,
  });
  const partitionMoves = partitionPlanner.calculateMoves(partitionReplicas, partitionTarget);
  assert.deepEqual(
    partitionMoves.filter((m) => m.type === 'add'),
    [],
    'user PARTITION keeps cleanupOnlyWhilePending suppression for concurrent ADDs',
  );
});

test('4A-7: deterministic replay compatibility boundary — legacy committed bytes keep ' +
  'PARTITION_BUSY, discriminated bytes admit disjoint hosts, and format revision 2 fences rev 1',
async () => {
  await onLedgerLeader(async (leader, proposed) => {
    const buildAddStatement = ({targetNodeId, replicaId, includePolicy}) =>
      buildRuntimeServiceAdmissionStatement({
        serviceId: SERVICE_ID,
        sourceNodeId: NODE.A,
        formationLatchEpoch: 1,
        membershipPublicationEpoch: null,
        positions: {
          ledgerAppliedIndex: 1,
          [RUNTIME_TARGET_CLAIMS]: runtimeTargetClaimsDigest(SERVICE_ID, targetNodeId, []),
        },
        move: {
          type: OperationType.ADD,
          targetNodeId,
          replicaId,
          sourceReplicaId: null,
          copySourceNodeId: null,
          targetNodeBootIncarnation: null,
          targetNodeStorageIncarnation: null,
          ...(includePolicy ? {
            [RUNTIME_CONCURRENT_ADD_POLICY]: RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
          } : {}),
        },
      });

    // 1. Replay of pre-feature committed bytes (no runtimeConcurrentAddPolicy):
    //    ADD(A) admits; subsequent ADD(B) without discriminator deterministically
    //    replays as REFUSED(PARTITION_BUSY), identical to pre-047796a7a builds.
    const legacyAddA = buildPlacementCommand(leader, {
      type: PLACEMENT_ADMIT_TYPE,
      entryId: 'legacy-add-a',
      body: buildAddStatement({
        targetNodeId: NODE.A, replicaId: `${SERVICE_ID}-legacy-a`, includePolicy: false,
      }),
    });
    const legacyAddB = buildPlacementCommand(leader, {
      type: PLACEMENT_ADMIT_TYPE,
      entryId: 'legacy-add-b',
      body: buildAddStatement({
        targetNodeId: NODE.B, replicaId: `${SERVICE_ID}-legacy-b`, includePolicy: false,
      }),
    });
    assert.ok(legacyAddA && legacyAddB, 'legacy committed statements remain canonical');

    const readOutcome = (entryId) => {
      const row = leader.db.prepare(
        'SELECT owner_result_text FROM _partition_statement_outcomes WHERE entry_key = ?',
      ).get(leader.getCommittedEntryKey({entryId}));
      assert.ok(row?.owner_result_text, `durable outcome recorded for ${entryId}`);
      return JSON.parse(row.owner_result_text);
    };

    await applyCommitted(leader, legacyAddA);
    assert.equal(readOutcome(legacyAddA.entryId).outcome, PLACEMENT_OUTCOME.ADMITTED);
    await applyCommitted(leader, legacyAddB);
    const replayLegacyB = readOutcome(legacyAddB.entryId);
    assert.equal(replayLegacyB.outcome, PLACEMENT_OUTCOME.REFUSED,
      'legacy ADD(B) without discriminator must keep historical REFUSED outcome on replay');
    assert.equal(replayLegacyB.reason, PLACEMENT_REFUSAL.PARTITION_BUSY);
    assert.equal(ledgerRows(leader).length, 1, 'legacy refusal inserts zero rows');

    // 2. Discriminated committed bytes (move.runtimeConcurrentAddPolicy = 'disjoint-host'):
    //    ADD(B) admits concurrently on disjoint host; same-host ADD(A) still refuses.
    //    Because the discriminator lives on strict-schema moves[0], Revision 1's
    //    hasExactFields(move, MOVE_FIELDS) rejects it closed with ERROR.BYTES.
    const discriminatedAddB = buildPlacementCommand(leader, {
      type: PLACEMENT_ADMIT_TYPE,
      entryId: 'discriminated-add-b',
      body: buildAddStatement({
        targetNodeId: NODE.B, replicaId: `${SERVICE_ID}-v2-b`, includePolicy: true,
      }),
    });
    const discriminatedSameHostA = buildPlacementCommand(leader, {
      type: PLACEMENT_ADMIT_TYPE,
      entryId: 'discriminated-same-host-a',
      body: buildAddStatement({
        targetNodeId: NODE.A, replicaId: `${SERVICE_ID}-v2-a2`, includePolicy: true,
      }),
    });
    await applyCommitted(leader, discriminatedAddB);
    assert.equal(readOutcome(discriminatedAddB.entryId).outcome, PLACEMENT_OUTCOME.ADMITTED);
    await applyCommitted(leader, discriminatedSameHostA);
    const replaySameHostA = readOutcome(discriminatedSameHostA.entryId);
    assert.equal(replaySameHostA.outcome, PLACEMENT_OUTCOME.REFUSED);
    assert.equal(replaySameHostA.reason, PLACEMENT_REFUSAL.PARTITION_BUSY);
    assert.equal(ledgerRows(leader).length, 2);

    // 3. Production coordinator stamps the committed discriminator on fresh runtime ADDs.
    const stopAutoCommit = attachAutoCommitLoop(leader, proposed);
    try {
      const coordinator = createCoordinatorWithLedger(leader);
      attachEmptyServicesInventory(coordinator);
      const freshC = await coordinator.createOperation({
        type: OperationType.ADD,
        entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
        entityId: `${SERVICE_ID}-fresh`,
        partitionId: `${SERVICE_ID}-fresh`,
        nodeId: NODE.C,
        replicaId: `${SERVICE_ID}-fresh-r1`,
      });
      assert.equal(freshC.targetNodeId, NODE.C);
      const stamped = proposed.at(-1);
      assert.equal(
        stamped.body.moves[0][RUNTIME_CONCURRENT_ADD_POLICY],
        RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
        'fresh production runtime-service ADD stamps committed concurrent policy on moves[0]',
      );
      assert.equal(
        Object.hasOwn(stamped.body.positions, RUNTIME_CONCURRENT_ADD_POLICY),
        false,
        'policy discriminator is carried on strict-schema moves[0], not open-map positions',
      );
    } finally {
      stopAutoCommit();
    }

    // 4. Unknown policy values or misplaced policy on non-runtime-ADD statements fail closed.
    const baseValid = buildAddStatement({
      targetNodeId: NODE.D, replicaId: `${SERVICE_ID}-check`, includePolicy: false,
    });
    for (const badPolicy of ['disjoint-host-v2', 'legacy', null, 1, '']) {
      const check = canonicalPlacementStatement({
        ...baseValid,
        moves: [{...baseValid.moves[0], [RUNTIME_CONCURRENT_ADD_POLICY]: badPolicy}],
      });
      assert.equal(check.validity, PLACEMENT_STATEMENT_VALIDITY.INVALID,
        `unknown policy ${String(badPolicy)} must be rejected`);
    }
    const misplacedRemove = canonicalPlacementStatement({
      ...baseValid,
      moves: [{
        ...baseValid.moves[0],
        type: OperationType.REMOVE,
        [RUNTIME_CONCURRENT_ADD_POLICY]: RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
      }],
    });
    assert.equal(misplacedRemove.validity, PLACEMENT_STATEMENT_VALIDITY.INVALID,
      'policy discriminator on RUNTIME_SERVICE REMOVE must be rejected');
    assert.throws(
      () => buildPlacementAdmissionStatement(
        {
          partitionId: 'orders-p1',
          placementClass: PLACEMENT_CLASS.USER,
          repair: false,
          move: {
            type: OperationType.ADD,
            targetNodeId: NODE.B,
            copySourceNodeId: NODE.A,
            [RUNTIME_CONCURRENT_ADD_POLICY]: RUNTIME_CONCURRENT_ADD_POLICY_DISJOINT_HOST,
          },
        },
        {
          sourceNodeId: NODE.A,
          repairWaitingSourceNodeIds: new Set(),
          formationLatchEpoch: 1,
          membershipPublicationEpoch: null,
          positions: {ledgerAppliedIndex: 1},
          kSrc: 1,
          kTgt: 1,
        },
      ),
      (error) => error.code === 'placement_admission_statement_invalid',
      'policy discriminator on user PARTITION ADD must be rejected',
    );

    // 5. Format revision fence prevents Revision 1 and Revision 2 builds from sharing state.
    assert.ok(CLUSTER_FORMAT_REVISION >= 2,
      'CLUSTER_FORMAT_REVISION bumped past Revision 1 across placement replay boundary');
    const rev1Carrier = {[CLUSTER_FORMAT_REVISION_FIELD]: 1};
    const joinConflict = resolveJoinSupportEnvelopeConflict({
      nodeId: 'rev1-peer', nodeAddress: 'ws://127.0.0.1:9091', carrier: rev1Carrier,
    });
    assert.equal(joinConflict?.code, SUPPORT_ENVELOPE_REASON_CODE.OUTSIDE_SUPPORT_ENVELOPE);
    assert.throws(
      () => assertCurrentClusterFormatDeclaration(rev1Carrier),
      (error) => error.code ===
        SUPPORT_ENVELOPE_REASON_CODE.ORIGINAL_ALLOCATION_FOUNDING_LAYOUT_UNSUPPORTED,
    );
  });
});

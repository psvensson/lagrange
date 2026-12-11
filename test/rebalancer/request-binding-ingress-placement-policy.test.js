/**
 * Deterministic witnesses for Request-Cell ingress-colocated placement policy
 * (Quest request-cell-ingress-colocation-and-hotpath):
 *
 *  1. resolveRuntimeServiceDefinitionPolicy targets clamp(readyNodeCount, 3, 7)
 *     for stateless `request` bindings while keeping `call` bindings at base 3
 *     and preserving explicit replica_count on built-in runtime services.
 *  2. Real UnifiedRebalancer.getPolicy() + MovePlanner.calculateTargetState() +
 *     calculateMoves() places a `request` binding across all 7 ready ingress
 *     nodes on a 7-node cluster (56 slots), caps at maxReplicaCount=7 on 9+
 *     nodes, keeps `call` bindings at 3 (+ dynamic activation pins), and keeps
 *     3-node clusters identically at 3 (with degraded detection when < 3).
 *  3. Transiently deferred process-alive member nodes on a 7-node cluster do
 *     not shrink the `request`-binding target or evict healthy ready incumbents;
 *     genuinely failed/departed nodes drop from the target cleanly.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {afterEach, beforeEach, test} from 'node:test';

import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CDC_OPERATION,
  RUNTIME_KIND,
  TABLES,
} from '../../src/constants/index.js';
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
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  PLACEMENT_DEGRADED_REASON,
  REBALANCER_DEFAULT_POLICY,
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
} from '../../src/rebalancer/rebalancer-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  resolveRuntimeServiceDefinitionPolicy,
  RUNTIME_SERVICE_POLICY_STATE,
} from '../../src/rebalancer/runtime-service-policy.js';
import {buildActivationLeaseId} from '../../src/service/call-activation-lease-owner.js';
import {
  createAllowAllStorageAdmissionService,
  createMockControlPlaneReadinessService,
  createMockCoordinator,
  createTestRebalancer,
} from './test-helpers.js';

const FIXED_NOW_MS = 1_900_000_000_000;
const READY_LEASE_EXTENSION_MS = 60_000;
const TENANT_ID = 'tenant-w4-placement';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});
const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 4_096,
  cpu_time_ms: 100,
  input_bytes: 16_384,
  memory_bytes: 64 * 1024 * 1024,
  output_bytes: 4_096,
  wall_time_ms: 1_000,
});

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function buildBindingDefinition(kind, name, digitChar) {
  const digest = `sha256:${digitChar.repeat(64)}`;
  const packageId = `service-package-${digitChar.repeat(64)}`;
  const exportName = kind === 'request' ? 'handle-request' : 'run';
  const manifest = {
    artifact: {
      digest,
      media_type: 'application/wasm',
      ref: `registry.example.test/w4/${name}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{
      interface: kind === 'request' ? 'request_v1' : 'call_v1',
      name: exportName,
    }],
    name,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const bytes = Buffer.from(`w4-${kind}-${name}`);
  const artifact = {
    artifactDigest: digest,
    bytes,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId,
    payloadDigest: sha256(bytes),
  };
  const source = kind === 'request' ?
    {kind: 'request', method: 'POST', path: `/api/${name}`} :
    {kind: 'call', name, statement: 'SELECT 1'};
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: RUNTIME_BUDGETS,
      name,
      schema_version: 2,
      source,
      target: {
        export_name: exportName,
        manifest_digest: artifact.manifestDigest,
        package_id: artifact.packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(declaration, SECURITY_CONTEXT, 1, 1);
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(compiled, binding);
  return {bindingRow, definition};
}

function makeNodeRow(nodeId, overrides = {}) {
  return {
    connection_state: 'ready',
    disk_usage_percent: 10,
    host_cpu_utilization_percent: 15,
    memory_usage_percent: 20,
    node_id: nodeId,
    ready_lease_expires_at: FIXED_NOW_MS + READY_LEASE_EXTENSION_MS,
    status: 'active',
    ...overrides,
  };
}

function makeReplicaRow(serviceId, replicaOrdinal, nodeId, status = ReplicaStatus.ACTIVE) {
  const replicaId = `${serviceId}-r${replicaOrdinal}`;
  return {
    node_id: nodeId,
    partition_id: serviceId,
    replica_id: replicaId,
    service_id: replicaId,
    service_type: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    status,
  };
}

function buildClusterRebalancer({
  definition,
  readyNodeIds,
  deferredNodeIds = [],
  replicas = [],
  activationLeases = [],
}) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    TABLES.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    definition,
  );
  for (const nodeId of readyNodeIds) {
    cache.applySystemTableChange(
      TABLES.NODES,
      CDC_OPERATION.UPSERT,
      makeNodeRow(nodeId),
    );
  }
  for (const nodeId of deferredNodeIds) {
    cache.applySystemTableChange(
      TABLES.NODES,
      CDC_OPERATION.UPSERT,
      makeNodeRow(nodeId),
    );
  }
  for (const replica of replicas) {
    cache.applySystemTableChange(
      TABLES.SERVICES,
      CDC_OPERATION.UPSERT,
      replica,
    );
  }
  for (const lease of activationLeases) {
    cache.applySystemTableChange(
      TABLES.CALL_ACTIVATION_LEASES,
      CDC_OPERATION.UPSERT,
      lease,
    );
  }
  const allMemberNodeIds = [...readyNodeIds, ...deferredNodeIds];
  const readiness = createMockControlPlaneReadinessService({
    now: () => FIXED_NOW_MS,
    systemTableCache: cache,
  });
  readiness.membershipPublicationService = {
    getLatestClusterPublicationSync: () => ({
      priorityPartitionSummary: {satisfied: true},
      publicationEpoch: 1,
      publishedActiveNodeIds: allMemberNodeIds,
      status: 'PUBLISHED',
    }),
    getLatestPublishedClusterPublicationSync: () => ({
      priorityPartitionSummary: {satisfied: true},
      publicationEpoch: 1,
      publishedActiveNodeIds: allMemberNodeIds,
      status: 'PUBLISHED',
    }),
  };
  const coordinator = createMockCoordinator({
    controlPlaneReadinessService: readiness,
  });
  const rebalancer = createTestRebalancer({
    controlPlaneReadinessService: readiness,
    entityId: definition.service_id,
    entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    nodeId: readyNodeIds[0] || 'n1',
    nowFn: () => FIXED_NOW_MS,
    rebalanceCoordinator: coordinator,
    storageAdmissionService: createAllowAllStorageAdmissionService(),
    systemTableCache: cache,
  });
  if (deferredNodeIds.length > 0) {
    const deferredSet = new Set(deferredNodeIds);
    const readyRows = readyNodeIds.map((nodeId) => makeNodeRow(nodeId));
    rebalancer.getAvailableNodes = () => readyRows;
    rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds = () => deferredSet;
  }
  return {cache, rebalancer};
}

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('resolveRuntimeServiceDefinitionPolicy targets clamp(readyNodeCount, 3, 7) for request bindings only', () => {
  const {definition: requestDef} = buildBindingDefinition('request', 'orders-http', '1');
  const {definition: callDef} = buildBindingDefinition('call', 'evaluate-account', '2');
  const builtInDef = {
    replica_count: 2,
    service_id: 'sys-postgres-wire',
    status: 'active',
  };

  for (const [readyNodeCount, expected] of [
    [undefined, 3],
    [0, 3],
    [1, 3],
    [2, 3],
    [3, 3],
    [4, 4],
    [5, 5],
    [6, 6],
    [7, 7],
    [9, 7],
    [15, 7],
  ]) {
    const decision = resolveRuntimeServiceDefinitionPolicy(
      requestDef,
      readyNodeCount === undefined ? undefined : {readyNodeCount},
    );
    assert.equal(decision.state, RUNTIME_SERVICE_POLICY_STATE.READY);
    assert.equal(decision.bindingSourceKind, 'request');
    assert.equal(decision.creationEligible, true);
    assert.equal(
      decision.targetReplicaCount,
      expected,
      `request binding with readyNodeCount=${String(readyNodeCount)} must target ${expected}`,
    );
  }

  for (const count of [3, 5, 7, 10]) {
    const callDecision = resolveRuntimeServiceDefinitionPolicy(
      callDef,
      {readyNodeCount: count},
    );
    assert.equal(callDecision.state, RUNTIME_SERVICE_POLICY_STATE.READY);
    assert.equal(callDecision.bindingSourceKind, 'call');
    assert.equal(
      callDecision.targetReplicaCount,
      REBALANCER_DEFAULT_POLICY.RUNTIME_SERVICE.targetReplicaCount,
      `call binding must remain at base 3 on ${count} nodes`,
    );
  }

  const builtInDecision = resolveRuntimeServiceDefinitionPolicy(
    builtInDef,
    {readyNodeCount: 7},
  );
  assert.equal(builtInDecision.targetReplicaCount, 2);
});

test('7-node UnifiedRebalancer + MovePlanner colocates request binding on all 7 nodes while keeping call binding at 3 + pins', async () => {
  const sevenNodes = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  const {definition: requestDef} = buildBindingDefinition('request', 'risk-ingress', '3');
  const {definition: callDef} = buildBindingDefinition('call', 'risk-eval', '4');

  // Request binding starts with 3 replicas on n1..n3 -> plans ADDs for n4..n7.
  const initialRequestReplicas = ['n1', 'n2', 'n3'].map((nodeId, idx) =>
    makeReplicaRow(requestDef.service_id, idx + 1, nodeId));
  const {rebalancer: reqReb} = buildClusterRebalancer({
    definition: requestDef,
    readyNodeIds: sevenNodes,
    replicas: initialRequestReplicas,
  });
  const reqPolicy = await reqReb.getPolicy();
  assert.equal(reqPolicy.targetReplicaCount, 7);
  const reqTarget = await reqReb.movePlanner.calculateTargetState(
    initialRequestReplicas,
    reqPolicy,
  );
  assert.equal(reqTarget.targetReplicaCount, 7);
  assert.equal(reqTarget.degraded, false);
  assert.equal(new Set(reqTarget.targetNodes).size, 7);
  const reqMoves = reqReb.movePlanner.calculateMoves(
    initialRequestReplicas,
    reqTarget,
  );
  assert.equal(reqMoves.length, 4);
  assert.ok(reqMoves.every((move) => move.type === REBALANCER_MOVE_TYPE.ADD));
  assert.deepEqual(
    reqMoves.map((move) => move.nodeId).sort(),
    ['n4', 'n5', 'n6', 'n7'],
  );

  // Settled 7 replicas emit 0 moves.
  const settledRequestReplicas = sevenNodes.map((nodeId, idx) =>
    makeReplicaRow(requestDef.service_id, idx + 1, nodeId));
  const {rebalancer: settledReb} = buildClusterRebalancer({
    definition: requestDef,
    readyNodeIds: sevenNodes,
    replicas: settledRequestReplicas,
  });
  const settledPolicy = await settledReb.getPolicy();
  const settledTarget = await settledReb.movePlanner.calculateTargetState(
    settledRequestReplicas,
    settledPolicy,
  );
  assert.deepEqual(
    settledReb.movePlanner.calculateMoves(settledRequestReplicas, settledTarget),
    [],
  );

  // Call binding on the same 7 nodes stays at base 3 + dynamic activation pin.
  const {rebalancer: callReb} = buildClusterRebalancer({
    activationLeases: [{
      lease_expires_at: FIXED_NOW_MS + 30_000,
      lease_id: buildActivationLeaseId(callDef.service_id, 'n7'),
      node_id: 'n7',
      requested_at: FIXED_NOW_MS - 1_000,
      service_id: callDef.service_id,
    }],
    definition: callDef,
    readyNodeIds: sevenNodes,
    replicas: [],
  });
  const callPolicy = await callReb.getPolicy();
  assert.equal(callPolicy.targetReplicaCount, 3);
  assert.deepEqual(callPolicy.activationPinNodeIds, ['n7']);
  const callTarget = await callReb.movePlanner.calculateTargetState([], callPolicy);
  assert.equal(callTarget.targetReplicaCount, 3);
  assert.ok(callTarget.targetNodes.includes('n7'));
  assert.ok(callTarget.targetNodes.length <= 4);
});

test('transiently deferred member preserves 7-replica target without evicting ready incumbents; 3-node clusters preserve degraded detection', async () => {
  const {definition: requestDef} = buildBindingDefinition('request', 'deferred-guard', '5');
  const sevenNodes = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  const allSevenReplicas = sevenNodes.map((nodeId, idx) =>
    makeReplicaRow(requestDef.service_id, idx + 1, nodeId));

  // n7 is transiently deferred (processAlive member): target stays 7 and 0 moves fire.
  const {rebalancer: deferredReb} = buildClusterRebalancer({
    deferredNodeIds: ['n7'],
    definition: requestDef,
    readyNodeIds: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'],
    replicas: allSevenReplicas,
  });
  const deferredPolicy = await deferredReb.getPolicy();
  assert.equal(deferredPolicy.targetReplicaCount, 7);
  const deferredTarget = await deferredReb.movePlanner.calculateTargetState(
    allSevenReplicas,
    deferredPolicy,
  );
  assert.equal(new Set(deferredTarget.targetNodes).size, 7);
  assert.deepEqual(
    deferredReb.movePlanner.calculateMoves(allSevenReplicas, deferredTarget),
    [],
    'transiently deferred n7 must not trigger spurious eviction of any ready incumbent',
  );

  // Genuine failure of n7 (not deferred, replica marked FAILED): target drops to 6, failed replica removed.
  const withFailedN7 = [
    ...['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map((nodeId, idx) =>
      makeReplicaRow(requestDef.service_id, idx + 1, nodeId)),
    makeReplicaRow(requestDef.service_id, 7, 'n7', ReplicaStatus.FAILED),
  ];
  const {rebalancer: failedNodeReb} = buildClusterRebalancer({
    definition: requestDef,
    readyNodeIds: ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'],
    replicas: withFailedN7,
  });
  const failedPolicy = await failedNodeReb.getPolicy();
  assert.equal(failedPolicy.targetReplicaCount, 6);
  const failedTarget = await failedNodeReb.movePlanner.calculateTargetState(
    withFailedN7,
    failedPolicy,
  );
  assert.equal(failedTarget.degraded, false);
  const failedMoves = failedNodeReb.movePlanner.calculateMoves(withFailedN7, failedTarget);
  assert.equal(failedMoves.length, 1);
  assert.equal(failedMoves[0].type, REBALANCER_MOVE_TYPE.REMOVE);
  assert.equal(failedMoves[0].nodeId, 'n7');

  // 3-node cluster stays at target 3; losing 1 node (2 ready) remains degraded.
  const {rebalancer: threeNodeReb} = buildClusterRebalancer({
    definition: requestDef,
    readyNodeIds: ['n1', 'n2', 'n3'],
    replicas: [],
  });
  assert.equal((await threeNodeReb.getPolicy()).targetReplicaCount, 3);

  const {rebalancer: twoNodeReb} = buildClusterRebalancer({
    definition: requestDef,
    readyNodeIds: ['n1', 'n2'],
    replicas: [],
  });
  const twoNodePolicy = await twoNodeReb.getPolicy();
  assert.equal(twoNodePolicy.targetReplicaCount, 3);
  const twoNodeTarget = await twoNodeReb.movePlanner.calculateTargetState([], twoNodePolicy);
  assert.equal(twoNodeTarget.degraded, true);
  assert.equal(twoNodeTarget.degradedReason, PLACEMENT_DEGRADED_REASON.INSUFFICIENT_NODES);
});

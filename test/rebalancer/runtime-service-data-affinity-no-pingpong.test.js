/**
 * Red-on-revert witness for Fix 2:
 * Eliminates dataAffinity 13.5s REPLACE ping-pong and temporary-pin base
 * incumbent evictions on healthy 7-node RF=3 Call Cell runtime services while
 * preserving legitimate relocation on sustained concentrated data skew.
 *
 * Exercises the real production stack end-to-end:
 *   ServicePartitionAccessMetrics -> ServicePartitionAccessPublisher ->
 *   SystemTableCache -> buildServiceDataAffinityWeights ->
 *   UnifiedRebalancerPolicySchedulerMethods.getRuntimeServicePolicy ->
 *   buildPlacementOwnerDecision / isDataAffinityPlacementSuboptimal ->
 *   MovePlanner.calculateTargetState + calculateMoves.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CDC_OPERATION,
  RUNTIME_KIND,
  SERVICE_PARTITION_ACCESS_KIND,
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
  ServicePartitionAccessMetrics,
} from '../../src/query/service-partition-access-metrics.js';
import {
  ServicePartitionAccessPublisher,
} from '../../src/query/service-partition-access-publisher.js';
import {
  isDataAffinityPlacementSuboptimal,
} from '../../src/rebalancer/placement-owner-decision.js';
import {
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
} from '../../src/rebalancer/rebalancer-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  runtimeServiceReplicaBelongsToEntity,
} from '../../src/rebalancer/runtime-service-replica-identity.js';
import {
  buildServiceDataAffinityWeights,
  createServiceDataAffinityHistory,
} from '../../src/rebalancer/service-data-affinity-weights.js';
import {
  buildActivationLeaseId,
} from '../../src/service/call-activation-lease-owner.js';
import {
  STARTUP_WITNESS_COMPONENT_BYTES,
} from '../runtime/wasi-component-startup-witness-fixture.js';
import {
  createAllowAllStorageAdmissionService,
  createMockControlPlaneReadinessService,
  createMockCoordinator,
  createTestRebalancer,
} from './test-helpers.js';

const SEVEN_NODE_IDS = Object.freeze([
  'n01', 'n02', 'n03', 'n04', 'n05', 'n06', 'n07',
]);
const TENANT_ID = 'tenant-r3-affinity';
const READY_LEASE_EXTENSION_MS = 120_000;
const PUBLISH_INTERVAL_MS = 30_000;
const CYCLE_STEP_SEC = 15;
const STABILITY_CYCLES = 20;
const BASE_NOW_MS = 1_700_000_000_000;
const FLUSH_PHASE_SEC = Object.freeze({
  n01: 30,
  n02: 34,
  n03: 38,
  n04: 42,
  n05: 46,
  n06: 50,
  n07: 54,
});

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function createSeededRandom(initialSeed = 12345) {
  let state = initialSeed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function buildCallBindingDefinition(bindingName, digitChar) {
  const bytes = STARTUP_WITNESS_COMPONENT_BYTES;
  const manifest = {
    artifact: {
      digest: `sha256:${digitChar.repeat(64)}`,
      media_type: 'application/wasm',
      ref: `registry.example.test/r3/${bindingName}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'call_v1', name: 'run'}],
    name: bindingName,
    runtime: {kind: RUNTIME_KIND.WASM_COMPONENT},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: `service-package-${digitChar.repeat(64)}`,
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
      name: bindingName,
      schema_version: 2,
      source: {
        kind: 'call',
        name: bindingName,
        statement: 'SELECT id FROM risk_events',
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
  return buildActivatedRequestBindingServiceDefinition(compiled, binding);
}

function upsertNodeRow(cache, nodeId, cpu, memory, nowMs) {
  cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
    connection_state: 'ready',
    disk_usage_percent: 15,
    host_cpu_utilization_percent: cpu,
    last_heartbeat: nowMs,
    latency_group_id: 'lg-primary',
    memory_usage_percent: memory,
    node_id: nodeId,
    ready_lease_expires_at: nowMs + READY_LEASE_EXTENSION_MS,
    status: 'active',
  });
}

function upsertRuntimeReplica(cache, replicaId, nodeId) {
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
    address: `${nodeId}/runtime/${replicaId}`,
    node_id: nodeId,
    replica_id: replicaId,
    service_id: replicaId,
    service_type: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
  });
}

function upsertDataPartition(cache, partitionId, tableName, replicaNodeIds) {
  const leaderNodeId = replicaNodeIds[0];
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPSERT, {
    leader_node_id: leaderNodeId,
    partition_id: partitionId,
    partition_key_end: null,
    partition_key_start: null,
    partition_version: 1,
    state: 'NORMAL',
    table_id: tableName,
    table_name: tableName,
  });
  for (const nodeId of replicaNodeIds) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
      address: `${nodeId}/partition/${partitionId}`,
      node_id: nodeId,
      partition_id: partitionId,
      raft_role: nodeId === leaderNodeId ? 'leader' : 'follower',
      service_id: `${partitionId}-${nodeId}`,
      service_type: 'partition',
      status: ReplicaStatus.ACTIVE,
    });
  }
}

function upsertActivationLease(cache, serviceId, nodeId, expiresAtMs, nowMs) {
  cache.applySystemTableChange(
    TABLES.CALL_ACTIVATION_LEASES,
    CDC_OPERATION.UPSERT,
    {
      lease_expires_at: expiresAtMs,
      lease_id: buildActivationLeaseId(serviceId, nodeId),
      node_id: nodeId,
      requested_at: nowMs,
      service_id: serviceId,
    },
  );
}

function createClusterHarness({
  bindingName,
  digitChar,
  initialIncumbentNodeIds,
  partitionCount = 9,
}) {
  let nowMs = BASE_NOW_MS;
  const nowFn = () => nowMs;
  const cache = new SystemTableCache();
  for (const nodeId of SEVEN_NODE_IDS) {
    upsertNodeRow(cache, nodeId, 20, 20, nowMs);
  }
  const definition = buildCallBindingDefinition(bindingName, digitChar);
  const serviceId = definition.service_id;
  cache.applySystemTableChange(
    TABLES.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    definition,
  );
  const partitions = [];
  for (let i = 0; i < partitionCount; i += 1) {
    const replicaNodes = [
      SEVEN_NODE_IDS[(i * 3) % SEVEN_NODE_IDS.length],
      SEVEN_NODE_IDS[(i * 3 + 1) % SEVEN_NODE_IDS.length],
      SEVEN_NODE_IDS[(i * 3 + 2) % SEVEN_NODE_IDS.length],
    ];
    const partitionId = `risk_events-p${i}`;
    upsertDataPartition(cache, partitionId, 'risk_events', replicaNodes);
    partitions.push({id: partitionId, replicas: replicaNodes});
  }
  let nextReplicaSeq = 1;
  for (const nodeId of initialIncumbentNodeIds) {
    upsertRuntimeReplica(cache, `${serviceId}-r${nextReplicaSeq}`, nodeId);
    nextReplicaSeq += 1;
  }

  let deferNextPublishOnNode = null;
  const nodePublishers = new Map();
  for (const nodeId of SEVEN_NODE_IDS) {
    const metrics = new ServicePartitionAccessMetrics();
    const gateway = {
      upsertSystemTableRow: async (tableName, row) => {
        if (deferNextPublishOnNode === nodeId) {
          deferNextPublishOnNode = null;
          return {success: false, outcome: 'mutation_readiness_deferred'};
        }
        cache.applySystemTableChange(tableName, CDC_OPERATION.UPSERT, row);
        return {success: true};
      },
    };
    const publisher = new ServicePartitionAccessPublisher({
      nodeId,
      metrics,
      getGateway: () => gateway,
      getLogger: () => null,
      intervalMs: PUBLISH_INTERVAL_MS,
      now: nowFn,
    });
    nodePublishers.set(nodeId, {metrics, publisher});
  }

  const controlPlaneReadinessService = createMockControlPlaneReadinessService({
    now: nowFn,
    systemTableCache: cache,
  });
  const coordinator = createMockCoordinator({controlPlaneReadinessService});
  const allowAll = createAllowAllStorageAdmissionService();
  const rebalancer = createTestRebalancer({
    controlPlaneReadinessService,
    entityId: serviceId,
    entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    nodeId: 'n03',
    nowFn,
    rebalanceCoordinator: coordinator,
    storageAdmissionService: allowAll,
    systemTableCache: cache,
  });
  rebalancer.isLeader = true;
  rebalancer.storageAdmissionService = allowAll;
  rebalancer.movePlanner.storageAdmissionService = allowAll;

  function applyPlannedMove(move) {
    if (move.type === REBALANCER_MOVE_TYPE.ADD) {
      upsertRuntimeReplica(cache, `${serviceId}-r${nextReplicaSeq}`, move.nodeId);
      nextReplicaSeq += 1;
      return;
    }
    if (move.type === REBALANCER_MOVE_TYPE.REPLACE) {
      const sourceRow = cache.filter(
        TABLES.SERVICES,
        (row) =>
          runtimeServiceReplicaBelongsToEntity(row.service_id, serviceId) &&
          row.service_type === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE &&
          (row.service_id === move.replicaId ||
            row.node_id === move.sourceNodeId),
      )[0];
      upsertRuntimeReplica(cache, `${serviceId}-r${nextReplicaSeq}`, move.nodeId);
      nextReplicaSeq += 1;
      if (sourceRow) {
        cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
          service_id: sourceRow.service_id,
        });
      }
      return;
    }
    if (move.type === REBALANCER_MOVE_TYPE.REMOVE) {
      const targetRow = cache.filter(
        TABLES.SERVICES,
        (row) =>
          runtimeServiceReplicaBelongsToEntity(row.service_id, serviceId) &&
          row.service_type === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE &&
          (row.service_id === move.replicaId || row.node_id === move.nodeId),
      )[0];
      if (targetRow) {
        cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
          service_id: targetRow.service_id,
        });
      }
    }
  }

  return {
    applyPlannedMove,
    cache,
    getNowMs: () => nowMs,
    nodePublishers,
    partitions,
    rebalancer,
    serviceId,
    setDeferNextPublishOnNode: (nodeId) => {
      deferNextPublishOnNode = nodeId;
    },
    setNowMs: (nextMs) => {
      nowMs = nextMs;
      for (const nodeId of SEVEN_NODE_IDS) {
        upsertNodeRow(cache, nodeId, 20, 20, nowMs);
      }
    },
    shutdown: () => rebalancer.shutdown(),
  };
}

function recordActiveSecondReads(harness, rand) {
  const activeHosts = new Set(
    harness.rebalancer.getCurrentReplicas().map((r) => r.node_id),
  );
  for (const part of harness.partitions) {
    const reads = Math.max(1, Math.round(4 * (0.75 + 0.5 * rand())));
    const eligible = part.replicas.filter((n) => activeHosts.has(n));
    if (eligible.length === 0) continue;
    const execNode = eligible[Math.floor(rand() * eligible.length)];
    const {metrics} = harness.nodePublishers.get(execNode);
    for (let i = 0; i < reads; i += 1) {
      metrics.record(
        harness.serviceId, [part.id], SERVICE_PARTITION_ACCESS_KIND.READ,
      );
    }
  }
}

const DEFERRED_PUBLISH_TICKS = new Set(['94:n02', '140:n06', '196:n05']);

async function fireStaggeredNodePublishers(harness, sec) {
  for (const nodeId of SEVEN_NODE_IDS) {
    const phase = FLUSH_PHASE_SEC[nodeId];
    if (sec >= phase && (sec - phase) % 30 === 0) {
      if (DEFERRED_PUBLISH_TICKS.has(`${sec}:${nodeId}`)) {
        harness.setDeferNextPublishOnNode(nodeId);
      }
      await harness.nodePublishers.get(nodeId).publisher.publishOnce();
    }
  }
}

async function runPlanningTick(harness, sec, currentMs, counters) {
  SEVEN_NODE_IDS.forEach((nodeId, idx) => {
    const cpu = 15 + ((sec + idx * 17) % 70);
    upsertNodeRow(harness.cache, nodeId, cpu, cpu, currentMs);
  });
  const policy = await harness.rebalancer.getPolicy();
  const currentReplicas = harness.rebalancer.getCurrentReplicas();
  const targetState = await harness.rebalancer.calculateTargetState(
    currentReplicas, policy,
  );
  const moves = harness.rebalancer.calculateMoves(currentReplicas, targetState);
  if (moves.length === 0) return;
  const limited = moves[0];
  counters.recordedMoves.push({sec, move: limited});
  if (limited.type === REBALANCER_MOVE_TYPE.REPLACE) counters.replaceMoves += 1;
  if (limited.type === REBALANCER_MOVE_TYPE.REMOVE) counters.removeMoves += 1;
  harness.applyPlannedMove(limited);
}

describe('Fix 2: runtime-service dataAffinity no ping-pong & adaptability', () => {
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

  it('emits 0 REPLACE moves and 0 base-incumbent evictions across 20 cycles ' +
    'of staggered 30s delta flushes, deferred publishes, live activation ' +
    'pins, and idle cooldown on a 7-node RF=3 Call Cell',
  async () => {
    const harness = createClusterHarness({
      bindingName: 'call-risk-lookup',
      digitChar: 'a',
      initialIncumbentNodeIds: ['n05', 'n06', 'n07', 'n01', 'n02'],
      partitionCount: 9,
    });
    try {
      const rand = createSeededRandom(20261210);
      const pinExpiryMs = BASE_NOW_MS + 500_000;
      upsertActivationLease(
        harness.cache, harness.serviceId, 'n01', pinExpiryMs, BASE_NOW_MS,
      );
      upsertActivationLease(
        harness.cache, harness.serviceId, 'n02', pinExpiryMs, BASE_NOW_MS,
      );

      const counters = {recordedMoves: [], removeMoves: 0, replaceMoves: 0};
      const totalSec = (STABILITY_CYCLES + 10) * CYCLE_STEP_SEC;
      for (let sec = 1; sec <= totalSec; sec += 1) {
        const currentMs = BASE_NOW_MS + sec * 1_000;
        harness.setNowMs(currentMs);
        if (sec <= STABILITY_CYCLES * CYCLE_STEP_SEC) {
          recordActiveSecondReads(harness, rand);
        }
        await fireStaggeredNodePublishers(harness, sec);
        if (sec % CYCLE_STEP_SEC === 0) {
          await runPlanningTick(harness, sec, currentMs, counters);
        }
      }

      assert.equal(
        counters.replaceMoves,
        0,
        'expected 0 REPLACE moves across 20 active + 10 cooldown cycles, ' +
          `got ${counters.replaceMoves}: ${JSON.stringify(counters.recordedMoves)}`,
      );
      assert.equal(
        counters.removeMoves,
        0,
        'expected 0 premature base-incumbent REMOVEs while pins live, ' +
          `got ${counters.removeMoves}: ${JSON.stringify(counters.recordedMoves)}`,
      );
    } finally {
      harness.shutdown();
    }
  });

  it('preserves adaptability: relocates incumbents cleanly onto {n05, n06, ' +
    'n07} under sustained concentrated partition skew, then holds steady',
  async () => {
    const harness = createClusterHarness({
      bindingName: 'call-hot-shard',
      digitChar: 'b',
      initialIncumbentNodeIds: ['n01', 'n02', 'n03'],
      partitionCount: 9,
    });
    try {
      // p6 is hosted exclusively on {n05, n06, n07} (zero overlap with
      // incumbents {n01, n02, n03}).
      const hotPartition = harness.partitions[6];
      assert.deepEqual([...hotPartition.replicas].sort(), ['n05', 'n06', 'n07']);

      const emittedReplaces = [];
      let observedSuboptimal = false;

      // Sustain exclusive reads of hotPartition across 4 publish intervals
      // (180s), running planning every 15s under moveLimit = 1.
      for (let sec = 1; sec <= 210; sec += 1) {
        const currentMs = BASE_NOW_MS + sec * 1_000;
        harness.setNowMs(currentMs);

        const hotNode = hotPartition.replicas[sec % hotPartition.replicas.length];
        const {metrics} = harness.nodePublishers.get(hotNode);
        for (let i = 0; i < 10; i += 1) {
          metrics.record(
            harness.serviceId,
            [hotPartition.id],
            SERVICE_PARTITION_ACCESS_KIND.READ,
          );
        }

        for (const nodeId of SEVEN_NODE_IDS) {
          const phase = FLUSH_PHASE_SEC[nodeId];
          if (sec >= phase && (sec - phase) % 30 === 0) {
            await harness.nodePublishers.get(nodeId).publisher.publishOnce();
          }
        }

        if (sec % CYCLE_STEP_SEC !== 0) {
          continue;
        }
        const policy = await harness.rebalancer.getPolicy();
        const currentReplicas = harness.rebalancer.getCurrentReplicas();
        const availableNodes = harness.rebalancer.getAvailableNodes();
        if (isDataAffinityPlacementSuboptimal(
          policy, currentReplicas, availableNodes,
        )) {
          observedSuboptimal = true;
        }
        const targetState = await harness.rebalancer.calculateTargetState(
          currentReplicas, policy,
        );
        const moves = harness.rebalancer.calculateMoves(
          currentReplicas, targetState,
        );
        if (moves.length > 0) {
          const limited = moves[0];
          if (limited.type === REBALANCER_MOVE_TYPE.REPLACE) {
            emittedReplaces.push({
              sec,
              source: limited.sourceNodeId,
              target: limited.nodeId,
            });
          }
          harness.applyPlannedMove(limited);
        }
      }

      assert.equal(
        observedSuboptimal,
        true,
        'sustained concentrated skew must be observed as affinity suboptimal',
      );
      assert.equal(
        emittedReplaces.length,
        3,
        'expected exactly 3 convergent REPLACE moves onto hot nodes, ' +
          `got ${JSON.stringify(emittedReplaces)}`,
      );
      const finalNodes = harness.rebalancer
        .getCurrentReplicas()
        .map((replica) => replica.node_id)
        .sort();
      assert.deepEqual(
        finalNodes,
        ['n05', 'n06', 'n07'],
        'all 3 replicas must converge onto the hot partition hosts',
      );
    } finally {
      harness.shutdown();
    }
  });

  it('guards initial incumbent flush on real-shape RUNTIME_SERVICE rows without ' +
    'partition_id via runtimeServiceReplicaBelongsToEntity',
  async () => {
    const harness = createClusterHarness({
      bindingName: 'call-initial-flush-guard',
      digitChar: 'c',
      initialIncumbentNodeIds: ['n01', 'n05', 'n06'],
      partitionCount: 9,
    });
    try {
      const runtimeRows = harness.cache.filter(
        TABLES.SERVICES,
        (row) =>
          row.service_type === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE &&
          runtimeServiceReplicaBelongsToEntity(row.service_id, harness.serviceId),
      );
      assert.equal(runtimeRows.length, 3);
      for (const row of runtimeRows) {
        assert.equal(
          row.partition_id,
          undefined,
          'real RUNTIME_SERVICE rows never carry partition_id',
        );
      }

      // First staggered publish window: only n01 flushes reads for p0 (hosted on
      // {n01, n02, n03}), while active table-holding incumbents n05 and n06 have
      // not flushed their first window yet.
      const firstFlushMs = BASE_NOW_MS + 30_000;
      harness.setNowMs(firstFlushMs);
      const n01Publisher = harness.nodePublishers.get('n01');
      for (let i = 0; i < 20; i += 1) {
        n01Publisher.metrics.record(
          harness.serviceId, [harness.partitions[0].id], SERVICE_PARTITION_ACCESS_KIND.READ,
        );
      }
      await n01Publisher.publisher.publishOnce();

      const history = createServiceDataAffinityHistory(harness.serviceId);
      const firstSweep = buildServiceDataAffinityWeights({
        guardInitialIncumbentFlush: true,
        history,
        nowMs: firstFlushMs,
        serviceId: harness.serviceId,
        systemTableCache: harness.cache,
      });
      assert.equal(firstSweep.nodeWeights.n01, 1);
      assert.equal(
        firstSweep.awaitingInitialIncumbentFlush,
        true,
        'guardInitialIncumbentFlush must return true on real-shape RUNTIME_SERVICE ' +
          'rows lacking partition_id during the first publish sweep',
      );

      // Once a second publish window arrives, the initial flush guard clears.
      const secondFlushMs = BASE_NOW_MS + 60_000;
      harness.setNowMs(secondFlushMs);
      for (let i = 0; i < 20; i += 1) {
        n01Publisher.metrics.record(
          harness.serviceId, [harness.partitions[0].id], SERVICE_PARTITION_ACCESS_KIND.READ,
        );
      }
      await n01Publisher.publisher.publishOnce();

      const secondSweep = buildServiceDataAffinityWeights({
        guardInitialIncumbentFlush: true,
        history,
        nowMs: secondFlushMs,
        serviceId: harness.serviceId,
        systemTableCache: harness.cache,
      });
      assert.equal(
        secondSweep.awaitingInitialIncumbentFlush,
        false,
        'guard clears once >= 2 windows have been observed',
      );
    } finally {
      harness.shutdown();
    }
  });
});

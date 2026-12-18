/**
 * Composed Wave 1 witness across Tracks A, B, and C using real production
 * owners (no fake mocks of the owners under test):
 *
 *   1. Stability vs Adaptability (7-node / 5-binding topology):
 *      Real UnifiedRebalancer + UnifiedRebalancerPolicySchedulerMethods +
 *      MovePlanner + PlacementOwnerDecision hold 0 unnecessary REPLACE moves
 *      across 10 rounds of 5%-95% CPU/memory spikes on 5 binding services,
 *      then emit a legitimate relocation REPLACE when sustained partition
 *      data-affinity shifts above hysteresis.
 *   2. Concurrent activation leases (Track C) feeding >3-node activation
 *      pinning (Track A):
 *      Real better-sqlite3 + SQLQueryEngine + CallActivationLeaseOwner run
 *      concurrent overlapping lease publications & monotonic renewal checks
 *      for 5+ nodes (exceeding base replicaCount = 3), read back active
 *      leases authoritatively, and feed them through SystemTableCache into
 *      UnifiedRebalancer under moveLimit = 1 — proving ADD pins strictly
 *      precede REPLACE, zero pin starvation, zero oscillation once pins are
 *      satisfied, and zero REPLACE storm.
 *   3. Genuine relocation with make-before-break graceful drain (Track A + B):
 *      Track A's genuine data-affinity REPLACE transitions to
 *      replace_source_removal on incumbent WasiComponentCellRuntime +
 *      ServiceRuntimeLifecycle + SQLQueryEngine/RuntimeReplicaStateProjectionOwner
 *      + RuntimeServiceHandler (using real drain-witness-cell-worker.js) —
 *      proving REMOVING is durably projected before teardown, all in-flight
 *      invocations complete 100% cleanly, new invocations arriving after drain
 *      entry fail closed pre-execution, and teardown leaves 0 leaked workers
 *      and 0 ghost rows.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';

import {
  CALL_ACTIVATION_LEASES_SCHEMA,
} from '../../src/bootstrap/system-table-runtime-schema-definitions.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CDC_OPERATION,
  RUNTIME_KIND,
  SERVICE_PARTITION_ACCESS_COL as SPA_COL,
  SERVICE_PARTITION_ACCESS_KIND,
  TABLES,
  UNIFIED_SERVICE_TYPE,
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
import {RuntimeServiceHandler} from
  '../../src/node/runtime-service-handler.js';
import {
  RUNTIME_REPLICA_STATE_PROJECTION_EVENT,
  RuntimeReplicaStateProjectionOwner,
} from '../../src/query/runtime-replica-state-projection-owner.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {EXECUTOR_OUTCOME_TYPE} from
  '../../src/rebalancer/executor-outcome-constants.js';
import {
  ExecutorOutcomeEmitter,
  OUTCOME_EVENT_NAME,
} from '../../src/rebalancer/executor-outcome-emitter.js';
import {
  PLACEMENT_OWNER_POLICY,
  PLACEMENT_OWNER_SCORE_PROFILE,
} from '../../src/rebalancer/placement-owner-constants.js';
import {
  buildPlacementOwnerDecision,
  isDataAffinityPlacementSuboptimal,
} from '../../src/rebalancer/placement-owner-decision.js';
import {
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
  REBALANCER_TRIGGER,
} from '../../src/rebalancer/rebalancer-constants.js';
import {
  ReplicaOperationField,
  ReplicaOperationReason,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {OperationType} from '../../src/rebalancer/replica-operation-progress.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {CELL_DRAIN_OUTCOME} from
  '../../src/runtime/wasi-component-cell-drain.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {RuntimeServiceAdapter} from
  '../../src/service/adapters/runtime-service-adapter.js';
import {
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
} from '../../src/service/call-activation-lease-owner.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
} from '../../src/service/call-cell-routing-contract.js';
import {ServiceLifecycleManager} from
  '../../src/service/service-lifecycle-manager.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';
import {createMockMessageRouter} from
  '../query/sql-query-engine-test-support.js';
import {
  STARTUP_WITNESS_COMPONENT_BYTES,
} from '../runtime/wasi-component-startup-witness-fixture.js';
import {
  createActualRow,
} from '../service/minimal-deployment-request-cell-routing-fixture.js';
import {
  createAllowAllStorageAdmissionService,
  createMockControlPlaneReadinessService,
  createMockCoordinator,
  createTestRebalancer,
} from './test-helpers.js';

const HOST_CALL_WORKER_PATH = fileURLToPath(
  new URL('../runtime/helpers/drain-witness-cell-worker.js', import.meta.url),
);

const SEVEN_NODE_IDS = Object.freeze([
  'n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7',
]);
const TENANT_ID = 'tenant-wave1';
const BASE_NOW_MS = Date.now();
const READY_LEASE_EXTENSION_MS = 120_000;
const ACTIVATION_LEASE_MS = 120_000;
const SPIKE_ROUNDS = 10;
const QUERY_MESSAGE_TYPE = 'QUERY';
const LEASE_PARTITION_ID = `${TABLES.CALL_ACTIVATION_LEASES}-p1`;
const IN_FLIGHT_HOLD_MS = 120;
const WAIT_TIMEOUT_MS = 4_000;
const POLL_INTERVAL_MS = 10;

const SPIKE_LOAD_PROFILES = Object.freeze([
  Object.freeze([95, 92, 90, 5, 8, 6, 7]),
  Object.freeze([5, 95, 93, 91, 6, 7, 8]),
  Object.freeze([8, 6, 95, 94, 92, 5, 7]),
  Object.freeze([6, 7, 5, 95, 93, 91, 8]),
  Object.freeze([90, 5, 8, 6, 95, 94, 92]),
  Object.freeze([93, 91, 6, 8, 5, 95, 94]),
  Object.freeze([94, 92, 90, 7, 6, 5, 95]),
  Object.freeze([95, 5, 95, 5, 95, 5, 95]),
  Object.freeze([5, 95, 5, 95, 5, 95, 5]),
  Object.freeze([88, 95, 12, 94, 9, 95, 11]),
]);

function initLoggingAndConfig() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function resetLoggingAndConfig() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, reject, resolve};
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(POLL_INTERVAL_MS);
  }
  assert.fail(`Timed out waiting for: ${description}`);
}

async function awaitEnteredOrEarlyExit(enteredPromise, invokePromise, label) {
  const outcome = await Promise.race([
    enteredPromise.then(() => ({entered: true})),
    invokePromise.then(
      (result) => ({entered: false, result}),
      (error) => ({entered: false, error}),
    ),
  ]);
  if (!outcome.entered) {
    assert.fail(
      `${label} exited before entering host call: ` +
        `${outcome.error ? outcome.error.message : JSON.stringify(outcome.result)}`,
    );
  }
}

function buildCallBindingBundle(bindingName, digitChar) {
  const bytes = STARTUP_WITNESS_COMPONENT_BYTES;
  const manifest = {
    artifact: {
      digest: `sha256:${digitChar.repeat(64)}`,
      media_type: 'application/wasm',
      ref: `registry.example.test/wave1/${bindingName}:1.0.0`,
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
        statement: `SELECT id FROM ${bindingName.replace(/-/gu, '_')}_items`,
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
  const definition = buildActivatedRequestBindingServiceDefinition(
    compiled,
    binding,
  );
  return {artifact, binding, bindingRow, declaration, definition};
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

function upsertRuntimeReplicaRow(cache, entityId, replicaId, nodeId) {
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
    address: `${nodeId}/runtime/${replicaId}`,
    node_id: nodeId,
    partition_id: entityId,
    replica_id: replicaId,
    service_id: replicaId,
    service_type: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
  });
}

function upsertDataPartitionPlacement(cache, partitionId, replicaNodeIds, leaderNodeId) {
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPSERT, {
    leader_node_id: leaderNodeId,
    partition_id: partitionId,
    partition_key_end: null,
    partition_key_start: null,
    partition_version: 1,
    state: 'NORMAL',
    table_name: 'orders',
  });
  for (const existing of cache.filter(
    TABLES.SERVICES,
    (row) =>
      row.partition_id === partitionId &&
      row.service_type === 'partition',
  )) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
      service_id: existing.service_id,
    });
  }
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

function upsertServicePartitionAccess(cache, serviceId, nodeId, accessMap, nowMs) {
  cache.applySystemTableChange(
    TABLES.SERVICE_PARTITION_ACCESS,
    CDC_OPERATION.UPSERT,
    {
      [SPA_COL.ACCESS_ID]: `${serviceId}:${nodeId}`,
      [SPA_COL.ACCESS_JSON]: JSON.stringify(accessMap),
      [SPA_COL.NODE_ID]: nodeId,
      [SPA_COL.PUBLISHED_AT]: nowMs,
      [SPA_COL.SERVICE_ID]: serviceId,
      [SPA_COL.WINDOW_STARTED_AT]: nowMs - 5_000,
    },
  );
}

function createRuntimeRebalancerForCache({
  cache,
  entityId,
  nowFn,
  rebalanceCoordinator = null,
}) {
  const controlPlaneReadinessService = createMockControlPlaneReadinessService({
    now: nowFn,
    systemTableCache: cache,
  });
  const coordinator = rebalanceCoordinator || createMockCoordinator({
    controlPlaneReadinessService,
  });
  const allowAll = createAllowAllStorageAdmissionService();
  const rebalancer = createTestRebalancer({
    controlPlaneReadinessService,
    entityId,
    entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    nodeId: 'n1',
    nowFn,
    rebalanceCoordinator: coordinator,
    storageAdmissionService: allowAll,
    systemTableCache: cache,
  });
  rebalancer.isLeader = true;
  rebalancer.storageAdmissionService = allowAll;
  rebalancer.movePlanner.storageAdmissionService = allowAll;
  return {coordinator, rebalancer};
}

function isQueryDeliveryMessage(message) {
  return message?.type === QUERY_MESSAGE_TYPE ||
    message?.payload?.type === QUERY_MESSAGE_TYPE;
}

function executeSqliteLeaseSql(database, sql, params, sqliteErrors) {
  try {
    if (/^\s*SELECT/iu.test(sql)) {
      const rows = database.prepare(sql).all(...params);
      return {
        count: rows.length,
        partitionId: LEASE_PARTITION_ID,
        rows,
        success: true,
      };
    }
    const outcome = database.prepare(sql).run(...params);
    return {
      affectedRows: outcome.changes,
      changes: outcome.changes,
      partitionId: LEASE_PARTITION_ID,
      rows: [],
      success: true,
    };
  } catch (error) {
    sqliteErrors.push({code: error.code || null, message: error.message});
    return {
      error: error.message,
      errorCode: error.code || 'SQLITE_ERROR',
      partitionId: LEASE_PARTITION_ID,
      success: false,
    };
  }
}

function createRealSqliteLeaseEngine() {
  const database = new Database(':memory:');
  database.exec(generateCreateTableSQL(CALL_ACTIVATION_LEASES_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(
    CALL_ACTIVATION_LEASES_SCHEMA,
  )) {
    database.exec(indexSql);
  }
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.UPSERT, {
    active_partition_version: 1,
    primary_key: 'lease_id',
    table_id: TABLES.CALL_ACTIVATION_LEASES,
    table_name: TABLES.CALL_ACTIVATION_LEASES,
  });
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPSERT, {
    leader_node_id: 'n1',
    partition_id: LEASE_PARTITION_ID,
    partition_key_end: null,
    partition_key_start: null,
    partition_version: 1,
    state: 'NORMAL',
    table_name: TABLES.CALL_ACTIVATION_LEASES,
  });
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
    address: `n1/partition/${LEASE_PARTITION_ID}`,
    node_id: 'n1',
    partition_id: LEASE_PARTITION_ID,
    raft_role: 'leader',
    service_id: LEASE_PARTITION_ID,
    service_type: 'partition',
    status: ReplicaStatus.ACTIVE,
  });
  const sqliteErrors = [];
  const messageRouter = {
    async deliver(_address, message) {
      if (!isQueryDeliveryMessage(message)) {
        return buildDeliveryEnvelope({acknowledged: true}, {success: true});
      }
      await new Promise((resolve) => setImmediate(resolve));
      const sql = message.sql || message.payload?.sql;
      const params = message.params || message.payload?.params || [];
      const outcome = executeSqliteLeaseSql(
        database, sql, params, sqliteErrors,
      );
      return buildDeliveryEnvelope({acknowledged: true}, outcome);
    },
    send: async () => ({success: true}),
  };
  const engine = new SQLQueryEngine({
    autoStartDistributedTransactionRecovery: false,
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    nodeId: 'n1',
    systemCache: cache,
  });
  return {
    async close() {
      await engine.shutdown();
      database.close();
    },
    database,
    engine,
    readAllRows() {
      return database
        .prepare(`SELECT * FROM ${TABLES.CALL_ACTIVATION_LEASES}`)
        .all();
    },
    sqliteErrors,
  };
}

function buildCallEnvelope(bindingName, route, invocationId) {
  return {
    metadata: {roles: ['application']},
    operation: CALL_CELL_ROUTE_OPERATION,
    payload: {
      batch: [],
      call: {
        arguments: JSON.stringify({invocationId}),
        name: bindingName,
      },
      invocation: {
        callCell: {
          emitBudget: 2,
          nestedCallBudget: 2,
        },
        deadlineMs: Date.now() + 10_000,
        exportName: 'run',
        id: invocationId,
        intentDigest: sha256(invocationId),
      },
      route,
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    },
    principal: 'app-user',
    tenantId: TENANT_ID,
  };
}

function createTrackingServicesOwner(runtimeCache, projectedStatuses, events) {
  const servicesRows = new Map();
  for (const row of runtimeCache.getAll(SYSTEM_TABLE_NAME.SERVICES)) {
    servicesRows.set(row.service_id, {...row});
  }
  return {
    async insertService(row) {
      servicesRows.set(row.service_id, {...row});
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICES,
        CDC_OPERATION.UPSERT,
        {...row},
      );
      projectedStatuses.push(row.status);
      events.push(`projection:insert:${row.status}:${row.service_id}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
    async removeService(serviceId) {
      servicesRows.delete(serviceId);
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICES,
        CDC_OPERATION.DELETE,
        {service_id: serviceId},
      );
      projectedStatuses.push('stopped');
      events.push(`projection:stopped:${serviceId}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
    async updateService(serviceId, expectedIdentity, data) {
      const existing = servicesRows.get(serviceId);
      if (!existing ||
          existing.service_type !== expectedIdentity.service_type ||
          existing.node_id !== expectedIdentity.node_id) {
        return {affectedRows: 0, partitionResult: {affectedRows: 0}, success: true};
      }
      if (data.status === ReplicaStatus.REMOVING) {
        await sleep(40);
      }
      const next = {...existing, ...data};
      servicesRows.set(serviceId, next);
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICES,
        CDC_OPERATION.UPSERT,
        next,
      );
      projectedStatuses.push(data.status);
      events.push(`projection:update:${data.status}:${serviceId}`);
      return {affectedRows: 1, partitionResult: {affectedRows: 1}, success: true};
    },
  };
}

function assertDrainEventOrdering(events, replicaSource) {
  const removingAppliedIdx = events.indexOf(
    `projectionOwner:applied:${ReplicaStatus.REMOVING}:${replicaSource}`,
  );
  const endpointIdx = events.indexOf(`endpoint:removed:${replicaSource}`);
  const host0Idx = events.indexOf('hostCall:resolved:0');
  const host1Idx = events.indexOf('hostCall:resolved:1');
  const terminatedIdx = events.indexOf(`worker:terminated:${replicaSource}`);
  const stoppedIdx = events.indexOf(`projection:stopped:${replicaSource}`);
  assert.ok(removingAppliedIdx >= 0 && removingAppliedIdx < terminatedIdx);
  assert.ok(endpointIdx >= 0 && endpointIdx < terminatedIdx);
  assert.ok(host0Idx >= 0 && host0Idx < terminatedIdx);
  assert.ok(host1Idx >= 0 && host1Idx < terminatedIdx);
  assert.ok(terminatedIdx >= 0 && terminatedIdx < stoppedIdx);
}

describe('Wave 1 composed stability, activation leases, and graceful drain', () => {
  it('Test 1 (Stability vs Adaptability): 7-node / 5-binding topology holds ' +
    '0 unnecessary REPLACEs across 10 rounds of 5%-95% CPU/mem spikes, then ' +
    'relocates cleanly on a sustained data-affinity shift', async () => {
    initLoggingAndConfig();
    const rebalancers = [];
    try {
      const nowMs = BASE_NOW_MS;
      const nowFn = () => nowMs;
      const cache = new SystemTableCache();
      for (const nodeId of SEVEN_NODE_IDS) {
        upsertNodeRow(cache, nodeId, 15, 15, nowMs);
      }

      const bindingSpecs = [
        {digit: '1', name: 'binding-alpha', nodes: ['n1', 'n2', 'n3']},
        {digit: '2', name: 'binding-beta', nodes: ['n2', 'n3', 'n4']},
        {digit: '3', name: 'binding-gamma', nodes: ['n3', 'n4', 'n5']},
        {digit: '4', name: 'binding-delta', nodes: ['n4', 'n5', 'n6']},
        {digit: '5', name: 'binding-epsilon', nodes: ['n5', 'n6', 'n7']},
      ];

      const services = bindingSpecs.map((spec, index) => {
        const bundle = buildCallBindingBundle(spec.name, spec.digit);
        const entityId = bundle.definition.service_id;
        cache.applySystemTableChange(
          TABLES.SERVICE_DEFINITIONS,
          CDC_OPERATION.UPSERT,
          bundle.definition,
        );
        const partitionId = `orders-p${index + 1}`;
        upsertDataPartitionPlacement(
          cache, partitionId, spec.nodes, spec.nodes[0],
        );
        upsertServicePartitionAccess(
          cache,
          entityId,
          spec.nodes[0],
          {[partitionId]: {[SERVICE_PARTITION_ACCESS_KIND.READ]: 500}},
          nowMs,
        );
        spec.nodes.forEach((nodeId, replicaIdx) => {
          upsertRuntimeReplicaRow(
            cache, entityId, `${entityId}-r${replicaIdx + 1}`, nodeId,
          );
        });
        const {rebalancer} = createRuntimeRebalancerForCache({
          cache, entityId, nowFn,
        });
        rebalancers.push(rebalancer);
        return {entityId, partitionId, rebalancer, spec};
      });

      // Phase A: 10 rounds of sharp 5%-95% CPU/mem spikes across all 7 nodes.
      let totalReplaceMovesUnderSpikes = 0;
      let totalMovesUnderSpikes = 0;
      for (let round = 0; round < SPIKE_ROUNDS; round += 1) {
        const profile = SPIKE_LOAD_PROFILES[round];
        SEVEN_NODE_IDS.forEach((nodeId, nodeIdx) => {
          const load = profile[nodeIdx];
          upsertNodeRow(cache, nodeId, load, load, nowMs);
        });
        for (const entry of services) {
          const policy = await entry.rebalancer.getPolicy();
          const currentReplicas = entry.rebalancer.getCurrentReplicas();
          const availableNodes = entry.rebalancer.getAvailableNodes();
          assert.equal(availableNodes.length, SEVEN_NODE_IDS.length);
          assert.equal(
            isDataAffinityPlacementSuboptimal(
              policy, currentReplicas, availableNodes,
            ),
            false,
            `round ${round}: ${entry.spec.name} affinity observer must stay converged`,
          );
          assert.equal(
            entry.rebalancer.isSuboptimalState(
              currentReplicas, policy, availableNodes,
            ),
            false,
            `round ${round}: ${entry.spec.name} planner observer must stay optimal`,
          );
          const decision = buildPlacementOwnerDecision({
            candidateNodes: availableNodes,
            currentReplicas,
            placementPolicy: PLACEMENT_OWNER_POLICY.RUNTIME_SERVICE_SPREAD,
            policy,
            scoreProfile: PLACEMENT_OWNER_SCORE_PROFILE.SUITABILITY,
            targetCount: policy.targetReplicaCount,
          });
          assert.deepEqual(
            [...decision.intent.targetNodeIds].sort(),
            [...entry.spec.nodes].sort(),
            `round ${round}: ${entry.spec.name} placement owner retains incumbents`,
          );
          const targetState = await entry.rebalancer.calculateTargetState(
            currentReplicas, policy,
          );
          const moves = entry.rebalancer.calculateMoves(
            currentReplicas, targetState,
          );
          totalMovesUnderSpikes += moves.length;
          totalReplaceMovesUnderSpikes += moves.filter(
            (move) => move.type === REBALANCER_MOVE_TYPE.REPLACE,
          ).length;
        }
      }
      assert.equal(
        totalReplaceMovesUnderSpikes,
        0,
        '0 unnecessary REPLACE moves across 5 bindings x 10 CPU/mem spike rounds',
      );
      assert.equal(
        totalMovesUnderSpikes,
        0,
        '0 total churn moves across 5 bindings x 10 CPU/mem spike rounds',
      );

      // Phase B: Sustained genuine data-affinity shift on binding-alpha.
      // Shift orders-p1 off n3 onto n6 while n6 runs hot (75% CPU/mem) and n3
      // is idle (5% CPU/mem) — proving adaptability beats transient load.
      const alpha = services[0];
      upsertNodeRow(cache, 'n3', 5, 5, nowMs);
      upsertNodeRow(cache, 'n6', 75, 75, nowMs);
      upsertDataPartitionPlacement(
        cache, alpha.partitionId, ['n1', 'n2', 'n6'], 'n6',
      );
      upsertServicePartitionAccess(
        cache,
        alpha.entityId,
        'n1',
        {
          [alpha.partitionId]: {
            [SERVICE_PARTITION_ACCESS_KIND.READ]: 1_000,
            [SERVICE_PARTITION_ACCESS_KIND.WRITE]: 400,
          },
        },
        nowMs,
      );

      const shiftedPolicy = await alpha.rebalancer.getPolicy();
      const alphaReplicasBefore = alpha.rebalancer.getCurrentReplicas();
      const availableNodesAfterShift = alpha.rebalancer.getAvailableNodes();
      assert.equal(
        isDataAffinityPlacementSuboptimal(
          shiftedPolicy, alphaReplicasBefore, availableNodesAfterShift,
        ),
        true,
        'sustained data-affinity shift above hysteresis marks placement suboptimal',
      );
      const shiftedTarget = await alpha.rebalancer.calculateTargetState(
        alphaReplicasBefore, shiftedPolicy,
      );
      const shiftedMoves = alpha.rebalancer.calculateMoves(
        alphaReplicasBefore, shiftedTarget,
      );
      assert.equal(
        shiftedMoves.length,
        1,
        'scheduler emits exactly 1 legitimate relocation move for binding-alpha',
      );
      assert.equal(shiftedMoves[0].type, REBALANCER_MOVE_TYPE.REPLACE);
      assert.equal(shiftedMoves[0].sourceNodeId, 'n3');
      assert.equal(shiftedMoves[0].nodeId, 'n6');

      // Apply the single legitimate relocation and verify stability returns.
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
        service_id: `${alpha.entityId}-r3`,
      });
      upsertRuntimeReplicaRow(
        cache, alpha.entityId, `${alpha.entityId}-r4`, 'n6',
      );
      upsertNodeRow(cache, 'n6', 95, 95, nowMs);
      upsertNodeRow(cache, 'n3', 5, 5, nowMs);
      const convergedReplicas = alpha.rebalancer.getCurrentReplicas();
      const convergedTarget = await alpha.rebalancer.calculateTargetState(
        convergedReplicas, shiftedPolicy,
      );
      assert.deepEqual(
        alpha.rebalancer.calculateMoves(convergedReplicas, convergedTarget),
        [],
        'after legitimate affinity relocation, subsequent spikes emit 0 moves',
      );
    } finally {
      for (const rebalancer of rebalancers) {
        rebalancer.shutdown();
      }
      resetLoggingAndConfig();
    }
  });

  it('Test 2 (Track C -> Track A): concurrent SQLite activation leases for ' +
    '5+ nodes feed >3-node activation pinning under moveLimit=1 with ADD ' +
    'priority, zero starvation, zero oscillation, and clean expiry reclaim',
  async () => {
    initLoggingAndConfig();
    const sqliteHarness = createRealSqliteLeaseEngine();
    let rebalancer = null;
    try {
      let currentNowMs = BASE_NOW_MS;
      const bundle = buildCallBindingBundle('binding-lease-pin', '6');
      const entityId = bundle.definition.service_id;
      const pinnedNodes = ['n1', 'n2', 'n4', 'n5', 'n6'];
      const concurrentPublishersPerNode = 4;

      let publisherTick = 0;
      const leaseOwner = createCallActivationLeaseOwner({
        executeInternal: (sql, params) => sqliteHarness.engine.executeQuery(
          sql,
          params,
          {requireLeader: true, sessionId: 'wave1-concurrent-leases'},
        ),
        leaseMs: ACTIVATION_LEASE_MS,
        nowProvider: () => {
          const tick = currentNowMs + publisherTick * 1_000;
          publisherTick += 1;
          return tick;
        },
      });

      // Fire 20 overlapping concurrent lease publications across 5 nodes
      // (exceeding base replicaCount = 3).
      const concurrentPublishes = [];
      for (const nodeId of pinnedNodes) {
        for (let attempt = 0; attempt < concurrentPublishersPerNode; attempt += 1) {
          concurrentPublishes.push(
            leaseOwner.publishActivationLease(entityId, nodeId),
          );
        }
      }
      const settledLeases = await Promise.all(concurrentPublishes);
      assert.equal(
        settledLeases.length,
        pinnedNodes.length * concurrentPublishersPerNode,
      );
      assert.deepEqual(
        sqliteHarness.sqliteErrors,
        [],
        '0 SQLite UNIQUE/PRIMARY KEY errors across 20 concurrent publications',
      );

      // Verify monotonic non-shortening renewal: attempt a stale publish
      // with an older clock on n4 and verify stored lease_expires_at never
      // regresses.
      const n4BeforeStale = await leaseOwner.readLease(entityId, 'n4');
      assert.ok(n4BeforeStale, 'n4 lease must exist in SQLite');
      const staleLeaseOwner = createCallActivationLeaseOwner({
        executeInternal: (sql, params) => sqliteHarness.engine.executeQuery(
          sql,
          params,
          {requireLeader: true, sessionId: 'wave1-stale-renewal'},
        ),
        leaseMs: ACTIVATION_LEASE_MS,
        nowProvider: () => BASE_NOW_MS - 30_000,
      });
      const staleResult = await staleLeaseOwner.publishActivationLease(
        entityId, 'n4',
      );
      assert.equal(
        staleResult.leaseExpiresAt,
        n4BeforeStale.lease_expires_at,
        'stale renewal must preserve authoritative higher expiry',
      );

      // Authoritative readback via CallActivationLeaseOwner for all 5 nodes.
      const authoritativeLeaseRows = [];
      for (const nodeId of pinnedNodes) {
        const row = await leaseOwner.readLease(entityId, nodeId);
        assert.ok(row, `authoritative readLease must return row for ${nodeId}`);
        assert.equal(row.lease_id, buildActivationLeaseId(entityId, nodeId));
        assert.ok(
          row.lease_expires_at > currentNowMs,
          `lease for ${nodeId} must be live`,
        );
        authoritativeLeaseRows.push(row);
      }
      assert.equal(
        sqliteHarness.readAllRows().length,
        pinnedNodes.length,
        'exactly 5 deduplicated lease rows in real SQLite',
      );

      // Feed authoritative lease rows (plus 1 expired lease on n7 as negative
      // control) into real SystemTableCache + UnifiedRebalancer with base
      // replicas on {n1, n2, n3} and a competing affinity gradient on n7 over n3.
      const cache = new SystemTableCache();
      for (const nodeId of SEVEN_NODE_IDS) {
        upsertNodeRow(cache, nodeId, 20, 20, currentNowMs);
      }
      cache.applySystemTableChange(
        TABLES.SERVICE_DEFINITIONS,
        CDC_OPERATION.UPSERT,
        bundle.definition,
      );
      for (const row of authoritativeLeaseRows) {
        cache.applySystemTableChange(
          TABLES.CALL_ACTIVATION_LEASES,
          CDC_OPERATION.UPSERT,
          row,
        );
      }
      cache.applySystemTableChange(
        TABLES.CALL_ACTIVATION_LEASES,
        CDC_OPERATION.UPSERT,
        {
          lease_expires_at: currentNowMs - 1,
          lease_id: buildActivationLeaseId(entityId, 'n7'),
          node_id: 'n7',
          requested_at: currentNowMs - ACTIVATION_LEASE_MS - 1,
          service_id: entityId,
        },
      );
      ['n1', 'n2', 'n3'].forEach((nodeId, idx) => {
        upsertRuntimeReplicaRow(
          cache, entityId, `${entityId}-r${idx + 1}`, nodeId,
        );
      });
      upsertDataPartitionPlacement(cache, 'pin-orders-p1', ['n1', 'n2', 'n7'], 'n7');
      upsertServicePartitionAccess(
        cache,
        entityId,
        'n1',
        {'pin-orders-p1': {[SERVICE_PARTITION_ACCESS_KIND.READ]: 800}},
        currentNowMs,
      );

      // Coordinator applying each emitted move to SystemTableCache (simulating
      // completed replica operation under real moveLimit = 1).
      const dispatchedMoves = [];
      let nextReplicaSeq = 4;
      const controlPlaneReadinessService = createMockControlPlaneReadinessService({
        now: () => currentNowMs,
        systemTableCache: cache,
      });
      const baseCoordinator = createMockCoordinator({
        controlPlaneReadinessService,
      });
      const applyingCoordinator = {
        ...baseCoordinator,
        async createOperation(move) {
          dispatchedMoves.push(move);
          if (move.type === OperationType.ADD) {
            const replicaId = `${entityId}-r${nextReplicaSeq}`;
            nextReplicaSeq += 1;
            upsertRuntimeReplicaRow(cache, entityId, replicaId, move.nodeId);
          } else if (move.type === OperationType.REPLACE) {
            const sourceRow = cache.filter(
              TABLES.SERVICES,
              (row) =>
                row.partition_id === entityId &&
                row.service_type === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE &&
                row.node_id === move.sourceNodeId,
            )[0];
            const replicaId = `${entityId}-r${nextReplicaSeq}`;
            nextReplicaSeq += 1;
            upsertRuntimeReplicaRow(cache, entityId, replicaId, move.nodeId);
            if (sourceRow) {
              cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
                service_id: sourceRow.service_id,
              });
            }
          } else if (move.type === OperationType.REMOVE) {
            const targetRow = cache.filter(
              TABLES.SERVICES,
              (row) =>
                row.partition_id === entityId &&
                row.service_type === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE &&
                (row.service_id === move.replicaId ||
                  row.node_id === move.nodeId),
            )[0];
            if (targetRow) {
              cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
                service_id: targetRow.service_id,
              });
            }
          }
          return baseCoordinator.createOperation(move);
        },
      };

      ({rebalancer} = createRuntimeRebalancerForCache({
        cache,
        entityId,
        nowFn: () => currentNowMs,
        rebalanceCoordinator: applyingCoordinator,
      }));

      // Verify policy reads exactly the 5 live pins and ignores expired n7.
      const livePolicy = await rebalancer.getPolicy();
      assert.deepEqual(
        livePolicy.activationPinNodeIds,
        pinnedNodes,
        'policy consumes exactly the 5 live SQLite activation pins (excluding expired n7)',
      );

      // Step 1: all 3 unplaced activation pins (n4, n5, n6) dispatch concurrently
      // as independent-host ADDs strictly ahead of the competing REPLACE (which
      // is never mixed into an ADD cycle).
      const unplacedPins = new Set(['n4', 'n5', 'n6']);
      while (unplacedPins.size > 0) {
        const result = await rebalancer.rebalance(REBALANCER_TRIGGER.PERIODIC);
        assert.equal(result.success, true);
        assert.ok(
          result.moves.length >= 1,
          'expected at least one independent-host ADD move',
        );
        for (const moveResult of result.moves) {
          assert.equal(
            moveResult.skipped,
            undefined,
            `expected executable move, got ${JSON.stringify(moveResult)}`,
          );
          assert.equal(
            moveResult.operation.toUpperCase(),
            OperationType.ADD,
            'live activation pin ADDs must precede competing REPLACE and never mix with REPLACE',
          );
          assert.equal(
            unplacedPins.has(moveResult.nodeId),
            true,
            `ADD targets unplaced pin (got ${moveResult.nodeId})`,
          );
          unplacedPins.delete(moveResult.nodeId);
        }
      }
      assert.equal(unplacedPins.size, 0, 'all 3 unplaced pins placed with zero starvation');

      // Next cycle: now that all 5 activation pins are satisfied, the single
      // legitimate affinity REPLACE (n3 -> n7) executes cleanly.
      const affinityStep = await rebalancer.rebalance(REBALANCER_TRIGGER.PERIODIC);
      assert.equal(affinityStep.success, true);
      assert.equal(dispatchedMoves.length, 4);
      assert.equal(dispatchedMoves[3].type, OperationType.REPLACE);
      assert.equal(dispatchedMoves[3].sourceNodeId, 'n3');
      assert.equal(dispatchedMoves[3].nodeId, 'n7');

      // Steps 5..9: settled 6-replica state {n1, n2, n4, n5, n6, n7} under
      // CPU/mem spikes -> 0 moves, zero oscillation, zero REPLACE storm.
      for (let round = 0; round < 5; round += 1) {
        const profile = SPIKE_LOAD_PROFILES[round];
        SEVEN_NODE_IDS.forEach((nodeId, idx) => {
          upsertNodeRow(cache, nodeId, profile[idx], profile[idx], currentNowMs);
        });
        const settledResult = await rebalancer.rebalance(REBALANCER_TRIGGER.PERIODIC);
        assert.equal(settledResult.success, true);
        assert.deepEqual(
          settledResult.moves,
          [],
          `post-pin spike round ${round}: 0 moves once 5 pins + affinity are satisfied`,
        );
      }
      assert.equal(
        dispatchedMoves.length,
        4,
        'zero oscillation and zero REPLACE storm after pins converge',
      );

      // Advance clock past all lease expiries -> pins expire cleanly and
      // surplus replicas above base target (3) reclaim via REMOVE (0 REPLACE).
      const maxExpiry = Math.max(
        ...authoritativeLeaseRows.map((row) => row.lease_expires_at),
      );
      currentNowMs = maxExpiry + 1_000;
      SEVEN_NODE_IDS.forEach((nodeId) => {
        upsertNodeRow(cache, nodeId, 20, 20, currentNowMs);
      });
      upsertServicePartitionAccess(
        cache,
        entityId,
        'n1',
        {'pin-orders-p1': {[SERVICE_PARTITION_ACCESS_KIND.READ]: 800}},
        currentNowMs,
      );
      const expiredPolicy = await rebalancer.getPolicy();
      assert.equal(
        expiredPolicy.activationPinNodeIds,
        undefined,
        'expired leases stop pinning immediately',
      );
      const reclaimStart = dispatchedMoves.length;
      for (let reclaimStep = 0; reclaimStep < 3; reclaimStep += 1) {
        const reclaimRes = await rebalancer.rebalance(REBALANCER_TRIGGER.PERIODIC);
        assert.equal(reclaimRes.success, true);
        assert.equal(
          dispatchedMoves.at(-1)?.type,
          OperationType.REMOVE,
          `reclaim step ${reclaimStep + 1} emits REMOVE (never REPLACE storm)`,
        );
      }
      assert.equal(dispatchedMoves.length - reclaimStart, 3);
      assert.deepEqual(
        rebalancer.getCurrentReplicas().map((replica) => replica.node_id).sort(),
        ['n1', 'n2', 'n7'],
        'reclaimed cleanly back to the 3 data-affine base replicas',
      );
    } finally {
      rebalancer?.shutdown();
      await sqliteHarness.close();
      resetLoggingAndConfig();
    }
  });

  it('Test 3 (Track A + Track B): genuine affinity REPLACE triggers ' +
    'replace_source_removal with durable REMOVING projection via ' +
    'RuntimeReplicaStateProjectionOwner, 100% in-flight completion, fail-closed ' +
    'post-drain refusal, and zero leaked workers or ghost rows', async () => {
    initLoggingAndConfig();
    const events = [];
    const hostCallsEntered = [deferred(), deferred()];
    const releaseHostCalls = deferred();
    let rebalancer = null;
    let engine = null;
    let lifecycle = null;
    let handler = null;

    try {
      const nowMs = BASE_NOW_MS;
      const nowFn = () => nowMs;
      const bundle = buildCallBindingBundle('binding-relocate-drain', '9');
      const {artifact, bindingRow, definition} = bundle;
      const entityId = definition.service_id;
      const sourceNodeId = 'n3';
      const targetNodeId = 'n6';
      const replicaR1 = `${entityId}-r1`;
      const replicaR2 = `${entityId}-r2`;
      const replicaSource = `${entityId}-r3`;
      const replicaReplacement = `${entityId}-r4`;

      // Step 1 (Track A): Plan a genuine data-affinity REPLACE relocating n3 -> n6.
      const plannerCache = new SystemTableCache();
      for (const nodeId of SEVEN_NODE_IDS) {
        upsertNodeRow(plannerCache, nodeId, 20, 20, nowMs);
      }
      plannerCache.applySystemTableChange(
        TABLES.SERVICE_DEFINITIONS,
        CDC_OPERATION.UPSERT,
        definition,
      );
      upsertRuntimeReplicaRow(plannerCache, entityId, replicaR1, 'n1');
      upsertRuntimeReplicaRow(plannerCache, entityId, replicaR2, 'n2');
      upsertRuntimeReplicaRow(plannerCache, entityId, replicaSource, sourceNodeId);
      upsertDataPartitionPlacement(
        plannerCache, 'relocate-p1', ['n1', 'n2', targetNodeId], targetNodeId,
      );
      upsertServicePartitionAccess(
        plannerCache,
        entityId,
        'n1',
        {
          'relocate-p1': {
            [SERVICE_PARTITION_ACCESS_KIND.READ]: 900,
            [SERVICE_PARTITION_ACCESS_KIND.WRITE]: 300,
          },
        },
        nowMs,
      );
      ({rebalancer} = createRuntimeRebalancerForCache({
        cache: plannerCache,
        entityId,
        nowFn,
      }));
      const policy = await rebalancer.getPolicy();
      const currentReplicas = rebalancer.getCurrentReplicas();
      const targetState = await rebalancer.calculateTargetState(
        currentReplicas, policy,
      );
      const plannedMoves = rebalancer.calculateMoves(
        currentReplicas, targetState,
      );
      assert.equal(plannedMoves.length, 1);
      assert.equal(plannedMoves[0].type, REBALANCER_MOVE_TYPE.REPLACE);
      assert.equal(plannedMoves[0].sourceNodeId, sourceNodeId);
      assert.equal(plannedMoves[0].nodeId, targetNodeId);

      // Step 2 (Track B): Make-Before-Break execution on incumbent sourceNodeId
      // with real replacement replica ACTIVE on targetNodeId, real
      // drain-witness-cell-worker.js, and real SQLQueryEngine +
      // RuntimeReplicaStateProjectionOwner.
      const runtimeCache = new SystemTableCache();
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
        CDC_OPERATION.UPSERT,
        bindingRow,
      );
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
        CDC_OPERATION.UPSERT,
        definition,
      );
      runtimeCache.applySystemTableChange(
        SYSTEM_TABLE_NAME.SERVICES,
        CDC_OPERATION.UPSERT,
        createActualRow(definition, replicaReplacement, targetNodeId),
      );
      const projectedStatuses = [];
      const servicesOwner = createTrackingServicesOwner(
        runtimeCache, projectedStatuses, events,
      );

      const cellRuntime = new WasiComponentCellRuntime({
        maxQueueDepth: 8,
        maxSlotsPerService: 2,
        minWarmSlots: 2,
        workerPath: HOST_CALL_WORKER_PATH,
      });
      const originalTerminate = cellRuntime.terminateCellState.bind(cellRuntime);
      cellRuntime.terminateCellState = async (state) => {
        events.push(`worker:terminated:${state?.cell?.serviceId}`);
        return originalTerminate(state);
      };
      let enteredCount = 0;
      const driver = new WasmComponentDriver({
        artifactLoader: async () => artifact,
        componentRuntime: cellRuntime,
      });
      driver.setRequestCallBridge(async (_name, argsJson) => {
        const callIndex = enteredCount;
        enteredCount += 1;
        if (hostCallsEntered[callIndex]) {
          hostCallsEntered[callIndex].resolve();
        }
        await releaseHostCalls.promise;
        events.push(`hostCall:resolved:${callIndex}`);
        return JSON.stringify({argsJson, callIndex, preserved: true});
      });

      const registry = new RuntimeDriverRegistry();
      registry.register(driver);
      registry.freeze();
      lifecycle = new ServiceRuntimeLifecycle(registry);

      // Wire real SQLQueryEngine -> real RuntimeReplicaStateProjectionOwner
      // (which routes REMOVING through submitAndWait before drain/teardown).
      engine = new SQLQueryEngine({
        autoStartDistributedTransactionRecovery: false,
        controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
        messageRouter: createMockMessageRouter(),
        nodeId: sourceNodeId,
        runtimeAccessPolicyOwner: {
          getRuntimePolicy: async () => ({
            policy: {tables: []},
            status: 'resolved',
          }),
        },
        runtimeReplicaStateProjectionServicesOwner: servicesOwner,
        serviceRuntimeLifecycle: lifecycle,
        systemCache: runtimeCache,
      });
      assert.ok(
        engine.runtimeReplicaStateProjectionOwner instanceof
          RuntimeReplicaStateProjectionOwner,
        'SQLQueryEngine must wire real RuntimeReplicaStateProjectionOwner',
      );
      const projectionAppliedEvents = [];
      engine.runtimeReplicaStateProjectionOwner.on(
        RUNTIME_REPLICA_STATE_PROJECTION_EVENT.APPLIED,
        (payload) => {
          projectionAppliedEvents.push(payload);
          events.push(`projectionOwner:applied:${payload.status}:${payload.serviceId}`);
        },
      );
      lifecycle.setEndpointRemover(async (serviceId) => {
        events.push(`endpoint:removed:${serviceId}`);
      });

      const lifecycleManager = new ServiceLifecycleManager();
      lifecycleManager.registerAdapter(new RuntimeServiceAdapter({
        serviceRuntimeLifecycle: lifecycle,
      }));
      const outcomes = [];
      const executorOutcomeEmitter = new ExecutorOutcomeEmitter({
        logger: {debug() {}, error() {}, info() {}, warn() {}},
      });
      executorOutcomeEmitter.on(OUTCOME_EVENT_NAME, (outcome) => {
        outcomes.push(outcome);
      });
      handler = new RuntimeServiceHandler({
        cdcIntegrationService: {},
        executorOutcomeEmitter,
        nodeId: sourceNodeId,
        serviceLifecycleManager: lifecycleManager,
        serviceRuntimeLifecycle: lifecycle,
        systemTableCache: runtimeCache,
      });
      handler.initialize();

      // Start incumbent replica on sourceNodeId and wait for ACTIVE projection.
      const sourceHandle = {
        ...definition,
        entityId,
        nodeId: sourceNodeId,
        replicaId: replicaSource,
        runtimeConfig: definition.runtime_config ?? null,
        runtimeKind: definition.runtime_kind,
        runtimeRef: definition.runtime_ref,
        serviceId: replicaSource,
        serviceType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      };
      await lifecycleManager.createReplica(sourceHandle, {nodeId: sourceNodeId});
      await lifecycleManager.startReplica(sourceHandle, {nodeId: sourceNodeId});
      handler.localReplicas.set(replicaSource, {
        entityId,
        replicaHandle: sourceHandle,
        replicaId: replicaSource,
        status: ReplicaStatus.ACTIVE,
      });
      await waitFor(
        () => projectionAppliedEvents.some(
          (entry) =>
            entry.serviceId === replicaSource &&
            entry.status === ReplicaStatus.ACTIVE,
        ),
        'ACTIVE state projection must apply before starting in-flight calls',
      );

      // Start 2 concurrent in-flight Call Cell invocations on incumbent replica.
      const routeSource = handler.callBindingRouteResolver.resolve({
        expectedNodeId: sourceNodeId,
        expectedReplicaId: replicaSource,
        invocationId: 'wave1-inflight-0',
        name: 'binding-relocate-drain',
        securityContext: {
          principal: 'app-user',
          roles: ['application'],
          tenantId: TENANT_ID,
        },
      });
      assert.equal(routeSource.replicaId, replicaSource);

      const inFlight0 = handler.handleCallCellInvocation(
        buildCallEnvelope('binding-relocate-drain', routeSource, 'wave1-inflight-0'),
      );
      const inFlight1 = handler.handleCallCellInvocation(
        buildCallEnvelope('binding-relocate-drain', routeSource, 'wave1-inflight-1'),
      );
      await awaitEnteredOrEarlyExit(
        hostCallsEntered[0].promise, inFlight0, 'wave1-inflight-0',
      );
      await awaitEnteredOrEarlyExit(
        hostCallsEntered[1].promise, inFlight1, 'wave1-inflight-1',
      );

      // Trigger replace_source_removal driven by Track A's REPLACE move.
      const removeAck = await handler.handleRemoveReplica({
        [ReplicaOperationField.ENTITY_ID]: entityId,
        [ReplicaOperationField.OPERATION_ID]: 'op-wave1-replace-source-removal',
        [ReplicaOperationField.REASON]: ReplicaOperationReason.REPLACE_SOURCE_REMOVAL,
        [ReplicaOperationField.REPLICA_ID]: replicaSource,
      });
      assert.equal(removeAck.status, ReplicaOperationResponseStatus.INITIATED);

      // Wait until RuntimeReplicaStateProjectionOwner has durably applied
      // REMOVING AND endpoint has been unpublished while calls are in flight.
      await waitFor(
        () =>
          events.includes(
            `projectionOwner:applied:${ReplicaStatus.REMOVING}:${replicaSource}`,
          ) &&
          events.includes(`endpoint:removed:${replicaSource}`),
        'REMOVING durable projection and endpoint removal must occur before worker teardown',
      );
      assert.equal(
        events.includes(`worker:terminated:${replicaSource}`),
        false,
        'worker MUST NOT terminate while accepted in-flight calls are still running',
      );
      assert.equal(
        runtimeCache.get(SYSTEM_TABLE_NAME.SERVICES, replicaSource)?.status,
        ReplicaStatus.REMOVING,
      );

      // New route resolution picks the replacement replica on targetNodeId.
      const rerouted = handler.callBindingRouteResolver.resolve({
        invocationId: 'wave1-post-drain-reroute',
        name: 'binding-relocate-drain',
        securityContext: {
          principal: 'app-user',
          roles: ['application'],
          tenantId: TENANT_ID,
        },
      });
      assert.equal(rerouted.replicaId, replicaReplacement);
      assert.equal(rerouted.nodeId, targetNodeId);

      // New invocation hitting draining source replica directly is refused
      // fail-closed pre-execution (retryable TARGET_STALE, invoked: false).
      const refusedResponse = await handler.handleCallCellInvocation(
        buildCallEnvelope('binding-relocate-drain', routeSource, 'wave1-after-drain'),
      );
      assert.equal(refusedResponse.processed, false);
      assert.equal(refusedResponse.invocationOutcome.invoked, false);
      assert.equal(
        refusedResponse.invocationOutcome.classification,
        CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      );
      assert.equal(
        refusedResponse.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      );

      // Hold briefly then release both in-flight calls -> 100% clean completion.
      await sleep(IN_FLIGHT_HOLD_MS);
      releaseHostCalls.resolve();
      const [res0, res1] = await Promise.all([inFlight0, inFlight1]);
      for (const [idx, response] of [res0, res1].entries()) {
        assert.equal(
          response.processed,
          true,
          `in-flight call ${idx} must complete cleanly, got: ${JSON.stringify(response.invocationOutcome)}`,
        );
        assert.equal(response.invocationOutcome.code, null);
        assert.equal(response.invocationOutcome.invoked, true);
        const componentPayload = JSON.parse(response.componentResult);
        assert.equal(componentPayload.ok, true);
        assert.equal(JSON.parse(componentPayload.hostResponse).preserved, true);
      }

      // Wait for REMOVE_REPLICA completion and verify teardown cleanliness.
      await waitFor(
        () => outcomes.some(
          (entry) =>
            entry.outcomeType ===
            EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
        ),
        'REMOVE_REPLICA must complete cleanly after in-flight drain',
      );
      await waitFor(
        () => events.includes(`projection:stopped:${replicaSource}`),
        'STOPPED projection must delete incumbent services row',
      );

      const removeOutcome = outcomes.find(
        (entry) =>
          entry.outcomeType ===
          EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED,
      );
      assert.equal(removeOutcome.drainOutcome?.outcome, CELL_DRAIN_OUTCOME.DRAINED);
      assert.equal(removeOutcome.drainOutcome?.remainingInFlight, 0);
      assert.equal(cellRuntime.instanceCount, 0, 'zero leaked worker instances');
      assert.equal(
        runtimeCache.get(SYSTEM_TABLE_NAME.SERVICES, replicaSource),
        undefined,
        'incumbent services row removed cleanly',
      );
      assert.equal(
        runtimeCache.get(SYSTEM_TABLE_NAME.SERVICES, replicaReplacement)?.status,
        ReplicaStatus.ACTIVE,
        'replacement replica on targetNodeId remains ACTIVE',
      );
      assert.deepEqual(
        projectedStatuses,
        ['created', 'active', ReplicaStatus.REMOVING, 'stopped'],
        'exact lifecycle state projection order with zero ghost FAILED rows',
      );

      // Assert strict ordering: REMOVING applied < worker termination < STOPPED.
      assertDrainEventOrdering(events, replicaSource);
    } finally {
      releaseHostCalls.resolve();
      rebalancer?.shutdown();
      await lifecycle?.shutdown().catch(() => {});
      handler?.shutdown();
      await engine?.shutdown().catch(() => {});
      resetLoggingAndConfig();
    }
  });
});

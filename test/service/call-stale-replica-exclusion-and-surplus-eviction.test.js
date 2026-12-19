/**
 * Deterministic witnesses for:
 *  - P0-B: Proven-stale Call Cell replica exclusion (`TARGET_STALE` with
 *    `staleKind: REPLICA` and `invoked: false`) transitions immediately to a
 *    fresh replacement or `HOST_CELL_UNAVAILABLE` -> activation lease -> CDC
 *    wake even when CDC lag exceeds the 500ms stale-retry window, eliminating
 *    spurious `request_cell_route_unavailable` HTTP 503s on nested calls while
 *    preserving every partition-fence and mid-execution custody boundary.
 *  - P1: Expired activation-lease surplus reclamation retains unpinned base
 *    incumbents ahead of expired temporary excess replicas even under active
 *    data-affinity gradients, eliminating mid-traffic base-replica eviction
 *    cascades without resurrecting expired leases on healthy hits.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {UNIFIED_SERVICE_TYPE} from
  '../../src/constants/unified-service-lifecycle.js';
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
} from '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {
  PLACEMENT_OWNER_POLICY,
} from '../../src/rebalancer/placement-owner-constants.js';
import {
  PLACEMENT_OWNER_POLICY_FIELD,
} from '../../src/rebalancer/placement-owner-evidence.js';
import {
  buildPlacementOwnerDecision,
} from '../../src/rebalancer/placement-owner-decision.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  ACTIVATION_LEASE_RENEWAL_OUTCOME,
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
  expiredActivationLeaseNodeIds,
  liveActivationPinNodeIds,
} from '../../src/service/call-activation-lease-owner.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';
import {
  computeResolvedPartialsDigest,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {CallCellStatementAdapter} from
  '../../src/service/call-cell-statement-adapter.js';
import {createRequestCellCallBridge} from
  '../../src/service/request-cell-call-bridge.js';

const TENANT_ID = 'tenant-alpha';
const CALLER_SERVICE_ID = 'binding-service-account-request';
const BINDING_NAME = 'merchant-risk--call--evaluate-merchant';
const PARTITION_ID = 'tbl_merchant_events_p0';
const HOST_NODE_ID = '00000000-0000-4000-8000-000000000005';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'svc-risk',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function createCallDeploymentRows() {
  const bytes = Buffer.from('call-cell-p0b-witness-bytes');
  const manifest = {
    artifact: {
      digest: sha256(bytes),
      media_type: 'application/wasm',
      ref: 'registry.example.test/acme/merchant-risk:1.0.0',
      type: 'oci',
    },
    capabilities: [],
    exports: [{
      interface: 'call_v1',
      name: 'run',
    }],
    name: BINDING_NAME,
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: manifest.artifact.digest,
    bytes,
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: `service-package-${'d'.repeat(64)}`,
    payloadDigest: sha256(bytes),
  };
  const declaration = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: {
        context_bytes: 4_096,
        cpu_time_ms: 100,
        input_bytes: 16_384,
        memory_bytes: 64 * 1024 * 1024,
        output_bytes: 4_096,
        wall_time_ms: 1_000,
      },
      name: BINDING_NAME,
      schema_version: 2,
      source: {
        kind: 'call',
        name: BINDING_NAME,
        statement: 'SELECT id, score FROM merchant_events',
      },
      target: {
        export_name: 'run',
        manifest_digest: artifact.manifestDigest,
        package_id: artifact.packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(declaration, SECURITY_CONTEXT, 1, 1);
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition = buildActivatedRequestBindingServiceDefinition(
    compiled,
    binding,
  );
  return {binding, bindingRow, definition};
}

function createActualRow(definition, replicaId, nodeId) {
  return {
    created_at: Date.now(),
    definition_id: definition.service_id,
    node_id: nodeId,
    service_id: replicaId,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
    updated_at: Date.now(),
  };
}

function createObservableSystemTableCache(initial = {}) {
  const tables = new Map();
  const listeners = new Set();
  for (const [table, rows] of Object.entries(initial)) {
    const map = new Map();
    for (const [key, row] of Object.entries(rows)) {
      map.set(key, row);
    }
    tables.set(table, map);
  }
  return {
    get(table, key) {
      return tables.get(table)?.get(key) ?? null;
    },
    getAll(table) {
      const map = tables.get(table);
      return map ? [...map.values()] : [];
    },
    offCacheChange(fn) {
      listeners.delete(fn);
    },
    onCacheChange(fn) {
      listeners.add(fn);
    },
    upsert(table, key, row) {
      if (!tables.has(table)) tables.set(table, new Map());
      tables.get(table).set(key, row);
      for (const fn of [...listeners]) {
        fn(table, 'UPSERT', row);
      }
    },
  };
}

function makeCallBindingCache(rows, replicaIds) {
  const serviceRows = {};
  for (const replicaId of replicaIds) {
    serviceRows[replicaId] = createActualRow(
      rows.definition, replicaId, HOST_NODE_ID,
    );
  }
  return createObservableSystemTableCache({
    [SYSTEM_TABLE_NAME.SERVICE_BINDINGS]: {
      [rows.bindingRow.binding_version_id]: rows.bindingRow,
    },
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS]: {
      [rows.definition.service_id]: rows.definition,
    },
    [SYSTEM_TABLE_NAME.SERVICES]: serviceRows,
  });
}

function createStubReduceCoordinator() {
  return {
    acquireReduceLease: async () => ({slotId: 'slot-1'}),
    completeReduceLease: async () => {},
    publishFinalSnapshot: async () => {},
    publishPartial: async () => {},
    releaseReduceLease: async () => {},
    resolveCompletePartialSet: async () => ({partials: []}),
    seedInvocation: async () => {},
  };
}

function makeRealInvokerStack({
  cache,
  dispatchImpl,
  publishActivationLease = null,
  activationWaitMs = 5000,
  activationRetryIntervalMs = 200,
}) {
  const routeResolver = new CallBindingRouteResolver({systemTableCache: cache});
  const statementAdapter = new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher: {dispatch: dispatchImpl},
  });
  const invoker = new CallCellInvoker({
    activationLeases: publishActivationLease ? {publishActivationLease} : null,
    activationRetryIntervalMs,
    activationWaitMs,
    batchExecutor: {
      executeBatches: async () => [{partitionId: PARTITION_ID}],
      planShards: () => ({
        shards: [{partitionId: PARTITION_ID}],
        tableName: 'merchant_events',
      }),
    },
    partitionTopology: {
      resolveShardHost: () => ({
        hostNodeId: HOST_NODE_ID,
        partitionId: PARTITION_ID,
        routingEpoch: 7,
      }),
    },
    reduceCoordinator: createStubReduceCoordinator(),
    routeResolver,
    statementAdapter,
  });
  return {invoker, routeResolver, statementAdapter};
}

test('P0-B witness 1: CDC-lagged TARGET_STALE(REPLICA) excludes stale replica ' +
  'after 1 attempt, publishes activation lease, wakes on fresh replica, and ' +
  'succeeds through RequestCellCallBridge without HTTP 503', async () => {
  const rows = createCallDeploymentRows();
  const serviceId = rows.definition.service_id;
  const staleId = `${serviceId}-r2`;
  const freshId = `${serviceId}-r8`;
  const cache = makeCallBindingCache(rows, [staleId]);
  const dispatchedReplicaIds = [];
  const publishedLeases = [];

  const {invoker} = makeRealInvokerStack({
    cache,
    dispatchImpl: async (envelope) => {
      const replicaId = envelope.payload.route.replicaId;
      const exportName = envelope.payload.invocation.exportName;
      if (exportName === 'run') {
        dispatchedReplicaIds.push(replicaId);
      }
      if (replicaId === staleId) {
        return {
          answer: {
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: false,
              message: 'Selected call Cell replica is not active on this node',
              staleKind: CALL_CELL_STALE_KIND.REPLICA,
            },
            processed: false,
          },
        };
      }
      assert.equal(replicaId, freshId);
      const payloadJson = JSON.stringify({score: 42});
      return {
        answer: {
          componentResult: payloadJson,
          ...(envelope.payload.fusedReduce ? {
            fusedReduce: {
              componentResult: payloadJson,
              inputPartialsDigest: computeResolvedPartialsDigest([]),
              replicaId: freshId,
              status: 'completed',
            },
          } : {}),
          partials: [],
          processed: true,
          replicaId: freshId,
        },
      };
    },
    publishActivationLease: async (sid, hostNodeId) => {
      publishedLeases.push({hostNodeId, serviceId: sid});
      // Simulate CDC delivery of fresh replacement r8 while stale r2 STILL
      // lingers in the caller's SystemTableCache (stale CDC lag > 500ms).
      queueMicrotask(() => {
        cache.upsert(
          SYSTEM_TABLE_NAME.SERVICES,
          freshId,
          createActualRow(rows.definition, freshId, HOST_NODE_ID),
        );
      });
      return {
        leaseExpiresAt: Date.now() + 120_000,
        leaseId: buildActivationLeaseId(sid, hostNodeId),
      };
    },
  });

  const bridge = createRequestCellCallBridge({
    callCellInvoker: invoker,
    runtimeAccessPolicyOwner: {
      getOutboundCallPolicy: async () => ({
        calls: [BINDING_NAME],
        status: 'resolved',
      }),
    },
  });
  const resultJson = await bridge.invoke({
    argumentsJson: JSON.stringify({merchantId: 'm-1'}),
    invocation: {
      deadlineMs: Date.now() + 10_000,
      invocationId: 'request-invocation-p0b-witness-1',
      invocationServiceId: CALLER_SERVICE_ID,
      securityContext: SECURITY_CONTEXT,
    },
    name: BINDING_NAME,
  });

  assert.deepEqual(JSON.parse(resultJson), {score: 42});
  assert.deepEqual(dispatchedReplicaIds, [staleId, freshId],
    'must hit stale replica once, exclude it, and route straight to fresh r8');
  assert.equal(publishedLeases.length, 1,
    'must immediately transition to HOST_CELL_UNAVAILABLE and publish 1 lease');
  assert.deepEqual(publishedLeases[0], {
    hostNodeId: HOST_NODE_ID,
    serviceId,
  });
});

test('P0-B witness 2: when fresh replacement already exists in CDC alongside ' +
  'stale replica, fails over immediately with 0 leases published', async () => {
  const rows = createCallDeploymentRows();
  const serviceId = rows.definition.service_id;
  const staleId = `${serviceId}-r2`;
  const freshId = `${serviceId}-r8`;
  const cache = makeCallBindingCache(rows, [staleId, freshId]);
  const dispatchedReplicaIds = [];
  let leasesPublished = 0;

  const {invoker} = makeRealInvokerStack({
    cache,
    dispatchImpl: async (envelope) => {
      const replicaId = envelope.payload.route.replicaId;
      const exportName = envelope.payload.invocation.exportName;
      if (exportName === 'run') {
        dispatchedReplicaIds.push(replicaId);
      }
      if (replicaId === staleId) {
        return {
          answer: {
            invocationOutcome: {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
              invoked: false,
              message: 'stale replica',
              staleKind: CALL_CELL_STALE_KIND.REPLICA,
            },
            processed: false,
          },
        };
      }
      return {
        answer: {
          componentResult: JSON.stringify({ok: true}),
          partials: [],
          processed: true,
          replicaId,
        },
      };
    },
    publishActivationLease: async () => {
      leasesPublished += 1;
      return {leaseExpiresAt: Date.now() + 120_000};
    },
  });

  const result = await invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });

  assert.deepEqual(JSON.parse(result), {ok: true});
  assert.equal(leasesPublished, 0,
    'existing fresh replica in CDC needs zero activation leases');
  assert.ok(dispatchedReplicaIds.length <= 2,
    `expected <=2 attempts, got ${dispatchedReplicaIds.length}`);
  assert.equal(dispatchedReplicaIds.at(-1), freshId);
});

test('P0-B witness 2b: when all advertised replicas are proven stale and no ' +
  'replacement activates before activationWaitMs expires, preserves TARGET_STALE ' +
  'instead of masking it as HOST_CELL_UNAVAILABLE', async () => {
  const rows = createCallDeploymentRows();
  const serviceId = rows.definition.service_id;
  const staleId = `${serviceId}-r2`;
  const cache = makeCallBindingCache(rows, [staleId]);
  let leasesPublished = 0;

  const {invoker} = makeRealInvokerStack({
    activationRetryIntervalMs: 20,
    activationWaitMs: 60,
    cache,
    dispatchImpl: async () => ({
      answer: {
        invocationOutcome: {
          classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          invoked: false,
          message: 'stale replica',
          staleKind: CALL_CELL_STALE_KIND.REPLICA,
        },
        processed: false,
      },
    }),
    publishActivationLease: async () => {
      leasesPublished += 1;
      return {leaseExpiresAt: Date.now() + 120_000};
    },
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (error) => error instanceof CallCellRoutingError &&
      error.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      error.staleKind === CALL_CELL_STALE_KIND.REPLICA &&
      error.invoked === false,
  );
  assert.equal(leasesPublished, 1,
    'must still attempt activation lease before wait bound expires');

  // Control without activation lease owner: also preserves TARGET_STALE.
  const {invoker: noLeaseInvoker} = makeRealInvokerStack({
    activationRetryIntervalMs: 20,
    activationWaitMs: 60,
    cache,
    dispatchImpl: async () => ({
      answer: {
        invocationOutcome: {
          classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
          code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          invoked: false,
          message: 'stale replica',
          staleKind: CALL_CELL_STALE_KIND.REPLICA,
        },
        processed: false,
      },
    }),
    publishActivationLease: null,
  });
  await assert.rejects(
    () => noLeaseInvoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (error) => error instanceof CallCellRoutingError &&
      error.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      error.staleKind === CALL_CELL_STALE_KIND.REPLICA &&
      error.invoked === false,
  );
});

test('P0-B negative controls: partition-fence TARGET_STALE, untagged ' +
  'TARGET_STALE, and invoked=true refuse without stale-replica exclusion',
async () => {
  const rows = createCallDeploymentRows();
  const serviceId = rows.definition.service_id;
  const staleId = `${serviceId}-r2`;
  const cases = [
    ['untagged TARGET_STALE', {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      invoked: false,
    }],
    ['TARGET_STALE(REPLICA) with invoked=true', {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      invoked: true,
      staleKind: CALL_CELL_STALE_KIND.REPLICA,
    }],
    ['TARGET_STALE(PARTITION_FENCE) with epoch mismatch', {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      code: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      invoked: false,
      staleKind: CALL_CELL_STALE_KIND.PARTITION_FENCE,
    }],
  ];

  for (const [label, invocationOutcome] of cases) {
    const cache = makeCallBindingCache(rows, [staleId]);
    let dispatches = 0;
    let leases = 0;
    const {invoker} = makeRealInvokerStack({
      cache,
      dispatchImpl: async () => {
        dispatches += 1;
        return {answer: {invocationOutcome, processed: false}};
      },
      publishActivationLease: async () => {
        leases += 1;
        return {leaseExpiresAt: Date.now() + 120_000};
      },
    });
    await assert.rejects(
      () => invoker.invoke({
        argumentsJson: '{}',
        name: BINDING_NAME,
        securityContext: SECURITY_CONTEXT,
      }),
      (err) => err instanceof CallCellRoutingError &&
        err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      label,
    );
    assert.equal(dispatches, 1, `${label}: must stop after 1 attempt`);
    assert.equal(leases, 0, `${label}: must publish 0 activation leases`);
  }
});

test('P0-B negative control: broken mock ignoring excludeReplicaIds cannot ' +
  'infinite-loop on repeated staleReplicaId', async () => {
  const serviceId = 'binding-service-stub';
  let attempts = 0;
  const invoker = new CallCellInvoker({
    activationLeases: {
      publishActivationLease: async () => ({leaseExpiresAt: Date.now() + 60_000}),
    },
    batchExecutor: {
      executeBatches: async () => [{partitionId: PARTITION_ID}],
      planShards: () => ({
        shards: [{partitionId: PARTITION_ID}],
        tableName: 'merchant_events',
      }),
    },
    partitionTopology: {
      resolveShardHost: () => ({
        hostNodeId: HOST_NODE_ID,
        partitionId: PARTITION_ID,
        routingEpoch: 1,
      }),
    },
    reduceCoordinator: createStubReduceCoordinator(),
    routeResolver: {
      resolve: () => ({
        bindingVersionId: 'binding-version-stub',
        name: BINDING_NAME,
        serviceId,
      }),
    },
    statementAdapter: {
      invoke: async () => {
        attempts += 1;
        const err = createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
          'stub ignoring excludeReplicaIds',
          {
            classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
            staleKind: CALL_CELL_STALE_KIND.REPLICA,
          },
        );
        err.staleReplicaId = `${serviceId}-r2`;
        throw err;
      },
    },
  });

  await assert.rejects(
    () => invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }),
    (err) => err instanceof CallCellRoutingError &&
      err.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  );
  // 1 immediate exclusion + bounded 10-retry fallback = 12 total attempts max.
  assert.equal(attempts, 12);
});

test('P1 witness: expired activation-lease surplus reclamation preserves ' +
  'unpinned base incumbents even when expired excess nodes have higher ' +
  'data-affinity weight, without resurrecting expired leases', async () => {
  const serviceId = 'binding-service-merchant-call';
  const nodes = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  const baseNodes = ['n4', 'n5', 'n7'];
  const nowMs = 1_000_000;
  const leaseCache = createObservableSystemTableCache({
    [SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES]: {
      [buildActivationLeaseId(serviceId, 'n1')]: {
        lease_expires_at: nowMs + 60_000,
        lease_id: buildActivationLeaseId(serviceId, 'n1'),
        node_id: 'n1',
        service_id: serviceId,
      },
      [buildActivationLeaseId(serviceId, 'n2')]: {
        lease_expires_at: nowMs + 60_000,
        lease_id: buildActivationLeaseId(serviceId, 'n2'),
        node_id: 'n2',
        service_id: serviceId,
      },
      [buildActivationLeaseId(serviceId, 'n3')]: {
        lease_expires_at: nowMs - 1_000,
        lease_id: buildActivationLeaseId(serviceId, 'n3'),
        node_id: 'n3',
        service_id: serviceId,
      },
      [buildActivationLeaseId(serviceId, 'n6')]: {
        lease_expires_at: nowMs + 60_000,
        lease_id: buildActivationLeaseId(serviceId, 'n6'),
        node_id: 'n6',
        service_id: serviceId,
      },
    },
  });

  const livePins = liveActivationPinNodeIds({
    nowMs,
    serviceId,
    systemTableCache: leaseCache,
  });
  const expiredLeases = expiredActivationLeaseNodeIds({
    nowMs,
    serviceId,
    systemTableCache: leaseCache,
  });
  assert.deepEqual(livePins, ['n1', 'n2', 'n6']);
  assert.deepEqual(expiredLeases, ['n3']);

  const candidateNodes = nodes.map((nodeId) => ({
    disk_usage_percent: 20,
    host_cpu_utilization_percent: 20,
    memory_usage_percent: 20,
    node_id: nodeId,
    status: ReplicaStatus.ACTIVE,
  }));
  const currentReplicas = nodes.map((nodeId, idx) => ({
    node_id: nodeId,
    replica_id: `${serviceId}-r${idx + 1}`,
    status: ReplicaStatus.ACTIVE,
  }));
  // Excess nodes n1,n2,n3,n6 deliberately carry HIGHER data-affinity weights
  // than base incumbents n4,n5,n7 (the exact r001 scenario where expired n3
  // previously evicted actively-serving base replica n7).
  const nodeWeights = {
    n1: 0.95, n2: 0.90, n3: 1.00, n4: 0.25, n5: 0.20, n6: 0.85, n7: 0.10,
  };

  // Case 1: One excess lease (n3) expires while n1, n2, n6 remain pinned.
  const partialExpiryDecision = buildPlacementOwnerDecision({
    candidateNodes,
    currentReplicas,
    placementPolicy: PLACEMENT_OWNER_POLICY.RUNTIME_SERVICE_SPREAD,
    policy: {
      [PLACEMENT_OWNER_POLICY_FIELD.ACTIVATION_PIN_NODE_IDS]: livePins,
      [PLACEMENT_OWNER_POLICY_FIELD.EXPIRED_ACTIVATION_LEASE_NODE_IDS]:
        expiredLeases,
      [PLACEMENT_OWNER_POLICY_FIELD.DATA_AFFINITY]: {
        [PLACEMENT_OWNER_POLICY_FIELD.DATA_AFFINITY_NODE_WEIGHTS]: nodeWeights,
      },
      [PLACEMENT_OWNER_POLICY_FIELD.PLACEMENT_CONSTRAINTS]: {
        [PLACEMENT_OWNER_POLICY_FIELD.PREFER_DATA_AFFINITY]: true,
      },
    },
    targetCount: 3,
  });
  assert.deepEqual(
    [...partialExpiryDecision.reservationResult.reservedNodeIds].sort(),
    baseNodes,
    'expired excess n3 must be reclaimed while all 3 base incumbents stay',
  );

  // Case 2: All four excess leases expire simultaneously -> base incumbents
  // still retained and all 4 expired excess nodes reclaimed back to RF=3.
  const allExpired = expiredActivationLeaseNodeIds({
    nowMs: nowMs + 120_000,
    serviceId,
    systemTableCache: leaseCache,
  });
  assert.deepEqual(allExpired, ['n1', 'n2', 'n3', 'n6']);
  const fullExpiryDecision = buildPlacementOwnerDecision({
    candidateNodes,
    currentReplicas,
    placementPolicy: PLACEMENT_OWNER_POLICY.RUNTIME_SERVICE_SPREAD,
    policy: {
      [PLACEMENT_OWNER_POLICY_FIELD.EXPIRED_ACTIVATION_LEASE_NODE_IDS]:
        allExpired,
      [PLACEMENT_OWNER_POLICY_FIELD.DATA_AFFINITY]: {
        [PLACEMENT_OWNER_POLICY_FIELD.DATA_AFFINITY_NODE_WEIGHTS]: nodeWeights,
      },
      [PLACEMENT_OWNER_POLICY_FIELD.PLACEMENT_CONSTRAINTS]: {
        [PLACEMENT_OWNER_POLICY_FIELD.PREFER_DATA_AFFINITY]: true,
      },
    },
    targetCount: 3,
  });
  assert.deepEqual(
    [...fullExpiryDecision.reservationResult.reservedNodeIds].sort(),
    baseNodes,
    'all 4 expired excess nodes must reclaim while base incumbents stay stable',
  );

  // Case 3: Healthy-hit renewal contract remains strictly intact — expired
  // lease returns NOT_LEASED with 0 SQL writes (never resurrects).
  let sqlWrites = 0;
  const leaseOwner = createCallActivationLeaseOwner({
    executeInternal: async () => {
      sqlWrites += 1;
      return {affectedRows: 1, success: true};
    },
    leaseMs: 120_000,
    nowProvider: () => nowMs,
    systemTableCache: leaseCache,
  });
  const expiredRenewal = await leaseOwner.renewActivationLeaseIfApproachingExpiry(
    serviceId,
    'n3',
  );
  assert.equal(expiredRenewal.outcome, ACTIVATION_LEASE_RENEWAL_OUTCOME.NOT_LEASED);
  assert.equal(sqlWrites, 0);
});

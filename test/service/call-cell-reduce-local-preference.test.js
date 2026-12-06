import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';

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
} from
  '../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';

const ARTIFACT_DIGEST = `sha256:${'c'.repeat(64)}`;
const PACKAGE_ID = `service-package-${'d'.repeat(64)}`;
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-a',
});

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function buildFixtureCache(readyNodeIds) {
  const manifest = {
    artifact: {
      digest: ARTIFACT_DIGEST,
      media_type: 'application/wasm',
      ref: 'registry.example.test/acme/evaluate-account:1.0.0',
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'call_v1', name: 'run'}],
    name: 'evaluate-account',
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  };
  const artifact = {
    artifactDigest: ARTIFACT_DIGEST,
    bytes: Buffer.from('eval-account-fixture'),
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: PACKAGE_ID,
    payloadDigest: sha256('eval-account-fixture'),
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
      name: 'evaluate-account',
      schema_version: 2,
      source: {
        kind: 'call',
        name: 'evaluate-account',
        statement: 'SELECT value FROM accounts',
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
  const definition =
    buildActivatedRequestBindingServiceDefinition(compiled, binding);
  const actuals = readyNodeIds.map((nodeId, idx) => ({
    created_at: Date.now(),
    definition_id: definition.service_id,
    node_id: nodeId,
    service_id: `${definition.service_id}-r${idx + 1}`,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
    updated_at: Date.now(),
  }));
  const tables = new Map([
    [SYSTEM_TABLE_NAME.SERVICE_BINDINGS, [bindingRow]],
    [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, [definition]],
    [SYSTEM_TABLE_NAME.SERVICES, actuals],
  ]);
  return {
    get: (table, key) => (tables.get(table) || []).find(
      (r) => (r.service_id || r.binding_id) === key,
    ) || null,
    getAll: (table) => tables.get(table) || [],
  };
}

test('CallBindingRouteResolver prefers preferredHostNodeId when ready on that node ' +
  'and selects deterministically from ready replicas when absent', () => {
  const resolver = new CallBindingRouteResolver({
    systemTableCache: buildFixtureCache(['node-1', 'node-2', 'node-3']),
  });
  for (let i = 0; i < 12; i += 1) {
    const localRoute = resolver.resolve({
      invocationId: `inv-${i}#reduce`,
      name: 'evaluate-account',
      preferredHostNodeId: 'node-2',
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(localRoute.nodeId, 'node-2',
      'every reduce invocation lands on preferredHostNodeId when a ready local replica exists');
    assert.equal(localRoute.hostNodeId, null,
      'preferredHostNodeId is a locality preference, not a strict hostNodeId fence');
    const reasserted = resolver.assertSelectedRoute(
      {
        invocationId: `inv-${i}#reduce`,
        name: 'evaluate-account',
        securityContext: SECURITY_CONTEXT,
      },
      localRoute,
    );
    assert.equal(reasserted.replicaId, localRoute.replicaId,
      'receiver assertSelectedRoute accepts the preferred local replica cleanly');
  }

  const remoteRoute = resolver.resolve({
    invocationId: 'inv-remote#reduce',
    name: 'evaluate-account',
    preferredHostNodeId: 'node-99',
    securityContext: SECURITY_CONTEXT,
  });
  assert.ok(['node-1', 'node-2', 'node-3'].includes(remoteRoute.nodeId));

  // Strict hostNodeId always takes precedence even when preferredHostNodeId is also supplied.
  const strictRoute = resolver.resolve({
    hostNodeId: 'node-3',
    invocationId: 'inv-strict#slot-1',
    name: 'evaluate-account',
    preferredHostNodeId: 'node-1',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(strictRoute.nodeId, 'node-3');
  assert.equal(strictRoute.hostNodeId, 'node-3');
});

test('CallCellInvoker passes localNodeId as preferredHostNodeId for reduce lease and dispatch',
  async () => {
    const resolveCalls = [];
    const adapterCalls = [];
    const leaseCalls = [];
    const routeResolver = {
      resolve(req) {
        resolveCalls.push(req);
        const nodeId = req.hostNodeId || req.preferredHostNodeId || 'node-remote';
        return {
          bindingDigest: 'd1',
          bindingId: 'b1',
          bindingVersionId: 'bv1',
          generation: 1,
          hostNodeId: req.hostNodeId || null,
          name: req.name,
          nodeId,
          parameters: [],
          replicaId: `svc-${nodeId}`,
          serviceId: 'svc',
          statement: 'SELECT 1',
          targetAddress: `${nodeId}/service/runtime-service-handler`,
          targetNodeId: nodeId,
          tenantId: 't1',
        };
      },
    };
    const invoker = new CallCellInvoker({
      batchExecutor: {
        executeBatches: async () => [],
        planShards: () => ({
          boundParameters: [],
          parametersDigest: 'p1',
          shards: [{partitionId: 'p1'}],
          tableName: 'accounts',
        }),
      },
      localNodeId: 'node-local',
      partitionTopology: {
        resolveShardHost: () => ({hostNodeId: 'node-shard', partitionId: 'p1'}),
      },
      reduceCoordinator: {
        acquireReduceLease: async (invId, replicaId, slotId) => {
          leaseCalls.push({invId, replicaId, slotId});
        },
        publishFinalSnapshot: async () => {},
        publishPartial: async () => {},
        resolveCompletePartialSet: async () => ({
          partials: [['k', 1]],
          witness: 'w1',
        }),
        seedInvocation: async () => {},
      },
      routeResolver,
      statementAdapter: {
        invoke: async (req) => {
          adapterCalls.push(req);
          if (req.exportName === 'reduce') {
            return {
              componentResult: JSON.stringify({ok: true}),
              replicaId: `svc-${req.preferredHostNodeId || 'node-remote'}`,
            };
          }
          return {
            componentResult: JSON.stringify({ok: true}),
            partials: [{key: 'partial:k', partial: '1'}],
            replicaId: 'svc-node-shard',
          };
        },
      },
    });

    const out = await invoker.invoke({
      argumentsJson: '{}',
      callerServiceId: 'req-1',
      deadlineMs: Date.now() + 10000,
      invocationId: 'outer#call-1',
      name: 'evaluate-account',
      securityContext: {principal: 'u1', tenantId: 't1'},
    });

    assert.equal(out, JSON.stringify({ok: true}));
    const reduceResolve = resolveCalls.find((c) => String(c.invocationId).endsWith('#reduce'));
    const reduceInvoke = adapterCalls.find((c) => c.exportName === 'reduce');
    const runInvoke = adapterCalls.find((c) => c.exportName !== 'reduce');
    assert.equal(reduceResolve.preferredHostNodeId, 'node-local');
    assert.equal(reduceInvoke.preferredHostNodeId, 'node-local');
    assert.equal(leaseCalls.at(-1).replicaId, 'svc-node-local',
      'reduce lease acquired for the local replica');
    assert.equal(runInvoke.hostNodeId, 'node-shard',
      'shard run keeps strict data-local hostNodeId');
    assert.equal(runInvoke.preferredHostNodeId, undefined);
  });

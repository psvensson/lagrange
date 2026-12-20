import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {describe, test} from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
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
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  createCallReduceInvocationId,
  createCallSlotInvocationId,
} from '../../src/service/call-cell-routing-contract.js';

const ARTIFACT_DIGEST = `sha256:${'c'.repeat(64)}`;
const PACKAGE_ID = `service-package-${'d'.repeat(64)}`;
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const ARTIFACT_MEDIA_TYPE = 'application/wasm';
const ARTIFACT_REF = 'registry.example.test/acme/call-cell:1.0.0';
const ARTIFACT_TYPE = 'oci';
const CALL_INTERFACE = 'call_v1';
const CALL_EXPORT = 'run';
const CALL_BINDING_NAME = 'call-cell';
const CALL_VERSION = '1.0.0';
const RUNTIME_KIND_WASM_COMPONENT = 'wasm_component';
const CALL_STATEMENT = 'SELECT value FROM shard_orders';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-a',
});
const NODE_A = 'call-node-a';
const NODE_B = 'call-node-b';

function sha256(value) {
  return `sha256:${createHash(HASH_ALGORITHM)
    .update(value)
    .digest(HASH_ENCODING)}`;
}

function createManifest() {
  return {
    artifact: {
      digest: ARTIFACT_DIGEST,
      media_type: ARTIFACT_MEDIA_TYPE,
      ref: ARTIFACT_REF,
      type: ARTIFACT_TYPE,
    },
    capabilities: [],
    exports: [{
      interface: CALL_INTERFACE,
      name: CALL_EXPORT,
    }],
    name: CALL_BINDING_NAME,
    runtime: {kind: RUNTIME_KIND_WASM_COMPONENT},
    schema_version: 3,
    version: CALL_VERSION,
  };
}

function createArtifact() {
  const manifest = createManifest();
  return {
    artifactDigest: ARTIFACT_DIGEST,
    bytes: Buffer.from('call-cell-fixture-bytes'),
    manifest,
    manifestDigest: sha256(canonicalJson(manifest)),
    packageId: PACKAGE_ID,
    payloadDigest: sha256('call-cell-fixture-bytes'),
  };
}

function createBindingDeclaration(artifact, overrides = {}) {
  const source = {
    kind: 'call',
    name: overrides.sourceName || CALL_BINDING_NAME,
  };
  if (overrides.statement !== undefined) {
    source.statement = overrides.statement;
  }
  const input = {
    budgets: {
      context_bytes: 4_096,
      cpu_time_ms: 100,
      input_bytes: 16_384,
      memory_bytes: 64 * 1024 * 1024,
      output_bytes: 4_096,
      wall_time_ms: 1_000,
    },
    name: overrides.name || CALL_BINDING_NAME,
    schema_version: 2,
    source,
    target: {
      export_name: CALL_EXPORT,
      manifest_digest: artifact.manifestDigest,
      package_id: artifact.packageId,
    },
  };
  return bindDeploymentArtifact(
    normalizeDeploymentBinding(input),
    artifact,
  );
}

function createCallDeploymentRows(overrides = {}) {
  const artifact = overrides.artifact || createArtifact();
  const declaration = createBindingDeclaration(artifact, overrides);
  const bindingRow = buildBindingRow(
    declaration,
    SECURITY_CONTEXT,
    overrides.createdAt || 1,
    overrides.generation || 1,
  );
  const binding = projectBinding(bindingRow);
  const compiled = buildRequestBindingServiceDefinition(bindingRow, artifact);
  const definition =
    buildActivatedRequestBindingServiceDefinition(compiled, binding);
  return {artifact, binding, bindingRow, declaration, definition};
}

function createActualRow(definition, replicaId, nodeId) {
  return {
    created_at: Date.now(),
    node_id: nodeId,
    service_id: replicaId,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
    updated_at: Date.now(),
    definition_id: definition.service_id,
  };
}

class MutableSystemTableCache {
  constructor() {
    this.tables = new Map([
      [SYSTEM_TABLE_NAME.SERVICE_BINDINGS, new Map()],
      [SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, new Map()],
      [SYSTEM_TABLE_NAME.SERVICES, new Map()],
    ]);
  }

  get(tableName, key) {
    return this.tables.get(tableName)?.get(key) || null;
  }

  getAll(tableName) {
    return [...(this.tables.get(tableName)?.values() || [])];
  }

  set(tableName, key, row) {
    this.tables.get(tableName).set(key, row);
  }

  delete(tableName, key) {
    this.tables.get(tableName).delete(key);
  }
}

function seededCache(rows, options = {}) {
  const cache = new MutableSystemTableCache();
  cache.set(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    rows.bindingRow.binding_version_id,
    rows.bindingRow,
  );
  cache.set(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    rows.definition.service_id,
    rows.definition,
  );
  if (options.withReadyActual !== false) {
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      `${rows.definition.service_id}-r1`,
      createActualRow(
        rows.definition,
        `${rows.definition.service_id}-r1`,
        NODE_A,
      ),
    );
  }
  return cache;
}

function resolveWith(resolver, name = CALL_BINDING_NAME) {
  return resolver.resolve({
    invocationId: 'call-invocation-fixture',
    name,
    securityContext: SECURITY_CONTEXT,
  });
}

describe('CallBindingRouteResolver', () => {
  test('resolves a route when the matched call Binding declares a statement',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const resolver = new CallBindingRouteResolver({
        systemTableCache: seededCache(rows),
      });
      const route = resolveWith(resolver);
      assert.equal(Object.isFrozen(route), true);
      assert.equal(route.bindingDigest, rows.definition.binding_digest);
      assert.equal(
        route.bindingVersionId,
        rows.bindingRow.binding_version_id,
      );
      assert.equal(route.name, CALL_BINDING_NAME);
      assert.equal(route.statement, CALL_STATEMENT);
      assert.equal(route.nodeId, NODE_A);
      assert.equal(
        route.replicaId,
        `${rows.definition.service_id}-r1`,
      );
      assert.equal(route.serviceId, rows.definition.service_id);
      assert.equal(
        route.targetAddress,
        `${NODE_A}/service/runtime-service-handler`,
      );
      assert.equal(route.targetNodeId, NODE_A);
      assert.equal(route.tenantId, SECURITY_CONTEXT.tenantId);
      assert.equal(Object.hasOwn(route, 'method'), false);
      assert.equal(Object.hasOwn(route, 'path'), false);
    },
  );

  test('fails closed NOT_INVOCABLE when the matched Binding has no statement',
    () => {
      const rows = createCallDeploymentRows();
      const resolver = new CallBindingRouteResolver({
        systemTableCache: seededCache(rows),
      });
      assert.throws(
        () => resolveWith(resolver),
        (error) =>
          error.code === CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE &&
          error.classification ===
            CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL &&
          error.retryable === false,
      );
    },
  );

  test('fails ROUTE_NOT_FOUND when no call Binding matches the name',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const resolver = new CallBindingRouteResolver({
        systemTableCache: seededCache(rows),
      });
      assert.throws(
        () => resolveWith(resolver, 'missing-call'),
        (error) =>
          error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND &&
          error.classification ===
            CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      );
    },
  );

  test('fails ROUTE_AMBIGUOUS when more than one call Binding matches',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const second = createCallDeploymentRows({
        createdAt: 2,
        name: 'call-cell-alt',
        statement: CALL_STATEMENT,
      });
      const cache = seededCache(rows);
      cache.set(
        SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
        second.bindingRow.binding_version_id,
        second.bindingRow,
      );
      const resolver = new CallBindingRouteResolver({
        systemTableCache: cache,
      });
      assert.throws(
        () => resolveWith(resolver),
        (error) =>
          error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_AMBIGUOUS &&
          error.classification ===
            CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      );
    },
  );

  test('fails retryable ROUTE_UNAVAILABLE when no ready actual exists',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const resolver = new CallBindingRouteResolver({
        systemTableCache: seededCache(rows, {withReadyActual: false}),
      });
      assert.throws(
        () => resolveWith(resolver),
        (error) =>
          error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE &&
          error.classification ===
            CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
          error.retryable === true,
      );
    },
  );

  test('assertSelectedRoute returns the current route when unchanged',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const resolver = new CallBindingRouteResolver({
        systemTableCache: seededCache(rows),
      });
      const route = resolveWith(resolver);
      const current = resolver.assertSelectedRoute(
        {
          invocationId: 'call-invocation-fixture',
          name: CALL_BINDING_NAME,
          securityContext: SECURITY_CONTEXT,
        },
        route,
      );
      assert.deepEqual(current, route);
    },
  );

  test('assertSelectedRoute fails retryable TARGET_STALE after handoff',
    () => {
      const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
      const cache = seededCache(rows);
      const resolver = new CallBindingRouteResolver({
        systemTableCache: cache,
      });
      const route = resolveWith(resolver);
      cache.delete(
        SYSTEM_TABLE_NAME.SERVICES,
        `${rows.definition.service_id}-r1`,
      );
      cache.set(
        SYSTEM_TABLE_NAME.SERVICES,
        `${rows.definition.service_id}-r2`,
        createActualRow(
          rows.definition,
          `${rows.definition.service_id}-r2`,
          NODE_B,
        ),
      );
      assert.throws(
        () => resolver.assertSelectedRoute(
          {
            invocationId: 'call-invocation-fixture',
            name: CALL_BINDING_NAME,
            securityContext: SECURITY_CONTEXT,
          },
          route,
        ),
        (error) =>
          error.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
          error.classification ===
            CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
          error.preserveReplicaState === true,
      );
    },
  );
});

describe('CallBindingRouteResolver slot spread', () => {
  test('slot-scoped wire identities spread consecutive shard runs across ' +
    'the ready replicas while every hop agrees per identity', () => {
    const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
    const cache = seededCache(rows);
    const secondReplicaId = `${rows.definition.service_id}-r2`;
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      secondReplicaId,
      createActualRow(rows.definition, secondReplicaId, 'node-b'),
    );
    const resolver = new CallBindingRouteResolver({
      systemTableCacheProvider: () => cache,
    });
    const baseId = 'call-invocation-spread-fixture';
    const routeFor = (invocationId) => resolver.resolve({
      invocationId,
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
    const slotReplicas = [1, 2].map((slotId) =>
      routeFor(createCallSlotInvocationId(baseId, slotId)).replicaId);
    assert.equal(
      new Set(slotReplicas).size,
      2,
      'two consecutive slots land on the two distinct ready replicas',
    );
    for (const slotId of [1, 2]) {
      const wireId = createCallSlotInvocationId(baseId, slotId);
      assert.equal(
        routeFor(wireId).replicaId,
        routeFor(wireId).replicaId,
        'selection is deterministic per wire identity',
      );
    }
    assert.equal(
      routeFor(createCallReduceInvocationId(baseId)).replicaId,
      routeFor(baseId).replicaId,
      'reduce routes from the invocation primary selection',
    );
  });
});

describe('CallBindingRouteResolver data-local host selection', () => {
  test('a hostNodeId restricts selection to that node and refuses typed ' +
    'when no ready Cell lives there', () => {
    const rows = createCallDeploymentRows({statement: CALL_STATEMENT});
    const cache = seededCache(rows);
    const secondReplicaId = `${rows.definition.service_id}-r2`;
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      secondReplicaId,
      createActualRow(rows.definition, secondReplicaId, NODE_B),
    );
    const resolver = new CallBindingRouteResolver({
      systemTableCacheProvider: () => cache,
    });
    const request = (hostNodeId) => ({
      hostNodeId,
      invocationId: 'call-invocation-local-fixture',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
    const route = resolver.resolve(request(NODE_B));
    assert.equal(route.nodeId, NODE_B,
      'selection is restricted to the shard host node');
    assert.equal(route.hostNodeId, NODE_B,
      'the route carries the host restriction for the receiver re-assert');
    assert.equal(
      resolver.assertSelectedRoute(request(NODE_B), route).nodeId,
      NODE_B,
      'the receiver re-assert reproduces the same restricted selection',
    );
    assert.throws(
      () => resolver.resolve(request('call-node-without-cell')),
      (error) =>
        error.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE &&
        error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      'no ready Cell on the host node is the distinct activation trigger',
    );
  });
});

describe('CallBindingRouteResolver generational revision transition', () => {
  test('traffic stays on prior ready generation until new generation is ready, pins in-flight, and prefers caller revision', () => {
    const artifact1 = createArtifact();
    const manifest2 = {
      ...createManifest(),
      artifact: {
        ...createManifest().artifact,
        digest: `sha256:${'e'.repeat(64)}`,
      },
      version: '1.0.1',
    };
    const artifact2 = {
      ...createArtifact(),
      artifactDigest: `sha256:${'e'.repeat(64)}`,
      manifest: manifest2,
      manifestDigest: sha256(canonicalJson(manifest2)),
      packageId: `service-package-${'f'.repeat(64)}`,
    };

    const gen1 = createCallDeploymentRows({
      artifact: artifact1,
      createdAt: 100,
      generation: 1,
      statement: CALL_STATEMENT,
    });
    const gen2 = createCallDeploymentRows({
      artifact: artifact2,
      createdAt: 200,
      generation: 2,
      statement: CALL_STATEMENT,
    });

    const cache = new MutableSystemTableCache();
    // Register both generations in bindings and definitions
    cache.set(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      gen1.bindingRow.binding_version_id,
      gen1.bindingRow,
    );
    cache.set(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      gen1.definition.service_id,
      gen1.definition,
    );
    cache.set(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      gen2.bindingRow.binding_version_id,
      gen2.bindingRow,
    );
    cache.set(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      gen2.definition.service_id,
      gen2.definition,
    );

    // Only gen1 has a ready runtime Cell
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      `${gen1.definition.service_id}-r1`,
      createActualRow(gen1.definition, `${gen1.definition.service_id}-r1`, NODE_A),
    );

    const resolver = new CallBindingRouteResolver({
      systemTableCache: cache,
    });

    // 1. When gen2 has no ready Cell, gen1 is resolved
    const routeBefore = resolveWith(resolver);
    assert.equal(routeBefore.bindingVersionId, gen1.bindingRow.binding_version_id);
    assert.equal(routeBefore.serviceId, gen1.definition.service_id);

    // 2. Now activate gen2's Cell
    cache.set(
      SYSTEM_TABLE_NAME.SERVICES,
      `${gen2.definition.service_id}-r1`,
      createActualRow(gen2.definition, `${gen2.definition.service_id}-r1`, NODE_B),
    );

    // New requests select gen2
    const routeAfter = resolveWith(resolver);
    assert.equal(routeAfter.bindingVersionId, gen2.bindingRow.binding_version_id);
    assert.equal(routeAfter.serviceId, gen2.definition.service_id);

    // 3. In-flight requests pinned via bindingVersionId continue to select gen1
    const pinnedRoute = resolver.resolve({
      bindingVersionId: gen1.bindingRow.binding_version_id,
      invocationId: 'call-invocation-pinned',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(pinnedRoute.bindingVersionId, gen1.bindingRow.binding_version_id);
    assert.equal(pinnedRoute.serviceId, gen1.definition.service_id);

    // assertSelectedRoute with expectedRoute pinned to gen1 preserves gen1
    const asserted = resolver.assertSelectedRoute({
      invocationId: 'call-invocation-pinned',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }, routeBefore);
    assert.equal(asserted.bindingVersionId, gen1.bindingRow.binding_version_id);

    // 4. Caller matching: if callerServiceId points to a definition matching gen1
    const callerDefId = 'caller-service-def';
    cache.set(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      callerDefId,
      {
        manifest_digest: artifact1.manifestDigest,
        package_id: artifact1.packageId,
        service_id: callerDefId,
      },
    );
    const callerRoute = resolver.resolve({
      callerServiceId: callerDefId,
      invocationId: 'call-invocation-caller',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(callerRoute.bindingVersionId, gen1.bindingRow.binding_version_id);
  });
});

function createRealSystemTableCacheWithDeployments(deployments, actuals = []) {
  const cache = new SystemTableCache();
  for (const dep of deployments) {
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.UPSERT,
      dep.bindingRow,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      CDC_OPERATION.UPSERT,
      dep.definition,
    );
  }
  for (const actual of actuals) {
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      actual,
    );
  }
  return cache;
}

function createCountingCacheProxy(cache) {
  const counts = {serviceBindingsGetAll: 0, serviceDefinitionsGet: 0, servicesGetAll: 0};
  const proxy = new Proxy(cache, {
    get(target, prop) {
      if (prop === 'getAll') {
        return (tableName) => {
          if (tableName === SYSTEM_TABLE_NAME.SERVICE_BINDINGS) {
            counts.serviceBindingsGetAll += 1;
          } else if (tableName === SYSTEM_TABLE_NAME.SERVICES) {
            counts.servicesGetAll += 1;
          }
          return target.getAll(tableName);
        };
      }
      if (prop === 'get') {
        return (tableName, key) => {
          if (tableName === SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS) {
            counts.serviceDefinitionsGet += 1;
          }
          return target.get(tableName, key);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {counts, proxy};
}

describe('CallBindingRouteResolver version-fenced projection cache', () => {
  test('reuses version-fenced projections across resolve and assertSelectedRoute ' +
    'while keeping host selection, spread, and exclusions live', () => {
    const depA = createCallDeploymentRows({
      createdAt: 10,
      name: 'call-alpha',
      sourceName: 'call-alpha',
      statement: CALL_STATEMENT,
    });
    const depB = createCallDeploymentRows({
      createdAt: 20,
      name: 'call-beta',
      sourceName: 'call-beta',
      statement: CALL_STATEMENT,
    });
    const actuals = [
      createActualRow(depA.definition, `${depA.definition.service_id}-r1`, NODE_A),
      createActualRow(depA.definition, `${depA.definition.service_id}-r2`, NODE_B),
      createActualRow(depB.definition, `${depB.definition.service_id}-r1`, NODE_A),
    ];
    const cache = createRealSystemTableCacheWithDeployments([depA, depB], actuals);
    const {counts, proxy} = createCountingCacheProxy(cache);
    const resolver = new CallBindingRouteResolver({systemTableCache: proxy});

    for (let i = 0; i < 12; i += 1) {
      const targetName = i % 2 === 0 ? 'call-alpha' : 'call-beta';
      const req = {
        invocationId: `warm-inv-${i}`,
        name: targetName,
        securityContext: SECURITY_CONTEXT,
      };
      const route = resolver.resolve(req);
      assert.equal(Object.isFrozen(route), true);
      const checked = resolver.assertSelectedRoute(req, route);
      assert.deepEqual(checked, route);
    }

    assert.equal(counts.serviceBindingsGetAll, 1,
      'SERVICE_BINDINGS is scanned once per mutation version');
    assert.equal(counts.servicesGetAll, 1,
      'SERVICES is scanned once per mutation version');
    assert.equal(counts.serviceDefinitionsGet, 2,
      'each active CALL definition is checked once per version pair');

    // Host restriction, preference, and replica exclusions remain live on warm cache.
    const hostB = resolver.resolve({
      hostNodeId: NODE_B,
      invocationId: 'warm-host-b',
      name: 'call-alpha',
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(hostB.nodeId, NODE_B);

    const prefB = resolver.resolve({
      invocationId: 'warm-pref-b',
      name: 'call-alpha',
      preferredHostNodeId: NODE_B,
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(prefB.nodeId, NODE_B);

    const excludedA = resolver.resolve({
      excludeReplicaIds: [`${depA.definition.service_id}-r1`],
      invocationId: 'warm-excl-a',
      name: 'call-alpha',
      securityContext: SECURITY_CONTEXT,
    });
    assert.equal(excludedA.replicaId, `${depA.definition.service_id}-r2`);

    assert.throws(
      () => resolver.resolve({
        excludeReplicaIds: [`${depA.definition.service_id}-r2`],
        hostNodeId: NODE_B,
        invocationId: 'warm-excl-host-b',
        name: 'call-alpha',
        securityContext: SECURITY_CONTEXT,
      }),
      (error) =>
        error.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE &&
        error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    );
  });

  test('invalidates synchronously across SERVICE_BINDINGS, SERVICE_DEFINITIONS, ' +
    'and SERVICES mutations including recovery and stale-route rejection', () => {
    const dep = createCallDeploymentRows({statement: CALL_STATEMENT});
    const cache = new SystemTableCache();
    const resolver = new CallBindingRouteResolver({systemTableCache: cache});
    const req = {
      invocationId: 'lifecycle-inv-1',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    };

    // Missing -> present across all 3 tables.
    assert.throws(
      () => resolver.resolve(req),
      (error) => error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.UPSERT,
      dep.bindingRow,
    );
    assert.throws(
      () => resolver.resolve(req),
      (error) => error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      CDC_OPERATION.UPSERT,
      dep.definition,
    );
    assert.throws(
      () => resolver.resolve(req),
      (error) => error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    );
    const rep1 = createActualRow(dep.definition, `${dep.definition.service_id}-r1`, NODE_A);
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, rep1);
    const routeA = resolver.resolve(req);
    assert.equal(routeA.nodeId, NODE_A);

    // SERVICE_DEFINITIONS deactivation -> recovery.
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      CDC_OPERATION.UPSERT,
      {...dep.definition, status: 'inactive'},
    );
    assert.throws(
      () => resolver.resolve(req),
      (error) => error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      CDC_OPERATION.UPSERT,
      dep.definition,
    );
    assert.equal(resolver.resolve(req).nodeId, NODE_A);

    // SERVICES replica move invalidates and assertSelectedRoute rejects TARGET_STALE.
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.DELETE, rep1);
    const rep2 = createActualRow(dep.definition, `${dep.definition.service_id}-r2`, NODE_B);
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.SERVICES, CDC_OPERATION.UPSERT, rep2);
    assert.equal(resolver.resolve(req).nodeId, NODE_B);
    assert.throws(
      () => resolver.assertSelectedRoute(req, routeA),
      (error) =>
        error.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
        error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
        error.preserveReplicaState === true &&
        error.staleKind === CALL_CELL_STALE_KIND.REPLICA,
    );

    // SERVICE_BINDINGS deletion -> recovery with next generation.
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.DELETE,
      dep.bindingRow,
    );
    assert.throws(
      () => resolver.resolve(req),
      (error) => error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND,
    );
    const depGen2 = createCallDeploymentRows({
      createdAt: 2,
      generation: 2,
      statement: CALL_STATEMENT,
    });
    const repGen2 = createActualRow(
      depGen2.definition,
      `${depGen2.definition.service_id}-r1`,
      NODE_B,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.UPSERT,
      depGen2.bindingRow,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      CDC_OPERATION.UPSERT,
      depGen2.definition,
    );
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      repGen2,
    );
    const recoveredRoute = resolver.resolve(req);
    assert.equal(recoveredRoute.generation, 2);
    assert.equal(recoveredRoute.nodeId, NODE_B);
  });

  test('fails closed on corrupt unrelated CALL row in same tenant, isolates ' +
    'other tenants and REQUEST rows, and keeps distinct cache instances isolated', () => {
    const depA = createCallDeploymentRows({statement: CALL_STATEMENT});
    const otherContext = Object.freeze({
      principal: 'other-user',
      roles: Object.freeze(['application']),
      tenantId: 'tenant-b',
    });
    const otherArtifact = createArtifact();
    const otherDecl = createBindingDeclaration(otherArtifact, {statement: CALL_STATEMENT});
    const otherBindingRow = buildBindingRow(otherDecl, otherContext, 2, 1);
    const otherBinding = projectBinding(otherBindingRow);
    const otherCompiled = buildRequestBindingServiceDefinition(otherBindingRow, otherArtifact);
    const otherDef = buildActivatedRequestBindingServiceDefinition(otherCompiled, otherBinding);
    const depB = {bindingRow: otherBindingRow, definition: otherDef};

    const cache1 = createRealSystemTableCacheWithDeployments(
      [depA, depB],
      [
        createActualRow(depA.definition, `${depA.definition.service_id}-r1`, NODE_A),
        createActualRow(depB.definition, `${depB.definition.service_id}-r1`, NODE_A),
      ],
    );
    const cache2 = createRealSystemTableCacheWithDeployments(
      [depA, depB],
      [
        createActualRow(depA.definition, `${depA.definition.service_id}-r2`, NODE_B),
        createActualRow(depB.definition, `${depB.definition.service_id}-r2`, NODE_B),
      ],
    );
    let activeCache = cache1;
    const resolver = new CallBindingRouteResolver({
      systemTableCacheProvider: () => activeCache,
    });
    const reqA = {
      invocationId: 'iso-a',
      name: CALL_BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    };
    const reqB = {
      invocationId: 'iso-b',
      name: CALL_BINDING_NAME,
      securityContext: otherContext,
    };

    // Equal mutation versions across two distinct cache instances stay isolated.
    assert.equal(
      cache1.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICES),
      cache2.getTableMutationVersion(SYSTEM_TABLE_NAME.SERVICES),
    );
    assert.equal(resolver.resolve(reqA).nodeId, NODE_A);
    activeCache = cache2;
    assert.equal(resolver.resolve(reqA).nodeId, NODE_B);
    activeCache = cache1;

    // Corrupt non-matching CALL row in tenant-a fails closed for tenant-a only.
    const corruptCallA = {
      ...depA.bindingRow,
      binding_name: 'corrupt-unrelated-call',
      binding_version_id: `binding-version-${'a'.repeat(64)}`,
      normalized_binding: '{broken-json',
    };
    cache1.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.UPSERT,
      corruptCallA,
    );
    assert.throws(
      () => resolver.resolve(reqA),
      (error) =>
        error.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE &&
        error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
        error.cause !== undefined,
    );
    assert.equal(resolver.resolve(reqB).nodeId, NODE_A,
      'corrupt tenant-a CALL row must not affect tenant-b');
    cache1.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.DELETE,
      corruptCallA,
    );
    assert.equal(resolver.resolve(reqA).nodeId, NODE_A,
      'deleting corrupt CALL row immediately restores tenant-a');

    // Corrupt REQUEST row in tenant-a does not affect CALL routing.
    const corruptReqA = {
      ...corruptCallA,
      binding_version_id: `binding-version-${'b'.repeat(64)}`,
      source_kind: 'request',
    };
    cache1.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      CDC_OPERATION.UPSERT,
      corruptReqA,
    );
    assert.equal(resolver.resolve(reqA).nodeId, NODE_A);
  });
});

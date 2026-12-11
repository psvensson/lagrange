/**
 * Shared request-Cell composition for the HTTP-to-call proofs: one
 * combined service-cell component (handle-request + run + reduce) whose
 * request Cell runs through the REAL ServiceRuntimeLifecycle +
 * WasmComponentDriver, an invocation journal over the registered
 * wasm_operations schema in real SQLite, and the REAL
 * RuntimeAccessPolicyOwner reading a CONFIG-row v2 calls policy that
 * declares the call-cell fixture Binding as the one outbound target.
 *
 * Consumed by the two-node HTTP-to-call composition proof and the
 * partition-fence re-plan witness; both deploy the same combined
 * component as the call Cells beside the partitions.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';

import {componentize} from '@bytecodealliance/componentize-js';
import Database from 'better-sqlite3';

import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {
  WASM_OPERATIONS_SCHEMA,
} from '../../src/bootstrap/system-table-runtime-schema-definitions.js';
import {CDC_OPERATION, TABLES} from '../../src/constants/index.js';
import {
  ControlPlaneSystemTableGateway,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {canonicalJson} from
  '../../src/control-plane/owners/deployment-binding-contract.js';
import {
  RuntimeAccessPolicyOwner,
} from '../../src/control-plane/owners/runtime-access-policy-owner.js';
import {RuntimeDriverRegistry} from
  '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from
  '../../src/runtime/wasm-component-driver.js';
import {normalizeExternalServiceManifest} from
  '../../src/service/external-service-manifest.js';
import {
  CALL_SERVICE_NAME,
  NODE_A,
  SECURITY_CONTEXT,
  TENANT_ID,
} from './call-cell-two-node-deployment-fixture.js';
import {buildRuntimeServiceReplicaHandle} from
  '../wasm-service/runtime-service-replica-handle.js';

const AUTHORING_WORLD = 'service-cell';
const CANONICAL_WIT_DIRECTORY = new URL('../../wit', import.meta.url);
const COMPONENTIZE_DISABLED_FEATURES = Object.freeze([
  'random',
  'stdio',
  'clocks',
  'http',
  'fetch-event',
]);
const REQUEST_EXPORT = 'handle-request';
const REQUEST_SERVICE_ID = 'binding-service-http-to-call';
const REQUEST_ARTIFACT_DIGEST = `sha256:${'e'.repeat(64)}`;
const REQUEST_PACKAGE_ID = `service-package-${'f'.repeat(64)}`;
const REQUEST_BINDING_DIGEST = `sha256:${'a'.repeat(64)}`;
const REQUEST_BINDING_VERSION_ID = 'binding-version-http-to-call';
const REQUEST_ARTIFACT_REF =
  'registry.example.test/acme/http-to-call:1.0.0';
const HTTP_METHOD = 'POST';
const HTTP_PATH = '/accounts/summary';
const OUTER_DEADLINE_MS = 60000;
const OUTER_INTENT_DIGEST = `sha256:${'1'.repeat(64)}`;
const REQUEST_BUDGETS = Object.freeze({
  context_bytes: 4096,
  cpu_time_ms: 60000,
  input_bytes: 1048576,
  memory_bytes: 512 * 1024 * 1024,
  output_bytes: 1048576,
  wall_time_ms: 300000,
});

// The combined guest: the same top-N shard/reduce logic the two-node
// composition's oracle expects, plus an HTTP handler that invokes the
// declared Call Binding through the bridged host import and owns its
// endpoint's status mapping. `body.target` is the refusal probe: the
// HOST validates it against the outbound-call policy before dispatch.
const COMBINED_GUEST_SOURCE = `
import {callBinding} from 'lagrange:cell/context';
import {emit} from 'lagrange:cell/call-context';

const INNER_CALL_BINDING = '${CALL_SERVICE_NAME}';
const HTTP_STATUS_BY_CALL_ERROR_CODE = {
  deadline_exhausted: 504,
  invalid_arguments: 400,
  target_not_allowed: 403,
  target_unavailable: 503,
};

export function handleRequest(requestJson) {
  const request = JSON.parse(requestJson);
  const target = typeof request.body?.target === 'string' ?
    request.body.target :
    INNER_CALL_BINDING;
  try {
    const result = callBinding(
      target, JSON.stringify({topN: request.body.topN}));
    return JSON.stringify({
      body: result,
      headers: [['content-type', 'application/json']],
      status: 200,
    });
  } catch (error) {
    const failure = error?.payload ?? {};
    return JSON.stringify({
      body: JSON.stringify({code: failure.code ?? 'target_failed'}),
      headers: [['content-type', 'application/json']],
      status: HTTP_STATUS_BY_CALL_ERROR_CODE[failure.code] ?? 500,
    });
  }
}

export function run(batch, argumentsJson) {
  const {topN} = JSON.parse(argumentsJson);
  const scored = [];
  for (const row of batch) {
    let id = null;
    let score = null;
    for (const column of row.columns) {
      if (column.name === 'id' && column.val.tag === 'integer') {
        id = String(column.val.val);
      }
      if (column.name === 'score' && column.val.tag === 'real') {
        score = column.val.val;
      }
    }
    if (id !== null && score !== null) scored.push({id, score});
  }
  scored.sort((a, b) => b.score - a.score);
  for (const candidate of scored) {
    emit(candidate.id, JSON.stringify(candidate.score));
  }
  return JSON.stringify({kept: Math.min(scored.length, topN)});
}

export function reduce(partials, argumentsJson) {
  const {topN} = JSON.parse(argumentsJson);
  const merged = partials.map(([key, partial]) => ({
    key,
    score: JSON.parse(partial),
  }));
  merged.sort((a, b) => b.score - a.score);
  return JSON.stringify(merged.slice(0, topN));
}
`;

let combinedComponentPromise = null;
function componentizeCombinedGuest() {
  combinedComponentPromise ??= componentize(COMBINED_GUEST_SOURCE, {
    disableFeatures: [...COMPONENTIZE_DISABLED_FEATURES],
    witPath: CANONICAL_WIT_DIRECTORY.pathname,
    worldName: AUTHORING_WORLD,
  }).then(({component}) => component);
  return combinedComponentPromise;
}

function sha256Of(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

// ONE manifest for the one combined Artifact: both entry points are
// declared exports of the same digest-pinned component (brief: "One
// Artifact, Two Bindings").
function requestManifest() {
  const result = normalizeExternalServiceManifest({
    artifact: {
      digest: REQUEST_ARTIFACT_DIGEST,
      media_type: 'application/wasm',
      ref: REQUEST_ARTIFACT_REF,
      type: 'oci',
    },
    capabilities: [],
    exports: [
      {interface: 'request_v1', name: REQUEST_EXPORT},
      {interface: 'call_v1', name: 'run'},
    ],
    name: 'http-to-call',
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  });
  assert.equal(result.status, 'accepted');
  return result.manifest;
}

// The request Binding's service definition row, targeting the WIT
// kebab-case export name — the canonical worker-side kebab-to-camel
// resolution is what makes this deployable.
function requestDefinition(manifestDigest) {
  const declaration = {
    budgets: {...REQUEST_BUDGETS},
    capabilities: [],
    name: 'http-to-call-binding',
    schema_version: 2,
    source: {kind: 'request', method: HTTP_METHOD, path: HTTP_PATH},
    target: {
      export_name: REQUEST_EXPORT,
      manifest_digest: manifestDigest,
      package_id: REQUEST_PACKAGE_ID,
    },
  };
  return {
    binding_digest: REQUEST_BINDING_DIGEST,
    binding_projection: JSON.stringify({
      binding_digest: REQUEST_BINDING_DIGEST,
      binding_version_id: REQUEST_BINDING_VERSION_ID,
      declaration,
      tenant_id: TENANT_ID,
    }),
    binding_version_id: REQUEST_BINDING_VERSION_ID,
    resource_budget: JSON.stringify(REQUEST_BUDGETS),
    runtime_config: JSON.stringify({export_name: REQUEST_EXPORT}),
    runtime_kind: 'wasm_component',
    runtime_ref: `${REQUEST_ARTIFACT_REF}@${REQUEST_ARTIFACT_DIGEST}`,
    service_id: REQUEST_SERVICE_ID,
    tenantId: TENANT_ID,
  };
}

// Real durable-fence journal: the registered wasm_operations schema in
// real SQLite, with the journal's $N placeholders mapped positionally.
function createInvocationJournal() {
  const database = new Database(':memory:');
  database.exec(generateCreateTableSQL(WASM_OPERATIONS_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(WASM_OPERATIONS_SCHEMA)) {
    database.exec(indexSql);
  }
  const executeInternal = async (sql, params = []) => {
    const ordered = [];
    const converted = sql.replace(/\$(\d+)/gu, (_match, index) => {
      ordered.push(params[Number(index) - 1]);
      return '?';
    });
    try {
      if (/^\s*SELECT/iu.test(converted)) {
        return {
          rows: database.prepare(converted).all(...ordered),
          success: true,
        };
      }
      const outcome = database.prepare(converted).run(...ordered);
      return {affectedRows: outcome.changes, success: true};
    } catch (error) {
      return {error: error.message, success: false};
    }
  };
  return {
    close: () => database.close(),
    executeInternal,
  };
}

// The REAL RuntimeAccessPolicyOwner over a real CONFIG row in the given
// node's system table cache: the stored v2 policy declares exactly one
// outbound call target for the request Cell's derived service identity.
function composeOutboundCallPolicy(systemTableCache, options = {}) {
  const stored = {
    binding_version_id: REQUEST_BINDING_VERSION_ID,
    calls: [{binding: CALL_SERVICE_NAME}],
    schema_version: 2,
    service_id: REQUEST_SERVICE_ID,
    tables: [],
    tenant_id: TENANT_ID,
  };
  systemTableCache.applySystemTableChange(
    TABLES.CONFIG,
    CDC_OPERATION.UPSERT,
    {
      config_key: `runtime.access.service.${REQUEST_SERVICE_ID}`,
      config_value: JSON.stringify(stored),
      value_type: 'json',
    },
  );
  return new RuntimeAccessPolicyOwner({
    // The read path never resolves Bindings by name; the dependency is
    // required by the owner contract for the CONFIGURE write path only.
    bindingOwner: {getBindingByName: async () => null},
    controlPlaneSystemTableGateway: new ControlPlaneSystemTableGateway({
      nodeId: options.nodeId ?? NODE_A,
      systemTableCache,
    }),
    systemTableCache,
  });
}

async function composeRequestCell(testContext, componentBytes, options = {}) {
  const manifest = requestManifest();
  const manifestDigest = sha256Of(canonicalJson(manifest));
  const artifact = {
    artifactDigest: REQUEST_ARTIFACT_DIGEST,
    bytes: componentBytes,
    manifest,
    manifestDigest,
    packageId: REQUEST_PACKAGE_ID,
    payloadDigest: sha256Of(Buffer.from(componentBytes)),
  };
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: new WasiComponentCellRuntime(),
  });
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  const journal = createInvocationJournal();
  lifecycle.setQueryExecutorFactory(() => ({
    executeInternal: journal.executeInternal,
    executeRequest: async () => ({rows: [], success: true}),
    getRuntimeAccessPolicy: async () => ({
      policy: {tables: []},
      status: 'resolved',
    }),
  }));
  lifecycle.setStateProjectionWriter(async () => {});
  const definition = requestDefinition(manifestDigest);
  const replica = buildRuntimeServiceReplicaHandle(definition, {
    entityId: definition.service_id,
    nodeId: options.nodeId ?? NODE_A,
    replicaId: `${definition.service_id}-r1`,
  });
  testContext.after(async () => {
    await lifecycle.stop(replica).catch(() => undefined);
    journal.close();
  });
  return {driver, lifecycle, replica};
}

function buildHttpInvocation(invocationId, body) {
  return {
    args: [JSON.stringify({
      body,
      headers: {},
      method: HTTP_METHOD,
      path: HTTP_PATH,
      query: {},
    })],
    deadlineMs: Date.now() + OUTER_DEADLINE_MS,
    intentDigest: OUTER_INTENT_DIGEST,
    invocationId,
    invocationServiceId: REQUEST_SERVICE_ID,
    securityContext: SECURITY_CONTEXT,
    tenantId: TENANT_ID,
  };
}

export {
  buildHttpInvocation,
  componentizeCombinedGuest,
  composeOutboundCallPolicy,
  composeRequestCell,
};

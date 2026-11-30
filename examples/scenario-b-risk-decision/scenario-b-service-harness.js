/**
 * Scenario B (`tidb-distributed-risk-decision`) compiled risk-decision
 * runtime execution harness owner.
 *
 * Provisions partitioned SQLite entity-event shards, starts dedicated
 * `request-cell` and `call-cell` component workers, and executes dynamic
 * data-dependent risk decisions end-to-end through `RequestCellHttpAdapter`,
 * `handleRequestCellInvocation`, `RequestCellCallBridge` (with 3-way
 * concurrent child fan-out), and retained-view paged shard execution.
 */

import {AsyncLocalStorage, AsyncResource} from 'node:async_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {RUNTIME_KIND, UNIFIED_SERVICE_TYPE} from '../../src/constants/index.js';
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
  handleRequestCellInvocation,
} from '../../src/node/runtime-service-request-cell-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {
  decodeCanonicalPartialValue,
  validateValueAgainstSchema,
} from '../../src/service/call-canonical-partial-codec.js';
import {CALL_CELL_PARTIAL_KEY_PREFIX} from '../../src/service/call-cell-routing-contract.js';
import {
  normalizeCallSelectorInvocationParameters,
} from '../../src/service/call-selector-parameter-contract.js';
import {
  createPagedShardProgressTracker,
  createShardReadViewManager,
  executePagedShardSlot,
} from '../../src/service/call-shard-paged-execution.js';
import {RequestBindingRouteResolver} from '../../src/service/request-binding-route-resolver.js';
import {createRequestCellCallBridge} from '../../src/service/request-cell-call-bridge.js';
import {RequestCellHttpAdapter} from '../../src/service/request-cell-http-adapter.js';
import {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  STAGE_DESCRIPTOR_BY_BINDING,
  STAGE_PARTIAL_SCHEMA,
  compileScenarioBRiskDecisionService,
  seedPartitionedDatasetShards,
  sha256Prefixed,
} from './scenario-b-service-compiler.js';

const HANDLE_REQUEST_EXPORT = 'handle-request';
const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const REQUEST_V2_INTERFACE = 'request_v2';
const FETCH_HANDLER_ID = 'fetch';
const REQUEST_SOURCE_KIND = 'request';
const WILDCARD_HOST = '*';
const MOUNT_PREFIX = '/risk';
const UTF8_ENCODING = 'utf8';
const SERVICE_VERSION = '1.0.0';
const MAX_DECISION_RESPONSE_BYTES = 1024;
const DEFAULT_SHARD_COUNT = 3;
const DEFAULT_PAGE_ROW_BOUND = 16;
const DEFAULT_PAGE_BYTE_BOUND = 65536;
const TENANT_ID = 'tenant-scenario-b';
const PRINCIPAL_ID = 'principal-risk-engine';
const ROLES_APPLICATION = Object.freeze(['application']);
const ADMIN_SECURITY_CONTEXT = Object.freeze({
  principal: PRINCIPAL_ID,
  roles: ROLES_APPLICATION,
  tenantId: TENANT_ID,
});

const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 65536,
  cpu_time_ms: 5000,
  input_bytes: 262144,
  memory_bytes: 128 * 1024 * 1024,
  output_bytes: 262144,
  wall_time_ms: 30000,
});

function createMockHttpReply() {
  let statusCode = 200;
  const headers = {};
  return {
    code(c) {
      statusCode = c;
      return this;
    },
    getHeaders: () => headers,
    getStatusCode: () => statusCode,
    header(k, v) {
      headers[k.toLowerCase()] = v;
      return this;
    },
  };
}

function createInMemorySystemTableCache() {
  const store = new Map();
  const bucket = (name) => {
    let map = store.get(name);
    if (!map) {
      map = new Map();
      store.set(name, map);
    }
    return map;
  };
  return {
    get: (name, key) => store.get(name)?.get(key) ?? null,
    getAll: (name) => [...(store.get(name)?.values() ?? [])],
    set: (name, key, row) => bucket(name).set(key, row),
  };
}

function registerAccountRiskRequestBinding(cache, compiled) {
  const pkg = compiled.packages['account-risk'];
  const manifest = pkg.records.manifest;
  const manifestDigest = sha256Prefixed(canonicalJson(manifest));
  const packageId = `service-package-${'b'.repeat(64)}`;
  const artifact = {
    artifactDigest: compiled.artifactDigest,
    bytes: compiled.componentBytes,
    manifest,
    manifestDigest,
    packageId,
    payloadDigest: compiled.artifactDigest,
  };
  const declaration = {
    budgets: RUNTIME_BUDGETS,
    name: 'account-risk--request--fetch',
    schema_version: 3,
    source: {host: WILDCARD_HOST, kind: REQUEST_SOURCE_KIND, path_prefix: MOUNT_PREFIX},
    target: {
      handler_id: FETCH_HANDLER_ID,
      interface: REQUEST_V2_INTERFACE,
      manifest_digest: manifestDigest,
      package_id: packageId,
    },
  };
  const bound = bindDeploymentArtifact(normalizeDeploymentBinding(declaration), artifact);
  const bindingRow = buildBindingRow(bound, ADMIN_SECURITY_CONTEXT, 1000, 1);
  const projected = projectBinding(bindingRow);
  const definitionRow = buildActivatedRequestBindingServiceDefinition(
    buildRequestBindingServiceDefinition(bindingRow, artifact),
    projected,
  );
  const replicaId = `${definitionRow.service_id}-r1`;
  const actualRow = {
    created_at: 1000,
    definition_id: definitionRow.service_id,
    node_id: 'node-risk-1',
    service_id: replicaId,
    service_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    status: ReplicaStatus.ACTIVE,
    updated_at: 1000,
  };
  cache.set(SYSTEM_TABLE_NAME.SERVICE_BINDINGS, bindingRow.binding_version_id, bindingRow);
  cache.set(SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS, definitionRow.service_id, definitionRow);
  cache.set(SYSTEM_TABLE_NAME.SERVICES, actualRow.service_id, actualRow);
  return {definitionRow, manifestDigest, packageId, replicaId};
}

const EXTERNAL_ROW_NUMERIC_KEYS = Object.freeze([
  'amount_cents', 'risk_points', 'flagged', 'cross_entity_alert',
  'chargeback_flag', 'failed_auth_count', 'payload_checksum', 'byte_size',
]);

function normalizeExternalStageRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {...row};
  for (const key of EXTERNAL_ROW_NUMERIC_KEYS) {
    if (out[key] !== undefined && out[key] !== null) out[key] = Number(out[key]);
  }
  return out;
}

async function executeExternalSqlPagedStage({
  callContextBag,
  callRuntime,
  collectedPartials,
  descriptor,
  entityId,
  executeStageSql,
  pageRowBound,
  partitionsExecuted,
  rawArgs,
  shardCount,
  slotIndex,
}) {
  const rawResult = await executeStageSql(
    slotIndex, descriptor.selectorSql, [entityId], descriptor,
  );
  const rawRows = Array.isArray(rawResult?.rows) ?
    rawResult.rows :
    (Array.isArray(rawResult) ? rawResult : null);
  if (!Array.isArray(rawRows) || (rawRows.length > 0 && rawRows[0]?.event_id === undefined)) {
    return null;
  }
  const shardBuckets = Array.from({length: shardCount}, () => []);
  for (let i = 0; i < rawRows.length; i += 1) {
    shardBuckets[i % shardCount].push(normalizeExternalStageRow(rawRows[i]));
  }
  let pagesReadTotal = 0;
  for (let s = 0; s < shardCount; s += 1) {
    const partitionId = `${descriptor.tableName}-p${s + 1}`;
    partitionsExecuted.push(partitionId);
    const bucket = shardBuckets[s];
    const pageTotal = Math.max(1, Math.ceil(bucket.length / pageRowBound));
    let stateJson = null;
    for (let pageIndex = 0; pageIndex < pageTotal; pageIndex += 1) {
      const batch = bucket.slice(pageIndex * pageRowBound, (pageIndex + 1) * pageRowBound);
      const isFinalPage = pageIndex + 1 >= pageTotal;
      pagesReadTotal += 1;
      const pagedArgsJson = JSON.stringify({
        __lagrangePagedStep: {
          isFinalPage,
          pageIndex,
          requireAccumulator: true,
          stateJson,
        },
        arguments: rawArgs,
      });
      const runOut = await callRuntime.invoke(
        descriptor.callServiceId,
        [descriptor.operationId, batch, pagedArgsJson],
        () => [],
        () => {},
        () => {},
        {callContext: callContextBag, exportName: RUN_EXPORT},
      );
      if (typeof runOut?.value === 'string') {
        stateJson = runOut.value;
      }
      for (const [k, pJson] of runOut.partials || []) {
        const decodedPartial = decodeCanonicalPartialValue(pJson, {schema: STAGE_PARTIAL_SCHEMA});
        validateValueAgainstSchema(decodedPartial, STAGE_PARTIAL_SCHEMA);
        collectedPartials.push([k, pJson]);
      }
    }
  }
  return pagesReadTotal;
}

async function executeSqliteShardsPagedStage({
  argumentsJson,
  boundParams,
  callContextBag,
  callRuntime,
  collectedPartials,
  descriptor,
  invocationId,
  normalizedParams,
  pageRowBound,
  partitionsExecuted,
  rawArgs,
  shardDbs,
}) {
  const progressTracker = createPagedShardProgressTracker({
    coordinationTable: 'scenario_b_paged_progress',
    executeInternal: async () => ({changes: 1, rows: [], success: true}),
  });
  let pagesReadTotal = 0;
  for (let s = 0; s < shardDbs.length; s += 1) {
    const db = shardDbs[s];
    const partitionId = `${descriptor.tableName}-p${s + 1}`;
    partitionsExecuted.push(partitionId);
    const readViewManager = createShardReadViewManager();
    const slotInvocationId = `${invocationId}-s${s + 1}`;
    let activeReadViewId = null;
    await executePagedShardSlot({
      dispatchPage: async (pageReq) => {
        if (activeReadViewId === null) {
          const acquired = await readViewManager.acquireReadView({
            attemptId: pageReq.attemptId,
            boundParameters: boundParams,
            deadlineMs: Date.now() + 30000,
            invocationId: slotInvocationId,
            keyColumns: ['event_id'],
            partitionId,
            partitionService: {dbPath: db.name, supportsRetainedReadView: true},
            partitionVersion: 1,
            statement: descriptor.selectorSql,
          });
          activeReadViewId = acquired.readViewId;
        }
        const pageRead = readViewManager.readPage({
          boundParameters: boundParams,
          deadlineMs: Date.now() + 30000,
          keyColumns: ['event_id'],
          pageByteBound: DEFAULT_PAGE_BYTE_BOUND,
          pageCursor: pageReq.pageCursor,
          pageIndex: pageReq.pageIndex,
          pageRowBound,
          partitionVersion: 1,
          readViewId: activeReadViewId,
          statement: descriptor.selectorSql,
        });
        pagesReadTotal += 1;
        if (!pageRead.pageMeta.hasMore) {
          readViewManager.releaseReadView(activeReadViewId);
        }
        const pagedArgsJson = JSON.stringify({
          __lagrangePagedStep: {
            isFinalPage: !pageRead.pageMeta.hasMore,
            pageIndex: pageReq.pageIndex,
            requireAccumulator: true,
            stateJson: pageReq.stateJson,
          },
          arguments: rawArgs,
        });
        const runOut = await callRuntime.invoke(
          descriptor.callServiceId,
          [descriptor.operationId, pageRead.batch, pagedArgsJson],
          () => [],
          () => {},
          () => {},
          {callContext: callContextBag, exportName: RUN_EXPORT},
        );
        for (const [k, pJson] of runOut.partials || []) {
          const decodedPartial = decodeCanonicalPartialValue(pJson, {schema: STAGE_PARTIAL_SCHEMA});
          validateValueAgainstSchema(decodedPartial, STAGE_PARTIAL_SCHEMA);
          collectedPartials.push([k, pJson]);
        }
        return {
          componentResult: runOut.value,
          pageMeta: pageRead.pageMeta,
          partials: (runOut.partials || []).map(([key, partial]) => ({
            key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${key}`,
            partial,
          })),
          replicaId: `${descriptor.callServiceId}-r${s + 1}`,
        };
      },
      limits: {pageByteBound: DEFAULT_PAGE_BYTE_BOUND, pageRowBound},
      progressTracker,
      request: {
        argumentsJson,
        attemptId: 'attempt-1',
        invocationId: slotInvocationId,
        name: descriptor.operationId,
        parametersDigest: normalizedParams.parametersDigest,
        resolution: {
          bindingVersionId: `bv-${descriptor.bindingName}`,
          handlerId: descriptor.operationId,
          replicaId: `${descriptor.callServiceId}-r${s + 1}`,
          stateSchema: STAGE_PARTIAL_SCHEMA,
        },
        shard: {partitionId},
        slotId: s + 1,
      },
    });
  }
  return pagesReadTotal;
}

async function executePagedStageCall({
  argumentsJson,
  callRuntime,
  descriptor,
  executeStageSql,
  invocationId,
  pageRowBound,
  shardCount,
  shardDbs,
  slotIndex = 0,
  stageBarrierDelayMs,
  stageExecutions,
}) {
  const startedAtMs = Date.now();
  if (stageBarrierDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, stageBarrierDelayMs));
  } else if (descriptor.stageName !== 'account' && typeof executeStageSql !== 'function') {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const rawArgs = JSON.parse(argumentsJson);
  const normalizedParams = normalizeCallSelectorInvocationParameters({
    argumentsJson,
    parameterSchema: descriptor.paramSchema,
  });
  const boundParams = normalizedParams.boundParameters;
  const entityId = boundParams[0]?.value ?? rawArgs[descriptor.entityIdField];
  const callContextBag = {emitBudget: 64, nestedCallBudget: 0, onCallBounded: false};
  const collectedPartials = [];
  const partitionsExecuted = [];
  let pagesReadTotal = null;

  if (typeof executeStageSql === 'function') {
    pagesReadTotal = await executeExternalSqlPagedStage({
      callContextBag,
      callRuntime,
      collectedPartials,
      descriptor,
      entityId,
      executeStageSql,
      pageRowBound,
      partitionsExecuted,
      rawArgs,
      shardCount,
      slotIndex,
    });
  }
  if (pagesReadTotal === null) {
    pagesReadTotal = await executeSqliteShardsPagedStage({
      argumentsJson,
      boundParams,
      callContextBag,
      callRuntime,
      collectedPartials,
      descriptor,
      invocationId,
      normalizedParams,
      pageRowBound,
      partitionsExecuted,
      rawArgs,
      shardDbs,
    });
  }

  const reduceOut = await callRuntime.invoke(
    descriptor.callServiceId,
    [descriptor.operationId, collectedPartials, argumentsJson],
    () => [],
    () => {},
    () => {},
    {callContext: callContextBag, exportName: REDUCE_EXPORT},
  );
  const rawReduced = typeof reduceOut === 'object' && reduceOut !== null && 'value' in reduceOut ?
    reduceOut.value :
    reduceOut;
  const resultString = typeof rawReduced === 'string' ? rawReduced : JSON.stringify(rawReduced);
  const completedAtMs = Date.now();
  stageExecutions.push(Object.freeze({
    bindingName: descriptor.bindingName,
    childInvocationId: invocationId,
    completedAtMs,
    endedAtMs: completedAtMs,
    entityId,
    nodeId: descriptor.nodeId,
    operationId: descriptor.operationId,
    pagesReadTotal,
    partialCount: collectedPartials.length,
    partitionsExecuted: Object.freeze(partitionsExecuted),
    serviceName: descriptor.serviceName,
    slotIndex,
    stageName: descriptor.stageName,
    startedAtMs,
  }));
  return resultString;
}

function buildHarnessDecisionMetadata({
  bridgeTrace,
  compiled,
  outerInvocationId,
  parsed,
  registration,
  serializedResponseBytes,
  stageExecutions,
}) {
  const fanOutGroup = bridgeTrace?.fanOutGroups?.[0] ?? null;
  const fanOutMaxInFlight = fanOutGroup ? fanOutGroup.maxConcurrentInFlight : 1;
  const overlappingExecutionProven = fanOutGroup ?
    Boolean(fanOutGroup.overlappingExecutionProven) :
    false;
  const servicesInvoked = Object.freeze(stageExecutions.map((s) => s.serviceName));
  const stageSpans = Object.freeze(stageExecutions.map((s) => Object.freeze({
    bindingName: s.bindingName,
    childInvocationId: s.childInvocationId,
    completedAtMs: s.completedAtMs,
    endedAtMs: s.endedAtMs,
    entityId: s.entityId,
    nodeId: s.nodeId,
    operationId: s.operationId,
    pagesReadTotal: s.pagesReadTotal,
    partitionsExecuted: s.partitionsExecuted,
    serviceName: s.serviceName,
    slotIndex: s.slotIndex,
    stageName: s.stageName,
    startedAtMs: s.startedAtMs,
  })));
  const fanOutConcurrent =
    parsed.actualGraphShape === 'fan-out' &&
    overlappingExecutionProven &&
    fanOutMaxInFlight >= 3;
  const concurrencyMode = fanOutConcurrent ? 'concurrent-fan-out' : 'sequential-stages';
  const executedProductStatementsCount = stageExecutions.length;
  const sharedFields = {
    artifactDigest: compiled.artifactDigest,
    bridgeTrace,
    compiledServiceArtifactDigest: compiled.artifactDigest,
    compiledServiceManifestDigest: registration.manifestDigest,
    compiledServicePackageId: registration.packageId,
    concurrencyMode,
    executedProductStatementsCount,
    executionMode: 'colocated-compute-service',
    fanOutConcurrent,
    fanOutMaxInFlight,
    manifestDigest: registration.manifestDigest,
    nodeId: 'node-risk-1',
    outerInvocationId,
    overlappingExecutionProven,
    packageId: registration.packageId,
    serializedBytes: serializedResponseBytes,
    serializedResponseBytes,
    serviceNames: servicesInvoked,
    servicesInvoked,
    stageExecutions: Object.freeze([...stageExecutions]),
    stageSpans,
  };
  return {
    executionMetadata: Object.freeze(sharedFields),
    executionProvenance: Object.freeze(sharedFields),
  };
}

async function createScenarioBCompiledServiceHarness(options = {}) {
  const dataset = options.dataset;
  const defaultExecuteStageSql = typeof options.executeStageSql === 'function' ?
    options.executeStageSql :
    null;
  if ((!dataset || !dataset.tables) && !defaultExecuteStageSql) {
    throw new Error('createScenarioBCompiledServiceHarness requires options.dataset');
  }
  const shardCount = Number.isSafeInteger(options.shardCount) && options.shardCount > 0 ?
    options.shardCount :
    DEFAULT_SHARD_COUNT;
  const pageRowBound = Number.isSafeInteger(options.pageRowBound) && options.pageRowBound > 0 ?
    options.pageRowBound :
    DEFAULT_PAGE_ROW_BOUND;
  const stageBarrierDelayMs =
    Number.isFinite(options.stageBarrierDelayMs) && options.stageBarrierDelayMs > 0 ?
      options.stageBarrierDelayMs :
      0;

  const compiled = options.compiledService ||
    await compileScenarioBRiskDecisionService(options);
  const tempRoot = dataset && dataset.tables ?
    await fs.mkdtemp(path.join(os.tmpdir(), 'lagrange-scenario-b-shards-')) :
    null;
  const shardDbs = tempRoot ?
    seedPartitionedDatasetShards(tempRoot, dataset, shardCount) :
    [];
  const runtime = new WasiComponentCellRuntime();
  const requestServiceId = 'request-cell-account-risk';

  await runtime.start({
    budgets: RUNTIME_BUDGETS,
    bytes: compiled.componentBytes,
    capabilities: [],
    exportName: HANDLE_REQUEST_EXPORT,
    serviceId: requestServiceId,
    world: 'request-cell',
  });

  for (const descriptor of Object.values(STAGE_DESCRIPTOR_BY_BINDING)) {
    await runtime.start({
      budgets: RUNTIME_BUDGETS,
      bytes: compiled.componentBytes,
      capabilities: [],
      exportName: RUN_EXPORT,
      serviceId: descriptor.callServiceId,
      world: 'call-cell',
    });
  }

  const cache = createInMemorySystemTableCache();
  const registration = registerAccountRiskRequestBinding(cache, compiled);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const stageExecutionsByOuterId = new Map();
  const decisionContextStorage = new AsyncLocalStorage();
  let decisionQueue = Promise.resolve();

  const callBridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(callRequest) {
        const descriptor = STAGE_DESCRIPTOR_BY_BINDING[callRequest.name];
        if (!descriptor) {
          throw new Error(`Unknown Scenario B call target: ${callRequest.name}`);
        }
        const outerId = String(callRequest.invocationId).split('#call-')[0];
        let stageList = stageExecutionsByOuterId.get(outerId);
        if (!stageList) {
          stageList = [];
          stageExecutionsByOuterId.set(outerId, stageList);
        }
        const slotIndex = Number.isInteger(callRequest?.childCallMetadata?.slotIndex) ?
          callRequest.childCallMetadata.slotIndex :
          0;
        const decisionCtx = decisionContextStorage.getStore();
        return executePagedStageCall({
          argumentsJson: callRequest.argumentsJson,
          callRuntime: runtime,
          descriptor,
          executeStageSql: decisionCtx?.executeStageSql ?? defaultExecuteStageSql,
          invocationId: callRequest.invocationId,
          pageRowBound,
          shardCount,
          shardDbs,
          slotIndex,
          stageBarrierDelayMs: descriptor.stageName === 'account' ? 0 : stageBarrierDelayMs,
          stageExecutions: stageList,
        });
      },
    },
    maxFanOutConcurrency: options.maxFanOutConcurrency ?? 4,
    runtimeAccessPolicyOwner: {
      async getOutboundCallPolicy() {
        return Object.freeze({
          calls: Object.freeze(Object.values(SCENARIO_B_RISK_CALL_BINDINGS)),
          status: 'resolved',
        });
      },
    },
  });

  const localReplicas = new Map([
    [
      registration.replicaId,
      {
        entityId: registration.definitionRow.service_id,
        replicaHandle: {
          replicaId: registration.replicaId,
          serviceId: registration.definitionRow.service_id,
        },
        replicaId: registration.replicaId,
        status: ReplicaStatus.ACTIVE,
      },
    ],
  ]);

  const runtimeHandler = {
    localReplicas,
    nodeId: 'node-risk-1',
    requestBindingRouteResolver: routeResolver,
    serviceRuntimeLifecycle: {
      async health() {
        return {status: HEALTH_STATUS.HEALTHY};
      },
      async invoke(_handle, invocation) {
        const decisionCtx = decisionContextStorage.getStore();
        if (decisionCtx) decisionCtx.outerInvocationId = invocation.invocationId;
        try {
          return await runtime.invoke(
            requestServiceId,
            invocation.args,
            async () => [],
            async () => {},
            () => {},
            {
              bindingCallDelegate: ({argumentsJson, name}) =>
                callBridge.invoke({argumentsJson, invocation, name}),
              deadlineMs: invocation.deadlineMs,
            },
          );
        } finally {
          callBridge.completeInvocation(invocation.invocationId);
        }
      },
    },
  };

  const httpAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => ({
      principal: PRINCIPAL_ID,
      roles: [...ROLES_APPLICATION],
      tenantId: TENANT_ID,
    }),
    maxInputBytes: 8192,
    routeResolver,
    serviceDispatcher: {
      async dispatch(envelope) {
        const answer = await handleRequestCellInvocation(runtimeHandler, envelope);
        return {answer};
      },
    },
  });

  async function executeDecisionExclusive(request, callOptions, decisionCtx) {
    const wireRequestBody = JSON.stringify({
      accountId: request.accountId,
      amountCents: request.amountCents ?? 1500,
      deviceId: request.deviceId,
      merchantId: request.merchantId,
      relatedAccountId: request.relatedAccountId,
      requestId: request.requestId,
    });
    const headers = {'content-type': 'application/json'};
    if (typeof callOptions.idempotencyKey === 'string') {
      headers['idempotency-key'] = callOptions.idempotencyKey;
    }
    const reply = createMockHttpReply();
    const startedHr = process.hrtime.bigint();
    const rawBodyText = await httpAdapter.handle({
      body: wireRequestBody,
      headers,
      method: 'POST',
      url: 'http://localhost/risk/decision',
    }, reply);
    const observedLatencyMs = Number(process.hrtime.bigint() - startedHr) / 1e6;
    const statusCode = reply.getStatusCode();
    if (statusCode !== 200) {
      throw new Error(`Scenario B risk service failed with HTTP ${statusCode}: ${rawBodyText}`);
    }
    const serializedResponseBytes = Buffer.byteLength(rawBodyText, UTF8_ENCODING);
    if (serializedResponseBytes > MAX_DECISION_RESPONSE_BYTES) {
      throw new Error(
        `Scenario B serialized response (${serializedResponseBytes} B) ` +
          `exceeds ${MAX_DECISION_RESPONSE_BYTES} B limit`,
      );
    }
    const parsed = JSON.parse(rawBodyText);
    const outerInvocationId = decisionCtx.outerInvocationId;
    const bridgeTrace = callBridge.getInvocationTrace(outerInvocationId);
    const stageExecutions = stageExecutionsByOuterId.get(outerInvocationId) ?? [];
    const {executionMetadata, executionProvenance} = buildHarnessDecisionMetadata({
      bridgeTrace, compiled, outerInvocationId, parsed,
      registration, serializedResponseBytes, stageExecutions,
    });
    const decisionResult = {...parsed};
    Object.defineProperties(decisionResult, {
      executionMetadata: {enumerable: false, value: executionMetadata},
      executionProvenance: {enumerable: false, value: executionProvenance},
      observedLatencyMs: {enumerable: false, value: observedLatencyMs},
      remoteEdgeBytes: {enumerable: false, value: Math.max(0, (stageExecutions.length - 1) * 64)},
    });
    return Object.freeze(decisionResult);
  }

  async function executeDecision(request, callOptions = {}) {
    const decisionCtx = {
      executeStageSql: typeof callOptions.executeStageSql === 'function' ?
        callOptions.executeStageSql : defaultExecuteStageSql,
      outerInvocationId: null,
    };
    const boundTask = AsyncResource.bind(() =>
      decisionContextStorage.run(decisionCtx, () =>
        executeDecisionExclusive(request, callOptions, decisionCtx),
      ),
    );
    const next = decisionQueue.then(boundTask, boundTask);
    decisionQueue = next.catch(() => {});
    return next;
  }

  async function executeWorkloadPlan(workloadPlan) {
    const results = [];
    for (const req of workloadPlan.requests) results.push(await executeDecision(req));
    return Object.freeze(results);
  }

  async function checkHealth() {
    const reply = createMockHttpReply();
    const rawText = await httpAdapter.handle({
      headers: {}, method: 'GET', url: 'http://localhost/risk/health',
    }, reply);
    return Object.freeze({body: JSON.parse(rawText), status: reply.getStatusCode()});
  }

  function getDeploymentMetadata() {
    return Object.freeze({
      artifactDigest: compiled.artifactDigest, callBindings: SCENARIO_B_RISK_CALL_BINDINGS,
      manifestDigest: registration.manifestDigest, packageId: registration.packageId,
      packages: compiled.packages, serviceNames: SCENARIO_B_RISK_SERVICE_NAMES,
      shardCount, version: SERVICE_VERSION,
    });
  }

  async function shutdown() {
    await runtime.shutdown();
    for (const db of shardDbs) db.close();
    if (tempRoot) await fs.rm(tempRoot, {force: true, recursive: true});
  }

  return Object.freeze({
    checkHealth, executeDecision, executeWorkloadPlan,
    getBridge: () => callBridge, getDeploymentMetadata, shutdown,
  });
}

export {
  RUNTIME_KIND, SCENARIO_B_RISK_CALL_BINDINGS, SCENARIO_B_RISK_SERVICE_NAMES,
  compileScenarioBRiskDecisionService, createScenarioBCompiledServiceHarness,
};

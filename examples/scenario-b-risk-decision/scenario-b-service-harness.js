/**
 * Scenario B (`tidb-distributed-risk-decision`) compiled risk-decision
 * runtime execution harness owner.
 *
 * Provisions partitioned SQLite entity-event shards, starts a warm pool of
 * dedicated `request-cell` and `call-cell` component worker replica slots, and
 * executes dynamic data-dependent risk decisions end-to-end through
 * `RequestCellHttpAdapter`, `handleRequestCellInvocation`,
 * `RequestCellCallBridge` (with 3-way concurrent child fan-out), and
 * retained-view paged shard execution.
 */

import {AsyncLocalStorage} from 'node:async_hooks';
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
  createShardReadViewManager,
} from '../../src/service/call-shard-paged-execution.js';
import {RequestBindingRouteResolver} from '../../src/service/request-binding-route-resolver.js';
import {createRequestCellCallBridge} from '../../src/service/request-cell-call-bridge.js';
import {RequestCellHttpAdapter} from '../../src/service/request-cell-http-adapter.js';
import {
  SCENARIO_B_RISK_CALL_BINDINGS,
  SCENARIO_B_RISK_SERVICE_NAMES,
  STAGE_DESCRIPTOR_BY_BINDING,
  compileScenarioBRiskDecisionService,
  seedPartitionedDatasetShards,
  sha256Prefixed,
} from './scenario-b-service-compiler.js';
import {
  RUN_EXPORT,
  executePagedStageCall,
} from './scenario-b-stage-executor.js';

const HANDLE_REQUEST_EXPORT = 'handle-request';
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
const DEFAULT_WORKER_POOL_SIZE = 2;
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
    depth: s.depth ?? 1,
    endedAtMs: s.endedAtMs,
    entityId: s.entityId,
    nodeId: s.nodeId,
    operationId: s.operationId,
    originCellWorld: s.originCellWorld ?? 'request-cell',
    pagesReadTotal: s.pagesReadTotal,
    parentEntityId: s.parentEntityId ?? null,
    parentInvocationId: s.parentInvocationId ?? null,
    parentStage: s.parentStage ?? null,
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
    driverProvenance: 'in-process-compiled-service-harness',
    emulatedProduct: true,
    executedProductStatementsCount,
    executionMode: 'colocated-compute-service',
    fanOutConcurrent,
    fanOutMaxInFlight,
    harnessSubstrate: 'compiled-runtime-integration-benchmark',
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

function serviceIdForPoolSlot(baseServiceId, poolSlotIndex) {
  return poolSlotIndex === 0 ?
    baseServiceId :
    `${baseServiceId}-slot-${poolSlotIndex}`;
}

function createShardPartitionServices(shardDbs) {
  return shardDbs.map((db, idx) => {
    const stmtCache = new Map();
    const getPrepared = (sql) => {
      let stmt = stmtCache.get(sql);
      if (!stmt) {
        stmt = db.prepare(sql);
        stmtCache.set(sql, stmt);
      }
      return stmt;
    };
    return Object.freeze({
      executeQuery: async (sql, parameters = []) => ({
        rows: getPrepared(sql).all(...parameters),
      }),
      storageIncarnationId: `scenario-b-shard-incarnation-${idx + 1}`,
      supportsRetainedReadView: true,
    });
  });
}

function createWarmSlotPool(poolSize) {
  const freeSlots = Array.from({length: poolSize}, (_, idx) => idx);
  const waiters = [];
  return {
    acquire() {
      if (freeSlots.length > 0) {
        return Promise.resolve(freeSlots.shift());
      }
      return new Promise((resolve) => {
        waiters.push(resolve);
      });
    },
    release(slotIdx) {
      const nextWaiter = waiters.shift();
      if (nextWaiter) {
        nextWaiter(slotIdx);
      } else {
        freeSlots.push(slotIdx);
      }
    },
  };
}

async function startWarmReplicaPool(runtime, compiled, requestServiceId, workerPoolSize) {
  const descriptors = Object.values(STAGE_DESCRIPTOR_BY_BINDING);
  const startPromises = [];
  for (let slotIdx = 0; slotIdx < workerPoolSize; slotIdx += 1) {
    startPromises.push(
      runtime.start({
        budgets: RUNTIME_BUDGETS,
        bytes: compiled.componentBytes,
        capabilities: [],
        exportName: HANDLE_REQUEST_EXPORT,
        serviceId: serviceIdForPoolSlot(requestServiceId, slotIdx),
        world: 'request-cell',
      }),
    );
    for (const descriptor of descriptors) {
      startPromises.push(
        runtime.start({
          budgets: RUNTIME_BUDGETS,
          bytes: compiled.componentBytes,
          capabilities: [],
          exportName: RUN_EXPORT,
          serviceId: serviceIdForPoolSlot(descriptor.callServiceId, slotIdx),
          world: 'call-cell',
        }),
      );
    }
  }
  await Promise.all(startPromises);
}

async function createScenarioBCompiledServiceHarness(options = {}) {
  const dataset = options.dataset;
  if (!dataset || !dataset.tables) {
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
  const workerPoolSize =
    Number.isSafeInteger(options.workerPoolSize) && options.workerPoolSize > 0 ?
      options.workerPoolSize :
      DEFAULT_WORKER_POOL_SIZE;

  const compiled = options.compiledService ||
    await compileScenarioBRiskDecisionService(options);
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lagrange-scenario-b-shards-'));
  const shardDbs = seedPartitionedDatasetShards(tempRoot, dataset, shardCount);
  const shardPartitionServices = createShardPartitionServices(shardDbs);
  const readViewManager = createShardReadViewManager();
  const runtime = new WasiComponentCellRuntime();
  const requestServiceId = 'request-cell-account-risk';

  await startWarmReplicaPool(runtime, compiled, requestServiceId, workerPoolSize);

  const cache = createInMemorySystemTableCache();
  const registration = registerAccountRiskRequestBinding(cache, compiled);
  const routeResolver = new RequestBindingRouteResolver({systemTableCache: cache});
  const stageExecutionsByOuterId = new Map();
  const decisionCtxByOuterId = new Map();
  const decisionContextStorage = new AsyncLocalStorage();
  const slotPool = createWarmSlotPool(workerPoolSize);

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
        const decisionCtx =
          decisionCtxByOuterId.get(outerId) ?? decisionContextStorage.getStore();
        const poolSlotIndex = decisionCtx?.poolSlotIndex ?? 0;
        const enableNestedInvestigation = Boolean(decisionCtx?.isV2Investigation === true);
        return executePagedStageCall({
          argumentsJson: callRequest.argumentsJson,
          callRuntime: runtime,
          callServiceId: serviceIdForPoolSlot(descriptor.callServiceId, poolSlotIndex),
          descriptor,
          enableNestedInvestigation,
          invocationId: callRequest.invocationId,
          pageRowBound,
          profileConfig: dataset.profileConfig || {},
          readViewManager,
          resolveServiceIdForDescriptor: (childDesc) =>
            serviceIdForPoolSlot(childDesc.callServiceId, poolSlotIndex),
          shardPartitionServices,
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
        const poolSlotIndex = decisionCtx?.poolSlotIndex ?? 0;
        if (decisionCtx) {
          decisionCtx.outerInvocationId = invocation.invocationId;
          decisionCtxByOuterId.set(invocation.invocationId, decisionCtx);
        }
        try {
          return await runtime.invoke(
            serviceIdForPoolSlot(requestServiceId, poolSlotIndex),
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
          decisionCtxByOuterId.delete(invocation.invocationId);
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

  async function executeDecisionOnSlot(request, callOptions, decisionCtx) {
    const isV2Request =
      request.workloadVersion === 'scenario-b-dynamic-investigation-v2' ||
      dataset.workloadVersion === 'scenario-b-dynamic-investigation-v2' ||
      (!request.merchantId && !request.deviceId && !request.relatedAccountId);
    decisionCtx.isV2Investigation = isV2Request;
    const wireRequestBody = JSON.stringify(isV2Request ? {
      accountId: request.accountId,
      amountCents: request.amountCents ?? 1500,
      profileId: request.profileId || dataset.profileId,
      requestId: request.requestId,
      workloadVersion: 'scenario-b-dynamic-investigation-v2',
    } : {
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
    stageExecutionsByOuterId.delete(outerInvocationId);
    const {executionMetadata, executionProvenance} = buildHarnessDecisionMetadata({
      bridgeTrace, compiled, outerInvocationId, parsed,
      registration, serializedResponseBytes, stageExecutions,
    });
    const parsedExecution = parsed.execution && typeof parsed.execution === 'object' ?
      parsed.execution :
      {};
    const decisionResult = {
      ...parsed,
      execution: {
        ...parsedExecution,
        emulatedProduct: true,
      },
    };
    Object.defineProperties(decisionResult, {
      executionMetadata: {enumerable: false, value: executionMetadata},
      executionProvenance: {enumerable: false, value: executionProvenance},
      observedLatencyMs: {enumerable: false, value: observedLatencyMs},
      remoteEdgeBytes: {enumerable: false, value: null},
    });
    return Object.freeze(decisionResult);
  }

  async function executeDecision(request, callOptions = {}) {
    const poolSlotIndex = await slotPool.acquire();
    const decisionCtx = {
      outerInvocationId: null,
      poolSlotIndex,
    };
    try {
      return await decisionContextStorage.run(decisionCtx, () =>
        executeDecisionOnSlot(request, callOptions, decisionCtx),
      );
    } finally {
      slotPool.release(poolSlotIndex);
    }
  }

  async function executeWorkloadPlan(workloadPlan) {
    const results = [];
    for (const req of workloadPlan.requests) results.push(await executeDecision(req));
    return Object.freeze(results);
  }

  async function checkHealth() {
    const poolSlotIndex = await slotPool.acquire();
    const decisionCtx = {
      outerInvocationId: null,
      poolSlotIndex,
    };
    try {
      const reply = createMockHttpReply();
      const rawText = await decisionContextStorage.run(decisionCtx, () =>
        httpAdapter.handle({
          headers: {}, method: 'GET', url: 'http://localhost/risk/health',
        }, reply),
      );
      return Object.freeze({body: JSON.parse(rawText), status: reply.getStatusCode()});
    } finally {
      slotPool.release(poolSlotIndex);
    }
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
    readViewManager.shutdown();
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

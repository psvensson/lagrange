/**
 * Real compiled-WASM runtime witness suite for W1 held-slot single-shard
 * ephemeral reduce fusion (`call-cell-single-shard-ephemeral-reduce-fusion`).
 *
 * Exercises real ComponentizeJS-built `call-cell` and `service-cell-v2` WASM
 * components through WasiComponentCellRuntime + WasmComponentDriver +
 * ServiceRuntimeLifecycle + handleCallCellInvocation + CallCellTelemetryStore:
 *   1. Bit-for-bit parity vs separate run+reduce for 0, 1, and N partials,
 *      with single slot acquisition and single heldEmitBuffer reservation.
 *   2. 1-page and 2-page paged accumulator parity (unwrapped userArgumentsJson,
 *      DEFERRED_NON_FINAL_PAGE on hasMore=true, COMPLETED on final page while
 *      keeping response.componentResult as the run paged outcome).
 *   3. reduceModeRefusal (`callBounded` -> undeclared-capability) and `emit`
 *      refusal (`budget-exhausted`) inside fused reduce, plus
 *      beforeComponentInvoke never re-invoked (preInvokeState.refused stays false).
 *   4. Independent fused reduce budgets (`input_bytes`, `output_bytes`,
 *      `wall_time_ms` clamped by `options.deadlineMs` updating
 *      `state.activeDeadlineMs`, and `cpu_time_ms` from `state.lastKnownCpuUsage`).
 *   5. Receiver phase telemetry (`receiverPhases.run` stopping at run completion
 *      and `receiverPhases.reduce` with admissionMs=0, healthMs=0, inputReadMs=0,
 *      invokeMs, totalMs, workerCpuMs, succeeded/failed).
 *   6. Nested delegation usage & executionTrace conservation when
 *      prepareFusedReduce or fused reduce throws after run executed nested calls.
 *   7. Pre-reduce fail-closed controls (unfinished child, invalid partial,
 *      PARTIAL_UNBOUNDED count & byte limit, bad stateSchema, invalid wire spec)
 *      proving guest reduce never executes and healthy worker slots stay alive.
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {componentize} from '@bytecodealliance/componentize-js';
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
import {createCallCellTelemetryStore} from '../../src/diagnostics/call-cell-telemetry.js';
import {configureSharedSyncSectionClock} from '../../src/diagnostics/event-loop-gap-watchdog.js';
import {handleCallCellInvocation} from '../../src/node/runtime-service-call-cell-handler.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {CALL_CELL_REDUCE_INCOMPLETE_REASON} from
  '../../src/runtime/call-cell-reduce-coordinator.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  CALL_CELL_REDUCE_MODE,
  buildFusedReduceWireSpec,
  computeResolvedPartialsDigest,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
} from '../../src/service/call-cell-routing-contract.js';
import {PAGED_EXECUTION_ERROR_CODE} from '../../src/service/call-shard-read-view-cursor.js';
import {normalizeExternalServiceManifest} from '../../src/service/external-service-manifest.js';
import {createRequestCellCallBridge} from '../../src/service/request-cell-call-bridge.js';
import {buildServiceComponent} from '../../src/service/service-component-build.js';
import {emitServiceEntry} from '../../src/service/service-entry-generator.js';
import {toCellBatch} from '../../src/runtime/call-cell-value-mapping.js';

const CANONICAL_WIT_DIR = new URL('../../wit', import.meta.url);
const DISABLED_ENGINE_FEATURES = ['random', 'stdio', 'clocks', 'http', 'fetch-event'];
const TENANT_ID = 'tenant-fused-worker';
const PRINCIPAL = 'principal-fused-worker';
const NODE_ID = 'worker-fused-node-1';
const BINDING_NAME = 'fused-svc--call--probe';
const PAGED_BINDING_NAME = 'fused-paged--call--rollup';
const HANDLER_ID = 'rollup';

const DEFAULT_BUDGETS = Object.freeze({
  context_bytes: 65536,
  cpu_time_ms: 15000,
  input_bytes: 262144,
  memory_bytes: 256 * 1024 * 1024,
  output_bytes: 262144,
  wall_time_ms: 30000,
});

const ROLLUP_STATE_SCHEMA = Object.freeze({
  fields: Object.freeze({
    count: Object.freeze({type: 'integer'}),
    sum: Object.freeze({type: 'number'}),
  }),
  type: 'record',
});

const CALL_CELL_PROBE_GUEST_SOURCE = `
import {emit, callBounded} from 'lagrange:cell/call-context';

function columnValue(row, name) {
  for (const column of row.columns) {
    if (column.name === name) return column.val;
  }
  return {tag: 'null-value'};
}

export function run(batch, argumentsJson) {
  const args = JSON.parse(argumentsJson);
  if (args.nestedTarget) {
    callBounded(args.nestedTarget, JSON.stringify({from: 'fused-run'}));
  }
  if (args.returnNonJsonInRun === true) {
    return '{broken-run-json';
  }
  if (args.emitRawInvalid === true) {
    emit('bad-key', '{not-json');
    return JSON.stringify({mode: 'invalid-partial'});
  }
  if (args.emitEmptyKey === true) {
    emit('', '1');
    return JSON.stringify({mode: 'empty-key'});
  }
  if (Number.isInteger(args.emitCount)) {
    for (let i = 0; i < args.emitCount; i += 1) {
      const val = args.largePayloadBytes ?
        JSON.stringify({i, pad: 'x'.repeat(args.largePayloadBytes)}) :
        JSON.stringify({i, score: i + 1});
      emit('k' + i, val);
    }
    return JSON.stringify({emitted: args.emitCount});
  }
  let count = 0;
  for (const row of batch) {
    const id = columnValue(row, 'id');
    const score = columnValue(row, 'score');
    if (id.tag === 'integer' && score.tag === 'real') {
      emit('row-' + String(id.val), JSON.stringify({id: String(id.val), score: score.val}));
      count += 1;
    }
  }
  return JSON.stringify({count, tag: args.tag ?? 'default'});
}

export function reduce(partials, argumentsJson) {
  const args = JSON.parse(argumentsJson);
  if (args.trapInReduce === true) {
    throw new Error('intentional-fused-reduce-trap');
  }
  if (args.spinCpuMs > 0) {
    let acc = 0;
    const iterations = args.spinCpuMs * 1500000;
    for (let i = 0; i < iterations; i += 1) {
      acc = (acc + i) % 997;
    }
    return JSON.stringify({acc});
  }
  if (args.largeReduceOutputBytes > 0) {
    return JSON.stringify({pad: 'y'.repeat(args.largeReduceOutputBytes)});
  }
  if (args.returnNonJsonInReduce === true) {
    return '{broken-json';
  }
  let callBoundedDenial = null;
  let emitDenial = null;
  if (args.probeRefusals === true) {
    try {
      callBounded('nested--call--forbidden', '{}');
    } catch (error) {
      callBoundedDenial = error.payload ?? String(error);
    }
    try {
      emit('illegal', '1');
    } catch (error) {
      emitDenial = error.payload ?? String(error);
    }
  }
  const decoded = partials.map(([key, val]) => ({key, value: JSON.parse(val)}));
  return JSON.stringify({
    callBoundedDenial,
    count: decoded.length,
    emitDenial,
    items: decoded,
    tag: args.tag ?? 'default',
  });
}
`;

let cachedArtifacts = null;

after(async () => {
  if (cachedArtifacts) {
    await cachedArtifacts.cleanup();
    cachedArtifacts = null;
  }
});

async function getCompiledArtifacts() {
  if (cachedArtifacts) return cachedArtifacts;
  const {component: probeComponent} = await componentize(CALL_CELL_PROBE_GUEST_SOURCE, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: CANONICAL_WIT_DIR.pathname,
    worldName: 'call-cell',
  });
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lagrange-w1-fused-'));
  const servicePath = path.join(workDir, 'paged-rollup.service.js');
  const entryPath = path.join(workDir, 'entry.js');
  const componentPath = path.join(workDir, 'paged-rollup.component.wasm');
  const authoringRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../../src/authoring',
  );
  const pagedServiceSource = `
import {defineService} from ${JSON.stringify(path.join(authoringRoot, 'define-service.js'))};
import {distributed} from ${JSON.stringify(path.join(authoringRoot, 'distributed-operation.js'))};
import {sql} from ${JSON.stringify(path.join(authoringRoot, 'sql-template.js'))};

const rollup = distributed({
  pageKey: ['id'],
  pageRowBound: 2,
  parameters: [],
  stateSchema: ${JSON.stringify(ROLLUP_STATE_SCHEMA)},
  statement: sql\`SELECT id, amount FROM ledger ORDER BY id ASC\`,
  init() {
    return {count: 0, sum: 0};
  },
  step(state, rows) {
    let count = state.count;
    let sum = state.sum;
    for (const row of rows) {
      count += 1;
      sum += Number(row.amount || 0);
    }
    return {count, sum};
  },
  finish(state, args, {emit}) {
    emit('rollup', {count: state.count, label: args.label ?? 'none', sum: state.sum});
    return {count: state.count, sum: state.sum};
  },
  reduce(partials, args) {
    let totalCount = 0;
    let totalSum = 0;
    for (const [, val] of partials) {
      totalCount += val.count;
      totalSum += val.sum;
    }
    return {
      hasPagedWrapper: Object.prototype.hasOwnProperty.call(args || {}, '__lagrangePagedStep'),
      label: args?.label ?? 'none',
      totalCount,
      totalSum,
    };
  },
});

export default defineService({
  mount: '/fused-paged',
  name: 'fused-paged',
  operations: {rollup},
  version: '1.0.0',
});
`;
  await fs.writeFile(servicePath, pagedServiceSource, 'utf8');
  await emitServiceEntry({
    moduleSpecifier: servicePath,
    outputPath: entryPath,
    world: 'service-cell-v2',
  });
  const built = await buildServiceComponent({
    entryPath,
    outputPath: componentPath,
    worldName: 'service-cell-v2',
  });
  cachedArtifacts = Object.freeze({
    cleanup: () => fs.rm(workDir, {force: true, recursive: true}),
    pagedBytes: new Uint8Array(built.component),
    probeBytes: new Uint8Array(probeComponent),
  });
  return cachedArtifacts;
}

function sha256Prefixed(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function buildPreparedCallArtifactAndDefinition({
  budgets,
  componentBytes,
  handlerId,
  serviceId,
}) {
  const bindingName = handlerId ? PAGED_BINDING_NAME : BINDING_NAME;
  const payloadDigest = sha256Prefixed(componentBytes);
  const artifactDigest = sha256Prefixed(`artifact:${serviceId}`);
  const packageId = `service-package-${createHash('sha256').update(serviceId).digest('hex')}`;
  const manifestResult = normalizeExternalServiceManifest({
    artifact: {
      digest: artifactDigest,
      media_type: 'application/wasm',
      ref: `registry.example.test/fused/${serviceId}:1.0.0`,
      type: 'oci',
    },
    capabilities: [],
    exports: handlerId ?
      [
        {interface: 'call_v2', name: 'run'},
        {interface: 'request_v2', name: 'handle-request'},
      ] :
      [{interface: 'call_v1', name: 'run'}],
    name: serviceId,
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  });
  assert.equal(manifestResult.status, 'accepted', `manifest accepted for ${serviceId}`);
  const manifest = manifestResult.manifest;
  const manifestDigest = sha256Prefixed(canonicalJson(manifest));
  const normalized = normalizeDeploymentBinding(handlerId ? {
    budgets,
    name: bindingName,
    schema_version: 3,
    source: {
      kind: 'call',
      name: bindingName,
      parameters: [],
      statement: 'SELECT id, amount FROM ledger ORDER BY id ASC',
    },
    target: {
      handler_id: handlerId,
      interface: 'call_v2',
      manifest_digest: manifestDigest,
      package_id: packageId,
    },
  } : {
    budgets,
    name: bindingName,
    schema_version: 2,
    source: {
      kind: 'call',
      name: bindingName,
    },
    target: {
      export_name: 'run',
      manifest_digest: manifestDigest,
      package_id: packageId,
    },
  });
  const bound = bindDeploymentArtifact(normalized, {manifest, manifestDigest, packageId});
  const row = buildBindingRow({
    createdAt: 1_700_000_000_000,
    declaration: bound,
    generation: 1,
    securityContext: {
      principal: PRINCIPAL,
      roles: ['application'],
      tenantId: TENANT_ID,
    },
  });
  const projected = projectBinding(row);
  const compiled = buildRequestBindingServiceDefinition(row, {
    artifactDigest,
    manifest,
    manifestDigest,
    packageId,
  });
  const activated = buildActivatedRequestBindingServiceDefinition(compiled, projected);
  const definition = Object.freeze({
    ...activated,
    serviceId,
    service_id: serviceId,
    tenantId: TENANT_ID,
  });
  const artifact = Object.freeze({
    artifactDigest,
    bytes: componentBytes,
    manifest,
    manifestDigest,
    packageId,
    payloadDigest,
  });
  return {artifact, definition};
}

function buildTestHandler({
  bridge,
  lifecycle,
  localPartitions,
  onTargetAssert,
  replicaHandle,
  replicaId,
  serviceId,
  telemetryStore,
}) {
  const sqlQueryEngine = {
    getTableInfo: (name) => ({active_partition_version: 1, table_name: name}),
    parse: (stmt) => new SQLParser(stmt).parse(),
    queryExecutor: {
      buildSelectSQL: () => 'SELECT id, amount FROM ledger ORDER BY id ASC',
      getCanonicalPartitionLeaderRoutingState: () => ({canonicalLeaderNodeId: NODE_ID}),
      getPartitionRecord: (key) => ({
        leader_node_id: NODE_ID,
        partition_id: key,
        partition_version: 1,
        state: 'NORMAL',
        table_name: 'ledger',
      }),
    },
    resolveActivePartitionVersion: (info) => info?.active_partition_version ?? null,
  };
  if (telemetryStore) sqlQueryEngine.callCellTelemetry = telemetryStore;
  const handler = {
    callBindingRouteResolver: {
      assertSelectedRoute: (_call, selected) => {
        onTargetAssert();
        return selected;
      },
    },
    cdcIntegrationService: {sqlQueryEngine},
    localReplicas: new Map([[replicaId, {
      entityId: serviceId,
      replicaHandle,
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: NODE_ID,
    partitionServicesProvider: () => localPartitions,
    serviceRuntimeLifecycle: lifecycle,
    systemTableCache: {
      get: (table, key) => {
        if (table === 'partitions') {
          return {
            leader_node_id: NODE_ID,
            partition_id: key,
            partition_version: 1,
            state: 'NORMAL',
            table_name: 'ledger',
          };
        }
        return table === 'tables' ? {active_partition_version: 1, table_name: key} : null;
      },
    },
  };
  if (bridge) handler.requestCallBridge = bridge;
  return handler;
}

function buildTestEnvelopeRoute({handlerId, name, replicaId, serviceId, stateSchema}) {
  const route = {
    bindingVersionId: 'bv-fused-1',
    name,
    nodeId: NODE_ID,
    replicaId,
    serviceId,
    statement: 'SELECT id, amount FROM ledger ORDER BY id ASC',
    tenantId: TENANT_ID,
  };
  if (handlerId) {
    route.handlerId = handlerId;
    route.pageKey = ['id'];
    route.pageRowBound = 2;
  }
  if (stateSchema) route.stateSchema = stateSchema;
  return route;
}

function attachEnvelopeOptionalFields(payload, opts, defaultPartitionId) {
  if (opts.batch !== undefined) payload.batch = opts.batch;
  if (opts.fusedReduce !== undefined) payload.fusedReduce = opts.fusedReduce;
  if (opts.pageRequest !== undefined) payload.pageRequest = opts.pageRequest;
  if (opts.partials !== undefined) payload.partials = opts.partials;
  if (opts.batch === undefined && opts.exportName === 'run') {
    const effectivePartitionId = opts.partitionIdOverride ?? defaultPartitionId;
    payload.partitionId = effectivePartitionId;
    payload.partitionFence = {
      activePartitionVersion: 1,
      hostNodeId: NODE_ID,
      partitionId: effectivePartitionId,
      partitionState: 'NORMAL',
      partitionVersion: 1,
    };
  }
}

async function createReceiverHarness(rawOptions) {
  const options = {
    budgets: DEFAULT_BUDGETS,
    maxQueueDepth: 0,
    maxSlotsPerService: 1,
    nestedInvoker: null,
    pagedRows: null,
    serviceId: 'fused-worker-svc-1',
    telemetryStore: null,
    ...rawOptions,
  };
  const runtimeConfig = {
    maxQueueDepth: options.maxQueueDepth,
    maxSlotsPerService: options.maxSlotsPerService,
    minWarmSlots: 1,
  };
  if (options.maxAggregateEmitBufferBytes !== undefined) {
    runtimeConfig.maxAggregateEmitBufferBytes = options.maxAggregateEmitBufferBytes;
  }
  const cellRuntime = new WasiComponentCellRuntime(runtimeConfig);
  const {artifact, definition} = buildPreparedCallArtifactAndDefinition({
    budgets: options.budgets,
    componentBytes: options.componentBytes,
    handlerId: options.handlerId,
    serviceId: options.serviceId,
  });
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  let bridge = null;
  if (options.nestedInvoker) {
    bridge = createRequestCellCallBridge({
      callCellInvoker: options.nestedInvoker,
      maxConcurrentCalls: 4,
      maxFanOutConcurrency: 4,
      maxNestedCalls: 8,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: {
        getOutboundCallPolicy: async () => Object.freeze({
          calls: Object.freeze(['nested--call--leaf']),
          status: 'resolved',
        }),
      },
    });
    driver.setRequestCallBridge((req) => bridge.invoke(req), bridge);
  }
  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  registry.freeze();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  const replicaId = `${options.serviceId}-r1`;
  const replicaHandle = {definition, runtimeKind: 'wasm_component', serviceId: options.serviceId};
  await lifecycle.prepare(definition, {});
  await lifecycle.start(replicaHandle);

  const partitionId = 'ledger-p1';
  const partitionRows = Array.isArray(options.pagedRows) ? options.pagedRows : [];
  const localPartitions = new Map([[partitionId, {
    executeQuery: async () => ({rows: partitionRows, success: true}),
    initialized: true,
  }]]);

  let targetAssertCalls = 0;
  const handler = buildTestHandler({
    bridge,
    lifecycle,
    localPartitions,
    onTargetAssert: () => {
      targetAssertCalls += 1;
    },
    replicaHandle,
    replicaId,
    serviceId: options.serviceId,
    telemetryStore: options.telemetryStore,
  });

  function buildEnvelope(rawEnvelopeOptions) {
    const opts = {
      argumentsJson: '{}',
      callCell: {batchRowBound: 64, emitBudget: 16, nestedCallBudget: 4},
      deadlineMs: Date.now() + 20_000,
      exportName: 'run',
      invocationId: 'req-1#call-1#slot-1',
      name: options.handlerId ? PAGED_BINDING_NAME : BINDING_NAME,
      stateSchemaOverride: options.stateSchema,
      ...rawEnvelopeOptions,
    };
    const logicalId = opts.invocationId.replace(/#(slot-\d+|reduce)$/u, '');
    const payload = {
      call: {arguments: opts.argumentsJson, name: opts.name},
      invocation: {
        callCell: opts.callCell,
        deadlineMs: opts.deadlineMs,
        exportName: opts.exportName,
        id: opts.invocationId,
        intentDigest: `digest-${logicalId}`,
      },
      route: buildTestEnvelopeRoute({
        handlerId: options.handlerId,
        name: opts.name,
        replicaId,
        serviceId: options.serviceId,
        stateSchema: opts.stateSchemaOverride,
      }),
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    };
    attachEnvelopeOptionalFields(payload, opts, partitionId);
    return {
      metadata: {roles: ['service-caller']},
      operation: CALL_CELL_ROUTE_OPERATION,
      payload,
      principal: PRINCIPAL,
      tenantId: TENANT_ID,
    };
  }

  return {
    bridge,
    buildEnvelope,
    cellRuntime,
    driver,
    getTargetAssertCalls: () => targetAssertCalls,
    handler,
    lifecycle,
    replicaId,
    resetTargetAssertCalls: () => {
      targetAssertCalls = 0;
    },
    serviceId: options.serviceId,
    shutdown: () => cellRuntime.shutdown(),
  };
}

test('W1-worker: real WASM fused reduce matches separate run+reduce bit-for-bit for 0, 1, and N ' +
  'partials with 1 slot acquire and 1 heldEmitBuffer reservation', async () => {
  const {probeBytes} = await getCompiledArtifacts();
  // Cap aggregate emit buffer to exactly 1 buffer so any second pressure acquire
  // during Turn 2 would throw RUNTIME_MEMORY_PRESSURE_EXCEEDED.
  const harness = await createReceiverHarness({
    componentBytes: probeBytes,
    maxAggregateEmitBufferBytes: 65536,
    maxQueueDepth: 0,
    maxSlotsPerService: 1,
    serviceId: 'fused-parity-svc',
  });
  try {
    const cases = [
      {label: '0 partials', rows: []},
      {label: '1 partial', rows: [{id: 1, score: 4.5}]},
      {
        label: 'N partials',
        rows: [
          {id: 1, score: 1.5},
          {id: 2, score: 2.5},
          {id: 3, score: 3.5},
          {id: 4, score: 4.5},
          {id: 5, score: 5.5},
        ],
      },
    ];
    for (let idx = 0; idx < cases.length; idx += 1) {
      const {label, rows} = cases[idx];
      const batch = toCellBatch(rows, Math.max(rows.length, 1));
      const argsJson = JSON.stringify({tag: `case-${idx}`});
      const pressureBefore = harness.cellRuntime.getRuntimePressureTelemetry();
      const witnessBefore = harness.cellRuntime.witness(harness.serviceId);

      // Fused execution (1 handler call, 1 slot acquire, 1 emit buffer acquire)
      const fusedRes = await handleCallCellInvocation(
        harness.handler,
        harness.buildEnvelope({
          argumentsJson: argsJson,
          batch,
          fusedReduce: buildFusedReduceWireSpec({partialByteLimit: 65536, partialLimit: 16}),
          invocationId: `parity-fused-${idx}#call-1#slot-1`,
        }),
      );
      assert.equal(fusedRes.processed, true, `${label}: fused processed`);
      assert.equal(fusedRes.fusedReduce.status, CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED);
      assert.equal(fusedRes.fusedReduce.replicaId, harness.replicaId);

      const pressureAfter = harness.cellRuntime.getRuntimePressureTelemetry();
      assert.equal(
        pressureAfter.totalAcquiredCount - pressureBefore.totalAcquiredCount,
        1,
        `${label}: heldEmitBuffer reused across Turn 1 and Turn 2 (exactly 1 acquire)`,
      );
      assert.equal(
        pressureAfter.totalReleasedCount - pressureBefore.totalReleasedCount,
        1,
        `${label}: heldEmitBuffer released exactly once`,
      );
      assert.equal(pressureAfter.activeEmitBufferCount, 0);
      assert.equal(pressureAfter.rejectedPressureCount, 0);

      const witnessAfter = harness.cellRuntime.witness(harness.serviceId);
      assert.equal(
        witnessAfter.componentInvocationCount - witnessBefore.componentInvocationCount,
        2,
        `${label}: both run and reduce ran on the same worker slot`,
      );

      // Separate run + reduce baseline
      const sepRun = await handleCallCellInvocation(
        harness.handler,
        harness.buildEnvelope({
          argumentsJson: argsJson,
          batch,
          invocationId: `parity-sep-${idx}#call-1#slot-1`,
        }),
      );
      assert.equal(sepRun.processed, true);
      const reduceInput = sepRun.partials.map(({key, partial}) => [
        key.slice('partial:'.length),
        partial,
      ]);
      const sepReduce = await handleCallCellInvocation(
        harness.handler,
        harness.buildEnvelope({
          argumentsJson: argsJson,
          exportName: 'reduce',
          invocationId: `parity-sep-${idx}#call-1#reduce`,
          partials: reduceInput,
        }),
      );
      assert.equal(
        sepReduce.processed,
        true,
        `sepReduce failed (${label}): ${JSON.stringify(sepReduce.invocationOutcome)}`,
      );
      assert.equal(
        fusedRes.fusedReduce.componentResult,
        sepReduce.componentResult,
        `${label}: fused reduce output matches separate run+reduce bit-for-bit`,
      );
      const expectedPartials = reduceInput.map(([k, v]) => [k, JSON.parse(v)]);
      assert.equal(
        fusedRes.fusedReduce.inputPartialsDigest,
        computeResolvedPartialsDigest(expectedPartials),
        `${label}: inputPartialsDigest matches canonical partials digest`,
      );
    }
  } finally {
    await harness.shutdown();
  }
});

test('W1-worker: real WASM 1-page and 2-page paged ops defer on hasMore=true and fuse on final ' +
  'page with unwrapped userArgumentsJson', async () => {
  const {pagedBytes} = await getCompiledArtifacts();
  // 1-page op (2 rows <= pageRowBound 2)
  const onePageHarness = await createReceiverHarness({
    componentBytes: pagedBytes,
    handlerId: HANDLER_ID,
    pagedRows: [{amount: 10, id: 1}, {amount: 25, id: 2}],
    serviceId: 'fused-paged-1p',
    stateSchema: ROLLUP_STATE_SCHEMA,
  });
  // 2-page op (3 rows > pageRowBound 2 -> page 0 hasMore=true, page 1 hasMore=false)
  const twoPageHarness = await createReceiverHarness({
    componentBytes: pagedBytes,
    handlerId: HANDLER_ID,
    pagedRows: [{amount: 10, id: 1}, {amount: 25, id: 2}, {amount: 40, id: 3}],
    serviceId: 'fused-paged-2p',
    stateSchema: ROLLUP_STATE_SCHEMA,
  });
  try {
    const fusedSpec = buildFusedReduceWireSpec({
      pagedLimits: {maxStateBytes: 65536},
      partialByteLimit: 65536,
      partialLimit: 16,
    });
    const onePageArgs = JSON.stringify({
      __lagrangePagedStep: {
        isFinalPage: false,
        pageIndex: 0,
        requireAccumulator: true,
        stateJson: null,
      },
      arguments: {label: 'single-page'},
    });
    const onePageRes = await handleCallCellInvocation(
      onePageHarness.handler,
      onePageHarness.buildEnvelope({
        argumentsJson: onePageArgs,
        fusedReduce: fusedSpec,
        invocationId: 'paged-1p#call-1#slot-1',
        pageRequest: {
          attemptId: 'attempt-1',
          pageByteBound: 65536,
          pageCursor: null,
          pageIndex: 0,
          pageKey: ['id'],
          pageRowBound: 2,
          readViewId: null,
        },
      }),
    );
    assert.equal(onePageRes.processed, true);
    assert.equal(onePageRes.pageMeta.hasMore, false);
    assert.equal(JSON.parse(onePageRes.componentResult).__lagrangePagedOutcome, 'finished');
    assert.equal(onePageRes.fusedReduce.status, CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED);
    assert.deepEqual(JSON.parse(onePageRes.fusedReduce.componentResult), {
      hasPagedWrapper: false,
      label: 'single-page',
      totalCount: 2,
      totalSum: 35,
    });

    // 2-page op: Page 0 defers fused reduce; Page 1 executes fused reduce.
    // executeLocalShardPageRead snapshots all 3 rows and slices by pageRowBound=2.
    const witnessBeforeP0 = twoPageHarness.cellRuntime.witness(twoPageHarness.serviceId);
    const page0Res = await handleCallCellInvocation(
      twoPageHarness.handler,
      twoPageHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          __lagrangePagedStep: {
            isFinalPage: false, pageIndex: 0, requireAccumulator: true, stateJson: null,
          },
          arguments: {label: 'two-page'},
        }),
        fusedReduce: fusedSpec,
        invocationId: 'paged-2p#call-1#slot-1',
        pageRequest: {
          attemptId: 'attempt-1',
          pageByteBound: 65536,
          pageCursor: null,
          pageIndex: 0,
          pageKey: ['id'],
          pageRowBound: 2,
          readViewId: null,
        },
      }),
    );
    assert.equal(page0Res.processed, true);
    assert.equal(page0Res.pageMeta.hasMore, true);
    assert.deepEqual(page0Res.fusedReduce, {
      status: CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE,
    });
    const witnessAfterP0 = twoPageHarness.cellRuntime.witness(twoPageHarness.serviceId);
    assert.equal(
      witnessAfterP0.componentInvocationCount - witnessBeforeP0.componentInvocationCount,
      1,
      'non-final page runs only the run export, never reduce',
    );
    const page0StateJson = JSON.parse(page0Res.componentResult).stateJson;

    const page1Res = await handleCallCellInvocation(
      twoPageHarness.handler,
      twoPageHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          __lagrangePagedStep: {
            isFinalPage: false,
            pageIndex: 1,
            requireAccumulator: true,
            stateJson: page0StateJson,
          },
          arguments: {label: 'two-page'},
        }),
        fusedReduce: fusedSpec,
        invocationId: 'paged-2p#call-1#slot-1',
        pageRequest: {
          attemptId: 'attempt-1',
          pageByteBound: 65536,
          pageCursor: page0Res.pageMeta.nextCursor,
          pageIndex: 1,
          pageKey: ['id'],
          pageRowBound: 2,
          readViewId: page0Res.pageMeta.readViewId,
        },
      }),
    );
    assert.equal(page1Res.processed, true);
    assert.equal(page1Res.pageMeta.hasMore, false);
    assert.equal(JSON.parse(page1Res.componentResult).__lagrangePagedOutcome, 'finished');
    assert.equal(page1Res.fusedReduce.status, CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED);
    assert.deepEqual(JSON.parse(page1Res.fusedReduce.componentResult), {
      hasPagedWrapper: false,
      label: 'two-page',
      totalCount: 3,
      totalSum: 75,
    });
    const witnessAfterP1 = twoPageHarness.cellRuntime.witness(twoPageHarness.serviceId);
    assert.equal(
      witnessAfterP1.componentInvocationCount - witnessAfterP0.componentInvocationCount,
      2,
      'final page executes both run and fused reduce on the held slot',
    );
  } finally {
    await onePageHarness.shutdown();
    await twoPageHarness.shutdown();
  }
});

test('W1-worker: fused reduce enforces reduceModeRefusal (callBounded & emit denied), ' +
  'never re-runs beforeComponentInvoke, and enforces independent budgets', async () => {
  const {probeBytes} = await getCompiledArtifacts();
  // 1. reduceModeRefusal + emit refusal + single beforeComponentInvoke check
  const refusalHarness = await createReceiverHarness({
    componentBytes: probeBytes,
    nestedInvoker: {invoke: async () => '{"ok":true}'},
    serviceId: 'fused-refusal-svc',
  });
  // 2. Tight input_bytes / output_bytes budget harness
  const tightByteHarness = await createReceiverHarness({
    budgets: {...DEFAULT_BUDGETS, input_bytes: 512, output_bytes: 256},
    componentBytes: probeBytes,
    serviceId: 'fused-bytes-svc',
  });
  // 3. Tight cpu_time_ms budget harness
  const tightCpuHarness = await createReceiverHarness({
    budgets: {...DEFAULT_BUDGETS, cpu_time_ms: 5},
    componentBytes: probeBytes,
    serviceId: 'fused-cpu-svc',
  });
  try {
    refusalHarness.resetTargetAssertCalls();
    const res = await handleCallCellInvocation(
      refusalHarness.handler,
      refusalHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          emitCount: 1,
          nestedTarget: 'nested--call--leaf',
          probeRefusals: true,
        }),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'refusal-check#call-1#slot-1',
      }),
    );
    assert.equal(res.processed, true);
    const reduced = JSON.parse(res.fusedReduce.componentResult);
    assert.equal(reduced.callBoundedDenial, 'undeclared-capability',
      'callBounded inside fused reduce fails closed with undeclared-capability');
    assert.equal(reduced.emitDenial, 'budget-exhausted',
      'emit inside fused reduce fails closed with budget-exhausted');
    // Handler asserts target 3 times: admit(pre-health), admit(post-health), and
    // once in beforeComponentInvoke for Turn 1 — NEVER a 4th time for Turn 2.
    assert.equal(refusalHarness.getTargetAssertCalls(), 3);

    // Independent input_bytes budget on fused reduce (run input < 512, reduce partials > 512)
    const inputOverRes = await handleCallCellInvocation(
      tightByteHarness.handler,
      tightByteHarness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 1, largePayloadBytes: 600}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'input-budget#call-1#slot-1',
      }),
    );
    assert.equal(inputOverRes.processed, false);
    assert.equal(inputOverRes.invocationOutcome.invoked, true);
    assert.match(inputOverRes.invocationOutcome.message, /input_bytes/u);

    // Restart tightByteHarness replica after slot fault for output_bytes test
    const tightOutHarness = await createReceiverHarness({
      budgets: {...DEFAULT_BUDGETS, input_bytes: 2048, output_bytes: 200},
      componentBytes: probeBytes,
      serviceId: 'fused-out-svc',
    });
    try {
      const outOverRes = await handleCallCellInvocation(
        tightOutHarness.handler,
        tightOutHarness.buildEnvelope({
          argumentsJson: JSON.stringify({emitCount: 1, largeReduceOutputBytes: 400}),
          batch: [],
          fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
          invocationId: 'output-budget#call-1#slot-1',
        }),
      );
      assert.equal(outOverRes.processed, false);
      assert.equal(outOverRes.invocationOutcome.invoked, true);
      assert.match(outOverRes.invocationOutcome.message, /output_bytes/u);
    } finally {
      await tightOutHarness.shutdown();
    }

    // Independent cpu_time_ms budget on fused reduce (run is fast, reduce spins CPU)
    const cpuOverRes = await handleCallCellInvocation(
      tightCpuHarness.handler,
      tightCpuHarness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 1, spinCpuMs: 25}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'cpu-budget#call-1#slot-1',
      }),
    );
    assert.equal(cpuOverRes.processed, false);
    assert.equal(cpuOverRes.invocationOutcome.invoked, true);
    assert.match(cpuOverRes.invocationOutcome.message, /cpu_time_ms/u);

    // Clamped wall_time_ms / absolute options.deadlineMs enforcement on Turn 2:
    // (a) deadline expires between Turn 1 and Turn 2 -> remainingWallBudgetMs fails
    //     closed before guest reduce enters, with invoked=true and DEADLINE_EXHAUSTED.
    const betweenTurnHarness = await createReceiverHarness({
      componentBytes: probeBytes,
      serviceId: 'fused-deadline-between-svc',
    });
    try {
      betweenTurnHarness.driver.setRequestCallBridge(
        async () => '{"ok":true}',
        {
          completeInvocation: () => {
            const until = Date.now() + 70;
            while (Date.now() < until) {
              // Deterministic synchronous pause between Turn 1 and Turn 2
            }
            return null;
          },
        },
      );
      const wBeforeBetween = betweenTurnHarness.cellRuntime.witness(betweenTurnHarness.serviceId);
      const betweenRes = await handleCallCellInvocation(
        betweenTurnHarness.handler,
        betweenTurnHarness.buildEnvelope({
          argumentsJson: JSON.stringify({emitCount: 1}),
          batch: [],
          deadlineMs: Date.now() + 45,
          fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
          invocationId: 'deadline-between#call-1#slot-1',
        }),
      );
      assert.equal(betweenRes.processed, false);
      assert.equal(betweenRes.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(betweenRes.invocationOutcome.invoked, true,
        'deadline expiry after Turn 1 MUST report invoked=true (never preInvokeState.refused)');
      const wAfterBetween = betweenTurnHarness.cellRuntime.witness(betweenTurnHarness.serviceId);
      if (wAfterBetween) {
        assert.equal(
          wAfterBetween.componentInvocationCount - wBeforeBetween.componentInvocationCount,
          1,
          'expired deadline before Turn 2 must prevent guest reduce from running',
        );
      }
    } finally {
      await betweenTurnHarness.shutdown();
    }

    // (b) Turn 2 wall_time_ms is clamped to options.deadlineMs (updating state.activeDeadlineMs)
    const clampTurnHarness = await createReceiverHarness({
      componentBytes: probeBytes,
      serviceId: 'fused-deadline-clamp-svc',
    });
    try {
      const clampedDeadlineMs = Date.now() + 250;
      let observedTurn2ActiveDeadlineMs = null;
      const origInvokeComponent = clampTurnHarness.cellRuntime.invokeComponent.bind(
        clampTurnHarness.cellRuntime,
      );
      clampTurnHarness.cellRuntime.invokeComponent = (
        slotState, invokeArgs, tableReads, wallBudget, invokeOpts,
      ) => {
        if (invokeOpts?.exportName === 'reduce') {
          observedTurn2ActiveDeadlineMs = slotState.activeDeadlineMs;
        }
        return origInvokeComponent(slotState, invokeArgs, tableReads, wallBudget, invokeOpts);
      };
      const startedAt = Date.now();
      const clampRes = await handleCallCellInvocation(
        clampTurnHarness.handler,
        clampTurnHarness.buildEnvelope({
          argumentsJson: JSON.stringify({emitCount: 1, spinCpuMs: 2500}),
          batch: [],
          deadlineMs: clampedDeadlineMs,
          fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
          invocationId: 'deadline-clamp-turn2#call-1#slot-1',
        }),
      );
      const elapsedMs = Date.now() - startedAt;
      assert.equal(clampRes.processed, false);
      assert.equal(clampRes.invocationOutcome.code,
        CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED);
      assert.equal(clampRes.invocationOutcome.invoked, true);
      assert.ok(
        Number.isFinite(observedTurn2ActiveDeadlineMs) &&
        observedTurn2ActiveDeadlineMs <= clampedDeadlineMs,
        `Turn 2 state.activeDeadlineMs (${observedTurn2ActiveDeadlineMs}) must be clamped to ` +
        `options.deadlineMs (${clampedDeadlineMs})`,
      );
      assert.ok(elapsedMs < 5000,
        `clamped Turn 2 timed out near options.deadlineMs (${elapsedMs}ms), not 30s wall_time_ms`);
    } finally {
      await clampTurnHarness.shutdown();
    }
  } finally {
    await refusalHarness.shutdown();
    await tightByteHarness.shutdown();
    await tightCpuHarness.shutdown();
  }
});

test('W1-worker: receiverPhases records both run (stopping at run completion) and reduce ' +
  '(admissionMs=0, healthMs=0, inputReadMs=0) with schemaVersion 1 intact', async () => {
  const {probeBytes} = await getCompiledArtifacts();
  const store = createCallCellTelemetryStore();
  const harness = await createReceiverHarness({
    componentBytes: probeBytes,
    serviceId: 'fused-telemetry-svc',
    telemetryStore: store,
  });
  let clockMs = 1000;
  configureSharedSyncSectionClock(() => {
    clockMs += 2;
    return clockMs;
  });
  try {
    const okRes = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 2}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'telemetry-ok#call-1#slot-1',
      }),
    );
    assert.equal(okRes.processed, true);

    const trapRes = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 1, trapInReduce: true}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'telemetry-trap#call-1#slot-1',
      }),
    );
    assert.equal(trapRes.processed, false);
    assert.equal(trapRes.invocationOutcome.invoked, true);

    const snap = store.snapshot({includeRaftDurability: false});
    assert.equal(snap.schemaVersion, 1);
    const {reduce, run} = snap.receiverPhases;
    assert.equal(run.total, 2);
    assert.equal(run.succeeded, 2, 'run succeeded even when Turn 2 trapped');
    assert.equal(run.failed, 0);
    assert.equal(run.histograms.workerCpuMs.count, 2);
    assert.equal(run.histograms.invokeMs.count, 2);
    assert.equal(run.histograms.totalMs.count, 2);

    assert.equal(reduce.total, 2);
    assert.equal(reduce.succeeded, 1);
    assert.equal(reduce.failed, 1);
    assert.equal(reduce.histograms.admissionMs.count, 2);
    assert.equal(reduce.histograms.admissionMs.sumMs, 0);
    assert.equal(reduce.histograms.healthMs.count, 2);
    assert.equal(reduce.histograms.healthMs.sumMs, 0);
    assert.equal(reduce.histograms.inputReadMs.count, 2);
    assert.equal(reduce.histograms.inputReadMs.sumMs, 0);
    assert.equal(reduce.histograms.invokeMs.count, 2);
    assert.equal(reduce.histograms.totalMs.count, 2);
    assert.equal(reduce.histograms.workerCpuMs.count, 1,
      'successful reduce reports CPU delta; trapped reduce has no CPU sample');
  } finally {
    configureSharedSyncSectionClock(null);
    await harness.shutdown();
  }
});

test('W1-worker: nested delegationUsage and executionTrace are conserved when prepareFusedReduce ' +
  'or fused reduce throws after run ran nested calls', async () => {
  const {probeBytes} = await getCompiledArtifacts();
  // Case A: prepareFusedReduce throws PARTIAL_UNBOUNDED after nested call ran
  const prepFailHarness = await createReceiverHarness({
    componentBytes: probeBytes,
    nestedInvoker: {invoke: async () => '{"child":1}'},
    serviceId: 'fused-conserve-prep',
  });
  // Case B: fused reduce traps after nested call ran
  const trapHarness = await createReceiverHarness({
    componentBytes: probeBytes,
    nestedInvoker: {invoke: async () => '{"child":2}'},
    serviceId: 'fused-conserve-trap',
  });
  try {
    const prepFailRes = await handleCallCellInvocation(
      prepFailHarness.handler,
      prepFailHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          emitCount: 3,
          nestedTarget: 'nested--call--leaf',
        }),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 1}),
        invocationId: 'conserve-prep#call-1#slot-1',
      }),
    );
    assert.equal(prepFailRes.processed, false);
    assert.equal(prepFailRes.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE);
    assert.equal(prepFailRes.invocationOutcome.reason,
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
    assert.equal(prepFailRes.invocationOutcome.invoked, true);
    assert.equal(prepFailRes.delegationUsage?.consumedCalls, 1,
      'nested call usage conserved when prepareFusedReduce fails');
    assert.equal(prepFailRes.executionTrace?.branchTraces?.length, 1,
      'nested branch trace conserved when prepareFusedReduce fails');

    const trapRes = await handleCallCellInvocation(
      trapHarness.handler,
      trapHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          emitCount: 1,
          nestedTarget: 'nested--call--leaf',
          trapInReduce: true,
        }),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 4}),
        invocationId: 'conserve-trap#call-1#slot-1',
      }),
    );
    assert.equal(trapRes.processed, false);
    assert.equal(trapRes.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED);
    assert.equal(trapRes.invocationOutcome.invoked, true);
    assert.equal(trapRes.delegationUsage?.consumedCalls, 1,
      'nested call usage conserved when fused reduce traps');
    assert.equal(trapRes.executionTrace?.branchTraces?.length, 1,
      'nested branch trace conserved when fused reduce traps');
  } finally {
    await prepFailHarness.shutdown();
    await trapHarness.shutdown();
  }
});

test('W1-worker: pre-reduce fail-closed on unfinished child, invalid partial, PARTIAL_UNBOUNDED, ' +
  'bad stateSchema, and invalid wire spec without executing guest reduce', async () => {
  const {pagedBytes, probeBytes} = await getCompiledArtifacts();
  const store = createCallCellTelemetryStore();
  const harness = await createReceiverHarness({
    componentBytes: probeBytes,
    serviceId: 'fused-prereduce-controls',
    telemetryStore: store,
  });
  const pagedHarness = await createReceiverHarness({
    componentBytes: pagedBytes,
    handlerId: HANDLER_ID,
    pagedRows: [{amount: 10, id: 1}],
    serviceId: 'fused-bad-schema',
    stateSchema: Object.freeze({
      fields: Object.freeze({
        count: Object.freeze({type: 'string'}),
        sum: Object.freeze({type: 'number'}),
      }),
      type: 'record',
    }),
  });
  try {
    // 1. Malformed fusedReduce wire spec and fusedReduce on reduce -> INVALID_ARGUMENTS
    const badMode = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        batch: [],
        fusedReduce: {mode: 'unknown_mode'},
        invocationId: 'bad-spec-mode#call-1#slot-1',
      }),
    );
    assert.equal(badMode.processed, false);
    assert.equal(badMode.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS);
    assert.equal(badMode.invocationOutcome.invoked, false);

    const fusedOnReduce = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        exportName: 'reduce',
        fusedReduce: {mode: CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD},
        invocationId: 'bad-spec-reduce#call-1#reduce',
        partials: [],
      }),
    );
    assert.equal(fusedOnReduce.processed, false);
    assert.equal(fusedOnReduce.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS);
    assert.equal(fusedOnReduce.invocationOutcome.invoked, false);
    // Standalone exportName='reduce' admission failure records 1 failed standalone
    // reduce sample; snapshot the baseline before the fused pre-reduce refusals below.
    const reduceTotalAfterStandaloneReject =
      store.snapshot({includeRaftDurability: false}).receiverPhases.reduce.total;
    assert.equal(reduceTotalAfterStandaloneReject, 1);

    // 2. Invalid partial JSON -> INVALID_COMPONENT_RESULT, reduce skipped, slot preserved
    const wBeforeInv = harness.cellRuntime.witness(harness.serviceId);
    const invalidPartial = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({emitRawInvalid: true}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
        invocationId: 'invalid-partial#call-1#slot-1',
      }),
    );
    assert.equal(invalidPartial.processed, false);
    assert.equal(invalidPartial.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT);
    assert.equal(invalidPartial.invocationOutcome.invoked, true);
    const wAfterInv = harness.cellRuntime.witness(harness.serviceId);
    assert.equal(wAfterInv.generation, wBeforeInv.generation, 'healthy worker preserved');
    assert.equal(wAfterInv.componentInvocationCount - wBeforeInv.componentInvocationCount, 1,
      'guest reduce never ran on invalid partial');

    // 3. PARTIAL_UNBOUNDED by count & byte limit -> REDUCE_INCOMPLETE + reason, reduce skipped
    const countUnbounded = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 3}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 2}),
        invocationId: 'unbounded-count#call-1#slot-1',
      }),
    );
    assert.equal(countUnbounded.processed, false);
    assert.equal(countUnbounded.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE);
    assert.equal(countUnbounded.invocationOutcome.reason,
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
    assert.equal(countUnbounded.invocationOutcome.invoked, true);

    const byteUnbounded = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({emitCount: 2}),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialByteLimit: 20, partialLimit: 8}),
        invocationId: 'unbounded-bytes#call-1#slot-1',
      }),
    );
    assert.equal(byteUnbounded.processed, false);
    assert.equal(byteUnbounded.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE);
    assert.equal(byteUnbounded.invocationOutcome.reason,
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED);
    assert.equal(byteUnbounded.invocationOutcome.invoked, true);
    const wAfterUnbounded = harness.cellRuntime.witness(harness.serviceId);
    assert.equal(wAfterUnbounded.componentInvocationCount - wAfterInv.componentInvocationCount, 2,
      'guest reduce never ran on either PARTIAL_UNBOUNDED refusal');

    // 4. Bad stateSchema on paged final page -> fails closed before guest reduce
    const wPagedBefore = pagedHarness.cellRuntime.witness(pagedHarness.serviceId);
    const badSchemaRes = await handleCallCellInvocation(
      pagedHarness.handler,
      pagedHarness.buildEnvelope({
        argumentsJson: JSON.stringify({
          __lagrangePagedStep: {
            isFinalPage: false, pageIndex: 0, requireAccumulator: true, stateJson: null,
          },
          arguments: {label: 'bad-schema'},
        }),
        fusedReduce: buildFusedReduceWireSpec({
          pagedLimits: {maxStateBytes: 65536},
          partialLimit: 8,
        }),
        invocationId: 'bad-schema#call-1#slot-1',
        pageRequest: {
          attemptId: 'attempt-1',
          pageByteBound: 65536,
          pageCursor: null,
          pageIndex: 0,
          pageKey: ['id'],
          pageRowBound: 2,
          readViewId: null,
        },
      }),
    );
    assert.equal(badSchemaRes.processed, false);
    assert.equal(badSchemaRes.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.BATCH_BOUND_EXCEEDED);
    assert.equal(badSchemaRes.invocationOutcome.pagedCode,
      PAGED_EXECUTION_ERROR_CODE.STATE_BUDGET_EXCEEDED);
    assert.equal(badSchemaRes.invocationOutcome.invoked, true);
    const wPagedAfter = pagedHarness.cellRuntime.witness(pagedHarness.serviceId);
    assert.equal(wPagedAfter.componentInvocationCount - wPagedBefore.componentInvocationCount, 1,
      'guest reduce never ran when stateSchema validation failed');

    // 5. Unfinished child work -> completeInvocation throws before guest reduce
    const unfinishedHarness = await createReceiverHarness({
      componentBytes: probeBytes,
      serviceId: 'fused-unfinished-child',
    });
    try {
      unfinishedHarness.driver.setRequestCallBridge(
        async () => '{"ok":true}',
        {
          completeInvocation: (_id, opts) => {
            if (opts?.throwOnUnfinished !== false) {
              const err = new Error('unfinished child');
              err.code = 'unfinished_child_work';
              throw err;
            }
            return null;
          },
        },
      );
      const wUnfBefore = unfinishedHarness.cellRuntime.witness(unfinishedHarness.serviceId);
      const unfRes = await handleCallCellInvocation(
        unfinishedHarness.handler,
        unfinishedHarness.buildEnvelope({
          argumentsJson: JSON.stringify({emitCount: 1}),
          batch: [],
          fusedReduce: buildFusedReduceWireSpec({partialLimit: 8}),
          invocationId: 'unfinished-child#call-1#slot-1',
        }),
      );
      assert.equal(unfRes.processed, false);
      assert.equal(unfRes.invocationOutcome.invoked, true);
      assert.match(unfRes.invocationOutcome.message, /unfinished/u);
      const wUnfAfter = unfinishedHarness.cellRuntime.witness(unfinishedHarness.serviceId);
      if (wUnfAfter) {
        assert.equal(wUnfAfter.componentInvocationCount - wUnfBefore.componentInvocationCount, 1,
          'guest reduce never ran when unfinished child work was detected');
      }
    } finally {
      await unfinishedHarness.shutdown();
    }

    // Zero additional reduce phase telemetry records emitted across all fused pre-reduce refusals
    const snap = store.snapshot({includeRaftDurability: false});
    assert.equal(snap.receiverPhases.reduce.total, reduceTotalAfterStandaloneReject,
      'fused pre-reduce refusals must never record a receiverPhases.reduce sample');
  } finally {
    await harness.shutdown();
    await pagedHarness.shutdown();
  }
});

test('W1-worker: malformed JSON from fused reduce or non-fused run conserves nested usage, ' +
  'trace, healthy worker slot, and failed reduce telemetry', async () => {
  const {probeBytes} = await getCompiledArtifacts();
  const store = createCallCellTelemetryStore();
  const harness = await createReceiverHarness({
    componentBytes: probeBytes,
    nestedInvoker: {invoke: async () => '{"child":3}'},
    serviceId: 'fused-conserve-malformed',
    telemetryStore: store,
  });
  try {
    const witnessBefore = harness.cellRuntime.witness(harness.serviceId);
    const malformedReduceRes = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({
          emitCount: 1, nestedTarget: 'nested--call--leaf', returnNonJsonInReduce: true,
        }),
        batch: [],
        fusedReduce: buildFusedReduceWireSpec({partialLimit: 4}),
        invocationId: 'conserve-malformed-reduce#call-1#slot-1',
      }),
    );
    assert.equal(malformedReduceRes.processed, false);
    assert.equal(
      malformedReduceRes.invocationOutcome.code,
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
    );
    assert.equal(malformedReduceRes.invocationOutcome.invoked, true);
    assert.equal(malformedReduceRes.delegationUsage?.consumedCalls, 1,
      'nested call usage conserved when fused reduce returns malformed JSON');
    assert.equal(malformedReduceRes.executionTrace?.branchTraces?.length, 1,
      'nested branch trace conserved when fused reduce returns malformed JSON');
    const witnessAfterReduce = harness.cellRuntime.witness(harness.serviceId);
    assert.equal(witnessAfterReduce.generation, witnessBefore.generation,
      'healthy worker slot preserved on malformed fused reduce JSON');
    assert.equal(
      witnessAfterReduce.componentInvocationCount - witnessBefore.componentInvocationCount, 2,
    );
    assert.equal(harness.cellRuntime.getRuntimePressureTelemetry().activeEmitBufferCount, 0);
    const snap = store.snapshot({includeRaftDurability: false});
    assert.equal(snap.receiverPhases.run.succeeded, 1);
    assert.equal(snap.receiverPhases.reduce.failed, 1);
    assert.equal(snap.receiverPhases.reduce.succeeded, 0);

    // Non-fused run returning malformed JSON after nested call also conserves usage/trace
    // on the same preserved healthy worker slot.
    const malformedRunRes = await handleCallCellInvocation(
      harness.handler,
      harness.buildEnvelope({
        argumentsJson: JSON.stringify({
          nestedTarget: 'nested--call--leaf', returnNonJsonInRun: true,
        }),
        batch: [],
        invocationId: 'conserve-malformed-run#call-1#slot-1',
      }),
    );
    assert.equal(malformedRunRes.processed, false);
    assert.equal(
      malformedRunRes.invocationOutcome.code, CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
    );
    assert.equal(malformedRunRes.invocationOutcome.invoked, true);
    assert.equal(malformedRunRes.delegationUsage?.consumedCalls, 1);
    assert.equal(malformedRunRes.executionTrace?.branchTraces?.length, 1);
    assert.equal(
      harness.cellRuntime.witness(harness.serviceId).generation, witnessBefore.generation,
    );
  } finally {
    await harness.shutdown();
  }
});

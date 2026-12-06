import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {inflateRawSync} from 'node:zlib';

import {componentize} from '@bytecodealliance/componentize-js';
import {attachSqlRuntimeToStartupOwner} from
  '../../src/bootstrap/shared/startup-sql-runtime-handoff.js';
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
  RUNTIME_ACCESS_POLICY_ERROR_CODE,
  RuntimeAccessPolicyOwner,
} from '../../src/control-plane/owners/runtime-access-policy-owner.js';
import {
  handleRequestCellInvocation,
} from '../../src/node/runtime-service-request-cell-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {toCellBatch} from '../../src/runtime/call-cell-value-mapping.js';
import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {ServiceRuntimeLifecycle} from
  '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallInvocationIntentDigest,
  createCallSlotInvocationId,
} from '../../src/service/call-cell-routing-contract.js';
import {
  buildRootCallDelegation,
  carveFanOutReservations,
  carveSingleChildReservation,
  createShardDelegationPool,
  resolveDelegatedShardLimit,
} from '../../src/service/call-delegation-contract.js';
import {
  mapCallHandlerNonRoutingErrorCode,
  recordInvokerExecutionCustody,
} from '../../src/service/call-nested-invocation-custody.js';
import {CALL_SELECTOR_CALL_CONTEXT_KEY} from
  '../../src/service/call-selector-parameter-contract.js';
import {
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {
  attachAggregatedChildExecutionTrace,
  mapCallErrorCodeToHostCode,
} from '../../src/service/request-cell-fanout-contract.js';
import {
  SCENARIO_B_RISK_CALL_BINDINGS,
  compileScenarioBRiskDecisionService,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  buildScenarioBWorkloadPlan,
  generateScenarioBRiskDataset,
} from '../distributed/harness/scenario-b-risk-dataset.js';
import {
  evaluateScenarioBRequestOracle,
} from '../distributed/harness/scenario-b-risk-oracle.js';

const WIT_DIR = new URL('../../wit', import.meta.url);
const DISABLED_ENGINE_FEATURES = ['random', 'stdio', 'clocks', 'http', 'fetch-event'];
const TRACE_HEADER = 'x-lagrange-runtime-execution-trace';
const TRACE_PREFIX = 'z1:';
const SECURITY_CONTEXT = Object.freeze({
  principal: 'alice',
  roles: Object.freeze(['caller', 'deployer']),
  tenantId: 'tenant-wb',
});
const CELL_BUDGETS = Object.freeze({
  context_bytes: 262_144,
  cpu_time_ms: 10_000,
  input_bytes: 1_048_576,
  memory_bytes: 512 * 1024 * 1024,
  output_bytes: 262_144,
  wall_time_ms: 90_000,
});

function createPolicyOwnerForBindings(bindingsByName) {
  const rows = new Map();
  const gateway = {
    async awaitProjectionAt(position) {
      return {outcome: 'reached', position};
    },
    async readProjectionRows(_tableName, options) {
      return options.readFromCache(options.systemTableCache);
    },
    async upsertSystemTableRow(tableName, row) {
      rows.set(row.config_key, structuredClone(row));
      return {
        affectedRows: 1,
        committed: true,
        position: Object.freeze({key: row.config_key, originHlc: '1-1-n1', tableName}),
        success: true,
      };
    },
  };
  return new RuntimeAccessPolicyOwner({
    bindingOwner: {
      async getBindingByName(name, securityContext) {
        if (securityContext.tenantId !== SECURITY_CONTEXT.tenantId) return null;
        return bindingsByName.get(name) || null;
      },
    },
    controlPlaneSystemTableGateway: gateway,
    now: () => 1000,
    systemTableCache: {get: (_t, key) => rows.get(key) || null},
  });
}

function decodeRuntimeTraceHeader(headerValue) {
  assert.equal(typeof headerValue, 'string');
  assert.equal(headerValue.startsWith(TRACE_PREFIX), true);
  const inflated = inflateRawSync(
    Buffer.from(headerValue.slice(TRACE_PREFIX.length), 'base64'),
  );
  return JSON.parse(inflated.toString('utf8'));
}

function makeStubSqlEngine() {
  return {
    executeQuery: async () => ({rows: [], success: true}),
    getTableInfo: () => null,
    getTablePartitions: () => [],
    isPartitionVisibleForRouting: () => true,
    parse: () => ({from: {name: 'fixture'}, type: 'SELECT'}),
    partitionResolver: {resolvePartitions: () => []},
    queryExecutor: {
      buildSelectSQL: () => 'SELECT 1',
      executeOnPartitions: async () => [],
      getPartitionRecord: () => null,
      resolvePartitionServiceCandidates: () => ({candidates: [], routingSnapshot: null}),
    },
    resolveActivePartitionVersion: () => 1,
  };
}

function applyInMemoryJournalUpdate(opsById, persistedResultStrings, params) {
  const toState = params[0];
  const updatedAt = params[1];
  const opId = params[params.length - 2];
  const fromState = params[params.length - 1];
  const row = opsById.get(opId);
  if (!row || row.state !== fromState) {
    return {affectedRows: 0, rows: [], success: true};
  }
  row.state = toState;
  row.updated_at = updatedAt;
  if (toState === 'completed') {
    row.result = params[2];
    persistedResultStrings.push(params[2]);
  } else if (toState === 'failed' || toState === 'cancelled') {
    row.error = params[2];
  }
  return {affectedRows: 1, rows: [], success: true};
}

function createInMemoryJournalExecutor() {
  const opsById = new Map();
  const opsByKey = new Map();
  const persistedResultStrings = [];
  return {
    persistedResultStrings,
    executor: {
      async getRuntimeAccessPolicy() {
        return {policy: {tables: []}, status: 'resolved'};
      },
      async executeInternal(sql, params) {
        if (/^\s*SELECT\b/iu.test(sql)) {
          const row = params.length === 1 ?
            (opsById.get(params[0]) || null) :
            (opsByKey.get(`${params[0]}:${params[1]}`) || null);
          return {rows: row ? [structuredClone(row)] : [], success: true};
        }
        if (/^\s*INSERT\b/iu.test(sql)) {
          const [operationId, tenantId, command, idempKey, state, result, error,
            createdAt, updatedAt] = params;
          if (opsById.has(operationId)) {
            return {
              error: 'UNIQUE constraint failed: wasm_operations.operation_id',
              rows: [],
              success: false,
            };
          }
          const row = {
            command, created_at: createdAt, error, idempotency_key: idempKey,
            operation_id: operationId, result, state, tenant_id: tenantId,
            updated_at: updatedAt,
          };
          opsById.set(operationId, row);
          opsByKey.set(`${tenantId}:${idempKey}`, row);
          return {affectedRows: 1, rows: [], success: true};
        }
        if (/^\s*UPDATE\b/iu.test(sql)) {
          return applyInMemoryJournalUpdate(opsById, persistedResultStrings, params);
        }
        return {rows: [], success: true};
      },
    },
  };
}

test('single bridge owner across repeated seed handoffs, single completion on ' +
  'actual execution, zero wasm_operations trace bloat, and no trace fabrication on replay',
async () => {
  // 1. Repeated attachSqlRuntimeToStartupOwner calls reuse the exact same bridge
  const attachedLifecycles = [];
  const stubDriver = {
    setRequestCallBridge(_fn, lifecycle) {
      attachedLifecycles.push(lifecycle);
    },
  };
  const owner = {
    runtimeDrivers: {wasmComponentDriver: stubDriver},
    serviceLifecycleCommandOwner: {
      catalogOwner: {
        getGateway: () => ({setSqlQueryEngine() {}}),
      },
    },
    systemMetadataOwners: {
      runtimeAccessPolicyOwner: {
        getOutboundCallPolicy: async () => Object.freeze({calls: Object.freeze([]), status: 'resolved'}),
      },
    },
  };
  const handoffDeps = {
    messageRouter: {deliver: async () => ({success: true})},
    owner,
    systemTableCache: {get: () => null, getAll: () => []},
  };
  attachSqlRuntimeToStartupOwner({...handoffDeps, sqlQueryEngine: makeStubSqlEngine()});
  attachSqlRuntimeToStartupOwner({...handoffDeps, sqlQueryEngine: makeStubSqlEngine()});
  assert.equal(attachedLifecycles.length, 2);
  assert.ok(owner.requestCallBridge);
  assert.equal(attachedLifecycles[0], owner.requestCallBridge);
  assert.equal(
    attachedLifecycles[1],
    attachedLifecycles[0],
    'second seed handoff must reuse the single canonical RequestCellCallBridge without orphaning it',
  );

  // 2. End-to-end WasmComponentDriver -> ServiceRuntimeLifecycle (durable fence)
  //    -> handleRequestCellInvocation single completion + replay isolation
  const requestGuestSource = `
    import {callBinding} from 'lagrange:cell/context';
    export function run(_requestJson) {
      const child = callBinding('downstream-op', JSON.stringify({entity: 'e-1'}));
      return JSON.stringify({
        status: 200,
        headers: [['content-type', 'application/json'], ['${TRACE_HEADER}', 'spoofed-by-guest']],
        body: JSON.stringify({ok: true, child: JSON.parse(child)}),
      });
    }
  `;
  const {component} = await componentize(requestGuestSource, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: WIT_DIR.pathname,
    worldName: 'request-cell',
  });

  const componentBytes = new Uint8Array(component);
  const artifactDigest = `sha256:${createHash('sha256').update(componentBytes).digest('hex')}`;
  const packageId = `service-package-${'b'.repeat(64)}`;
  const manifest = {
    artifact: {
      digest: artifactDigest,
      media_type: 'application/wasm',
      ref: `registry.local/wb@${artifactDigest}`,
      size_bytes: componentBytes.byteLength,
      type: 'oci',
    },
    capabilities: [],
    exports: [{interface: 'request_v1', name: 'run'}],
    name: 'wb-trace-service',
    runtime: {kind: 'wasm_component'},
    schema_version: 3,
    version: '1.0.0',
  };
  const manifestDigest = `sha256:${createHash('sha256').update(canonicalJson(manifest)).digest('hex')}`;
  const artifact = {
    artifactDigest,
    bytes: componentBytes,
    manifest,
    manifestDigest,
    packageId,
    payloadDigest: artifactDigest,
  };
  const bound = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      budgets: CELL_BUDGETS,
      name: 'wb-trace-req',
      schema_version: 2,
      source: {kind: 'request', method: 'POST', path: '/test'},
      target: {
        export_name: 'run',
        manifest_digest: manifestDigest,
        package_id: packageId,
      },
    }),
    artifact,
  );
  const bindingRow = buildBindingRow(bound, SECURITY_CONTEXT, 1000, 1);
  const projected = projectBinding(bindingRow);
  const definitionRow = buildActivatedRequestBindingServiceDefinition(
    buildRequestBindingServiceDefinition(bindingRow, artifact),
    projected,
  );
  const serviceId = definitionRow.service_id;
  const policyOwner = {
    async getOutboundCallPolicy() {
      return Object.freeze({calls: Object.freeze(['downstream-op']), status: 'resolved'});
    },
  };
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(req) {
        recordInvokerExecutionCustody({
          batches: [],
          delegationUsage: {consumedCalls: 0, consumedPartialBytes: 0},
          normalizedParams: {parametersDigest: createCallInvocationIntentDigest({entity: 'e-1'})},
          request: req,
          resolution: {bindingVersionId: 'bv-down-1', nodeId: 'node-child-1', serviceId: 'svc-down'},
          resultJson: '{"score":42}',
          telemetry: {bytesEmittedAsPartials: 0},
        });
        return '{"score":42}';
      },
    },
    runtimeAccessPolicyOwner: policyOwner,
  });

  let completeInvocationCount = 0;
  const wrappedBridge = Object.freeze({
    completeInvocation(invocationId, opts) {
      completeInvocationCount += 1;
      return bridge.completeInvocation(invocationId, opts);
    },
    getInvocationTrace: (id) => bridge.getInvocationTrace(id),
    invoke: (call) => bridge.invoke(call),
  });

  const cellRuntime = new WasiComponentCellRuntime({minWarmSlots: 1});
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime: cellRuntime,
  });
  driver.setRequestCallBridge((call) => wrappedBridge.invoke(call), wrappedBridge);

  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  const journal = createInMemoryJournalExecutor();
  lifecycle.setQueryExecutorFactory(() => journal.executor);

  const replicaContext = {
    ...definitionRow,
    entityId: serviceId,
    queryExecutor: journal.executor,
    serviceId,
    tenantId: SECURITY_CONTEXT.tenantId,
  };

  await lifecycle.prepare(replicaContext, {});
  await lifecycle.start(replicaContext);

  try {
    const route = Object.freeze({
      bindingId: bindingRow.binding_id,
      bindingVersionId: bindingRow.binding_version_id,
      nodeId: 'node-wb-1',
      replicaId: 'rep-wb-1',
      serviceId,
      tenantId: SECURITY_CONTEXT.tenantId,
    });
    const handler = {
      localReplicas: new Map([['rep-wb-1', {
        entityId: serviceId,
        replicaHandle: replicaContext,
        status: ReplicaStatus.ACTIVE,
      }]]),
      nodeId: 'node-wb-1',
      requestBindingRouteResolver: {assertSelectedRoute: () => route},
      serviceRuntimeLifecycle: lifecycle,
    };
    const envelope = {
      metadata: {roles: SECURITY_CONTEXT.roles},
      payload: {
        invocation: {
          deadlineMs: Date.now() + 30_000,
          id: 'inv-wb-trace-single-1',
          intentDigest: 'digest-wb-1',
        },
        request: {body: '{}', headers: [], method: 'POST', path: '/test', url: '/test'},
        route,
      },
      principal: SECURITY_CONTEXT.principal,
      tenantId: SECURITY_CONTEXT.tenantId,
    };

    // Actual execution
    const first = await handleRequestCellInvocation(handler, envelope);
    assert.equal(first.processed, true, `expected processed=true, got: ${JSON.stringify(first)}`);
    assert.equal(first.invocationOutcome.invoked, true);
    assert.equal(first.invocationOutcome.replayed, false);
    assert.equal(
      completeInvocationCount,
      1,
      'WasmComponentDriver is the single completion owner (completeInvocation called once)',
    );
    assert.ok(first.executionTrace, 'actual execution must expose runtime-owned executionTrace');
    assert.equal(first.executionTrace.branchTraces.length, 1);
    const traceHeaderEntry = first.componentResponse.headers.find(
      ([k]) => k.toLowerCase() === TRACE_HEADER,
    );
    assert.ok(traceHeaderEntry, 'response must carry x-lagrange-runtime-execution-trace header');
    const decodedHeader = decodeRuntimeTraceHeader(traceHeaderEntry[1]);
    assert.equal(decodedHeader.branchTraces.length, 1);
    assert.equal(decodedHeader.branchTraces[0].targetBindingName, 'downstream-op');
    assert.ok(traceHeaderEntry[1].length < 4096, 'runtime execution trace header stays bounded');

    // Zero wasm_operations bloat
    assert.equal(journal.persistedResultStrings.length, 1);
    assert.equal(
      journal.persistedResultStrings[0].includes('branchTraces'),
      false,
      'wasm_operations persisted result must not bloat with executionTrace payloads',
    );

    // Durable replay must NOT invoke bridge, complete again, or fabricate a trace header
    const replay = await handleRequestCellInvocation(handler, envelope);
    assert.equal(replay.processed, true);
    assert.equal(replay.invocationOutcome.replayed, true);
    assert.equal(replay.invocationOutcome.invoked, false);
    assert.equal(completeInvocationCount, 1, 'replay must never call completeInvocation again');
    assert.equal(replay.executionTrace, undefined, 'replay must not fabricate executionTrace');
    const replayTraceHeader = replay.componentResponse.headers.find(
      ([k]) => k.toLowerCase() === TRACE_HEADER,
    );
    assert.equal(
      replayTraceHeader,
      undefined,
      'replay must strip guest-spoofed header and never fabricate runtime trace header',
    );
  } finally {
    await lifecycle.stop(replicaContext);
    await cellRuntime.shutdown();
  }
});

test('explicit self-binding Call policy: denies without explicit grant, refuses ' +
  'same-selector cycles, admits distinct selectors, and rejects request self-reference',
async () => {
  const merchantBinding = 'merchant-risk--call--evaluate-merchant';
  const deviceBinding = 'device-risk--call--evaluate-device';
  const requestBinding = 'account-risk--request--fetch';
  const bindings = new Map([
    [merchantBinding, {
      bindingVersionId: 'bv-merchant-call',
      declaration: {source: {kind: 'call', name: merchantBinding}},
      tenantId: SECURITY_CONTEXT.tenantId,
    }],
    [requestBinding, {
      bindingVersionId: 'bv-request-fetch',
      declaration: {source: {kind: 'request', method: 'POST', path: '/risk/decision'}},
      tenantId: SECURITY_CONTEXT.tenantId,
    }],
  ]);
  const policyOwner = createPolicyOwnerForBindings(bindings);

  // (d) Request Binding self-reference is rejected with INVALID_FIELD at /calls/0
  await assert.rejects(
    policyOwner.configureBindingAccess({
      binding_name: requestBinding,
      calls: [{binding: requestBinding}],
      schema_version: 2,
      tables: [],
    }, SECURITY_CONTEXT),
    {code: RUNTIME_ACCESS_POLICY_ERROR_CODE.INVALID_FIELD, path: '/calls/0'},
  );

  // (a) Call Binding WITHOUT explicit self-entry -> TARGET_NOT_ALLOWED
  const withoutSelf = await policyOwner.configureBindingAccess({
    binding_name: merchantBinding,
    calls: [{binding: deviceBinding}],
    schema_version: 2,
    tables: [],
  }, SECURITY_CONTEXT);
  const invokedTargets = [];
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(req) {
        invokedTargets.push({args: JSON.parse(req.argumentsJson), name: req.name});
        return JSON.stringify({ok: true});
      },
    },
    runtimeAccessPolicyOwner: policyOwner,
  });
  const makeMerchantInvocation = (id, merchantId) => Object.freeze({
    callCell: Object.freeze({maxConcurrentChildren: 4, maxNestedDepth: 4, nestedCallBudget: 8}),
    deadlineMs: Date.now() + 15_000,
    executingNodeId: 'node-1',
    exportName: 'run',
    invocationArgumentsJson: JSON.stringify({merchantId}),
    invocationBindingName: merchantBinding,
    invocationId: id,
    invocationServiceId: withoutSelf.serviceId,
    securityContext: SECURITY_CONTEXT,
  });

  await assert.rejects(
    () => bridge.invoke({
      argumentsJson: JSON.stringify({merchantId: 'mer-273'}),
      invocation: makeMerchantInvocation('inv-self-deny#slot-1', 'mer-7'),
      name: merchantBinding,
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
  );
  assert.equal(invokedTargets.length, 0);

  // Now explicitly grant self-binding in the Call Binding policy
  const withSelf = await policyOwner.configureBindingAccess({
    binding_name: merchantBinding,
    calls: [{binding: merchantBinding}, {binding: deviceBinding}],
    schema_version: 2,
    tables: [],
  }, SECURITY_CONTEXT);
  assert.equal(withSelf.serviceId, withoutSelf.serviceId);

  // (b) Explicit self-entry + SAME normalized selector (even with mutated call context) -> RECURSION_REFUSED
  await assert.rejects(
    () => bridge.invoke({
      argumentsJson: JSON.stringify({
        [CALL_SELECTOR_CALL_CONTEXT_KEY]: {d: 3, r: 4},
        merchantId: 'mer-7',
      }),
      invocation: makeMerchantInvocation('inv-self-cycle#slot-1', 'mer-7'),
      name: merchantBinding,
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  );
  assert.equal(invokedTargets.length, 0);

  // (c) Explicit self-entry + DISTINCT selector -> admitted
  const result = await bridge.invoke({
    argumentsJson: JSON.stringify({merchantId: 'mer-273'}),
    invocation: makeMerchantInvocation('inv-self-distinct#slot-1', 'mer-7'),
    name: merchantBinding,
  });
  bridge.completeInvocation('inv-self-distinct#slot-1');
  assert.equal(result, '{"ok":true}');
  assert.equal(invokedTargets.length, 1);
  assert.equal(invokedTargets[0].args.merchantId, 'mer-273');
});

test('carving and shard-pool conservation within 16/16 defaults: zero unspendable ' +
  'slices, serial multi-shard budget preservation, and real Scenario B #6 & #7 pass within 16/16',
async () => {
  // Verify production default remains 16 (no blanket 64/64 inflation)
  assert.equal(REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY, 16);

  // 1. carveFanOutReservations never locks call budget inside 0-concurrency branches
  const fanOutSlices = carveFanOutReservations({
    branchCount: 3,
    canDescend: true,
    remainingCalls: 2,
    remainingConcurrency: 1,
    remainingPartialBytes: undefined,
  });
  assert.deepEqual(
    fanOutSlices.map((s) => [s.carvedCalls, s.carvedConcurrency]),
    [[1, 1], [0, 0], [0, 0]],
  );
  for (const s of fanOutSlices) {
    assert.ok(s.carvedCalls === 0 || s.carvedConcurrency >= 1,
      'no branch receives calls > 0 with concurrency === 0');
  }

  // 2. carveSingleChildReservation handles concurrencyBound <= 1 canonically & symmetric ceil for > 1
  const reqCarved = carveSingleChildReservation({
    canDescend: true,
    concurrencyBound: 1,
    remainingCalls: 15,
    remainingConcurrency: 15,
    remainingPartialBytes: 100,
  });
  assert.equal(reqCarved.carvedCalls, 15);
  assert.equal(reqCarved.carvedConcurrency, 15);
  const callCarved = carveSingleChildReservation({
    canDescend: true,
    concurrencyBound: 4,
    remainingCalls: 3,
    remainingConcurrency: 3,
    remainingPartialBytes: 100,
  });
  assert.equal(callCarved.carvedCalls, 2);
  assert.equal(callCarved.carvedConcurrency, 2);

  // 3. createShardDelegationPool gives serial multi-shard execution full remaining calls
  const serialPool = createShardDelegationPool({
    delegated: true,
    maxConcurrentChildren: 1,
    maxNestedDepth: 4,
    nestedCallBudget: 4,
  }, 2);
  const shard0 = serialPool.acquireForShard({emitBudget: 64, nestedCallBudget: 16});
  assert.equal(shard0.shardCalls, 4, 'serial shard 0 receives all 4 remaining calls');
  assert.equal(shard0.shardConcurrency, 1);
  serialPool.releaseFromShard(
    shard0, {consumedCalls: 3, consumedPartialBytes: 0}, {hasAuthoritativeUsage: true},
  );
  const shard1 = serialPool.acquireForShard({emitBudget: 64, nestedCallBudget: 16});
  assert.equal(shard1.shardCalls, 1, 'shard 1 receives exactly remaining 4 - 3 = 1 call');
  assert.equal(shard1.shardConcurrency, 1);

  // 3b. CallCellInvoker forwards effectiveShardLimit into createShardDelegationPool
  //     so a 4-shard plan capped at maxConcurrentShardRuns=2 divides budget per wave (2), not by 4.
  const observedShardSlices = [];
  const publishedPartials = new Map();
  let nextLeaseSeq = 1;
  const invokerWaveTest = new CallCellInvoker({
    batchExecutor: {
      executeBatches: async () => [
        {batch: [], partitionId: 'p1'},
        {batch: [], partitionId: 'p2'},
        {batch: [], partitionId: 'p3'},
        {batch: [], partitionId: 'p4'},
      ],
      planShards: () => ({
        shards: [
          {partitionId: 'p1'},
          {partitionId: 'p2'},
          {partitionId: 'p3'},
          {partitionId: 'p4'},
        ],
        tableName: 'wave_items',
      }),
    },
    emitBudget: 64,
    maxConcurrentShardRuns: 2,
    maxConcurrentShardRunsPerHost: 2,
    nestedCallBudget: 16,
    partitionTopology: {
      resolveShardHost: (_tableName, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: `n-${partitionId}`,
        partitionId,
        partitionReplicaId: `${partitionId}-r1`,
        partitionState: 'NORMAL',
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: {
      acquireReduceLease: async (_id, slotId) => ({
        leaseToken: `lease-${slotId}-${nextLeaseSeq += 1}`,
      }),
      publishFinalSnapshot: async () => {},
      publishPartial: async (_id, slotId, _tok, partial) => {
        publishedPartials.set(slotId, partial);
      },
      resolveCompletePartialSet: async () => ({
        partials: [...publishedPartials.values()].flat(),
        witness: 'w-wave-1',
      }),
      seedInvocation: async () => {},
    },
    routeResolver: {
      resolve: (query) => {
        const host = query?.hostNodeId || 'n-p1';
        return {
          bindingId: 'b-wave',
          bindingVersionId: 'bv-wave-1',
          name: 'wave-op',
          nodeId: host,
          parameters: [],
          replicaId: `rep-${host}`,
          serviceId: 'svc-wave',
          statement: 'SELECT 1 FROM wave_items',
          tenantId: SECURITY_CONTEXT.tenantId,
        };
      },
    },
    statementAdapter: {
      invoke: async (req) => {
        if (req.exportName === 'reduce') {
          return {componentResult: '{"waveOk":true}', replicaId: 'rep-n-p1'};
        }
        observedShardSlices.push({
          maxConcurrentChildren: req.callCell.maxConcurrentChildren,
          nestedCallBudget: req.callCell.nestedCallBudget,
        });
        return {
          componentResult: '{}',
          delegationUsage: {consumedCalls: 0, consumedPartialBytes: 0},
          emittedPartials: [{key: 'partial:k', partial: '1'}],
          replicaId: `rep-n-${req.partitionId}`,
        };
      },
    },
  });
  const waveResult = await invokerWaveTest.invoke({
    argumentsJson: '{}',
    callCellDelegation: {
      delegated: true,
      maxConcurrentChildren: 12,
      maxNestedDepth: 4,
      nestedCallBudget: 12,
    },
    callerServiceId: 'caller-wave',
    deadlineMs: Date.now() + 15_000,
    invocationId: 'inv-wave-divisor-1',
    name: 'wave-op',
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(waveResult, '{"waveOk":true}');
  assert.equal(observedShardSlices.length, 4);
  for (const slice of observedShardSlices) {
    assert.equal(
      slice.nestedCallBudget,
      6,
      'each shard in a 2-wide wave over 4 shards gets 12/2=6 calls (not 12/4=3)',
    );
    assert.equal(slice.maxConcurrentChildren, 6);
  }

  // 4. Real compiled Scenario B #6 (nested-cycle-bounded-dag) and #7 (nested-wide-correlation)
  //    execute cleanly within strict 16/16 defaults!
  const compiled = await compileScenarioBRiskDecisionService();
  const dataset = generateScenarioBRiskDataset({
    materialize: true,
    profileId: 'b0-lab-partitioned-v3',
    seed: 20261030,
  });
  const plan = buildScenarioBWorkloadPlan({dataset, requestCount: 8});
  const toSnake = (k, r) => {
    if (k === 'accountEvents') {
      return {
        account_id: r.accountId, amount_cents: r.amountCents, byte_size: r.byteSize,
        cross_entity_alert: r.crossEntityAlert, event_id: r.eventId,
        event_payload: r.eventPayload, flagged: r.flagged,
        payload_checksum: r.payloadChecksum, risk_points: r.riskPoints,
      };
    }
    if (k === 'merchantEvents') {
      return {
        amount_cents: r.amountCents, byte_size: r.byteSize,
        chargeback_flag: r.chargebackFlag, event_id: r.eventId,
        event_payload: r.eventPayload, merchant_id: r.merchantId,
        payload_checksum: r.payloadChecksum, risk_points: r.riskPoints,
      };
    }
    if (k === 'deviceEvents') {
      return {
        byte_size: r.byteSize, device_id: r.deviceId, event_id: r.eventId,
        event_payload: r.eventPayload, failed_auth_count: r.failedAuthCount,
        payload_checksum: r.payloadChecksum, risk_points: r.riskPoints,
      };
    }
    return {
      byte_size: r.byteSize, event_id: r.eventId, event_payload: r.eventPayload,
      flagged: r.flagged, payload_checksum: r.payloadChecksum,
      related_account_id: r.relatedAccountId, risk_points: r.riskPoints,
    };
  };
  const rowsByTable = {
    accountEvents: new Map(),
    deviceEvents: new Map(),
    merchantEvents: new Map(),
    relatedAccountEvents: new Map(),
  };
  for (const [k, f] of [
    ['accountEvents', 'accountId'],
    ['merchantEvents', 'merchantId'],
    ['deviceEvents', 'deviceId'],
    ['relatedAccountEvents', 'relatedAccountId'],
  ]) {
    for (const r of dataset.tables[k]) {
      const arr = rowsByTable[k].get(r[f]) || [];
      arr.push(toSnake(k, r));
      rowsByTable[k].set(r[f], arr);
    }
  }
  const HANDLERS = {
    [SCENARIO_B_RISK_CALL_BINDINGS.account]: {
      h: 'evaluateAccount', p: 'accountId', s: 'wb-call-account', t: 'accountEvents',
    },
    [SCENARIO_B_RISK_CALL_BINDINGS.merchant]: {
      h: 'evaluateMerchant', p: 'merchantId', s: 'wb-call-merchant', t: 'merchantEvents',
    },
    [SCENARIO_B_RISK_CALL_BINDINGS.device]: {
      h: 'evaluateDevice', p: 'deviceId', s: 'wb-call-device', t: 'deviceEvents',
    },
    [SCENARIO_B_RISK_CALL_BINDINGS['related-account']]: {
      h: 'evaluateRelatedAccount', p: 'relatedAccountId', s: 'wb-call-rel', t: 'relatedAccountEvents',
    },
  };
  const runtime = new WasiComponentCellRuntime({
    maxParentHoldExpansionSlots: 16,
    maxSlotsPerService: 8,
    minWarmSlots: 1,
  });
  await runtime.start({
    budgets: CELL_BUDGETS, bytes: new Uint8Array(compiled.componentBytes),
    capabilities: [], exportName: 'handle-request', serviceId: 'wb-req', world: 'request-cell',
  });
  for (const spec of Object.values(HANDLERS)) {
    await runtime.start({
      budgets: CELL_BUDGETS, bytes: new Uint8Array(compiled.componentBytes),
      capabilities: [], exportName: 'run', serviceId: spec.s, world: 'call-cell',
    });
  }
  try {
    const allBindings = Object.freeze(Object.values(SCENARIO_B_RISK_CALL_BINDINGS));
    let unspendableSlices = 0;
    const bridgeRef = {current: null};
    const invoker = {
      async invoke(req) {
        const spec = HANDLERS[req.name];
        const parsed = JSON.parse(req.argumentsJson);
        const rows = rowsByTable[spec.t].get(parsed[spec.p]) || [];
        const baseBudgets = Object.freeze({emitBudget: 64, nestedCallBudget: 16});
        const wireDel = req.callCellDelegation || buildRootCallDelegation(baseBudgets);
        const pool = createShardDelegationPool(wireDel, 1, resolveDelegatedShardLimit(wireDel, 8));
        const lease = pool.acquireForShard(baseBudgets);
        const callCell = lease.callCell;
        if (callCell.nestedCallBudget > 0 && callCell.maxConcurrentChildren === 0) {
          unspendableSlices += 1;
        }
        const wireId = createCallSlotInvocationId(req.invocationId, 1);
        const childInv = Object.freeze({
          callCell, deadlineMs: req.deadlineMs, executingNodeId: 'node-wb',
          exportName: 'run', invocationArgumentsJson: req.argumentsJson,
          invocationBindingName: req.name, invocationId: wireId,
          invocationServiceId: spec.s, securityContext: req.securityContext,
        });
        const runOut = await runtime.invoke(
          spec.s, [spec.h, toCellBatch(rows, Math.max(rows.length, 1)), req.argumentsJson],
          () => [], () => {}, () => {},
          {
            bindingCallDelegate: (call) =>
              bridgeRef.current.invoke({
                ...call,
                invocation: childInv,
                replicaContext: {serviceId: spec.s},
              }),
            callContext: {
              emitBudget: 64,
              nestedCallBudget: callCell.nestedCallBudget,
              onCallBounded: true,
            },
            deadlineMs: req.deadlineMs, exportName: 'run',
            maxHostCalls: Math.max(1, callCell.nestedCallBudget),
          },
        );
        const usage = bridgeRef.current.completeInvocation(wireId, {throwOnUnfinished: true});
        pool.releaseFromShard(lease, usage, {hasAuthoritativeUsage: true});
        const redOut = await runtime.invoke(
          spec.s, [spec.h, runOut.partials, req.argumentsJson],
          () => [], () => {}, () => {},
          {
            callContext: {emitBudget: 64, nestedCallBudget: 0, onCallBounded: false},
            deadlineMs: req.deadlineMs, exportName: 'reduce',
          },
        );
        attachAggregatedChildExecutionTrace(
          req, usage?.executionTrace ? [usage.executionTrace] : [], [],
          {bindingVersionId: 'bv-1', replicaId: 'rep-1'},
        );
        recordInvokerExecutionCustody({
          batches: [], delegationUsage: pool.getTotalUsage(),
          normalizedParams: {parametersDigest: createCallInvocationIntentDigest(parsed)},
          request: req, resolution: {bindingVersionId: 'bv-1', nodeId: 'node-wb', serviceId: spec.s},
          resultJson: redOut.value, telemetry: {bytesEmittedAsPartials: 0},
        });
        return redOut.value;
      },
    };
    const bridge = createRequestCellCallBridge({
      callCellInvoker: invoker,
      maxFanOutConcurrency: 16,
      maxNestedCalls: 16,
      runtimeAccessPolicyOwner: {
        getOutboundCallPolicy: async () => Object.freeze({calls: allBindings, status: 'resolved'}),
      },
    });
    bridgeRef.current = bridge;
    for (const idx of [6, 7]) {
      const req = plan.productRequests[idx];
      const oracle = evaluateScenarioBRequestOracle(dataset, req);
      const invId = `wb-req-16-16-${idx}`;
      const reqInv = Object.freeze({
        deadlineMs: Date.now() + 60_000, executingNodeId: 'node-wb',
        invocationId: invId, invocationServiceId: 'wb-req', securityContext: SECURITY_CONTEXT,
      });
      const httpReq = {
        body: JSON.stringify({
          accountId: req.accountId, amountCents: req.amountCents ?? 1500,
          profileId: 'b0-lab-partitioned-v3', requestId: req.requestId,
          workloadVersion: 'scenario-b-dynamic-investigation-v2',
        }),
        headers: [['content-type', 'application/json']],
        method: 'POST', path: '/risk/decision', url: 'http://localhost/risk/decision',
      };
      const respStr = await runtime.invoke(
        'wb-req', ['fetch', JSON.stringify(httpReq)], () => [], () => {}, () => {},
        {
          bindingCallDelegate: (call) =>
            bridge.invoke({...call, invocation: reqInv, replicaContext: {serviceId: 'wb-req'}}),
          deadlineMs: reqInv.deadlineMs, exportName: 'handle-request',
        },
      );
      const usage = bridge.completeInvocation(invId, {throwOnUnfinished: true});
      const parsed = JSON.parse(respStr);
      const body = JSON.parse(parsed.body);
      assert.equal(parsed.status, 200);
      assert.equal(body.actualGraphShape, oracle.actualGraphShape);
      assert.equal(body.visitedStageCount, oracle.visitedStageCount);
      assert.ok(usage.consumedCalls <= 16, `consumedCalls (${usage.consumedCalls}) <= 16`);
      assert.ok(usage.executionTrace.branchTraces.length === oracle.visitedStageCount);
    }
    assert.equal(unspendableSlices, 0);
  } finally {
    await runtime.shutdown();
  }
});

test('typed host-call denials preserve their exact error code and keep the warm ' +
  'worker pool healthy instead of retiring the replica', async () => {
  // 1. Custody + fan-out error code mapping round-trips typed refusals cleanly
  assert.equal(
    mapCallErrorCodeToHostCode(
      mapCallHandlerNonRoutingErrorCode({code: HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED}),
    ),
    HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
  );
  assert.equal(
    mapCallErrorCodeToHostCode(
      mapCallHandlerNonRoutingErrorCode({code: HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE}),
    ),
    HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
  );
  assert.equal(
    mapCallErrorCodeToHostCode(
      mapCallHandlerNonRoutingErrorCode({code: HOST_CALL_ERROR_CODE.RECURSION_REFUSED}),
    ),
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  );
  assert.equal(
    mapCallErrorCodeToHostCode(
      mapCallHandlerNonRoutingErrorCode({code: HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY}),
    ),
    HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
  );
  assert.equal(
    mapCallHandlerNonRoutingErrorCode({code: HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE}),
    CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE,
  );

  // 2. Real call-cell worker + slot pool preserves typed denial codes & healthy warm pool
  const callGuestSource = `
    import {callBounded} from 'lagrange:cell/call-context';
    export function run(_rows, argsJson) {
      const args = JSON.parse(argsJson);
      if (args.invokeChild) {
        return callBounded('child-op', JSON.stringify({mode: args.mode}));
      }
      return JSON.stringify({ok: true});
    }
    export function reduce(_partials, _argsJson) {
      return JSON.stringify({ok: true});
    }
  `;
  const {component} = await componentize(callGuestSource, {
    disableFeatures: DISABLED_ENGINE_FEATURES,
    witPath: WIT_DIR.pathname,
    worldName: 'call-cell',
  });
  const runtime = new WasiComponentCellRuntime({maxSlotsPerService: 2, minWarmSlots: 1});
  const serviceId = 'wb-call-fault-isolation';
  await runtime.start({
    budgets: CELL_BUDGETS,
    bytes: new Uint8Array(component),
    capabilities: [],
    exportName: 'run',
    serviceId,
    world: 'call-cell',
  });
  try {
    for (const expectedCode of [
      HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
      HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
      HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
      HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
    ]) {
      await assert.rejects(
        () => runtime.invoke(
          serviceId,
          [[], JSON.stringify({invokeChild: true, mode: expectedCode})],
          () => [], () => {}, () => {},
          {
            bindingCallDelegate: async () => {
              const err = new Error(`deterministic refusal: ${expectedCode}`);
              err.code = expectedCode;
              throw err;
            },
            callContext: {emitBudget: 8, nestedCallBudget: 4, onCallBounded: true},
            exportName: 'run',
            maxHostCalls: 4,
          },
        ),
        (err) => {
          assert.equal(err.code, expectedCode,
            `worker must preserve typed code ${expectedCode}, not request_cell_invocation_failed`);
          assert.equal(err.preserveReplicaState, true,
            `slot pool must preserve replica state on ${expectedCode}`);
          return true;
        },
      );
      assert.equal(
        await runtime.health(serviceId),
        true,
        `warm worker pool must remain healthy after ${expectedCode}`,
      );
    }

    // Pre-bridge worker-side nestedCallBudget exhaustion must also preserve
    // typed RECURSION_REFUSED (never opaque `unreachable`) and keep the warm pool healthy.
    await assert.rejects(
      () => runtime.invoke(
        serviceId,
        [[], JSON.stringify({invokeChild: true, mode: 'worker-budget-exhausted'})],
        () => [], () => {}, () => {},
        {
          bindingCallDelegate: async () => {
            throw new Error('bridge must not be reached when worker budget is 0');
          },
          callContext: {emitBudget: 8, nestedCallBudget: 0, onCallBounded: true},
          exportName: 'run',
          maxHostCalls: 0,
        },
      ),
      (err) => {
        assert.equal(err.code, HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
        assert.ok(!String(err.message || '').includes('unreachable'));
        assert.equal(err.preserveReplicaState, true);
        return true;
      },
    );
    assert.equal(await runtime.health(serviceId), true);

    // Subsequent normal invocation on the same service succeeds cleanly
    const recovered = await runtime.invoke(
      serviceId,
      [[], JSON.stringify({invokeChild: false})],
      () => [], () => {}, () => {},
      {
        callContext: {emitBudget: 8, nestedCallBudget: 4, onCallBounded: true},
        exportName: 'run',
      },
    );
    assert.deepEqual(JSON.parse(recovered.value), {ok: true});
  } finally {
    await runtime.shutdown();
  }
});

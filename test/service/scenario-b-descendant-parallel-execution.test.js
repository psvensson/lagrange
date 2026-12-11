/**
 * Wave 2A (B-R1 Part 2) discriminating witness suite:
 *   1. Barrier-controlled multi-node simultaneous execution (no cross-host clock reliance)
 *      + cross-node multi-hop runtime-owned executionTrace rollup & clockDomain contracts.
 *   2. Descendant-origin parallel `callFanOut` in compiled `service-cell-v2` WASM Call Cells
 *      (depth-2 merchant/device/related-account -> depth-3 children) & order-independent
 *      deterministic reduction.
 *   3. Known-serial negative control (`maxFanOutConcurrency: 1` -> `maxConcurrentObserved: 1`,
 *      rejected by unweakened `hasGenuineOverlappingFanOutStageSpans` & `SERIAL_FAN_OUT_EXECUTION`).
 *   4. Pooled lifecycle transitions (`issued -> queued -> running -> completed/cancelled`),
 *      sibling & parent cancellation of in-flight + queued branches, saturated slot pool
 *      progress under `callFanOut`, cross-node cycle/duplicate/budget conservation, and
 *      worker-side `branches.length` budget enforcement.
 */

import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  createScenarioBCompiledServiceHarness,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {handleCallCellInvocation} from
  '../../src/node/runtime-service-call-cell-handler.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {invokeCallCell} from '../../src/runtime/call-cell-driver-invoke.js';
import {WasiComponentCellRuntime} from
  '../../src/runtime/wasi-component-cell-runtime.js';
import {
  encodeCanonicalGroupKey,
  encodeCanonicalPartialValue,
} from '../../src/service/call-canonical-partial-codec.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {CallCellStatementAdapter} from
  '../../src/service/call-cell-statement-adapter.js';
import {
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {buildServiceComponent} from
  '../../src/service/service-component-build.js';
import {emitServiceEntry} from '../../src/service/service-entry-generator.js';
import {
  CLAIM_CELL_STATUS,
  CLAIM_KIND,
  evaluateBenchmarkClaimAdmission,
} from '../distributed/harness/benchmark-claim-admission.js';
import {
  BENCHMARK_SCENARIO,
  computeRunObservationsDigest,
} from '../distributed/harness/raw-observation-record.js';
import {
  SCENARIO_B_ADMISSION_REASON,
} from '../distributed/harness/scenario-b-claim-admission.js';
import {
  generateScenarioBV2RiskDataset,
} from '../distributed/harness/scenario-b-dynamic-investigation-dataset.js';
import {
  evaluateScenarioBDynamicInvestigationOracle,
} from '../distributed/harness/scenario-b-dynamic-investigation-oracle.js';
import {
  buildLagrangeHttpServiceResponse,
  hasGenuineOverlappingFanOutStageSpans,
} from '../distributed/harness/scenario-b-workload-adapters.js';

const SECURITY_CONTEXT = Object.freeze({
  principal: 'principal-descendant-parallel',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-descendant-parallel',
});

const BINDING_ALPHA = 'risk-alpha--call--evaluate-root';
const BINDING_BETA = 'risk-beta--call--evaluate-merchant';
const BINDING_GAMMA = 'risk-gamma--call--evaluate-device';
const BINDING_DELTA = 'risk-delta--call--evaluate-related';
const ALL_BINDINGS = Object.freeze([
  BINDING_ALPHA, BINDING_BETA, BINDING_GAMMA, BINDING_DELTA,
]);

const CELL_BUDGETS = Object.freeze({
  context_bytes: 65536,
  cpu_time_ms: 5000,
  input_bytes: 262144,
  memory_bytes: 128 * 1024 * 1024,
  output_bytes: 262144,
  wall_time_ms: 30000,
});

function createPolicyOwner(allowed = ALL_BINDINGS) {
  return {
    async getOutboundCallPolicy() {
      return Object.freeze({
        calls: Object.freeze([...allowed]),
        status: 'resolved',
      });
    },
  };
}

function createInMemoryReduceCoordinator() {
  const partialsByInv = new Map();
  return {
    async acquireReduceLease() {},
    async publishFinalSnapshot() {},
    async publishPartial(invocationId, slotId, _replicaId, partialJson) {
      let map = partialsByInv.get(invocationId);
      if (!map) {
        map = new Map();
        partialsByInv.set(invocationId, map);
      }
      map.set(slotId, JSON.parse(partialJson));
    },
    async resolveCompletePartialSet(invocationId, slotIds) {
      const map = partialsByInv.get(invocationId) || new Map();
      const merged = [];
      for (const slotId of slotIds) {
        for (const entry of map.get(slotId) || []) {
          merged.push([entry.groupKey, entry.aggValue]);
        }
      }
      return {partials: merged, witness: {slotCount: slotIds.length}};
    },
    async seedInvocation(invocationId) {
      partialsByInv.set(invocationId, new Map());
    },
  };
}

function createMultiNodeCallMesh({
  bindingSpecs,
  executeRunOnNode,
  maxFanOutConcurrency = 16,
  maxNestedCalls = 32,
  maxNestedDepth = 6,
}) {
  const nodes = new Map();
  const routeFor = (name) => {
    const spec = bindingSpecs[name];
    if (!spec) throw new Error(`Unknown test binding ${name}`);
    return Object.freeze({
      bindingId: name,
      bindingVersionId: `bv-${name}`,
      name,
      nodeId: spec.nodeId,
      replicaId: `${spec.serviceId}-r1`,
      serviceId: spec.serviceId,
      statement: `SELECT id FROM ${spec.tableName}`,
      tenantId: SECURITY_CONTEXT.tenantId,
    });
  };
  const routeResolver = {
    assertSelectedRoute: (_call, route) => route,
    resolve: ({name}) => routeFor(name),
  };
  const reduceCoordinator = createInMemoryReduceCoordinator();
  const batchExecutor = {
    async executeBatches() {
      return [];
    },
    planShards({statement}) {
      const match = /FROM\s+([a-z0-9_]+)/iu.exec(statement);
      const tableName = match ? match[1] : 'tbl';
      return {shards: [{partitionId: `${tableName}-p1`}], tableName};
    },
  };
  const partitionTopology = {
    resolveShardHost(tableName) {
      const spec = Object.values(bindingSpecs).find((s) => s.tableName === tableName);
      return {
        hostNodeId: spec?.nodeId || 'node-alpha',
        partitionVersion: 1,
        tableName,
      };
    },
  };
  const serviceDispatcher = {
    async dispatch(envelope) {
      const targetNodeId = envelope.payload.route.nodeId;
      const node = nodes.get(targetNodeId);
      const answer = await handleCallCellInvocation(node.handler, envelope);
      return {answer};
    },
  };
  const statementAdapter = new CallCellStatementAdapter({
    routeResolver,
    serviceDispatcher,
  });
  const invoker = new CallCellInvoker({
    batchExecutor,
    batchRowBound: 64,
    maxConcurrentShardRuns: 8,
    maxConcurrentShardRunsPerHost: 4,
    nestedCallBudget: maxNestedCalls,
    partitionTopology,
    reduceCoordinator,
    routeResolver,
    statementAdapter,
  });

  const partitionRows = new Map();
  for (const spec of Object.values(bindingSpecs)) {
    partitionRows.set(`${spec.tableName}-p1`, {
      leader_node_id: spec.nodeId,
      partition_id: `${spec.tableName}-p1`,
      partition_version: 1,
      state: 'NORMAL',
      table_name: spec.tableName,
    });
  }
  const systemTableCache = {
    find: () => null,
    get: (table, key) => (
      table === SYSTEM_TABLE_NAME.PARTITIONS ? partitionRows.get(key) || null : null
    ),
  };

  const uniqueNodeIds = [...new Set(Object.values(bindingSpecs).map((s) => s.nodeId))];
  for (const nodeId of uniqueNodeIds) {
    const bridge = createRequestCellCallBridge({
      callCellInvoker: invoker,
      maxFanOutConcurrency,
      maxNestedCalls,
      maxNestedDepth,
      runtimeAccessPolicyOwner: createPolicyOwner(),
    });
    const localReplicas = new Map();
    const localPartitions = new Map();
    for (const spec of Object.values(bindingSpecs)) {
      if (spec.nodeId !== nodeId) continue;
      localReplicas.set(`${spec.serviceId}-r1`, {
        entityId: spec.serviceId,
        replicaHandle: {serviceId: spec.serviceId},
        status: ReplicaStatus.ACTIVE,
      });
      localPartitions.set(`${spec.tableName}-p1`, {
        executeQuery: async () => ({rows: [{id: 1}], success: true}),
        initialized: true,
        partitionId: `${spec.tableName}-p1`,
      });
    }
    const handler = {
      callBindingRouteResolver: routeResolver,
      cdcIntegrationService: {
        sqlQueryEngine: {
          getTableInfo: (name) => systemTableCache.get(SYSTEM_TABLE_NAME.TABLES, name) ||
            {active_partition_version: 1, table_name: name},
          parse: (stmt) => new SQLParser(stmt).parse(),
          queryExecutor: {
            buildSelectSQL: () => 'SELECT id FROM tbl',
            getCanonicalPartitionLeaderRoutingState: (key) => ({
              canonicalLeaderNodeId:
                systemTableCache.get(SYSTEM_TABLE_NAME.PARTITIONS, key)?.leader_node_id ?? null,
            }),
            getPartitionRecord: (key) =>
              systemTableCache.get(SYSTEM_TABLE_NAME.PARTITIONS, key) || null,
          },
          resolveActivePartitionVersion: (info) => info?.active_partition_version ?? null,
        },
      },
      localReplicas,
      nodeId,
      partitionServicesProvider: () => localPartitions,
      requestCallBridge: bridge,
      systemTableCache,
      serviceRuntimeLifecycle: {
        async health() {
          return {status: 'healthy'};
        },
        async invoke(handle, invocation) {
          return invokeCallCell({
            completeInvocation: (id, opts) => bridge.completeInvocation(id, opts),
            failLifecycle: (cause) => {
              throw cause;
            },
            invokeComponent: async (_svcId, args, _read, _write, opts) => {
              const reducePairs = (pairs) => {
                const reduced = (pairs || []).map(([, val]) => JSON.parse(val));
                return JSON.stringify(reduced.length === 1 ? reduced[0] : reduced);
              };
              if (opts.exportName === 'reduce') {
                return {partials: [], value: reducePairs(args[0])};
              }
              const runResult = await executeRunOnNode({
                args: JSON.parse(args[1] || '{}'),
                bindingCallDelegate: opts.bindingCallDelegate,
                invocation,
                nodeId,
                serviceId: handle.serviceId,
              });
              if (!opts.prepareFusedReduce) return runResult;
              const prepared = await opts.prepareFusedReduce(runResult);
              return {
                ...runResult,
                fusedReduce: {
                  componentResult: reducePairs(prepared.args[0]),
                  inputPartialsDigest: prepared.inputPartialsDigest,
                  replicaId: prepared.replicaId,
                  status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
                },
              };
            },
            requestCallBridge: (req) => bridge.invoke(req),
            stopComponent: async () => {},
          }, invocation, handle.serviceId, {sourceKind: 'call'});
        },
      },
    };
    nodes.set(nodeId, {bridge, handler});
  }

  return {invoker, nodes};
}

let cachedDescendantWasmPath = null;

after(async () => {
  if (cachedDescendantWasmPath) {
    await cachedDescendantWasmPath.cleanup();
    cachedDescendantWasmPath = null;
  }
});

async function buildDescendantFanOutTestComponent() {
  if (cachedDescendantWasmPath) {
    return cachedDescendantWasmPath;
  }
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lagrange-descendant-fanout-'));
  const servicePath = path.join(workDir, 'descendant-fanout.service.js');
  const entryPath = path.join(workDir, 'entry.js');
  const componentPath = path.join(workDir, 'descendant-fanout.component.wasm');
  const authoringRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname), '../../src/authoring',
  );
  const serviceSource = `
import {defineService} from ${JSON.stringify(path.join(authoringRoot, 'define-service.js'))};
import {distributed} from ${JSON.stringify(path.join(authoringRoot, 'distributed-operation.js'))};
import {sql} from ${JSON.stringify(path.join(authoringRoot, 'sql-template.js'))};

const evaluateNode = distributed({
  parameters: [{name: 'nodeKey', nullable: false, type: 'text'}],
  statement: sql\`SELECT node_key, child_keys FROM nodes WHERE node_key = $1\`,
  run(rows, args, {callFanOut, emit}) {
    const childKeys = [];
    for (const row of rows) {
      if (typeof row.child_keys === 'string' && row.child_keys.length > 0) {
        for (const k of row.child_keys.split(',')) childKeys.push(k);
      }
    }
    let childResults = [];
    let observedMaxInFlight = 1;
    let deniedCode = null;
    if (childKeys.length > 0) {
      const branches = childKeys.map((k, idx) => ({
        arguments: {nodeKey: k},
        branchId: 'child-' + idx + '-' + k,
        target: 'descendant-svc--call--evaluate-node',
      }));
      try {
        const outcome = callFanOut(branches, {withTrace: true});
        childResults = outcome.results;
        observedMaxInFlight = outcome.trace?.maxConcurrentInFlight ?? 1;
      } catch (err) {
        deniedCode = err?.payload?.code ?? err?.payload ?? err?.code ?? String(err?.message || err);
      }
    }
    const payload = {
      childResults,
      deniedCode,
      nodeKey: args.nodeKey,
      observedMaxInFlight,
      score: rows.length * 10 + childResults.reduce((sum, c) => sum + Number(c?.score || 0), 0),
    };
    emit(String(args.nodeKey), payload);
    return payload;
  },
  reduce(partials) {
    const entries = partials.map(([, val]) => val);
    return entries.length === 1 ? entries[0] : entries;
  },
});

export default defineService({
  mount: '/descendant',
  name: 'descendant-svc',
  operations: {evaluateNode},
  version: '1.0.0',
});
`;
  await fs.writeFile(servicePath, serviceSource, 'utf8');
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
  cachedDescendantWasmPath = Object.freeze({
    bytes: built.component,
    cleanup: () => fs.rm(workDir, {force: true, recursive: true}),
  });
  return cachedDescendantWasmPath;
}

function makeCellRow(nodeKey, childKeys) {
  return Object.freeze({
    columns: Object.freeze([
      Object.freeze({name: 'node_key', val: Object.freeze({tag: 'text', val: nodeKey})}),
      Object.freeze({name: 'child_keys', val: Object.freeze({tag: 'text', val: childKeys})}),
    ]),
  });
}

test('W1 barrier-controlled multi-node simultaneous execution & cross-node causal trace rollup',
  async () => {
    const enteredRemote = new Set();
    let releaseBarrier;
    const bothRemoteEntered = new Promise((resolve) => {
      releaseBarrier = resolve;
    });
    const bindingSpecs = {
      [BINDING_ALPHA]: {nodeId: 'node-alpha', serviceId: 'svc-alpha', tableName: 'account_events'},
      [BINDING_BETA]: {nodeId: 'node-beta', serviceId: 'svc-beta', tableName: 'merchant_events'},
      [BINDING_GAMMA]: {nodeId: 'node-gamma', serviceId: 'svc-gamma', tableName: 'device_events'},
      [BINDING_DELTA]: {nodeId: 'node-alpha', serviceId: 'svc-delta', tableName: 'local_events'},
    };

    const mesh = createMultiNodeCallMesh({
      bindingSpecs,
      executeRunOnNode: async ({args, bindingCallDelegate, nodeId}) => {
        if (args.role === 'root') {
          const raw = await bindingCallDelegate({
            argumentsJson: JSON.stringify({
              __lagrangeFanOut: true,
              branches: [
                {arguments: {entityId: 'mer-b', role: 'merchant-parent'}, target: BINDING_BETA},
                {arguments: {entityId: 'loc-a', role: 'local-leaf'}, target: BINDING_DELTA},
              ],
            }),
            name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
          });
          const parsed = JSON.parse(raw);
          return {
            partials: [[
              encodeCanonicalGroupKey('root'),
              encodeCanonicalPartialValue({children: parsed.results, nodeId}),
            ]],
            value: '"ok"',
          };
        }
        if (args.role === 'merchant-parent') {
          const raw = await bindingCallDelegate({
            argumentsJson: JSON.stringify({
              __lagrangeFanOut: true,
              branches: [
                {arguments: {entityId: 'dev-g1', role: 'barrier-peer'}, target: BINDING_GAMMA},
                {arguments: {entityId: 'dev-b2', role: 'barrier-peer'}, target: BINDING_BETA},
              ],
            }),
            name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
          });
          const parsed = JSON.parse(raw);
          return {
            partials: [[
              encodeCanonicalGroupKey('mer'),
              encodeCanonicalPartialValue({descendants: parsed.results, nodeId}),
            ]],
            value: '"ok"',
          };
        }
        if (args.role === 'barrier-peer') {
          enteredRemote.add(`${nodeId}:${args.entityId}`);
          if (enteredRemote.size === 2) releaseBarrier();
          await bothRemoteEntered;
          return {
            partials: [[
              encodeCanonicalGroupKey(args.entityId),
              encodeCanonicalPartialValue({entityId: args.entityId, nodeId}),
            ]],
            value: '"ok"',
          };
        }
        return {
          partials: [[
            encodeCanonicalGroupKey(args.entityId),
            encodeCanonicalPartialValue({entityId: args.entityId, nodeId}),
          ]],
          value: '"ok"',
        };
      },
    });

    const rootInvocationId = 'w1-multi-node-barrier-root';
    const rootBridge = mesh.nodes.get('node-alpha').bridge;
    const raw = await rootBridge.invoke({
      argumentsJson: JSON.stringify({entityId: 'acc-1', role: 'root'}),
      invocation: Object.freeze({
        deadlineMs: Date.now() + 30_000,
        executingNodeId: 'node-alpha',
        executingPartitionId: 'ingress-p1',
        executingReplicaId: 'ingress-r1',
        invocationId: rootInvocationId,
        invocationServiceId: 'request-gateway',
        securityContext: SECURITY_CONTEXT,
      }),
      name: BINDING_ALPHA,
    });
    rootBridge.completeInvocation(rootInvocationId);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.nodeId, 'node-alpha');
    assert.equal(enteredRemote.size, 2, 'both descendant siblings entered live simultaneously');
    assert.deepEqual([...enteredRemote].sort(), ['node-beta:dev-b2', 'node-gamma:dev-g1']);

    const fullTrace = rootBridge.getInvocationTrace(rootInvocationId);
    assert.ok(fullTrace, 'root bridge rolled up multi-node executionTrace');
    assert.equal(
      fullTrace.branchTraces.length,
      5,
      'root bridge rolled up 1 root call + 2 depth-1 branches + 2 depth-2 descendant branches',
    );
    assert.equal(fullTrace.fanOutGroups.length, 2, 'both depth-1 and depth-2 fanOutGroups present');

    const crossHostSpan = fullTrace.branchTraces.find(
      (b) => b.producerNodeId === 'node-beta' && b.receiverNodeId === 'node-gamma',
    );
    assert.ok(crossHostSpan, 'descendant cross-host span propagated from node-beta to root');
    assert.equal(crossHostSpan.originCellWorld, 'call-cell');
    assert.equal(crossHostSpan.clockDomain, 'cross-host-uncertain');
    assert.ok(
      typeof crossHostSpan.clockUncertaintyNote === 'string' &&
        crossHostSpan.clockUncertaintyNote.length > 0,
    );
    assert.equal(crossHostSpan.receiverPartitionId, 'device_events-p1');
    assert.equal(crossHostSpan.receiverReplicaId, 'svc-gamma-r1');
    assert.equal(crossHostSpan.bindingVersionId, `bv-${BINDING_GAMMA}`);
    assert.equal(crossHostSpan.terminalState, 'completed');
    assert.deepEqual(crossHostSpan.lifecycleStates, ['issued', 'queued', 'running', 'completed']);
    assert.ok(
      crossHostSpan.issuedAtMs <= crossHostSpan.queuedAtMs &&
        crossHostSpan.queuedAtMs <= crossHostSpan.runningAtMs &&
        crossHostSpan.runningAtMs <= crossHostSpan.endedAtMs,
    );

    const sameHostSpan = fullTrace.branchTraces.find(
      (b) => b.producerNodeId === 'node-alpha' && b.receiverNodeId === 'node-alpha' &&
        b.targetBindingName === BINDING_DELTA,
    );
    assert.ok(sameHostSpan, 'same-host span recorded on node-alpha');
    assert.equal(sameHostSpan.clockDomain, 'same-host-monotonic');
    assert.equal(sameHostSpan.clockUncertaintyNote, null);
  });

test('W2 descendant-origin compiled WASM parallel fan-out & order-independent deterministic reduction',
  async () => {
    // Part A: Real compiled Scenario B service executes depth-2 merchant/device/related-account
    // descendant parallel fan-out natively across acc-5, acc-7, acc-8.
    const dataset = generateScenarioBV2RiskDataset({profileId: 'b0-smoke', seed: 20261130});
    const harness = await createScenarioBCompiledServiceHarness({
      dataset,
      pageRowBound: 8,
      shardCount: 3,
      stageBarrierDelayMs: 2,
    });
    try {
      for (const accountId of ['acc-5', 'acc-7', 'acc-8']) {
        const req = {
          accountId,
          amountCents: 1500,
          profileId: 'b0-smoke',
          requestId: `w2-${accountId}`,
          workloadVersion: 'scenario-b-dynamic-investigation-v2',
        };
        const expected = evaluateScenarioBDynamicInvestigationOracle(dataset, req);
        const decision = await harness.executeDecision(req);
        assert.equal(decision.oracleDigest, expected.oracleDigest, `${accountId} oracleDigest`);
        assert.equal(decision.graphTraceDigest, expected.graphTraceDigest, `${accountId} trace`);
        const meta = decision.executionMetadata;
        const descendantFanOutGroups = (meta.bridgeTrace?.fanOutGroups || []).filter(
          (g) => g.branches.every((b) => b.originCellWorld === 'call-cell' && b.depth >= 2),
        );
        assert.ok(
          descendantFanOutGroups.length >= 1,
          `${accountId} must have at least one depth>=2 Call-Cell-originated fanOutGroup`,
        );
        assert.ok(
          descendantFanOutGroups.some((g) => g.overlappingExecutionProven === true),
          `${accountId} descendant Call Cell fan-out must prove genuine overlap`,
        );
        const depth3FromMerchant = meta.stageSpans.filter(
          (s) => s.depth === 3 && s.parentStage === 'merchant' && s.originCellWorld === 'call-cell',
        );
        assert.ok(
          depth3FromMerchant.length >= 2,
          `${accountId} depth-2 merchant Call Cell must fan out to >= 2 depth-3 children`,
        );
        for (const span of depth3FromMerchant) {
          assert.equal(typeof span.childInvocationId, 'string');
          assert.equal(typeof span.parentInvocationId, 'string');
          assert.equal(typeof span.producerNodeId, 'string');
          assert.equal(typeof span.receiverNodeId, 'string');
          assert.equal(span.terminalState, 'completed');
          assert.deepEqual(span.lifecycleStates, ['issued', 'queued', 'running', 'completed']);
        }
      }
    } finally {
      await harness.shutdown();
    }

    // Part B: Order-independent deterministic reduction under reversed branch completion delays.
    const wasm = await buildDescendantFanOutTestComponent();
    const runtime = new WasiComponentCellRuntime({
      maxParentHoldExpansionSlots: 6,
      maxSlotsPerService: 4,
    });
    const serviceId = 'descendant-determinism-svc';
    await runtime.start({
      budgets: CELL_BUDGETS,
      bytes: wasm.bytes,
      capabilities: [],
      exportName: 'run',
      serviceId,
      world: 'call-cell',
    });
    try {
      const runWithDelays = async (delayByKey, rootId) => {
        const completionOrder = [];
        const bridge = createRequestCellCallBridge({
          callCellInvoker: {
            async invoke(callRequest) {
              const args = JSON.parse(callRequest.argumentsJson);
              const delay = delayByKey[args.nodeKey] ?? 0;
              if (delay > 0) await new Promise((r) => setTimeout(r, delay));
              const childRows = args.nodeKey === 'mer-root' ?
                [makeCellRow('mer-root', 'leaf-a,leaf-b,leaf-c')] :
                [makeCellRow(args.nodeKey, '')];
              const wireId = `${callRequest.invocationId}#slot-1`;
              const subInv = Object.freeze({
                callCell: callRequest.callCellDelegation,
                deadlineMs: callRequest.deadlineMs,
                executingNodeId: `node-${args.nodeKey}`,
                invocationArgumentsJson: callRequest.argumentsJson,
                invocationBindingName: callRequest.name,
                invocationId: wireId,
                invocationServiceId: serviceId,
                securityContext: callRequest.securityContext,
              });
              const out = await runtime.invoke(
                serviceId,
                ['evaluateNode', childRows, callRequest.argumentsJson],
                () => [],
                () => {},
                () => {},
                {
                  bindingCallDelegate: ({argumentsJson, name}) =>
                    bridge.invoke({argumentsJson, invocation: subInv, name}),
                  callContext: {
                    emitBudget: 16,
                    nestedCallBudget: callRequest.callCellDelegation?.nestedCallBudget ?? 0,
                    onCallBounded: true,
                  },
                  exportName: 'run',
                  maxHostCalls: callRequest.callCellDelegation?.nestedCallBudget ?? 0,
                },
              );
              bridge.completeInvocation(wireId, {throwOnUnfinished: false});
              completionOrder.push(args.nodeKey);
              return out.value;
            },
          },
          maxFanOutConcurrency: 8,
          maxNestedCalls: 16,
          maxNestedDepth: 4,
          runtimeAccessPolicyOwner: createPolicyOwner(['descendant-svc--call--evaluate-node']),
        });
        const raw = await bridge.invoke({
          argumentsJson: JSON.stringify({nodeKey: 'mer-root'}),
          invocation: Object.freeze({
            deadlineMs: Date.now() + 30_000,
            executingNodeId: 'node-ingress',
            invocationId: rootId,
            invocationServiceId: 'gateway',
            securityContext: SECURITY_CONTEXT,
          }),
          name: 'descendant-svc--call--evaluate-node',
        });
        bridge.completeInvocation(rootId);
        return {completionOrder, raw};
      };

      const runA = await runWithDelays({'leaf-a': 35, 'leaf-b': 15, 'leaf-c': 1}, 'det-run-a');
      const runB = await runWithDelays({'leaf-a': 1, 'leaf-b': 15, 'leaf-c': 35}, 'det-run-b');
      assert.notDeepEqual(
        runA.completionOrder.slice(0, 3),
        runB.completionOrder.slice(0, 3),
        'sibling completion order actually flipped between runs',
      );
      assert.equal(
        runA.raw,
        runB.raw,
        'reduced descendant result must be byte-identical regardless of completion order',
      );
      const parsed = JSON.parse(runA.raw);
      assert.deepEqual(
        parsed.childResults.map((c) => c.nodeKey),
        ['leaf-a', 'leaf-b', 'leaf-c'],
      );
      assert.equal(parsed.observedMaxInFlight, 3);
    } finally {
      await runtime.shutdown();
    }
  });

test('W3 known-serial negative control: serial concurrency bound fails overlap admission gate',
  async () => {
    const dataset = generateScenarioBV2RiskDataset({profileId: 'b0-smoke', seed: 20261130});
    // maxFanOutConcurrency: 2 gives Request Cell slot 1 for account and
    // strictly 1 concurrency slot for account's children (serial execution!).
    const harness = await createScenarioBCompiledServiceHarness({
      dataset,
      maxFanOutConcurrency: 2,
      pageRowBound: 8,
      shardCount: 3,
      stageBarrierDelayMs: 2,
    });
    try {
      const decision = await harness.executeDecision({
        accountId: 'acc-4',
        amountCents: 1500,
        profileId: 'b0-smoke',
        requestId: 'w3-serial-control',
        workloadVersion: 'scenario-b-dynamic-investigation-v2',
      });
      const meta = decision.executionMetadata;
      assert.equal(decision.actualGraphShape, 'fan-out');
      assert.equal(meta.fanOutMaxInFlight, 1, 'serial pool caps observed concurrency to 1');
      assert.equal(meta.overlappingExecutionProven, false);
      assert.equal(hasGenuineOverlappingFanOutStageSpans(meta.stageSpans), false);

      // Verify adapter & full claim admission gate reject the serial run with SERIAL_FAN_OUT_EXECUTION
      const httpResp = buildLagrangeHttpServiceResponse(
        {
          ...decision,
          execution: {
            ...decision.execution,
            fanOutMaxInFlight: meta.fanOutMaxInFlight,
            stageSpans: meta.stageSpans,
          },
        },
        0,
        100,
        {
          artifactDigest: meta.artifactDigest,
          manifestDigest: meta.manifestDigest,
          packageId: meta.packageId,
        },
      );
      assert.equal(httpResp.executionMetadata.overlappingExecutionProven, false);
      assert.equal(httpResp.executionMetadata.fanOutMaxInFlight, 1);

      const q3Path = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        '../../data/tidb-comparison/scenario-b-q3-lab-3node-qualification.json',
      );
      const q3Evidence = JSON.parse(fsSync.readFileSync(q3Path, 'utf8'));
      const serialRun = structuredClone(q3Evidence.runRecord);
      const fanOutReq = serialRun.observations.requests.find(
        (r) => r.effectSummary?.actualGraphShape === 'fan-out',
      );
      fanOutReq.effectSummary.stageSpans = meta.stageSpans.map((s) => ({...s}));
      fanOutReq.effectSummary.fanOutMaxInFlight = meta.fanOutMaxInFlight;
      fanOutReq.effectSummary.overlappingExecutionProven = meta.overlappingExecutionProven;
      fanOutReq.effectSummary.fanOutConcurrent = false;
      fanOutReq.effectSummary.concurrencyMode = meta.concurrencyMode;
      serialRun.rawObservationsDigest = computeRunObservationsDigest(serialRun);
      const admission = evaluateBenchmarkClaimAdmission({
        campaignHeaders: new Map([
          [q3Evidence.campaignHeader.campaignId, q3Evidence.campaignHeader],
        ]),
        claim: {
          claimKey: `${serialRun.targetId}/${BENCHMARK_SCENARIO.B}/${serialRun.subkind}`,
          claimKind: CLAIM_KIND.DECISION_THROUGHPUT,
          declared: null,
          forensicReceiptIds: [],
          minDistinctHosts: 3,
          scenario: BENCHMARK_SCENARIO.B,
          subkind: serialRun.subkind,
          targetId: serialRun.targetId,
        },
        invalidations: [],
        retainedReferences: [],
        runs: [{file: 'serial-control.ndjson', run: serialRun}],
      });
      assert.equal(admission.status, CLAIM_CELL_STATUS.INVALID_MEASUREMENT);
      assert.equal(
        admission.reasons.includes(SCENARIO_B_ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION),
        true,
        `Expected ${SCENARIO_B_ADMISSION_REASON.SERIAL_FAN_OUT_EXECUTION}, got ${JSON.stringify(admission.reasons)}`,
      );
    } finally {
      await harness.shutdown();
    }
  });

test('W4a pooled lifecycle transitions (issued -> queued -> running -> completed) & cancellation',
  async () => {
    // 1. Pooled fan-out: 4 branches with maxConcurrency: 2
    const active = {count: 0, peak: 0};
    const poolBridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke(callRequest) {
          active.count += 1;
          active.peak = Math.max(active.peak, active.count);
          await new Promise((r) => setTimeout(r, 12));
          active.count -= 1;
          return JSON.stringify({id: callRequest.invocationId});
        },
      },
      maxFanOutConcurrency: 4,
      maxNestedCalls: 12,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: createPolicyOwner(),
    });
    const parentCallInv = Object.freeze({
      callCell: Object.freeze({
        delegated: true,
        maxConcurrentChildren: 4,
        maxNestedDepth: 4,
        nestedCallBudget: 12,
      }),
      deadlineMs: Date.now() + 30_000,
      executingNodeId: 'node-alpha',
      invocationBindingName: BINDING_ALPHA,
      invocationId: 'w4a-root#slot-1',
      invocationServiceId: 'svc-alpha',
      securityContext: SECURITY_CONTEXT,
    });
    const pooledRaw = await poolBridge.invoke({
      argumentsJson: JSON.stringify({
        __lagrangeFanOut: true,
        branches: [
          {arguments: {k: 1}, target: BINDING_BETA},
          {arguments: {k: 2}, target: BINDING_GAMMA},
          {arguments: {k: 3}, target: BINDING_DELTA},
          {arguments: {k: 4}, target: BINDING_BETA},
        ],
        maxConcurrency: 2,
      }),
      invocation: parentCallInv,
      name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
    });
    const pooled = JSON.parse(pooledRaw);
    assert.equal(active.peak, 2, 'pool strictly caps live concurrent branches to maxConcurrency=2');
    assert.equal(pooled.trace.maxConcurrentInFlight, 2);
    assert.equal(pooled.trace.overlappingExecutionProven, true);
    assert.equal(pooled.trace.branches.length, 4);
    for (const b of pooled.trace.branches) {
      assert.deepEqual(b.lifecycleStates, ['issued', 'queued', 'running', 'completed']);
      assert.equal(b.terminalState, 'completed');
      assert.ok(b.issuedAtMs <= b.queuedAtMs && b.queuedAtMs <= b.runningAtMs);
    }
    const firstWaveEnd = Math.min(
      pooled.trace.branches[0].endedAtMs, pooled.trace.branches[1].endedAtMs,
    );
    assert.ok(
      pooled.trace.branches[2].runningAtMs >= firstWaveEnd,
      '3rd queued branch only entered running after a slot from wave 1 completed',
    );
    poolBridge.completeInvocation('w4a-root#slot-1');

    // 2. Sibling failure cancels in-flight branch AND unstarted queued branches
    const seenSignals = [];
    let dispatchedCount = 0;
    const cancelBridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke(callRequest) {
          dispatchedCount += 1;
          seenSignals.push(callRequest.signal);
          const args = JSON.parse(callRequest.argumentsJson);
          if (args.failNow) {
            throw createCallRoutingFailure(
              CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
              'branch-2 boom',
            );
          }
          return new Promise(() => {});
        },
      },
      maxFanOutConcurrency: 4,
      maxNestedCalls: 12,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: createPolicyOwner(),
    });
    const cancelParent = Object.freeze({
      ...parentCallInv,
      invocationId: 'w4a-cancel#slot-1',
    });
    await assert.rejects(
      () => cancelBridge.invoke({
        argumentsJson: JSON.stringify({
          __lagrangeFanOut: true,
          branches: [
            {arguments: {k: 1}, target: BINDING_BETA},
            {arguments: {failNow: true, k: 2}, target: BINDING_GAMMA},
            {arguments: {k: 3}, target: BINDING_DELTA},
            {arguments: {k: 4}, target: BINDING_BETA},
          ],
          maxConcurrency: 2,
        }),
        invocation: cancelParent,
        name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
      }),
      (err) => err?.code === HOST_CALL_ERROR_CODE.TARGET_FAILED,
    );
    assert.equal(dispatchedCount, 2, 'queued branches 3 & 4 were never dispatched');
    assert.equal(seenSignals[0]?.aborted, true, 'in-flight sibling signal aborted');
    const cancelUsage = cancelBridge.completeInvocation('w4a-cancel#slot-1');
    const cancelTrace = cancelUsage.executionTrace;
    const byIndex = [...cancelTrace.branchTraces].sort((a, b) => a.branchIndex - b.branchIndex);
    assert.equal(byIndex.length, 4);
    assert.deepEqual(byIndex[0].lifecycleStates, ['issued', 'queued', 'running', 'cancelled']);
    assert.equal(byIndex[0].terminalState, 'cancelled');
    assert.deepEqual(byIndex[1].lifecycleStates, ['issued', 'queued', 'running', 'failed']);
    assert.equal(byIndex[1].terminalState, 'failed');
    for (const queuedIdx of [2, 3]) {
      assert.deepEqual(byIndex[queuedIdx].lifecycleStates, ['issued', 'queued', 'cancelled']);
      assert.equal(byIndex[queuedIdx].terminalState, 'cancelled');
      assert.equal(byIndex[queuedIdx].runningAtMs, null);
    }

    // 3. Parent AbortSignal cancels both running and queued branches cleanly
    const parentController = new AbortController();
    let abortDispatched = 0;
    const abortBridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke(callRequest) {
          abortDispatched += 1;
          if (abortDispatched === 2) {
            queueMicrotask(() => parentController.abort());
          }
          return new Promise(() => {
            callRequest.signal?.addEventListener('abort', () => {});
          });
        },
      },
      maxFanOutConcurrency: 4,
      maxNestedCalls: 12,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: createPolicyOwner(),
    });
    const abortParent = Object.freeze({
      ...parentCallInv,
      invocationId: 'w4a-abort#slot-1',
      signal: parentController.signal,
    });
    await assert.rejects(
      () => abortBridge.invoke({
        argumentsJson: JSON.stringify({
          __lagrangeFanOut: true,
          branches: [
            {arguments: {k: 1}, target: BINDING_BETA},
            {arguments: {k: 2}, target: BINDING_GAMMA},
            {arguments: {k: 3}, target: BINDING_DELTA},
          ],
          maxConcurrency: 2,
        }),
        invocation: abortParent,
        name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
      }),
      (err) => err?.code === HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
    );
    assert.equal(abortDispatched, 2);
    const abortTrace = abortBridge.completeInvocation('w4a-abort#slot-1').executionTrace;
    const queuedCancelled = abortTrace.branchTraces.find((b) => b.branchIndex === 2);
    assert.deepEqual(queuedCancelled.lifecycleStates, ['issued', 'queued', 'cancelled']);
    assert.equal(queuedCancelled.runningAtMs, null);
  });

test('W4b saturated slot pool progress, worker branches.length budget & cross-node conservation',
  async () => {
    const wasm = await buildDescendantFanOutTestComponent();

    // 1. Saturated slot pool (maxSlotsPerService: 1, maxParentHoldExpansionSlots: 3)
    // progresses without deadlocking when parent holds the sole initial slot during callFanOut.
    const runtime = new WasiComponentCellRuntime({
      maxParentHoldExpansionSlots: 3,
      maxSlotsPerService: 1,
    });
    const svcId = 'saturated-fanout-svc';
    await runtime.start({
      budgets: CELL_BUDGETS,
      bytes: wasm.bytes,
      capabilities: [],
      exportName: 'run',
      serviceId: svcId,
      world: 'call-cell',
    });
    try {
      const bridge = createRequestCellCallBridge({
        callCellInvoker: {
          async invoke(callRequest) {
            const args = JSON.parse(callRequest.argumentsJson);
            const rows = args.nodeKey === 'root-sat' ?
              [makeCellRow('root-sat', 'child-1,child-2')] :
              [makeCellRow(args.nodeKey, '')];
            const wireId = `${callRequest.invocationId}#slot-1`;
            const subInv = Object.freeze({
              callCell: callRequest.callCellDelegation,
              deadlineMs: callRequest.deadlineMs,
              executingNodeId: 'node-sat',
              invocationArgumentsJson: callRequest.argumentsJson,
              invocationBindingName: callRequest.name,
              invocationId: wireId,
              invocationServiceId: svcId,
              securityContext: callRequest.securityContext,
            });
            const out = await runtime.invoke(
              svcId,
              ['evaluateNode', rows, callRequest.argumentsJson],
              () => [],
              () => {},
              () => {},
              {
                bindingCallDelegate: ({argumentsJson, name}) =>
                  bridge.invoke({argumentsJson, invocation: subInv, name}),
                callContext: {
                  emitBudget: 8,
                  nestedCallBudget: callRequest.callCellDelegation?.nestedCallBudget ?? 0,
                  onCallBounded: true,
                },
                exportName: 'run',
                maxHostCalls: callRequest.callCellDelegation?.nestedCallBudget ?? 0,
              },
            );
            bridge.completeInvocation(wireId, {throwOnUnfinished: false});
            return out.value;
          },
        },
        maxFanOutConcurrency: 4,
        maxNestedCalls: 12,
        maxNestedDepth: 4,
        runtimeAccessPolicyOwner: createPolicyOwner(['descendant-svc--call--evaluate-node']),
      });
      const satRaw = await bridge.invoke({
        argumentsJson: JSON.stringify({nodeKey: 'root-sat'}),
        invocation: Object.freeze({
          deadlineMs: Date.now() + 30_000,
          executingNodeId: 'node-sat',
          invocationId: 'w4b-sat-root',
          invocationServiceId: 'gateway',
          securityContext: SECURITY_CONTEXT,
        }),
        name: 'descendant-svc--call--evaluate-node',
      });
      bridge.completeInvocation('w4b-sat-root');
      const satResult = JSON.parse(satRaw);
      assert.equal(satResult.deniedCode, null);
      assert.deepEqual(satResult.childResults.map((c) => c.nodeKey), ['child-1', 'child-2']);
      assert.equal(satResult.observedMaxInFlight, 2);

      // 2. Worker-side branches.length budget enforcement:
      // 4-branch callFanOut with nestedCallBudget=3 is refused inside the worker
      // BEFORE reaching the parent bridge (0 bridge invocations!).
      let bridgeHits = 0;
      const budgetOut = await runtime.invoke(
        svcId,
        [
          'evaluateNode',
          [makeCellRow('budget-probe', 'b1,b2,b3,b4')],
          JSON.stringify({nodeKey: 'budget-probe'}),
        ],
        () => [],
        () => {},
        () => {},
        {
          bindingCallDelegate: () => {
            bridgeHits += 1;
            return '{}';
          },
          callContext: {
            emitBudget: 8,
            nestedCallBudget: 3,
            onCallBounded: true,
          },
          exportName: 'run',
          maxHostCalls: 3,
        },
      );
      const budgetParsed = JSON.parse(budgetOut.value);
      assert.equal(
        budgetParsed.deniedCode,
        'budget-exhausted',
        '4-branch callFanOut must charge 4 > nestedCallBudget=3 inside worker',
      );
      assert.equal(bridgeHits, 0, 'worker blocked oversized fan-out before parent bridge');
    } finally {
      await runtime.shutdown();
    }

    // 3. Cross-node duplicate branch, ancestor cycle, and budget conservation through callFanOut
    let dispatched = 0;
    const consBridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke() {
          dispatched += 1;
          return JSON.stringify({ok: true});
        },
      },
      maxFanOutConcurrency: 4,
      maxNestedCalls: 6,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: createPolicyOwner(),
    });
    const consParent = Object.freeze({
      callCell: Object.freeze({
        ancestorSignatures: Object.freeze([
          `${BINDING_ALPHA}:${JSON.stringify({entityId: 'acc-cyc'})}`,
        ]),
        delegated: true,
        maxConcurrentChildren: 4,
        maxNestedDepth: 4,
        nestedCallBudget: 4,
      }),
      deadlineMs: Date.now() + 30_000,
      executingNodeId: 'node-beta',
      invocationArgumentsJson: JSON.stringify({entityId: 'mer-1'}),
      invocationBindingName: BINDING_BETA,
      invocationId: 'w4b-cons#slot-1',
      invocationServiceId: 'svc-beta',
      securityContext: SECURITY_CONTEXT,
    });

    // Intra-envelope duplicate branch refused before dispatch & burns 0 calls
    await assert.rejects(
      () => consBridge.invoke({
        argumentsJson: JSON.stringify({
          __lagrangeFanOut: true,
          branches: [
            {arguments: {entityId: 'dup-1'}, target: BINDING_GAMMA},
            {arguments: {entityId: 'dup-1'}, target: BINDING_GAMMA},
          ],
        }),
        invocation: consParent,
        name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
      }),
      (err) => err?.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    );
    assert.equal(dispatched, 0);

    // Ancestor cycle branch refused before dispatch & burns 0 calls
    await assert.rejects(
      () => consBridge.invoke({
        argumentsJson: JSON.stringify({
          __lagrangeFanOut: true,
          branches: [
            {arguments: {entityId: 'mer-1'}, target: BINDING_BETA},
            {arguments: {entityId: 'dev-1'}, target: BINDING_GAMMA},
          ],
        }),
        invocation: consParent,
        name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
      }),
      (err) => err?.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    );
    assert.equal(dispatched, 0);

    // Budget ceiling strictly enforced (budget 4 -> 2-way succeeds, then 3-way refused)
    await consBridge.invoke({
      argumentsJson: JSON.stringify({
        __lagrangeFanOut: true,
        branches: [
          {arguments: {entityId: 'ok-1'}, target: BINDING_GAMMA},
          {arguments: {entityId: 'ok-2'}, target: BINDING_DELTA},
        ],
      }),
      invocation: consParent,
      name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
    });
    assert.equal(dispatched, 2);
    await assert.rejects(
      () => consBridge.invoke({
        argumentsJson: JSON.stringify({
          __lagrangeFanOut: true,
          branches: [
            {arguments: {entityId: 'over-1'}, target: BINDING_GAMMA},
            {arguments: {entityId: 'over-2'}, target: BINDING_DELTA},
            {arguments: {entityId: 'over-3'}, target: BINDING_GAMMA},
          ],
        }),
        invocation: consParent,
        name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
      }),
      (err) => err?.code === HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    );
    assert.equal(dispatched, 2, 'over-budget fan-out dispatched 0 branches');
    const consUsage = consBridge.completeInvocation('w4b-cons#slot-1');
    assert.equal(consUsage.consumedCalls, 2);
    assert.equal(consUsage.executionTrace.totalAllocatedCalls, 2);
  });

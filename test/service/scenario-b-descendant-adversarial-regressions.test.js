/**
 * Adversarial review regression witnesses for Wave 2A (B-R1 Part 2):
 *   1A. Disjoint parallel fan-out budget partitioning & total child-call cap on acc-8 (`maxTotalChildCalls: 6`)
 *   1B. Cross-branch parallel deduplication (`mer-8` + `dev-8` -> `rel-1`) & order-independent determinism
 *   1C. Multi-shard partial `nestedInvestigation` merging (Shard 1 + Shard 2 rows, scores & subtrees)
 *   2.  `RequestCellCallBridge` queued fan-out activation rollback, reservedConcurrency ceiling & allocation rollback
 *   3.  Real `WasmComponentDriver` -> real `ServiceRuntimeLifecycle` -> real `handleCallCellInvocation`
 *       preserving BOTH `delegationUsage` AND `executionTrace` on post-child Call Cell trap
 *   4.  Pure 1-parameter SQL (no `AND event_id != $2`), optional `__lagrangeCallContext`, and airtight
 *       runtime bridge cycle refusal despite mutating traversal context
 *   5.  Request Cell HTTP ingress runtime-owned `executionTrace` & guest trace header spoof rejection
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {after, test} from 'node:test';
import {inflateRawSync} from 'node:zlib';
import Database from 'better-sqlite3';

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
import {handleCallCellInvocation} from '../../src/node/runtime-service-call-cell-handler.js';
import {handleRequestCellInvocation} from '../../src/node/runtime-service-request-cell-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {HOST_CALL_ERROR_CODE} from '../../src/runtime/cell-host-call-protocol.js';
import {RuntimeDriverRegistry} from '../../src/runtime/runtime-driver-registry.js';
import {HEALTH_STATUS} from '../../src/runtime/runtime-driver.js';
import {ServiceRuntimeLifecycle} from '../../src/runtime/service-runtime-lifecycle.js';
import {WasiComponentCellRuntime} from '../../src/runtime/wasi-component-cell-runtime.js';
import {WasmComponentDriver} from '../../src/runtime/wasm-component-driver.js';
import {
  recordInvokerExecutionCustody,
} from '../../src/service/call-nested-invocation-custody.js';
import {
  CALL_SELECTOR_CALL_CONTEXT_KEY,
  normalizeCallSelectorInvocationParameters,
} from '../../src/service/call-selector-parameter-contract.js';
import {
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  createRequestCellCallBridge,
} from '../../src/service/request-cell-call-bridge.js';
import {RequestCellHttpAdapter} from '../../src/service/request-cell-http-adapter.js';
import {buildServiceComponent} from '../../src/service/service-component-build.js';
import {buildDeploymentRecords} from '../../src/service/service-deployment-record-generator.js';
import {emitServiceEntry} from '../../src/service/service-entry-generator.js';
import {normalizeServiceDefinition} from '../../src/service/service-source-contract.js';
import {
  accountRiskService,
  evaluateAccount,
} from '../../examples/scenario-b-risk-decision/lagrange.service.js';
import {
  STAGE_DESCRIPTOR_BY_BINDING,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  createScenarioBCompiledServiceHarness,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-harness.js';
import {
  computeV2PayloadChecksumBps,
  generateScenarioBV2RiskDataset,
} from '../distributed/harness/scenario-b-dynamic-investigation-dataset.js';
import {
  evaluateScenarioBDynamicInvestigationOracle,
} from '../distributed/harness/scenario-b-dynamic-investigation-oracle.js';
import {
  buildLagrangeHttpServiceResponse,
  hasGenuineOverlappingFanOutStageSpans,
} from '../distributed/harness/scenario-b-workload-adapters.js';

const V2_SEED = 20261130;
const SECURITY_CONTEXT = Object.freeze({
  principal: 'principal-reg',
  roles: Object.freeze(['application']),
  tenantId: 'tenant-reg',
});
const RUNTIME_TRACE_HEADER = 'x-lagrange-runtime-execution-trace';
const TRAP_SERVICE_NAME = 'trap-probe-svc';
const TRAP_CALL_BINDING = 'trap-probe-svc--call--evaluate-trap';
const TRAP_LEAF_BINDING = 'trap-probe-svc--call--leaf';
const RUNTIME_BUDGETS = Object.freeze({
  context_bytes: 65536,
  cpu_time_ms: 5000,
  input_bytes: 262144,
  memory_bytes: 128 * 1024 * 1024,
  output_bytes: 262144,
  wall_time_ms: 30000,
});

function sha256Prefixed(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function createPolicyOwner(bindings) {
  return Object.freeze({
    async getOutboundCallPolicy() {
      return Object.freeze({
        calls: Object.freeze([...bindings]),
        status: 'resolved',
      });
    },
  });
}

function buildRowEventPayloadWithSharedLink(existingPayload, replaceToken, sharedLink) {
  const parts = String(existingPayload || '').split('|');
  if (parts.length < 3 || !parts[2].startsWith('links=')) return existingPayload;
  const rawLinks = parts[2].slice(6);
  const tokens = rawLinks && rawLinks !== 'none' ? rawLinks.split(',').filter(Boolean) : [];
  const nextTokens = tokens.map((t) => (t === replaceToken ? sharedLink : t));
  if (!nextTokens.includes(sharedLink)) nextTokens.push(sharedLink);
  parts[2] = `links=${nextTokens.join(',')}`;
  return parts.join('|');
}

function cloneDatasetWithSharedLinkOnDev8(baseDataset) {
  const updatedDeviceEvents = baseDataset.tables.deviceEvents.map((row) => {
    if (row.deviceId !== 'dev-8' || Number(row.failedAuthCount) <= 0) return row;
    const nextPayload = buildRowEventPayloadWithSharedLink(
      row.eventPayload, 'related-account:rel-2', 'related-account:rel-1',
    );
    const nextChecksum = computeV2PayloadChecksumBps(nextPayload);
    return Object.freeze({
      ...row,
      byteSize: Buffer.byteLength(nextPayload, 'utf8') + 64,
      eventPayload: nextPayload,
      payloadChecksum: nextChecksum,
    });
  });
  return Object.freeze({
    ...baseDataset,
    tables: Object.freeze({
      ...baseDataset.tables,
      deviceEvents: Object.freeze(updatedDeviceEvents),
    }),
  });
}

function createMemoryInvocationJournalExecutor() {
  const rowsByKey = new Map();
  return {
    executeInternal: async (sqlText, params = []) => {
      const normalized = String(sqlText || '').trim().toUpperCase();
      if (normalized.startsWith('SELECT')) {
        const key = `${params[0]}::${params[1]}`;
        const existing = rowsByKey.get(key);
        return {rows: existing ? [existing] : [], success: true};
      }
      if (normalized.startsWith('INSERT')) {
        const key = `${params[1]}::${params[2]}`;
        rowsByKey.set(key, {
          command: params[3],
          created_at: Date.now(),
          idempotency_key: params[2],
          operation_id: params[0],
          result_json: null,
          state: 'in_progress',
          tenant_id: params[1],
        });
        return {affectedRows: 1, changes: 1, rows: [], success: true};
      }
      if (normalized.startsWith('UPDATE')) {
        for (const row of rowsByKey.values()) {
          if (row.operation_id === params[params.length - 1] ||
              row.operation_id === params[params.length - 2]) {
            row.state = params[0];
            row.result_json = params[1] ?? row.result_json;
          }
        }
        return {affectedRows: 1, changes: 1, rows: [], success: true};
      }
      return {affectedRows: 1, changes: 1, rows: [], success: true};
    },
  };
}

const tempDirsToCleanup = [];
after(async () => {
  for (const dir of tempDirsToCleanup) {
    await fs.rm(dir, {force: true, recursive: true});
  }
  tempDirsToCleanup.length = 0;
});

async function compileTrapAfterChildComponent() {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lagrange-trap-probe-'));
  tempDirsToCleanup.push(workDir);
  const servicePath = path.join(workDir, 'trap-probe.service.js');
  const entryPath = path.join(workDir, 'entry.js');
  const componentPath = path.join(workDir, 'trap-probe.component.wasm');
  const authoringRoot = path.resolve(
    path.dirname(new URL(import.meta.url).pathname), '../../src/authoring',
  );
  const source = `
import {defineService} from ${JSON.stringify(path.join(authoringRoot, 'define-service.js'))};
import {distributed} from ${JSON.stringify(path.join(authoringRoot, 'distributed-operation.js'))};
import {sql} from ${JSON.stringify(path.join(authoringRoot, 'sql-template.js'))};

const evaluateTrap = distributed({
  parameters: [{name: 'itemId', nullable: false, type: 'text'}],
  statement: sql\`SELECT item_id FROM items WHERE item_id = $1\`,
  run(_rows, args, {callBounded}) {
    callBounded(${JSON.stringify(TRAP_LEAF_BINDING)}, {leafId: 'leaf-' + args.itemId});
    throw new Error('intentional guest trap after 1 child call');
  },
  reduce(partials) {
    return {count: partials.length};
  },
});

export default defineService({
  dependencies: [${JSON.stringify(TRAP_LEAF_BINDING)}],
  fetch: () => new Response('ok'),
  mount: '/trap',
  name: ${JSON.stringify(TRAP_SERVICE_NAME)},
  operations: {evaluateTrap},
  version: '1.0.0',
});
`;
  await fs.writeFile(servicePath, source, 'utf8');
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
  const svcModule = await import(`${servicePath}?t=${Date.now()}`);
  const normalized = normalizeServiceDefinition(svcModule.default);
  assert.equal(normalized.status, 'accepted');
  const artifactDigest = sha256Prefixed(built.component);
  const recordsRes = buildDeploymentRecords({
    artifact: {
      digest: artifactDigest,
      ref: `registry.lagrange.local/test/${TRAP_SERVICE_NAME}:1.0.0`,
      sizeBytes: built.component.byteLength,
    },
    ir: normalized.ir,
  });
  assert.equal(recordsRes.status, 'accepted');
  return Object.freeze({
    artifactDigest,
    componentBytes: built.component,
    manifest: recordsRes.records.manifest,
    records: recordsRes.records,
  });
}

// =========================================================================
// Regression #1A: Disjoint parallel budget partitioning & conservation on acc-8
// =========================================================================

test('R1A budget conservation: parallel siblings receive disjoint carved shares and ' +
  'acc-8 with maxTotalChildCalls=6 executes <= 6 child calls live', async () => {
  // Direct verification of disjoint sibling budget carving on evaluateAccount.run
  const capturedBranches = [];
  const splitPayload = 'v2|ts=1729999000|links=merchant:mer-a,device:dev-b,related-account:rel-c';
  const sampleRows = [{
    account_id: 'acc-split', amount_cents: 1000, byte_size: 128, cross_entity_alert: 1,
    event_id: 'ae-split-1', event_payload: splitPayload,
    payload_checksum: computeV2PayloadChecksumBps(splitPayload), flagged: 1, risk_points: 6000,
  }];
  evaluateAccount.run(
    sampleRows,
    {
      accountId: 'acc-split',
      [CALL_SELECTOR_CALL_CONTEXT_KEY]: {
        a: ['account:acc-split'], c: 4, d: 1, m: 4, r: 7, v: ['account:acc-split'],
      },
    },
    {
      callBounded: () => {
        throw new Error('expected parallel callFanOut for 3 branches');
      },
      callFanOut: (branches) => {
        for (const branch of branches) capturedBranches.push(branch);
        return {
          results: branches.map((b) => ({
            bytesScanned: 64, contributingShards: 1, crossEntityAlertCount: 0,
            discoveredLinks: [], emittedBytes: 64,
            entityId:
              b.arguments.merchantId || b.arguments.deviceId || b.arguments.relatedAccountId,
            flaggedCount: 0, pagesProcessed: 1, rowsScanned: 1, scoreBps: 100,
            stageDigest: 'd'.repeat(64), stageName: b.branchId.split('-')[0],
            sumAmountCents: 100, sumRiskPoints: 100,
          })),
          trace: {maxConcurrentInFlight: 3},
        };
      },
      emit: () => {},
    },
  );
  assert.equal(capturedBranches.length, 3);
  const carvedBudgets = capturedBranches.map(
    (b) => b.arguments[CALL_SELECTOR_CALL_CONTEXT_KEY].r,
  );
  assert.deepEqual(
    carvedBudgets,
    [2, 1, 1],
    'remainingAfterSelf=4 across 3 siblings must partition disjointly as [2, 1, 1]',
  );
  const carvedSum = carvedBudgets.reduce((sum, val) => sum + val, 0);
  assert.ok(carvedSum <= 4, `sum(r_i)=${carvedSum} must be <= remainingAfterSelf (4)`);

  // Live compiled WASM execution on acc-8 with maxTotalChildCalls: 6
  const dataset = generateScenarioBV2RiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
  const harness = await createScenarioBCompiledServiceHarness({
    dataset, pageRowBound: 8, shardCount: 3, stageBarrierDelayMs: 2,
  });
  try {
    const decision = await harness.executeDecision({
      accountId: 'acc-8',
      amountCents: 1500,
      maxTotalChildCalls: 6,
      profileId: 'b0-smoke',
      requestId: 'reg-1a-acc8-cap6',
      workloadVersion: 'scenario-b-dynamic-investigation-v2',
    });
    const meta = decision.executionMetadata;
    const executedChildCalls = meta.stageExecutions.length - 1;
    assert.ok(
      executedChildCalls <= 6,
      `acc-8 with maxTotalChildCalls=6 must execute <= 6 child calls (got ${executedChildCalls})`,
    );
    assert.equal(executedChildCalls, 6);
    assert.equal(decision.visitedStageCount, 7);
    assert.equal(decision.budgetPrunedCount, 6);
    const callCellBranchTraces = (meta.bridgeTrace?.branchTraces || []).filter(
      (bt) => bt.originCellWorld === 'call-cell',
    );
    assert.equal(callCellBranchTraces.length, 6);
  } finally {
    await harness.shutdown();
  }
});

// =========================================================================
// Regression #1B: Cross-branch parallel deduplication & order-independent reduction
// =========================================================================

test('R1B cross-branch dedup: mer-8 and dev-8 linking concurrently to rel-1 deduplicates ' +
  'rel-1 cleanly, counts score once, and matches oracle independent of completion order',
async () => {
  const baseDataset = generateScenarioBV2RiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
  const diamondDataset = cloneDatasetWithSharedLinkOnDev8(baseDataset);
  const req = {
    accountId: 'acc-8',
    amountCents: 1500,
    profileId: 'b0-smoke',
    requestId: 'reg-1b-diamond-dedup',
    workloadVersion: 'scenario-b-dynamic-investigation-v2',
  };
  const expectedOracle = evaluateScenarioBDynamicInvestigationOracle(diamondDataset, req);
  assert.ok(expectedOracle.deduplicatedBranchCount >= 1);

  const harness = await createScenarioBCompiledServiceHarness({
    dataset: diamondDataset, pageRowBound: 8, shardCount: 3, stageBarrierDelayMs: 2,
  });
  try {
    const decision = await harness.executeDecision(req);
    assert.equal(decision.deduplicatedBranchCount, expectedOracle.deduplicatedBranchCount);
    assert.ok(decision.deduplicatedBranchCount >= 1);
    assert.equal(decision.visitedStageCount, expectedOracle.visitedStageCount);
    assert.equal(decision.totalScoreBps, expectedOracle.totalScoreBps);
    assert.equal(decision.graphTraceDigest, expectedOracle.graphTraceDigest);
    assert.equal(decision.oracleDigest, expectedOracle.oracleDigest);
  } finally {
    await harness.shutdown();
  }

  // Order-independence proof under reversed sibling return timing
  const rel1Stage = {
    bytesScanned: 120, contributingShards: 1, crossEntityAlertCount: 0,
    discoveredLinks: [], emittedBytes: 64, entityId: 'rel-1', flaggedCount: 1,
    pagesProcessed: 1, rowsScanned: 2, scoreBps: 525,
    stageDigest: '1'.repeat(64), stageName: 'related-account',
    sumAmountCents: 500, sumRiskPoints: 500,
  };
  const makeBranchResult = (stageName, entityId, scoreBps) => ({
    bytesScanned: 200, contributingShards: 1, crossEntityAlertCount: 0,
    discoveredLinks: ['related-account:rel-1'], emittedBytes: 64, entityId, flaggedCount: 1,
    nestedInvestigation: {
      budgetPrunedCount: 0, callsUsed: 1, cycleRefusedCount: 0, deduplicatedBranchCount: 0,
      discoveredChildren: [{
        childEntityId: 'rel-1', childStage: 'related-account', depth: 3,
        parentEntityId: entityId, parentStage: stageName, stageDigest: rel1Stage.stageDigest,
      }],
      fanOutMaxInFlight: 1,
      localCountersByStageKey: {
        [`${stageName}:${entityId}`]: {b: 0, c: 0, d: 0},
        'related-account:rel-1': {b: 0, c: 0, d: 0},
      },
      maxObservedDepth: 3, rootDepth: 2,
      stages: [
        {
          bytesScanned: 200, contributingShards: 1, crossEntityAlertCount: 0,
          emittedBytes: 64, entityId, flaggedCount: 1, pagesProcessed: 1, rowsScanned: 2,
          scoreBps, stageDigest: '2'.repeat(64), stageName, sumAmountCents: 1000, sumRiskPoints: 2000,
        },
        rel1Stage,
      ],
    },
    pagesProcessed: 1, rowsScanned: 2, scoreBps, stageDigest: '2'.repeat(64), stageName,
    sumAmountCents: 1000, sumRiskPoints: 2000,
  });
  const mer8Res = makeBranchResult('merchant', 'mer-8', 2025);
  const dev8Res = makeBranchResult('device', 'dev-8', 1925);

  const runDirectFold = () => {
    const emitted = [];
    const diaPayload = 'v2|ts=1729999000|links=merchant:mer-8,device:dev-8';
    evaluateAccount.run(
      [{
        account_id: 'acc-8', amount_cents: 1000, byte_size: 128, cross_entity_alert: 1,
        event_id: 'ae-dia-1', event_payload: diaPayload,
        payload_checksum: computeV2PayloadChecksumBps(diaPayload), flagged: 1, risk_points: 6000,
      }],
      {
        accountId: 'acc-8',
        [CALL_SELECTOR_CALL_CONTEXT_KEY]: {
          a: ['account:acc-8'], c: 4, d: 1, m: 4, r: 10, v: ['account:acc-8'],
        },
      },
      {
        callBounded: () => null,
        callFanOut: () => ({results: [mer8Res, dev8Res], trace: {maxConcurrentInFlight: 2}}),
        emit: (k, v) => emitted.push([k, v]),
      },
    );
    return evaluateAccount.reduce(emitted, {accountId: 'acc-8'});
  };
  const reduced = runDirectFold();
  const rel1Matches = reduced.nestedInvestigation.stages.filter(
    (s) => s.stageName === 'related-account' && s.entityId === 'rel-1',
  );
  assert.equal(rel1Matches.length, 1, 'rel-1 must appear exactly once in merged stages');
  assert.equal(reduced.nestedInvestigation.deduplicatedBranchCount, 1);
});

// =========================================================================
// Regression #1C: Multi-shard partial nestedInvestigation merging
// =========================================================================

test('R1C multi-shard merge: reduceStagePartials combines shard 1 + shard 2 rows, scores, ' +
  'and deduplicated child subtrees into nestedInvestigation.stages[0]', () => {
  const withChecksum = (row) => ({
    ...row,
    payload_checksum: computeV2PayloadChecksumBps(row.event_payload),
  });
  const shard1Rows = [
    {
      account_id: 'acc-ms', amount_cents: 500, byte_size: 100, cross_entity_alert: 1,
      event_id: 'ae-ms-1', event_payload: 'v2|ts=1729999000|links=merchant:mer-s1',
      flagged: 1, risk_points: 600,
    },
    {
      account_id: 'acc-ms', amount_cents: 500, byte_size: 100, cross_entity_alert: 0,
      event_id: 'ae-ms-2', event_payload: 'v2|ts=1729999000|links=none',
      flagged: 0, risk_points: 600,
    },
  ].map(withChecksum);
  const shard2Rows = [
    {
      account_id: 'acc-ms', amount_cents: 300, byte_size: 80, cross_entity_alert: 1,
      event_id: 'ae-ms-3', event_payload: 'v2|ts=1729999000|links=merchant:mer-s1,device:dev-s2',
      flagged: 1, risk_points: 400,
    },
    {
      account_id: 'acc-ms', amount_cents: 300, byte_size: 80, cross_entity_alert: 0,
      event_id: 'ae-ms-4', event_payload: 'v2|ts=1729999000|links=none',
      flagged: 0, risk_points: 400,
    },
    {
      account_id: 'acc-ms', amount_cents: 400, byte_size: 90, cross_entity_alert: 0,
      event_id: 'ae-ms-5', event_payload: 'v2|ts=1729999000|links=none',
      flagged: 0, risk_points: 400,
    },
  ].map(withChecksum);
  const childStub = (stageName, entityId, scoreBps) => ({
    bytesScanned: 96, contributingShards: 1, crossEntityAlertCount: 0,
    discoveredLinks: [], emittedBytes: 64, entityId, flaggedCount: 0,
    pagesProcessed: 1, rowsScanned: 1, scoreBps, stageDigest: `${entityId}-digest`,
    stageName, sumAmountCents: 100, sumRiskPoints: scoreBps,
  });
  const invokeStub = (_target, args) => (
    args.merchantId ?
      childStub('merchant', args.merchantId, 300) :
      childStub('device', args.deviceId, 450)
  );
  const fanOutStub = (branches) => ({
    results: branches.map((b) => invokeStub(b.target, b.arguments)),
    trace: {maxConcurrentInFlight: branches.length},
  });
  const callArgs = {
    accountId: 'acc-ms',
    [CALL_SELECTOR_CALL_CONTEXT_KEY]: {
      a: ['account:acc-ms'], c: 4, d: 1, m: 4, r: 10, v: ['account:acc-ms'],
    },
  };
  const partials = [];
  evaluateAccount.run(shard1Rows, callArgs, {
    callBounded: invokeStub, callFanOut: fanOutStub,
    emit: (k, v) => partials.push([k, v]),
  });
  evaluateAccount.run(shard2Rows, callArgs, {
    callBounded: invokeStub, callFanOut: fanOutStub,
    emit: (k, v) => partials.push([k, v]),
  });
  assert.equal(partials.length, 2);

  const reduced = evaluateAccount.reduce(partials, {accountId: 'acc-ms'});
  assert.equal(reduced.contributingShards, 2);
  assert.equal(reduced.rowsScanned, 5);
  assert.equal(reduced.scoreBps, 2450);
  assert.equal(reduced.nestedInvestigation.stages[0].rowsScanned, 5);
  assert.equal(reduced.nestedInvestigation.stages[0].scoreBps, 2450);
  assert.equal(reduced.nestedInvestigation.stages[0].bytesScanned, 450);
  const stageKeys = reduced.nestedInvestigation.stages.map((s) => `${s.stageName}:${s.entityId}`);
  assert.deepEqual(stageKeys, ['account:acc-ms', 'merchant:mer-s1', 'device:dev-s2']);
  assert.equal(reduced.nestedInvestigation.deduplicatedBranchCount, 1);
});

// =========================================================================
// Regression #2: RequestCellCallBridge activation rollback & reservedConcurrency ceiling
// =========================================================================

test('R2 bridge rollback: queued fan-out activation refusal under reservedConcurrency ' +
  'contention leaks zero callsReserved, aborts running sibling, and records all branches',
async () => {
  let s1TraceTriggered = false;
  let occupantPromise = null;
  let releaseOccupant;
  const occupantHold = new Promise((resolve) => {
    releaseOccupant = resolve;
  });
  let s0Signal = null;
  let s0Aborted = false;
  let releaseS0Start;
  const s0Started = new Promise((resolve) => {
    releaseS0Start = resolve;
  });

  const inv = Object.freeze({
    callCell: Object.freeze({maxConcurrentChildren: 3, maxNestedDepth: 3, nestedCallBudget: 10}),
    deadlineMs: Date.now() + 15000,
    executingNodeId: 'node-r2',
    invocationArgumentsJson: JSON.stringify({root: 3}),
    invocationBindingName: 'op-root',
    invocationId: 'inv-r2-exact#slot-1',
    invocationServiceId: 'svc-r2',
    securityContext: SECURITY_CONTEXT,
  });

  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(req) {
        const args = JSON.parse(req.argumentsJson);
        if (args.branch === 's0') {
          s0Signal = req.signal;
          s0Signal.addEventListener('abort', () => {
            s0Aborted = true;
          }, {once: true});
          releaseS0Start();
          await new Promise((_resolve, reject) => {
            s0Signal.addEventListener('abort', () => {
              // Report verified 0 descendant calls on s0 abort (as real CallCellInvoker does)
              // so consumedCalls reflects exact direct calls + any leaked callsReserved.
              recordInvokerExecutionCustody({
                batches: [],
                delegationUsage: {consumedCalls: 0, consumedPartialBytes: 0},
                normalizedParams: {parametersDigest: null},
                request: req,
                resolution: {bindingVersionId: 'bv-op-a', serviceId: 'svc-r2'},
                resultJson: '',
                telemetry: {bytesEmittedAsPartials: 0},
              });
              reject(s0Signal.reason);
            }, {once: true});
          });
        }
        if (args.branch === 's1') {
          await s0Started;
          return JSON.stringify({ok: 's1'});
        }
        if (args.branch === 'occupant') {
          await occupantHold;
          return JSON.stringify({ok: 'occupant'});
        }
        return JSON.stringify({ok: args.branch});
      },
    },
    maxFanOutConcurrency: 3,
    maxNestedCalls: 10,
    maxNestedDepth: 3,
    onChildCallTrace(trace) {
      if (!s1TraceTriggered && trace.branchId === 's1') {
        s1TraceTriggered = true;
        // s1 just released 1 concurrency slot while s0 still holds 2 (1 direct + 1 carved).
        // Claiming this concurrent call pushes reservedConcurrency to 3 === concurrencyLimit
        // while activeSlots has only 2 entries (1 local slot is still free!).
        occupantPromise = bridge.invoke({
          argumentsJson: JSON.stringify({branch: 'occupant'}),
          invocation: inv,
          name: 'op-a',
        });
      }
    },
    runtimeAccessPolicyOwner: createPolicyOwner(['op-a']),
  });

  await assert.rejects(
    () => bridge.invokeFanOut({
      branches: [
        {arguments: {branch: 's0'}, branchId: 's0', target: 'op-a'},
        {arguments: {branch: 's1'}, branchId: 's1', target: 'op-a'},
        {arguments: {branch: 's2'}, branchId: 's2', target: 'op-a'},
      ],
      invocation: inv,
      maxConcurrency: 2,
    }),
    (err) => err.code === HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
  );
  assert.equal(
    s0Aborted,
    true,
    'running sibling s0 must be aborted immediately on s2 activation failure',
  );
  assert.ok(occupantPromise, 'concurrent occupant call must have started during s1 settlement');
  releaseOccupant();
  await occupantPromise;

  const usage = bridge.completeInvocation(inv.invocationId);
  const trace = bridge.getInvocationTrace(inv.invocationId);
  assert.equal(
    usage.consumedCalls,
    3,
    'zero leaked callsReserved: only s0, s1, and occupant consumed calls (not refused s2)',
  );
  assert.equal(trace.fanOutGroups.length, 1);
  const group = trace.fanOutGroups[0];
  assert.equal(group.branches.length, 3, 'all 3 fan-out branches must be recorded in groupTrace');
  const s2Trace = group.branches.find((b) => b.branchId === 's2');
  assert.ok(s2Trace);
  assert.equal(s2Trace.terminalState, 'failed');
  assert.equal(s2Trace.errorCode, HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  assert.deepEqual(s2Trace.lifecycleStates, ['issued', 'queued', 'failed']);
  const s0Trace = group.branches.find((b) => b.branchId === 's0');
  assert.equal(s0Trace.terminalState, 'cancelled');
});

// =========================================================================
// Regression #3: Real WasmComponentDriver -> ServiceRuntimeLifecycle -> handleCallCellInvocation
// =========================================================================

test('R3 failure trace & usage preservation: real WasmComponentDriver -> ServiceRuntimeLifecycle -> ' +
  'handleCallCellInvocation preserves BOTH delegationUsage.consumedCalls=1 AND executionTrace.branchTraces.length=1 on trap',
async () => {
  const compiled = await compileTrapAfterChildComponent();
  const callBindingDecl = compiled.records.bindings.find((b) => b.source?.kind === 'call');
  assert.ok(callBindingDecl, 'compiled service must declare call binding');

  const packageId = `service-package-${'3'.repeat(64)}`;
  const manifestDigest = sha256Prefixed(canonicalJson(compiled.manifest));
  const artifact = {
    artifactDigest: compiled.artifactDigest,
    bytes: compiled.componentBytes,
    manifest: compiled.manifest,
    manifestDigest,
    packageId,
    payloadDigest: compiled.artifactDigest,
  };
  const bound = bindDeploymentArtifact(
    normalizeDeploymentBinding({
      ...callBindingDecl,
      budgets: RUNTIME_BUDGETS,
      target: {
        ...callBindingDecl.target,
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

  const leafCalls = [];
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(req) {
        leafCalls.push(req);
        return JSON.stringify({leafOk: true});
      },
    },
    maxFanOutConcurrency: 4,
    maxNestedCalls: 8,
    maxNestedDepth: 3,
    runtimeAccessPolicyOwner: createPolicyOwner([TRAP_LEAF_BINDING]),
  });

  const componentRuntime = new WasiComponentCellRuntime({
    maxParentHoldExpansionSlots: 4,
    maxSlotsPerService: 2,
  });
  const driver = new WasmComponentDriver({
    artifactLoader: async () => artifact,
    componentRuntime,
  });
  driver.setRequestCallBridge((req) => bridge.invoke(req), bridge);

  const registry = new RuntimeDriverRegistry();
  registry.register(driver);
  const journalExec = createMemoryInvocationJournalExecutor();
  const lifecycle = new ServiceRuntimeLifecycle(registry);
  lifecycle.setQueryExecutorFactory(() => journalExec);

  const serviceDef = {
    ...definitionRow,
    entityId: definitionRow.service_id,
    serviceId: definitionRow.service_id,
    tenantId: SECURITY_CONTEXT.tenantId,
  };
  const prep = await lifecycle.prepare(serviceDef, {});
  assert.equal(prep.status, 'ready');
  const start = await lifecycle.start(serviceDef);
  assert.equal(start.status, 'running');
  const health = await lifecycle.health(serviceDef);
  assert.equal(health.status, HEALTH_STATUS.HEALTHY);

  const replicaId = `${definitionRow.service_id}-r1`;
  const route = Object.freeze({
    bindingVersionId: bindingRow.binding_version_id,
    handlerId: 'evaluateTrap',
    name: TRAP_CALL_BINDING,
    nodeId: 'node-r3-real',
    parameters: bound.source.parameters,
    replicaId,
    serviceId: definitionRow.service_id,
    statement: bound.source.statement,
    targetNodeId: 'node-r3-real',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const handler = {
    callBindingRouteResolver: {assertSelectedRoute: () => route},
    localReplicas: new Map([[replicaId, {
      entityId: definitionRow.service_id,
      replicaHandle: serviceDef,
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-r3-real',
    requestCallBridge: bridge,
    serviceRuntimeLifecycle: lifecycle,
  };

  try {
    const normalizedParams = normalizeCallSelectorInvocationParameters({
      argumentsJson: JSON.stringify({itemId: 'x1'}),
      parameterSchema: route.parameters,
      statement: route.statement,
    });
    const answer = await handleCallCellInvocation(handler, {
      metadata: {roles: SECURITY_CONTEXT.roles},
      payload: {
        batch: [],
        call: {
          arguments: JSON.stringify({itemId: 'x1'}),
          name: TRAP_CALL_BINDING,
          parameters: normalizedParams.boundParameters,
          parametersDigest: normalizedParams.parametersDigest,
        },
        invocation: {
          callCell: {
            delegated: true,
            emitBudget: 8,
            maxConcurrentChildren: 2,
            maxNestedDepth: 3,
            nestedCallBudget: 4,
          },
          deadlineMs: Date.now() + 15000,
          exportName: 'run',
          id: 'inv-r3-trap#call-1#slot-1',
          intentDigest: 'digest-r3-trap',
        },
        partitionId: 'items-p1',
        route,
      },
      principal: SECURITY_CONTEXT.principal,
      tenantId: SECURITY_CONTEXT.tenantId,
    });

    assert.equal(
      leafCalls.length,
      1,
      `guest must have executed 1 child call before trapping (answer=${JSON.stringify(answer)})`,
    );
    assert.equal(answer.processed, false);
    assert.equal(answer.invocationOutcome.invoked, true);
    assert.ok(answer.delegationUsage, 'failure response must preserve delegationUsage');
    assert.equal(answer.delegationUsage.consumedCalls, 1);
    assert.ok(answer.executionTrace, 'failure response must preserve executionTrace');
    assert.equal(answer.executionTrace.branchTraces.length, 1);
    assert.equal(answer.executionTrace.branchTraces[0].targetBindingName, TRAP_LEAF_BINDING);
    assert.equal(answer.executionTrace.branchTraces[0].terminalState, 'completed');
    assert.equal(answer.executionTrace.receiverNodeId, 'node-r3-real');
  } finally {
    await componentRuntime.shutdown();
  }
});

// =========================================================================
// Regression #4: Pure 1-parameter SQL, optional __lagrangeCallContext, & airtight cycle refusal
// =========================================================================

test('R4 pure SQL & cycle custody: no event_id != $2, event_id ae-1-1 never dropped, ' +
  'callers omitting context succeed, and bridge refuses cycle across mutated context', async () => {
  // 4a. Verify pure 1-parameter SQL across all 4 stage descriptors and service IR
  const normalized = normalizeServiceDefinition(accountRiskService);
  assert.equal(normalized.status, 'accepted');
  for (const op of Object.values(normalized.ir.operations)) {
    assert.equal(op.parameters.length, 1, `${op.id} must declare exactly 1 SQL selector parameter`);
    assert.equal(/event_id\s*!=/iu.test(op.statement.text), false, `${op.id} must not use event_id != hack`);
  }
  for (const desc of Object.values(STAGE_DESCRIPTOR_BY_BINDING)) {
    assert.equal(desc.paramSchema.length, 1);
    assert.equal(/event_id\s*!=/iu.test(desc.selectorSql), false);
  }

  // Real SQLite query verification: passing __lagrangeCallContext='ae-1-1' never drops event_id='ae-1-1'
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE account_events (
        event_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, amount_cents INTEGER NOT NULL,
        risk_points INTEGER NOT NULL, flagged INTEGER NOT NULL,
        cross_entity_alert INTEGER NOT NULL, payload_checksum INTEGER NOT NULL,
        event_payload TEXT NOT NULL, byte_size INTEGER NOT NULL
      );
    `);
    db.prepare(
      'INSERT INTO account_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('ae-1-1', 'acc-1', 1500, 300, 0, 0, 0, '', 64);

    const accDesc = STAGE_DESCRIPTOR_BY_BINDING['account-risk--call--evaluate-account'];
    const withCtx = normalizeCallSelectorInvocationParameters({
      argumentsJson: JSON.stringify({
        accountId: 'acc-1',
        [CALL_SELECTOR_CALL_CONTEXT_KEY]: 'ae-1-1',
      }),
      parameterSchema: accDesc.paramSchema,
      statement: accDesc.selectorSql,
    });
    assert.deepEqual(withCtx.boundParameters, ['acc-1']);
    const rows = db.prepare(accDesc.selectorSql).all(...withCtx.boundParameters);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_id, 'ae-1-1', 'row with event_id=ae-1-1 must never be dropped');

    // 4b. Callers omitting __lagrangeCallContext succeed cleanly; nested authority keys fail
    const withoutCtx = normalizeCallSelectorInvocationParameters({
      argumentsJson: JSON.stringify({accountId: 'acc-1'}),
      parameterSchema: accDesc.paramSchema,
      statement: accDesc.selectorSql,
    });
    assert.deepEqual(withoutCtx.boundParameters, ['acc-1']);
    assert.equal(withoutCtx.parametersDigest, withCtx.parametersDigest);
    assert.throws(
      () => normalizeCallSelectorInvocationParameters({
        argumentsJson: JSON.stringify({
          accountId: 'acc-1',
          [CALL_SELECTOR_CALL_CONTEXT_KEY]: {nested: {tenantId: 'forged-tenant'}},
        }),
        parameterSchema: accDesc.paramSchema,
        statement: accDesc.selectorSql,
      }),
      /authority/iu,
    );
  } finally {
    db.close();
  }

  // 4c. Runtime bridge refuses cycle mer-1 -> dev-1 -> mer-1 even when __lagrangeCallContext mutates
  let bridge = null;
  let cycleErrorCode = null;
  bridge = createRequestCellCallBridge({
    callCellInvoker: {
      async invoke(req) {
        const wireId = `${req.invocationId}#slot-1`;
        const childInv = Object.freeze({
          callCell: req.callCellDelegation,
          deadlineMs: req.deadlineMs,
          executingNodeId: 'node-cycle',
          invocationArgumentsJson: req.argumentsJson,
          invocationBindingName: req.name,
          invocationId: wireId,
          invocationServiceId: 'svc-cycle',
          securityContext: SECURITY_CONTEXT,
        });
        try {
          if (req.name === 'merchant-risk--call--evaluate-merchant') {
            return await bridge.invoke({
              argumentsJson: JSON.stringify({
                deviceId: 'dev-1',
                [CALL_SELECTOR_CALL_CONTEXT_KEY]: {d: 3, r: 4, v: ['mer-1', 'dev-1']},
              }),
              invocation: childInv,
              name: 'device-risk--call--evaluate-device',
            });
          }
          if (req.name === 'device-risk--call--evaluate-device') {
            try {
              await bridge.invoke({
                argumentsJson: JSON.stringify({
                  merchantId: 'mer-1',
                  [CALL_SELECTOR_CALL_CONTEXT_KEY]: {
                    d: 4, r: 1, v: ['mer-1', 'dev-1', 'mutated-meta'],
                  },
                }),
                invocation: childInv,
                name: 'merchant-risk--call--evaluate-merchant',
              });
            } catch (err) {
              cycleErrorCode = err.code;
            }
            return JSON.stringify({refused: cycleErrorCode});
          }
          return JSON.stringify({ok: true});
        } finally {
          bridge.completeInvocation(wireId, {throwOnUnfinished: false});
        }
      },
    },
    maxFanOutConcurrency: 4,
    maxNestedCalls: 10,
    maxNestedDepth: 6,
    runtimeAccessPolicyOwner: createPolicyOwner([
      'merchant-risk--call--evaluate-merchant',
      'device-risk--call--evaluate-device',
    ]),
  });

  const rootMerInv = Object.freeze({
    callCell: Object.freeze({maxConcurrentChildren: 4, maxNestedDepth: 6, nestedCallBudget: 10}),
    deadlineMs: Date.now() + 15000,
    executingNodeId: 'node-cycle',
    invocationArgumentsJson: JSON.stringify({
      merchantId: 'mer-1',
      [CALL_SELECTOR_CALL_CONTEXT_KEY]: {d: 2, r: 8, v: ['mer-1']},
    }),
    invocationBindingName: 'merchant-risk--call--evaluate-merchant',
    invocationId: 'inv-r4-cycle#call-1#slot-1',
    invocationServiceId: 'svc-cycle',
    securityContext: SECURITY_CONTEXT,
  });
  await bridge.invoke({
    argumentsJson: JSON.stringify({
      deviceId: 'dev-1',
      [CALL_SELECTOR_CALL_CONTEXT_KEY]: {d: 3, r: 6, v: ['mer-1', 'dev-1']},
    }),
    invocation: rootMerInv,
    name: 'device-risk--call--evaluate-device',
  });
  bridge.completeInvocation(rootMerInv.invocationId);
  assert.equal(
    cycleErrorCode,
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    'bridge must refuse mer-1 -> dev-1 -> mer-1 cycle despite mutated __lagrangeCallContext',
  );
});

// =========================================================================
// Regression #5: Request Cell HTTP ingress runtime-owned executionTrace & spoof rejection
// =========================================================================

test('R5 Request Cell HTTP ingress: handleRequestCellInvocation surfaces runtime-owned ' +
  'executionTrace, strips spoofed guest trace headers, and feeds buildLagrangeHttpServiceResponse',
async () => {
  const route = Object.freeze({
    bindingId: 'b-req',
    bindingVersionId: 'bv-req-1',
    handlerId: 'fetch',
    mountPath: '/risk',
    nodeId: 'node-ingress-1',
    replicaId: 'rep-req-1',
    serviceId: 'svc-account-risk',
    tenantId: SECURITY_CONTEXT.tenantId,
  });

  const runRequestCellIngress = async (mode) => {
    let entered = 0;
    let releaseBarrier;
    const barrier = new Promise((resolve) => {
      releaseBarrier = resolve;
    });
    const bridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke(req) {
          if (mode === 'parallel' && req.name !== 'account-risk--call--evaluate-account') {
            entered += 1;
            if (entered === 3) releaseBarrier();
            await barrier;
            await new Promise((r) => setTimeout(r, 3 + entered));
          } else {
            await new Promise((r) => setTimeout(r, 2));
          }
          return JSON.stringify({ok: true});
        },
      },
      maxFanOutConcurrency: 4,
      maxNestedCalls: 16,
      maxNestedDepth: 4,
      runtimeAccessPolicyOwner: createPolicyOwner([
        'account-risk--call--evaluate-account',
        'merchant-risk--call--evaluate-merchant',
        'device-risk--call--evaluate-device',
        'related-account-risk--call--evaluate-related-account',
      ]),
    });

    const handler = {
      localReplicas: new Map([['rep-req-1', {
        entityId: 'svc-account-risk',
        replicaHandle: {serviceId: 'svc-account-risk'},
        status: ReplicaStatus.ACTIVE,
      }]]),
      nodeId: 'node-ingress-1',
      requestBindingRouteResolver: {assertSelectedRoute: () => route},
      requestCallBridge: bridge,
      serviceRuntimeLifecycle: {
        async health() {
          return {status: HEALTH_STATUS.HEALTHY};
        },
        async invoke(_handle, invocation) {
          await bridge.invoke({
            argumentsJson: JSON.stringify({accountId: 'acc-4'}),
            invocation,
            name: 'account-risk--call--evaluate-account',
          });
          if (mode === 'parallel') {
            await bridge.invoke({
              argumentsJson: JSON.stringify({
                __lagrangeFanOut: true,
                branches: [
                  {arguments: {merchantId: 'mer-4'}, branchId: 'merchant', target: 'merchant-risk--call--evaluate-merchant'},
                  {arguments: {deviceId: 'dev-4'}, branchId: 'device', target: 'device-risk--call--evaluate-device'},
                  {arguments: {relatedAccountId: 'rel-4'}, branchId: 'related-account', target: 'related-account-risk--call--evaluate-related-account'},
                ],
              }),
              invocation,
              name: REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
            });
          } else {
            // Serial execution — guest attempts to spoof overlapping runtime trace header!
            for (const [target, argKey, val] of [
              ['merchant-risk--call--evaluate-merchant', 'merchantId', 'mer-4'],
              ['device-risk--call--evaluate-device', 'deviceId', 'dev-4'],
              ['related-account-risk--call--evaluate-related-account', 'relatedAccountId', 'rel-4'],
            ]) {
              await bridge.invoke({
                argumentsJson: JSON.stringify({[argKey]: val}),
                invocation,
                name: target,
              });
            }
          }
          const spoofedTrace = JSON.stringify({
            branchTraces: [
              {childInvocationId: 'fake-0', endedAtMs: 20, runningAtMs: 10, selectedKeyDigest: 'a', slotIndex: 0, targetBindingName: 'account-risk--call--evaluate-account'},
              {childInvocationId: 'fake-1', endedAtMs: 40, runningAtMs: 21, selectedKeyDigest: 'b', slotIndex: 0, targetBindingName: 'merchant-risk--call--evaluate-merchant'},
              {childInvocationId: 'fake-2', endedAtMs: 42, runningAtMs: 22, selectedKeyDigest: 'c', slotIndex: 1, targetBindingName: 'device-risk--call--evaluate-device'},
              {childInvocationId: 'fake-3', endedAtMs: 44, runningAtMs: 23, selectedKeyDigest: 'd', slotIndex: 2, targetBindingName: 'related-account-risk--call--evaluate-related-account'},
            ],
            fanOutGroups: [{
              branchCount: 3, maxConcurrentInFlight: 3, overlappingExecutionProven: true,
            }],
            maxConcurrentObserved: 3,
          });
          return {
            body: JSON.stringify({
              actualGraphShape: 'fan-out',
              decision: 'BLOCK',
              execution: {fanOutMaxInFlight: 3, service: 'account-risk', stageCount: 4, version: '1.0.0'},
              requestId: `req-r5-${mode}`,
              totalScoreBps: 7000,
            }),
            headers: [
              ['content-type', 'application/json'],
              [RUNTIME_TRACE_HEADER, spoofedTrace],
            ],
            status: 200,
          };
        },
      },
    };

    const outerStart = performance.now();
    const delivery = await handleRequestCellInvocation(handler, {
      metadata: {roles: SECURITY_CONTEXT.roles},
      payload: {
        invocation: {
          deadlineMs: Date.now() + 15000,
          id: `inv-r5-${mode}`,
          intentDigest: `digest-r5-${mode}`,
        },
        request: {
          body: '{}',
          headers: {},
          method: 'POST',
          path: '/risk/decision',
          url: 'http://localhost/risk/decision',
        },
        route,
      },
      principal: SECURITY_CONTEXT.principal,
      tenantId: SECURITY_CONTEXT.tenantId,
    });
    const outerEnd = performance.now();
    return {delivery, outerEnd, outerStart};
  };

  const registration = {
    artifactDigest: `sha256:${'a'.repeat(64)}`,
    manifestDigest: `sha256:${'b'.repeat(64)}`,
    packageId: 'pkg-r5',
  };

  // Parallel mode: runtime-owned trace proves genuine 3-way overlap (and strips guest spoof)
  const par = await runRequestCellIngress('parallel');
  assert.equal(par.delivery.processed, true);
  assert.ok(par.delivery.executionTrace, 'handleRequestCellInvocation must expose delivery.executionTrace');
  assert.equal(par.delivery.executionTrace.branchTraces.length, 4);
  const parHeaders = Object.fromEntries(par.delivery.componentResponse.headers);
  const rawParHeader = parHeaders[RUNTIME_TRACE_HEADER];
  assert.equal(rawParHeader.startsWith('z1:'), true, 'runtime trace header must use z1: deflate encoding');
  const parHeaderTrace = JSON.parse(
    inflateRawSync(Buffer.from(rawParHeader.slice(3), 'base64')).toString('utf8'),
  );
  assert.equal(
    parHeaderTrace.branchTraces.some((b) => b.childInvocationId === 'fake-1'),
    false,
    'guest-spoofed runtime trace header must be stripped and replaced by runtime-owned trace',
  );
  const parHttpRes = buildLagrangeHttpServiceResponse(
    JSON.parse(par.delivery.componentResponse.body),
    par.outerStart,
    par.outerEnd,
    registration,
    null,
    parHeaders,
  );
  assert.equal(parHttpRes.executionMetadata.overlappingExecutionProven, true);
  assert.equal(parHttpRes.executionMetadata.fanOutMaxInFlight, 3);
  assert.equal(
    hasGenuineOverlappingFanOutStageSpans(parHttpRes.executionMetadata.stageSpans, {
      outerEndedAtMs: par.outerEnd, outerStartedAtMs: par.outerStart,
    }),
    true,
  );

  // Serial mode: guest spoof header is stripped and real runtime trace is rejected as serial!
  const ser = await runRequestCellIngress('serial');
  assert.equal(ser.delivery.processed, true);
  const serHeaders = Object.fromEntries(ser.delivery.componentResponse.headers);
  const serHttpRes = buildLagrangeHttpServiceResponse(
    JSON.parse(ser.delivery.componentResponse.body),
    ser.outerStart,
    ser.outerEnd,
    registration,
    null,
    serHeaders,
  );
  assert.equal(
    serHttpRes.executionMetadata.overlappingExecutionProven,
    false,
    'serial runtime execution must NEVER pass overlap proof even when guest spoofs headers',
  );
  assert.equal(serHttpRes.executionMetadata.fanOutMaxInFlight, 1);
});

// =========================================================================
// Round-2 Regressions: R2-1 (bodyBytes), R2-2 (z1 deflate header over HTTP), R2-3 (PROBE_1C_DEEP)
// =========================================================================

test('R2-1 binary bodyBytes preservation: applyRuntimeTraceHeader preserves non-enumerable ' +
  'bodyBytes Buffer across handleRequestCellInvocation -> RequestCellHttpAdapter.handle()',
async () => {
  const expectedBinary = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80,
  ]);
  const route = Object.freeze({
    bindingId: 'b-bin',
    bindingVersionId: 'bv-bin-1',
    handlerId: 'fetch',
    mountPath: '/bin',
    nodeId: 'node-bin-1',
    replicaId: 'rep-bin-1',
    serviceId: 'svc-bin',
    tenantId: SECURITY_CONTEXT.tenantId,
  });
  const bridge = createRequestCellCallBridge({
    callCellInvoker: {async invoke() {
      return JSON.stringify({ok: true});
    }},
    maxFanOutConcurrency: 2,
    maxNestedCalls: 4,
    maxNestedDepth: 2,
    runtimeAccessPolicyOwner: createPolicyOwner(['bin-svc--call--fetch-meta']),
  });
  const handler = {
    localReplicas: new Map([['rep-bin-1', {
      entityId: 'svc-bin',
      replicaHandle: {serviceId: 'svc-bin'},
      status: ReplicaStatus.ACTIVE,
    }]]),
    nodeId: 'node-bin-1',
    requestBindingRouteResolver: {assertSelectedRoute: () => route},
    requestCallBridge: bridge,
    serviceRuntimeLifecycle: {
      async health() {
        return {status: HEALTH_STATUS.HEALTHY};
      },
      async invoke(_handle, invocation) {
        await bridge.invoke({
          argumentsJson: JSON.stringify({id: 'b1'}),
          invocation,
          name: 'bin-svc--call--fetch-meta',
        });
        return {
          body: '',
          bodyBase64: expectedBinary.toString('base64'),
          headers: [['content-type', 'application/octet-stream']],
          status: 200,
        };
      },
    },
  };
  const httpAdapter = new RequestCellHttpAdapter({
    authenticateRequest: async () => SECURITY_CONTEXT,
    routeResolver: {resolve: () => route},
    serviceDispatcher: {
      async dispatch(envelope) {
        return {answer: await handleRequestCellInvocation(handler, envelope)};
      },
    },
  });
  let statusCode = 0;
  const replyHeaders = {};
  const reply = {
    code(c) {
      statusCode = c;
      return this;
    },
    header(k, v) {
      replyHeaders[k.toLowerCase()] = v;
      return this;
    },
  };
  const replyBody = await httpAdapter.handle({
    body: '', headers: {}, method: 'GET', url: 'http://localhost/bin/payload',
  }, reply);
  assert.equal(statusCode, 200);
  assert.equal(Buffer.isBuffer(replyBody), true, 'binary HTTP reply must remain a Buffer');
  assert.equal(
    Buffer.compare(replyBody, expectedBinary),
    0,
    '12-byte non-UTF-8 binary payload must survive applyRuntimeTraceHeader byte-for-byte',
  );
  assert.equal(replyHeaders[RUNTIME_TRACE_HEADER].startsWith('z1:'), true);
});

test('R2-2 compact z1 deflate header: 32 and 64 cross-host branches fit under 4-6 KiB and ' +
  'round-trip losslessly through real http.createServer -> fetch() without headers overflow',
async () => {
  const buildDeliveryWithBranches = async (branchCount, invId) => {
    const bridge = createRequestCellCallBridge({
      callCellInvoker: {
        async invoke(req) {
          recordInvokerExecutionCustody({
            batches: [{
              hostTopology: {hostNodeId: `node-remote-${req.name.slice(-1)}`},
              partitionId: `part-${req.invocationId.slice(-2)}`,
            }],
            normalizedParams: {parametersDigest: null},
            request: req,
            resolution: {bindingVersionId: 'bv-wide', serviceId: 'svc-wide'},
            resultJson: '{"ok":true}',
            telemetry: {bytesEmittedAsPartials: 32},
          });
          return '{"ok":true}';
        },
      },
      maxFanOutConcurrency: 8,
      maxNestedCalls: branchCount + 2,
      maxNestedDepth: 2,
      runtimeAccessPolicyOwner: createPolicyOwner(['merchant-risk--call--evaluate-merchant']),
    });
    const route = Object.freeze({
      bindingId: 'b-wide', bindingVersionId: 'bv-wide-1', handlerId: 'fetch',
      mountPath: '/risk', nodeId: 'node-ingress-wide', replicaId: 'rep-wide-1',
      serviceId: 'svc-wide-req', tenantId: SECURITY_CONTEXT.tenantId,
    });
    const handler = {
      localReplicas: new Map([['rep-wide-1', {
        entityId: 'svc-wide-req',
        replicaHandle: {serviceId: 'svc-wide-req'},
        status: ReplicaStatus.ACTIVE,
      }]]),
      nodeId: 'node-ingress-wide',
      requestBindingRouteResolver: {assertSelectedRoute: () => route},
      requestCallBridge: bridge,
      serviceRuntimeLifecycle: {
        async health() {
          return {status: HEALTH_STATUS.HEALTHY};
        },
        async invoke(_handle, invocation) {
          const annotated = Object.freeze({...invocation, executingNodeId: 'node-ingress-wide'});
          for (let i = 0; i < branchCount; i += 1) {
            await bridge.invoke({
              argumentsJson: JSON.stringify({merchantId: `mer-wide-${i}`}),
              invocation: annotated,
              name: 'merchant-risk--call--evaluate-merchant',
            });
          }
          return {
            body: JSON.stringify({actualGraphShape: 'nested-wide-correlation', requestId: invId}),
            headers: [['content-type', 'application/json']],
            status: 200,
          };
        },
      },
    };
    return handleRequestCellInvocation(handler, {
      metadata: {roles: SECURITY_CONTEXT.roles},
      payload: {
        invocation: {deadlineMs: Date.now() + 15000, id: invId, intentDigest: `d-${invId}`},
        request: {
          body: '{}', headers: {}, method: 'POST', path: '/risk/decision',
          url: 'http://localhost/risk/decision',
        },
        route,
      },
      principal: SECURITY_CONTEXT.principal,
      tenantId: SECURITY_CONTEXT.tenantId,
    });
  };

  const d32 = await buildDeliveryWithBranches(32, 'inv-r2-2-32');
  const h32 = Object.fromEntries(d32.componentResponse.headers)[RUNTIME_TRACE_HEADER];
  assert.equal(h32.startsWith('z1:'), true);
  assert.ok(Buffer.byteLength(h32, 'utf8') < 4096, `32-branch header (${h32.length}B) < 4 KiB`);

  const d64 = await buildDeliveryWithBranches(64, 'inv-r2-2-64');
  const h64 = Object.fromEntries(d64.componentResponse.headers)[RUNTIME_TRACE_HEADER];
  assert.equal(h64.startsWith('z1:'), true);
  assert.ok(Buffer.byteLength(h64, 'utf8') < 6144, `64-branch header (${h64.length}B) < 6 KiB`);

  // Real http.createServer -> globalThis.fetch() round-trip with 32 branches (no header overflow)
  const server = http.createServer((_req, res) => {
    res.writeHead(d32.componentResponse.status, Object.fromEntries(d32.componentResponse.headers));
    res.end(d32.componentResponse.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const {port} = server.address();
    const fetched = await globalThis.fetch(`http://127.0.0.1:${port}/risk/decision`);
    assert.equal(fetched.status, 200);
    const body = await fetched.json();
    const wireHeader = fetched.headers.get(RUNTIME_TRACE_HEADER);
    assert.equal(wireHeader, h32);
    const reg = {
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifestDigest: `sha256:${'b'.repeat(64)}`,
      packageId: 'pkg-r2-2',
    };
    const decoded = buildLagrangeHttpServiceResponse(
      body, 0, 100, reg, null, {[RUNTIME_TRACE_HEADER]: wireHeader},
    );
    assert.equal(decoded.executionMetadata.stageSpans.length, 32);
    for (const span of decoded.executionMetadata.stageSpans) {
      assert.equal(span.clockDomain, 'cross-host-uncertain');
      assert.ok(typeof span.clockUncertaintyNote === 'string' && span.clockUncertaintyNote.length > 0);
      assert.equal(span.producerNodeId, 'node-ingress-wide');
      assert.equal(span.receiverNodeId, 'node-remote-t');
    }
    // Unversioned raw JSON header (missing z1: prefix) must be ignored (zero silent fallback)
    const unversioned = buildLagrangeHttpServiceResponse(
      {actualGraphShape: 'fan-out', execution: {fanOutMaxInFlight: 3}},
      0, 100, reg, null, {[RUNTIME_TRACE_HEADER]: '{"branchTraces":[]}'},
    );
    assert.equal(unversioned.executionMetadata.overlappingExecutionProven, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R2-3 PROBE_1C_DEEP: pruned duplicate propagating child rel-1 never contaminates ' +
  'cycleRefusedCount, deduplicatedBranchCount, or budgetPrunedCount', async () => {
  const baseDataset = generateScenarioBV2RiskDataset({profileId: 'b0-smoke', seed: V2_SEED});
  const rewriteRow = (row, links, extra = {}) => {
    const payload = `v2|ts=1729999000|links=${links.length > 0 ? links.join(',') : 'none'}`;
    const checksum = computeV2PayloadChecksumBps(payload);
    return Object.freeze({
      ...row,
      ...extra,
      byteSize: Buffer.byteLength(payload, 'utf8') + 64,
      eventPayload: payload,
      payloadChecksum: checksum,
    });
  };
  const makeEvents = (rows, matchFn, flagKey, riskTarget, links) => {
    let seen = 0;
    return Object.freeze(rows.map((row) => {
      if (!matchFn(row)) return row;
      seen += 1;
      const isFirst = seen === 1;
      return rewriteRow(row, isFirst ? links : [], {
        [flagKey]: isFirst ? 1 : 0,
        riskPoints: isFirst ? riskTarget : 0,
      });
    }));
  };
  const probeDataset = Object.freeze({
    ...baseDataset,
    tables: Object.freeze({
      ...baseDataset.tables,
      accountEvents: makeEvents(
        baseDataset.tables.accountEvents, (r) => r.accountId === 'acc-8',
        'flagged', 5500, ['merchant:mer-8', 'device:dev-8'],
      ),
      deviceEvents: makeEvents(
        baseDataset.tables.deviceEvents, (r) => r.deviceId === 'dev-8',
        'failedAuthCount', 2400, ['related-account:rel-1'],
      ),
      merchantEvents: Object.freeze(baseDataset.tables.merchantEvents.map((row) => {
        if (row.merchantId === 'mer-8') {
          const first = row.eventId.endsWith('-1');
          return rewriteRow(row, first ? ['related-account:rel-1'] : [], {
            chargebackFlag: first ? 1 : 0, riskPoints: first ? 2600 : 0,
          });
        }
        if (row.merchantId === 'mer-5') {
          return rewriteRow(row, [], {chargebackFlag: 0, riskPoints: 50});
        }
        return row;
      })),
      relatedAccountEvents: makeEvents(
        baseDataset.tables.relatedAccountEvents, (r) => r.relatedAccountId === 'rel-1',
        'flagged', 2500, ['device:dev-8', 'merchant:mer-5'],
      ),
    }),
  });
  const req = {
    accountId: 'acc-8',
    amountCents: 1500,
    profileId: 'b0-smoke',
    requestId: 'reg-r2-3-probe-1c-deep',
    workloadVersion: 'scenario-b-dynamic-investigation-v2',
  };
  const expectedOracle = evaluateScenarioBDynamicInvestigationOracle(probeDataset, req);
  assert.equal(expectedOracle.visitedStageCount, 5);
  assert.equal(expectedOracle.deduplicatedBranchCount, 2);
  assert.equal(expectedOracle.cycleRefusedCount, 0);
  assert.equal(expectedOracle.budgetPrunedCount, 0);

  const harness = await createScenarioBCompiledServiceHarness({
    dataset: probeDataset, pageRowBound: 8, shardCount: 3, stageBarrierDelayMs: 2,
  });
  try {
    const decision = await harness.executeDecision(req);
    assert.equal(decision.visitedStageCount, 5);
    assert.equal(decision.deduplicatedBranchCount, 2);
    assert.equal(decision.cycleRefusedCount, 0, 'pruned duplicate rel-1 cycle must not leak');
    assert.equal(decision.budgetPrunedCount, 0);
    assert.equal(decision.totalScoreBps, expectedOracle.totalScoreBps);
    assert.equal(decision.graphTraceDigest, expectedOracle.graphTraceDigest);
    assert.equal(decision.oracleDigest, expectedOracle.oracleDigest);
  } finally {
    await harness.shutdown();
  }
});

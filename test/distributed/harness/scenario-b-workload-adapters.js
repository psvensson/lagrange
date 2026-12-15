import {performance} from 'node:perf_hooks';
import {inflateRawSync} from 'node:zlib';
import {LIFECYCLE_STATE} from '../../../src/service/request-cell-fanout-contract.js';
import {retireHttpClientsIdleSockets} from './benchmark-http-service-client.js';
import {OLTP_DATASET_VERIFICATION_STATUS} from './benchmark-oltp-state-reconciliation.js';
import {
  arrayEvery, arrayFilter, arrayMap, arraySome, objectFreeze, objectHasOwn, objectKeys,
  stringSlice, stringStartsWith, stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  awaitScenarioBBindingPlacement,
  deployLagrangeScenarioBServices,
  verifyRetainedScenarioBServices,
  verifyScenarioBHttpAndCallIngress,
} from '../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {SCENARIO_B_EXECUTION_MODE, SCENARIO_B_PROTOCOL_FAMILY, SCENARIO_B_TARGET_ID, getScenarioBConfiguration} from './scenario-b-configuration-registry.js';
import {
  SCENARIO_B_WORKLOAD_VERSION,
  buildLagrangeHttpDecisionBody,
  isV2DynamicRequest, optionalV2DecisionFields,
} from './scenario-b-dynamic-investigation-dataset.js';
import {
  executeBatchedLevelDynamicInvestigation, executeDynamicInvestigationWorkflow,
  resolveV2InvestigationBudget, verifyAndAggregateV2StageRows,
} from './scenario-b-dynamic-investigation-oracle.js';
import {assertScenarioBProductRequestClean, toScenarioBProductRequestPayload} from './scenario-b-risk-dataset.js';
import {
  FANOUT_CONCURRENCY_WIDTH, TABLE_TO_DATASET_KEY,
  VALKEY_META_PRELOAD_MODE_KEY, VALKEY_META_SETTLED_COUNT_KEY,
  buildScenarioBDecisionFromStages, computeExpectedDatasetVerification,
  computeScenarioBStageReductionFromAggregates, createTypedError,
  evaluateScenarioBRequestOracle, extractFirstRow, extractRowsArray,
  normalizeValkeyEventFromSqlRow, pickRowNumber, populateScenarioBSqlTables,
  populateScenarioBSqlTablesStreaming, prepareLogicalCdcReplicationSlot,
  projectAsyncCdcStreamFromPostgresToValkey, readObservedDatasetSnapshot, valkeyEventKey,
  verifyObservedDatasetSnapshotStreaming, verifyScenarioBDecisionResult,
  verifyScenarioBLoadedDataset,
} from './scenario-b-risk-oracle.js';
import {
  SCENARIO_B_PLPGSQL_INVOKE_SQL, SCENARIO_B_STAGE_PUSHDOWN_SQL,
  SCENARIO_B_V2_PLPGSQL_INVOKE_SQL,
} from '../scenarios/tidb-scenario-b-decision-journey.js';
const SHA256_PREFIXED_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const ADMIN_PARALLEL_POOL_SIZE = 4;
const V2_SEQUENTIAL_GRAPH_SHAPES = new Set([
  'local-only', 'one-remote-stage', 'sequential', 'nested-three-hop-chain',
]);
function parseStageAggregateRow(stageName, entityId, row) {
  if (!row || typeof row !== 'object') {
    throw new Error(`Stage "${stageName}" query returned no aggregate row for ${entityId}`);
  }
  const rowsScanned = Number(row.rows_scanned ?? 0);
  if (rowsScanned <= 0) throw new Error(`Stage "${stageName}" scanned 0 rows for entityId "${entityId}"`);
  return computeScenarioBStageReductionFromAggregates({
    stageName, entityId, rowsScanned, bytesScanned: Number(row.bytes_scanned ?? 0),
    sumAmountCents: Number(row.sum_amount_cents ?? 0),
    sumRiskPoints: Number(row.sum_risk_points ?? 0),
    flaggedCount: Number(row.flagged_count ?? 0),
    crossEntityAlertCount: Number(row.cross_entity_alert_count ?? 0),
  });
}
async function runStagePushdownQuery(executeSlotSql, dialect, stageName, entityId, slotIndex = 0) {
  const startedAtMs = performance.now();
  const sql = SCENARIO_B_STAGE_PUSHDOWN_SQL[stageName][dialect];
  const raw = await executeSlotSql(slotIndex, sql, [entityId]);
  const endedAtMs = performance.now();
  return {
    stage: parseStageAggregateRow(stageName, entityId, extractFirstRow(raw)),
    span: objectFreeze({stageName, entityId, slotIndex, startedAtMs, endedAtMs}),
  };
}
async function runFourShapeStageWorkflow(cleanReq, readStage) {
  const accOut = await readStage('account', cleanReq.accountId, 0);
  const accountStage = accOut.stage;
  if (accountStage.scoreBps < 1000) {
    return {actualGraphShape: 'local-only', concurrencyMode: 'sequential-stages', stages: [accountStage], stageSpans: [accOut.span]};
  }
  if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    const [merOut, devOut, relOut] = await Promise.all([
      readStage('merchant', cleanReq.merchantId, 0), readStage('device', cleanReq.deviceId, 1), readStage('related-account', cleanReq.relatedAccountId, 2),
    ]);
    return {
      actualGraphShape: 'fan-out', concurrencyMode: 'concurrent-fan-out',
      stages: [accountStage, merOut.stage, devOut.stage, relOut.stage],
      stageSpans: [accOut.span, merOut.span, devOut.span, relOut.span],
    };
  }
  const merOut = await readStage('merchant', cleanReq.merchantId, 0);
  if (merOut.stage.scoreBps >= 2000) {
    const devOut = await readStage('device', cleanReq.deviceId, 0);
    return {
      actualGraphShape: 'sequential', concurrencyMode: 'sequential-stages',
      stages: [accountStage, merOut.stage, devOut.stage],
      stageSpans: [accOut.span, merOut.span, devOut.span],
    };
  }
  return {actualGraphShape: 'one-remote-stage', concurrencyMode: 'sequential-stages', stages: [accountStage, merOut.stage], stageSpans: [accOut.span, merOut.span]};
}

async function executeAppCoordinatorPushdownDecision({
  executeSql, executeSlotSql = null, dialect, profileConfig = null, request,
  targetId, adapterId, preloadVerified = true,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  let statementsExecuted = 0;
  const countedSlotSql = async (slotIndex, sql, params) => {
    statementsExecuted += 1;
    return typeof executeSlotSql === 'function' ?
      executeSlotSql(slotIndex, sql, params) : executeSql(sql, params);
  };
  if (isV2DynamicRequest(cleanReq)) {
    const {concurrencyMode, decision, stageSpans} = await executeBatchedLevelDynamicInvestigation({
      dialect,
      executeSql: (sql, params) => countedSlotSql(0, sql, params),
      executeSlotSql: countedSlotSql,
      extractRowsArray,
      profileConfig: profileConfig || {},
      request: cleanReq,
    });
    return attachExecutionProvenance(decision, {
      targetId, adapterId, executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
      request: cleanReq, executedProductStatementsCount: statementsExecuted,
      concurrencyMode, stageSpans, preloadVerified,
    });
  }
  const {actualGraphShape, concurrencyMode, stages, stageSpans} =
    await runFourShapeStageWorkflow(cleanReq, (stageName, entityId, slotIndex) =>
      runStagePushdownQuery(countedSlotSql, dialect, stageName, entityId, slotIndex));
  const decision = buildScenarioBDecisionFromStages(cleanReq.requestId, actualGraphShape, stages);
  return attachExecutionProvenance(decision, {
    targetId, adapterId, executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    request: cleanReq, executedProductStatementsCount: statementsExecuted,
    concurrencyMode, stageSpans, preloadVerified,
  });
}

function hasRequiredV2ServerFields(payload) {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    typeof payload.requestId === 'string' &&
    typeof payload.actualGraphShape === 'string' &&
    typeof payload.decision === 'string' &&
    payload.stageDigests &&
    typeof payload.stageDigests === 'object' &&
    typeof payload.oracleDigest === 'string' &&
    typeof payload.graphTraceDigest === 'string',
  );
}

function normalizeV2ServerDecision(payload) {
  return objectFreeze({
    requestId: payload.requestId,
    workloadVersion: typeof payload.workloadVersion === 'string' ?
      payload.workloadVersion : SCENARIO_B_WORKLOAD_VERSION.V2_DYNAMIC_INVESTIGATION,
    actualGraphShape: payload.actualGraphShape,
    decision: payload.decision,
    totalScoreBps: Number(payload.totalScoreBps),
    sequentialRemoteRounds: Number(payload.sequentialRemoteRounds),
    maxObservedDepth: Number(payload.maxObservedDepth),
    visitedStageCount: Number(payload.visitedStageCount),
    deduplicatedBranchCount: Number(payload.deduplicatedBranchCount),
    cycleRefusedCount: Number(payload.cycleRefusedCount),
    budgetPrunedCount: Number(payload.budgetPrunedCount),
    totalRowsScanned: Number(payload.totalRowsScanned),
    totalBytesScanned: Number(payload.totalBytesScanned),
    totalEmittedBytes: Number(payload.totalEmittedBytes),
    decisionBytes: Number(payload.decisionBytes),
    stageDigests: objectFreeze({...payload.stageDigests}),
    graphTraceDigest: payload.graphTraceDigest,
    oracleDigest: payload.oracleDigest,
  });
}

async function executeV2ServerFunctionDecision({
  executeSql, profileConfig, cleanReq, targetId, adapterId, preloadVerified,
}) {
  const budget = resolveV2InvestigationBudget(profileConfig, cleanReq);
  const startedAtMs = performance.now();
  const raw = await executeSql(SCENARIO_B_V2_PLPGSQL_INVOKE_SQL, [
    cleanReq.requestId,
    cleanReq.accountId,
    cleanReq.amountCents,
    budget.maxInvestigationDepth,
    budget.maxChildCallsPerStage,
    budget.maxTotalChildCalls,
    budget.timeCutoffEpochSeconds,
  ]);
  const endedAtMs = performance.now();
  const row = extractFirstRow(raw);
  const payload = typeof row?.decision_json === 'string' ?
    JSON.parse(row.decision_json) : row?.decision_json;
  if (!hasRequiredV2ServerFields(payload)) {
    throw new Error(`Server v2 function returned invalid decision_json for ${cleanReq.requestId}`);
  }
  const decision = normalizeV2ServerDecision(payload);
  const stageSpans = arrayMap(objectKeys(payload.stageDigests), (stageName) => objectFreeze({
    stageName,
    entityId: stageName === 'account' ? cleanReq.accountId : null,
    startedAtMs,
    endedAtMs,
  }));
  return attachExecutionProvenance(decision, {
    targetId, adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    request: cleanReq, executedProductStatementsCount: 1,
    concurrencyMode: V2_SEQUENTIAL_GRAPH_SHAPES.has(payload.actualGraphShape) ?
      'sequential-stages' : 'concurrent-fan-out',
    stageSpans, preloadVerified,
  });
}

async function executeServerFunctionDecision({
  executeSql, profileConfig = null, request, targetId, adapterId, preloadVerified = true,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  if (isV2DynamicRequest(cleanReq)) {
    return executeV2ServerFunctionDecision({
      executeSql, profileConfig, cleanReq, targetId, adapterId, preloadVerified,
    });
  }
  const startedAtMs = performance.now();
  const raw = await executeSql(SCENARIO_B_PLPGSQL_INVOKE_SQL, [
    cleanReq.requestId, cleanReq.accountId, cleanReq.merchantId,
    cleanReq.deviceId, cleanReq.relatedAccountId, cleanReq.amountCents,
  ]);
  const endedAtMs = performance.now();
  const row = extractFirstRow(raw);
  const payload = typeof row?.decision_json === 'string' ?
    JSON.parse(row.decision_json) : row?.decision_json;
  if (!payload || !Array.isArray(payload.stages) || payload.stages.length === 0) {
    throw new Error(`Server function returned invalid decision_json for ${cleanReq.requestId}`);
  }
  const stages = arrayMap(payload.stages, (s) =>
    computeScenarioBStageReductionFromAggregates({
      stageName: s.stageName, entityId: s.entityId,
      rowsScanned: Number(s.rowsScanned), bytesScanned: Number(s.bytesScanned),
      sumAmountCents: Number(s.sumAmountCents), sumRiskPoints: Number(s.sumRiskPoints),
      flaggedCount: Number(s.flaggedCount),
      crossEntityAlertCount: Number(s.crossEntityAlertCount),
    }),
  );
  const decision = buildScenarioBDecisionFromStages(
    cleanReq.requestId, payload.actualGraphShape, stages,
  );
  const stageSpans = arrayMap(stages, (s) => objectFreeze({
    stageName: s.stageName, entityId: s.entityId, startedAtMs, endedAtMs,
  }));
  return attachExecutionProvenance(decision, {
    targetId, adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE,
    request: cleanReq, executedProductStatementsCount: 1,
    concurrencyMode: payload.actualGraphShape === 'fan-out' ?
      'concurrent-fan-out' : 'sequential-stages',
    stageSpans, preloadVerified,
  });
}

function reducePreloadedEvents(stageName, entityId, events) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error(`Missing Valkey preloaded events for ${stageName}:${entityId}`);
  }
  let bytesScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let flaggedCount = 0;
  let crossEntityAlertCount = 0;
  for (let i = 0; i < events.length; i += 1) {
    const ev = typeof events[i] === 'string' ? JSON.parse(events[i]) : events[i];
    bytesScanned += pickRowNumber(ev, 'byte_size', 'byteSize');
    sumAmountCents += pickRowNumber(ev, 'amount_cents', 'amountCents');
    sumRiskPoints += pickRowNumber(ev, 'risk_points', 'riskPoints');
    if (Number(ev.flagged || ev.chargebackFlag || ev.failedAuthCount || 0) > 0) flaggedCount += 1;
    if (pickRowNumber(ev, 'cross_entity_alert', 'crossEntityAlert') > 0) {
      crossEntityAlertCount += 1;
    }
  }
  return computeScenarioBStageReductionFromAggregates({
    stageName, entityId, rowsScanned: events.length, bytesScanned,
    sumAmountCents, sumRiskPoints, flaggedCount, crossEntityAlertCount,
  });
}

async function readValkeyStageList(valkeyPool, slotIndex, stageName, entityId) {
  const client = Array.isArray(valkeyPool) ?
    valkeyPool[slotIndex % valkeyPool.length] : valkeyPool;
  if (!client || typeof client.lrange !== 'function') {
    throw createTypedError(
      'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
      `Valkey RESP client unavailable for stage ${stageName}:${entityId}`,
    );
  }
  const key = valkeyEventKey(stageName, entityId);
  const rawList = await client.lrange(key, 0, -1);
  if (!Array.isArray(rawList) || rawList.length === 0) {
    throw new Error(`Valkey LRANGE ${key} returned empty list`);
  }
  return arrayMap(rawList, (entry) => (typeof entry === 'string' ? JSON.parse(entry) : entry));
}

async function executeValkeyPreloadDecision({
  valkeyPool, valkeyPreloadState, request, targetId, adapterId,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  if (!valkeyPool || !valkeyPreloadState || valkeyPreloadState.verified !== true) {
    throw createTypedError(
      'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
      `Valkey preload for ${targetId} is unverified or Valkey RESP pool is missing`,
    );
  }
  let cacheOps = 0;
  if (isV2DynamicRequest(cleanReq)) {
    const {concurrencyMode, decision, stageSpans} = await executeDynamicInvestigationWorkflow({
      readStageWithLinks: async (stageName, entityId, slotIndex = 0, cutoffSec) => {
        const startedAtMs = performance.now();
        cacheOps += 1;
        const events = await readValkeyStageList(valkeyPool, slotIndex, stageName, entityId);
        const endedAtMs = performance.now();
        const reduced = verifyAndAggregateV2StageRows(stageName, entityId, events, cutoffSec);
        return {
          discoveredLinks: reduced.discoveredLinks,
          span: objectFreeze({stageName, entityId, slotIndex, startedAtMs, endedAtMs}),
          stage: reduced.stage,
        };
      },
      request: cleanReq,
    });
    return attachExecutionProvenance(decision, {
      targetId, adapterId, executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
      request: cleanReq, executedProductStatementsCount: cacheOps,
      concurrencyMode, stageSpans, preloadVerified: valkeyPreloadState.verified === true,
      preloadMode: valkeyPreloadState.mode,
    });
  }
  const {actualGraphShape, concurrencyMode, stages, stageSpans} =
    await runFourShapeStageWorkflow(cleanReq, async (stageName, entityId, slotIndex = 0) => {
      const startedAtMs = performance.now();
      cacheOps += 1;
      const events = await readValkeyStageList(valkeyPool, slotIndex, stageName, entityId);
      const endedAtMs = performance.now();
      return {
        stage: reducePreloadedEvents(stageName, entityId, events),
        span: objectFreeze({stageName, entityId, slotIndex, startedAtMs, endedAtMs}),
      };
    });
  const decision = buildScenarioBDecisionFromStages(cleanReq.requestId, actualGraphShape, stages);
  return attachExecutionProvenance(decision, {
    targetId, adapterId, executionMode: SCENARIO_B_EXECUTION_MODE.APP_COORDINATOR,
    request: cleanReq, executedProductStatementsCount: cacheOps,
    concurrencyMode, stageSpans, preloadVerified: valkeyPreloadState.verified === true,
    preloadMode: valkeyPreloadState.mode,
  });
}
function expectedStageCountForShape(shape, svcResponse = null) {
  if (typeof svcResponse?.visitedStageCount === 'number' && svcResponse.visitedStageCount >= 1) {
    return svcResponse.visitedStageCount;
  }
  if (shape === 'local-only') return 1;
  if (shape === 'one-remote-stage') return 2;
  if (shape === 'sequential') return 3;
  if (shape === 'fan-out') return 4;
  return -1;
}
function requireColocatedServiceInvoker(serviceInvoker, config, targetId) {
  if (typeof serviceInvoker === 'function') return;
  if (config?.adapters?.requiresCompiledServiceInstall === true) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Target "${targetId}" requires a compiled WASI risk service invoker or HTTP ingress`,
    );
  }
  if (config?.adapters?.requiresColocatedJobDeployment === true) {
    throw createTypedError(
      'COLOCATED_COMPUTE_JOB_MISSING',
      `Target "${targetId}" requires a deployed colocated compute job invoker`,
    );
  }
  throw createTypedError(
    'COLOCATED_SERVICE_INVOKER_MISSING',
    `Target "${targetId}" requires a colocated service invoker`,
  );
}
function requireColocatedMeta(svcResponse, config, targetId) {
  const meta = svcResponse?.executionMetadata || svcResponse?.executionProvenance;
  if (meta && typeof meta === 'object') return meta;
  const code = config?.adapters?.requiresCompiledServiceInstall ?
    'COMPILED_RISK_SERVICE_MISSING' : 'COLOCATED_COMPUTE_JOB_MISSING';
  throw createTypedError(code, `Colocated service invoker for "${targetId}" returned no metadata`);
}
function assertCompiledDigests(meta, config, targetId) {
  if (config?.adapters?.requiresCompiledServiceInstall !== true) return;
  const art = String(meta.artifactDigest ?? meta.compiledServiceArtifactDigest ?? '');
  const man = String(meta.manifestDigest ?? meta.compiledServiceManifestDigest ?? '');
  if (!SHA256_PREFIXED_PATTERN.test(art) || !SHA256_PREFIXED_PATTERN.test(man)) {
    throw createTypedError('COMPILED_RISK_SERVICE_MISSING', `Invalid sha256 digests on "${targetId}"`);
  }
}
function extractFanOutStats(meta) {
  const groups = Array.isArray(meta.bridgeTrace?.fanOutGroups) ?
    meta.bridgeTrace.fanOutGroups : [];
  let groupMax = 0;
  for (let i = 0; i < groups.length; i += 1) {
    const val = Number(groups[i]?.maxConcurrentInFlight ?? 0);
    if (val > groupMax) groupMax = val;
  }
  const groupOverlap = arraySome(groups, (group) => group?.overlappingExecutionProven === true);
  const rawMax = meta.fanOutMaxInFlight ?? groupMax;
  return {
    maxConcurrentInFlight: typeof rawMax === 'number' && Number.isFinite(rawMax) ? rawMax : 0,
    overlappingExecutionProven: Boolean(
      meta.overlappingExecutionProven ?? groupOverlap,
    ),
  };
}
function assertColocatedStageExecs(meta, actualGraphShape, svcResponse = null) {
  const stageExecs = meta.stageExecutions || meta.stageSpans;
  const expectedStages = expectedStageCountForShape(actualGraphShape, svcResponse);
  if (!Array.isArray(stageExecs) || stageExecs.length !== expectedStages) {
    throw createTypedError(
      'COMPILED_RISK_SERVICE_MISSING',
      `Colocated service stageExecutions length (${stageExecs?.length ?? 0}) != ${expectedStages}`,
    );
  }
  return stageExecs;
}
function validateColocatedServiceResponse(svcResponse, config, targetId) {
  const meta = requireColocatedMeta(svcResponse, config, targetId);
  assertCompiledDigests(meta, config, targetId);
  const stageExecs = assertColocatedStageExecs(meta, svcResponse?.actualGraphShape, svcResponse);
  const {maxConcurrentInFlight, overlappingExecutionProven} = extractFanOutStats(meta);
  if (svcResponse.actualGraphShape === 'fan-out' &&
      (maxConcurrentInFlight < FANOUT_CONCURRENCY_WIDTH || !overlappingExecutionProven)) {
    throw createTypedError(
      'SERIAL_FAN_OUT_EXECUTION',
      `Colocated service fan-out for "${targetId}" did not prove 3-way overlapping execution`,
    );
  }
  return {meta, stageExecs, maxConcurrentInFlight, overlappingExecutionProven};
}

const OPTIONAL_CAUSAL_SPAN_FIELDS = Object.freeze([
  'bindingVersionId',
  'clockDomain',
  'clockUncertaintyNote',
  'fanOutGroupId',
  'nodeId',
  'originCellWorld',
  'parentEntityId',
  'parentInvocationId',
  'parentStage',
  'producerNodeId',
  'producerPartitionId',
  'producerReplicaId',
  'receiverNodeId',
  'receiverPartitionId',
  'receiverReplicaId',
  'serviceName',
  'terminalState',
]);

function copyOptionalCausalSpanFields(base, span) {
  for (let i = 0; i < OPTIONAL_CAUSAL_SPAN_FIELDS.length; i += 1) {
    const field = OPTIONAL_CAUSAL_SPAN_FIELDS[i];
    if (span[field] !== undefined && span[field] !== null) base[field] = span[field];
  }
  if (Number.isInteger(span.slotIndex)) base.slotIndex = span.slotIndex;
  if (Number.isInteger(span.depth)) base.depth = span.depth;
  if (Number.isFinite(span.issuedAtMs)) base.issuedAtMs = Number(span.issuedAtMs);
  if (Number.isFinite(span.queuedAtMs)) base.queuedAtMs = Number(span.queuedAtMs);
  if (Number.isFinite(span.runningAtMs)) base.runningAtMs = Number(span.runningAtMs);
  if (Array.isArray(span.lifecycleStates)) {
    base.lifecycleStates = objectFreeze([...span.lifecycleStates]);
  }
}

function toColocatedStageSpan(rawSpan) {
  const s = rawSpan || {};
  const endedAtMs = Number(s.endedAtMs ?? s.completedAtMs);
  const completedAtMs = Number(s.completedAtMs ?? s.endedAtMs);
  const base = {
    stageName: s.stageName ?? null,
    entityId: s.entityId ?? null,
    startedAtMs: Number(s.startedAtMs),
    endedAtMs,
    completedAtMs,
    childInvocationId: s.childInvocationId ?? null,
    pagesReadTotal: Number(s.pagesReadTotal ?? 1),
  };
  copyOptionalCausalSpanFields(base, s);
  return objectFreeze(base);
}

function extractStageSpanBounds(span) {
  const start = Number(span?.startedAtMs);
  const end = Number(span?.endedAtMs ?? span?.completedAtMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return {start, end, slotIndex: Number.isInteger(span?.slotIndex) ? span.slotIndex : null};
}

function hasIdenticalBoundsSet(boundsList) {
  if (boundsList.length < 2) return false;
  const first = boundsList[0];
  return arrayEvery(boundsList, (b) => b.start === first.start && b.end === first.end);
}

function hasUniformEntityIds(spans) {
  const ids = arrayFilter(
    arrayMap(spans, (s) => (typeof s?.entityId === 'string' ? s.entityId : '')),
    (id) => id.length > 0,
  );
  return ids.length === spans.length && new Set(ids).size === 1;
}

function matchesOuterWindowBounds(boundsList, outerStart, outerEnd) {
  if (!Number.isFinite(outerStart) || !Number.isFinite(outerEnd)) return false;
  return arrayEvery(boundsList, (b) => b.start === outerStart && b.end === outerEnd);
}

function summarizeDownstreamBounds(downstream) {
  let latestStart = -Infinity;
  let earliestEnd = Infinity;
  const slots = new Set();
  for (let i = 0; i < downstream.length; i += 1) {
    latestStart = Math.max(latestStart, downstream[i].start);
    earliestEnd = Math.min(earliestEnd, downstream[i].end);
    if (downstream[i].slotIndex !== null) slots.add(downstream[i].slotIndex);
  }
  return {latestStart, earliestEnd, slotCount: slots.size};
}

function hasGenuineOverlappingFanOutStageSpans(stageSpans, options = {}) {
  if (!Array.isArray(stageSpans) || stageSpans.length < 4) return false;
  const firstFour = stageSpans.slice(0, 4);
  const allBounds = arrayMap(firstFour, extractStageSpanBounds);
  if (arraySome(allBounds, (b) => b === null) || hasUniformEntityIds(firstFour)) return false;
  const downstream = allBounds.slice(1, 4);
  const {latestStart, earliestEnd, slotCount} = summarizeDownstreamBounds(downstream);
  if (latestStart > earliestEnd) return false;
  if (options.executionMode === SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE) {
    return true;
  }
  if (slotCount < FANOUT_CONCURRENCY_WIDTH) return false;
  if (hasIdenticalBoundsSet(allBounds) || hasIdenticalBoundsSet(downstream)) return false;
  return !matchesOuterWindowBounds(
    downstream, options.outerStartedAtMs, options.outerEndedAtMs,
  );
}

// The services the product executed: the ordered distinct stage names of the completed
// runtime-trace stage spans. Failed, cancelled, unfinished and unmapped branches name nothing;
// absent, empty or undecodable trace evidence gives an explicit empty list.
function servicesInvokedFromRuntimeTrace(runtimeTrace) {
  const branches = Array.isArray(runtimeTrace?.branchTraces) ? runtimeTrace.branchTraces : [];
  const completed = arrayFilter(branches, (b) => b?.terminalState === LIFECYCLE_STATE.COMPLETED);
  const stageNames = arrayMap(completed, (b) => stageSpanFromRuntimeBranchTrace(b).stageName);
  return objectFreeze([...new Set(arrayFilter(stageNames, Boolean))]);
}

function resolveColocatedDigests(meta) {
  return {
    compiledServiceArtifactDigest:
      meta.artifactDigest ?? meta.compiledServiceArtifactDigest ?? null,
    compiledServiceManifestDigest:
      meta.manifestDigest ?? meta.compiledServiceManifestDigest ?? null,
    compiledServicePackageId: meta.packageId ?? meta.compiledServicePackageId ?? null,
    driverProvenance: meta.driverProvenance ?? null,
  };
}

function buildColocatedProvenanceOptions({
  svcResponse, meta, stageExecs, maxConcurrentInFlight,
  overlappingExecutionProven, statementsExecuted, cleanReq,
  targetId, adapterId, preloadVerified,
}) {
  const stageSpans = arrayMap(stageExecs, toColocatedStageSpan);
  const servicesInvoked = servicesInvokedFromRuntimeTrace(meta.bridgeTrace);
  const isConcurrentFanOut = svcResponse.actualGraphShape === 'fan-out' &&
    overlappingExecutionProven && maxConcurrentInFlight >= FANOUT_CONCURRENCY_WIDTH;
  const stmtCount = statementsExecuted > 0 ?
    statementsExecuted : Number(meta.executedProductStatementsCount ?? 0);
  return {
    targetId, adapterId,
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    request: cleanReq, executedProductStatementsCount: stmtCount,
    concurrencyMode: isConcurrentFanOut ? 'concurrent-fan-out' : 'sequential-stages',
    stageSpans, preloadVerified,
    ...resolveColocatedDigests(meta),
    servicesInvoked, fanOutMaxInFlight: maxConcurrentInFlight, overlappingExecutionProven,
    emulatedProduct: Boolean(meta.emulatedProduct === true),
    executionMetadata: svcResponse.executionMetadata || meta,
  };
}

async function executeColocatedServiceDecision({
  config = null, serviceInvoker, request, targetId, adapterId,
  preloadVerified = true, statementsExecuted = 0,
}) {
  const cleanReq = toScenarioBProductRequestPayload(request);
  assertScenarioBProductRequestClean(cleanReq);
  const effectiveConfig = config || getScenarioBConfiguration(targetId);
  requireColocatedServiceInvoker(serviceInvoker, effectiveConfig, targetId);
  const svcResponse = await serviceInvoker(cleanReq);
  const validated = validateColocatedServiceResponse(svcResponse, effectiveConfig, targetId);
  return attachExecutionProvenance(svcResponse, buildColocatedProvenanceOptions({
    svcResponse, ...validated, statementsExecuted, cleanReq, targetId, adapterId, preloadVerified,
  }));
}

function optionalProvenanceDigests(meta) {
  const art = meta.compiledServiceArtifactDigest;
  const man = meta.compiledServiceManifestDigest;
  const pkg = meta.compiledServicePackageId;
  return {
    ...(art ? {artifactDigest: art, compiledServiceArtifactDigest: art} : {}),
    ...(man ? {manifestDigest: man, compiledServiceManifestDigest: man} : {}),
    ...(pkg ? {packageId: pkg, compiledServicePackageId: pkg} : {}),
  };
}
function optionalProvenanceFlags(meta) {
  return {
    ...(meta.preloadMode ? {preloadMode: meta.preloadMode} : {}),
    ...(meta.emulatedProduct ? {emulatedProduct: true} : {}),
    ...(meta.driverProvenance ? {driverProvenance: meta.driverProvenance} : {}),
    ...(meta.servicesInvoked ? {servicesInvoked: objectFreeze([...meta.servicesInvoked])} : {}),
    ...(typeof meta.fanOutMaxInFlight === 'number' ?
      {fanOutMaxInFlight: meta.fanOutMaxInFlight} : {}),
    ...(typeof meta.overlappingExecutionProven === 'boolean' ?
      {overlappingExecutionProven: meta.overlappingExecutionProven} : {}),
  };
}
function buildExecutionProvenanceRecord(meta, serializedBytes) {
  return objectFreeze({
    targetId: meta.targetId, adapterId: meta.adapterId, executionMode: meta.executionMode,
    invocationId: meta.request.invocationId, idempotencyKey: meta.request.idempotencyKey,
    phase: meta.request.phase,
    executedProductStatementsCount: Number(meta.executedProductStatementsCount ?? 0),
    concurrencyMode: meta.concurrencyMode || 'unknown',
    fanOutConcurrent: meta.concurrencyMode === 'concurrent-fan-out',
    stageSpans: objectFreeze(meta.stageSpans || []),
    preloadVerified: Boolean(meta.preloadVerified === true),
    serializedBytes,
    ...optionalProvenanceDigests(meta),
    ...optionalProvenanceFlags(meta),
  });
}
function attachExecutionProvenance(decision, meta) {
  const payload = {
    requestId: decision.requestId, ...optionalV2DecisionFields(decision),
    actualGraphShape: decision.actualGraphShape,
    decision: decision.decision, totalScoreBps: decision.totalScoreBps,
    sequentialRemoteRounds: decision.sequentialRemoteRounds,
    totalRowsScanned: decision.totalRowsScanned, totalBytesScanned: decision.totalBytesScanned,
    totalEmittedBytes: decision.totalEmittedBytes, decisionBytes: decision.decisionBytes,
    stageDigests: decision.stageDigests, oracleDigest: decision.oracleDigest,
  };
  const serializedBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  Object.defineProperty(payload, 'stages', {
    value: decision.stages, enumerable: false, configurable: false, writable: false,
  });
  if (decision.investigationTrace) {
    Object.defineProperty(payload, 'investigationTrace', {
      value: decision.investigationTrace, enumerable: false, configurable: false, writable: false,
    });
  }
  if (meta.executionMetadata) {
    Object.defineProperty(payload, 'executionMetadata', {
      value: meta.executionMetadata, enumerable: false, configurable: false, writable: false,
    });
  }
  Object.defineProperty(payload, 'executionProvenance', {
    value: buildExecutionProvenanceRecord(meta, serializedBytes),
    enumerable: false, configurable: false, writable: false,
  });
  return objectFreeze(payload);
}

function isHttpResponseEmulated(parsed, execution) {
  const prov = parsed.executionProvenance;
  return parsed.emulatedProduct === true ||
    execution.emulatedProduct === true ||
    Boolean(prov && prov.emulatedProduct === true);
}

function resolveHttpEmulatedProvenance(parsed, execution) {
  const out = {};
  if (isHttpResponseEmulated(parsed, execution)) out.emulatedProduct = true;
  const prov = parsed.executionProvenance;
  const driver = execution.driverProvenance ??
    parsed.driverProvenance ??
    (prov ? prov.driverProvenance : null) ?? null;
  if (driver) out.driverProvenance = driver;
  return out;
}

function extractHttpServerExecution(parsed) {
  const body = parsed || {};
  const execution = body.execution && typeof body.execution === 'object' ? body.execution : {};
  const rawSpans = Array.isArray(execution.stageSpans) ? execution.stageSpans : [];
  const rawFanOut = execution.fanOutMaxInFlight;
  return {
    body, execution,
    stageSpans: objectFreeze(arrayMap(rawSpans, toColocatedStageSpan)),
    fanOutMaxInFlight: typeof rawFanOut === 'number' && Number.isFinite(rawFanOut) ? rawFanOut : 0,
  };
}

const RUNTIME_BINDING_TO_STAGE_NAME = objectFreeze({
  'account-risk--call--evaluate-account': 'account',
  'device-risk--call--evaluate-device': 'device',
  'merchant-risk--call--evaluate-merchant': 'merchant',
  'related-account-risk--call--evaluate-related-account': 'related-account',
});

const RUNTIME_EXECUTION_TRACE_HEADER_PREFIX = 'z1:';
const CROSS_HOST_CLOCK_DOMAIN = 'cross-host-uncertain';

function rehydrateRuntimeExecutionTrace(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const sharedClockNote = typeof parsed.clockUncertaintyNote === 'string' &&
    parsed.clockUncertaintyNote.length > 0 ?
    parsed.clockUncertaintyNote :
    null;
  if (!sharedClockNote || !Array.isArray(parsed.branchTraces)) return parsed;
  const branchTraces = arrayMap(parsed.branchTraces, (branch) => {
    if (!branch || branch.clockDomain !== CROSS_HOST_CLOCK_DOMAIN ||
        typeof branch.clockUncertaintyNote === 'string') {
      return branch;
    }
    return {...branch, clockUncertaintyNote: sharedClockNote};
  });
  return {...parsed, branchTraces};
}

const RUNTIME_TRACE_HEADER_ERROR_CODE = objectFreeze({
  CORRUPT: 'RUNTIME_TRACE_HEADER_CORRUPT',
  UNSUPPORTED_FORMAT: 'RUNTIME_TRACE_HEADER_UNSUPPORTED_FORMAT',
});

function makeTraceHeaderError(code, message) {
  return {error: objectFreeze({code, message}), trace: null};
}

function extractRuntimeExecutionTraceHeader(responseHeaders) {
  const raw = responseHeaders?.['x-lagrange-runtime-execution-trace'] ?? null;
  if (raw === null || raw === '') return {error: null, trace: null};
  if (typeof raw !== 'string' || !stringStartsWith(raw, RUNTIME_EXECUTION_TRACE_HEADER_PREFIX)) {
    return makeTraceHeaderError(
      RUNTIME_TRACE_HEADER_ERROR_CODE.UNSUPPORTED_FORMAT,
      'Runtime execution trace header does not start with required z1: prefix',
    );
  }
  try {
    const encoded = stringSlice(raw, RUNTIME_EXECUTION_TRACE_HEADER_PREFIX.length);
    const inflated = inflateRawSync(Buffer.from(encoded, 'base64')).toString('utf8');
    const rehydrated = rehydrateRuntimeExecutionTrace(JSON.parse(inflated));
    return rehydrated ?
      {error: null, trace: rehydrated} :
      makeTraceHeaderError(
        RUNTIME_TRACE_HEADER_ERROR_CODE.CORRUPT,
        'Decoded runtime execution trace header did not produce an object payload',
      );
  } catch (err) {
    return makeTraceHeaderError(
      RUNTIME_TRACE_HEADER_ERROR_CODE.CORRUPT, String(err?.message || err),
    );
  }
}

function stageSpanFromRuntimeBranchTrace(branch) {
  const b = branch || {};
  const stageName = objectHasOwn(RUNTIME_BINDING_TO_STAGE_NAME, b.targetBindingName) ?
    RUNTIME_BINDING_TO_STAGE_NAME[b.targetBindingName] : null;
  const startedAtMs = Number(b.runningAtMs ?? b.startedAtMs);
  const endedAtMs = Number(b.endedAtMs ?? b.completedAtMs);
  return toColocatedStageSpan({
    ...b,
    completedAtMs: endedAtMs,
    endedAtMs,
    entityId: b.entityId ?? b.selectedKeyDigest ?? b.childInvocationId ?? null,
    stageName,
    startedAtMs,
  });
}

function resolveRuntimeHttpTraceEvidence(runtimeTrace, fallbackSpans, fallbackMaxInFlight) {
  const rawBranches = Array.isArray(runtimeTrace?.branchTraces) ? runtimeTrace.branchTraces : [];
  if (rawBranches.length === 0) {
    return {
      bridgeTrace: runtimeTrace,
      fanOutMaxInFlight: fallbackMaxInFlight,
      stageSpans: fallbackSpans,
    };
  }
  const stageSpans = objectFreeze(arrayMap(rawBranches, stageSpanFromRuntimeBranchTrace));
  const groups = Array.isArray(runtimeTrace.fanOutGroups) ? runtimeTrace.fanOutGroups : [];
  let maxInFlight = Number(runtimeTrace.maxConcurrentObserved ?? 0);
  for (let i = 0; i < groups.length; i += 1) {
    const gMax = Number(groups[i]?.maxConcurrentInFlight ?? 0);
    if (gMax > maxInFlight) maxInFlight = gMax;
  }
  return {
    bridgeTrace: runtimeTrace,
    fanOutMaxInFlight: maxInFlight,
    stageSpans,
  };
}

function extractHttpNestedTrace(body, execution, responseHeaders) {
  const rawTraceHeader = responseHeaders?.['x-lagrange-nested-trace'] ?? null;
  const nestedTrace = typeof rawTraceHeader === 'string' && rawTraceHeader.length > 0 ?
    JSON.parse(rawTraceHeader) : null;
  const discoveredChildren = Array.isArray(body.discoveredChildren) ?
    body.discoveredChildren :
    (Array.isArray(execution.discoveredChildren) ? execution.discoveredChildren : undefined);
  return {discoveredChildren, nestedTrace};
}

function buildLagrangeHttpServiceResponse(
  parsed, startedAtMs, endedAtMs, registration, _req = null, responseHeaders = null,
) {
  const {
    body, execution, stageSpans: bodySpans, fanOutMaxInFlight: bodyMaxInFlight,
  } = extractHttpServerExecution(parsed);
  const {error: runtimeTraceError, trace: runtimeTrace} =
    extractRuntimeExecutionTraceHeader(responseHeaders);
  const {bridgeTrace, fanOutMaxInFlight, stageSpans} = resolveRuntimeHttpTraceEvidence(
    runtimeTrace, bodySpans, bodyMaxInFlight,
  );
  const {discoveredChildren, nestedTrace} =
    extractHttpNestedTrace(body, execution, responseHeaders);
  const overlappingExecutionProven =
    body.actualGraphShape === 'fan-out' &&
    fanOutMaxInFlight >= 2 &&
    hasGenuineOverlappingFanOutStageSpans(stageSpans, {
      outerStartedAtMs: startedAtMs, outerEndedAtMs: endedAtMs,
    });
  const meta = objectFreeze({
    artifactDigest: registration.artifactDigest,
    ...(bridgeTrace ? {bridgeTrace} : {}),
    ...(runtimeTraceError ? {runtimeExecutionTraceError: runtimeTraceError} : {}),
    compiledServiceArtifactDigest: registration.artifactDigest,
    compiledServiceManifestDigest: registration.manifestDigest,
    compiledServicePackageId: registration.packageId,
    manifestDigest: registration.manifestDigest, packageId: registration.packageId,
    executedProductStatementsCount: 1,
    executionMode: SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE,
    fanOutConcurrent: overlappingExecutionProven, fanOutMaxInFlight,
    ...(nestedTrace ? {nestedTrace} : {}),
    overlappingExecutionProven,
    stageExecutions: stageSpans, stageSpans,
    ...resolveHttpEmulatedProvenance(body, execution),
  });
  const out = {...body};
  Object.defineProperties(out, {
    ...(discoveredChildren ?
      {discoveredChildren: {enumerable: false, value: discoveredChildren}} : {}),
    executionMetadata: {enumerable: false, value: meta},
    executionProvenance: {enumerable: false, value: meta},
  });
  return objectFreeze(out);
}
const MYSQL_DATABASE_IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/u;

async function ensureMysqlDatabaseExists(createMysqlConnection, connParams) {
  const databaseName = connParams?.database;
  if (typeof databaseName !== 'string' || !MYSQL_DATABASE_IDENTIFIER_PATTERN.test(databaseName)) {
    throw createTypedError(
      'SCENARIO_B_INVALID_MYSQL_DATABASE',
      `Invalid MySQL/TiDB database identifier: ${String(databaseName)}`,
    );
  }
  const bootstrapParams = {...connParams};
  delete bootstrapParams.database;
  const bootstrapClient = await createMysqlConnection(bootstrapParams);
  try {
    const createSql = `CREATE DATABASE IF NOT EXISTS \`${databaseName}\``;
    if (typeof bootstrapClient.query === 'function') await bootstrapClient.query(createSql);
    else await bootstrapClient.execute(createSql);
  } finally {
    if (typeof bootstrapClient.end === 'function') await bootstrapClient.end();
  }
}

function resolveConnectionParams(endpoint, credentials, databaseName, isMysql) {
  const user = credentials?.user || (isMysql ? 'root' : 'bench');
  const password = credentials?.password ?? (isMysql ? '' : 'bench');
  const resolvedDb = typeof databaseName === 'string' && databaseName !== '' ?
    databaseName : credentials?.database;
  return {
    host: endpoint.host, port: endpoint.port, user, password,
    database: resolvedDb || (isMysql ? 'lagrange_tidb_oltp' : 'bench'),
  };
}
function resolveValkeyConnectionParams(endpoint, credentials, valkeyEndpoint) {
  const target = valkeyEndpoint || credentials?.valkeyEndpoint || {host: endpoint.host, port: 6379};
  return {
    host: target.host || endpoint.host,
    port: Number.isInteger(target.port) ? target.port : 6379,
    logicalEndpoint: `${endpoint.host}:${endpoint.port}`,
  };
}
function resolveHttpTargets(endpoint, credentials, httpEndpoint, httpEndpoints) {
  const rawList = Array.isArray(httpEndpoints) && httpEndpoints.length > 0 ?
    httpEndpoints : (httpEndpoint ? [httpEndpoint] : []);
  return arrayMap(rawList, (ep) => ({
    host: ep.host || endpoint.host, port: Number.isInteger(ep.port) ? ep.port : 8080,
    timeoutMs: 120000, user: credentials?.user || 'bench',
    password: credentials?.password ?? 'bench',
    logicalEndpoint: `${endpoint.host}:${endpoint.port}`,
  }));
}

async function prepareStreamingDataset({
  ensureAdminClient, executeAdminSql, executeSqlPool, dataset, config, dialect,
  requiresValkey, targetId,
}) {
  if (requiresValkey) {
    throw createTypedError(
      'SCENARIO_B_STREAMING_VALKEY_UNSUPPORTED',
      `Streaming v3 dataset "${dataset.profileId}" is unsupported for Valkey target "${targetId}"`,
    );
  }
  await ensureAdminClient();
  return populateScenarioBSqlTablesStreaming(executeAdminSql, dataset.streamTables(), {
    config, dialect, engine: config.engineFamily, executeSqlPool,
    installV2ServerProcedure: config.adapters.requiresServerProcedureInstall,
    partitionPolicies:
      dataset.partitionPolicies || dataset.profileConfig?.partitionPolicies || null,
    profileId: dataset.profileId, seed: dataset.seed,
  });
}

async function prepareMaterializedValkeyDataset({
  executeAdminSql, ensureAdminValkeyClient, dataset, config, dialect, targetId,
}) {
  const vClient = await ensureAdminValkeyClient();
  await vClient.flushdb();
  if (targetId === SCENARIO_B_TARGET_ID.PG_VALKEY_SYNC_WRITE_THROUGH) {
    let totalWritten = 0;
    await populateScenarioBSqlTables(
      executeAdminSql, dialect, dataset, config,
      async (stageName, entityId, rawRow) => {
        const normalizedEv = normalizeValkeyEventFromSqlRow(stageName, rawRow);
        const evKey = valkeyEventKey(stageName, entityId);
        await vClient.rpush(evKey, JSON.stringify(normalizedEv));
        totalWritten += 1;
      },
    );
    await vClient.set(VALKEY_META_PRELOAD_MODE_KEY, 'synchronous-write-through');
    await vClient.set(VALKEY_META_SETTLED_COUNT_KEY, String(totalWritten));
    const observedMode = await vClient.get(VALKEY_META_PRELOAD_MODE_KEY);
    return {
      mode: observedMode, totalPreloadedRows: totalWritten,
      verified:
        observedMode === 'synchronous-write-through' &&
        totalWritten === dataset.tableStats.totalEventRows,
    };
  }
  const cdcStartLsn = await prepareLogicalCdcReplicationSlot(executeAdminSql);
  await populateScenarioBSqlTables(executeAdminSql, dialect, dataset, config, null);
  return projectAsyncCdcStreamFromPostgresToValkey(executeAdminSql, vClient, dataset, cdcStartLsn);
}

async function connectLagrangeHttpClients(httpTargets, httpClients, createHttpServiceClient) {
  if (httpClients.length > 0) return httpClients;
  for (const ht of httpTargets) {
    const hc = createHttpServiceClient(ht);
    if (typeof hc.connect === 'function') await hc.connect();
    httpClients.push(hc);
  }
  return httpClients;
}

function createLagrangeHttpRoundRobinInvoker(httpClients, registration, idempotencyPrefix = '') {
  let rr = 0;
  return async (cleanReq) => {
    const hc = httpClients[rr % httpClients.length];
    rr += 1;
    const startedAtMs = performance.now();
    const res = await hc.postJson(
      '/risk/decision',
      buildLagrangeHttpDecisionBody(cleanReq),
      {'idempotency-key': `${idempotencyPrefix}${cleanReq.idempotencyKey}`},
    );
    const endedAtMs = performance.now();
    return buildLagrangeHttpServiceResponse(
      res.json, startedAtMs, endedAtMs, registration, cleanReq, res.headers,
    );
  };
}

function formatStreamingVerifyResult(res, streamingLoadSummary) {
  return objectFreeze({
    ...res,
    expectedLogicalChecksum: streamingLoadSummary.datasetDigest,
    observedLogicalChecksum: res.observedDatasetDigest,
    expectedTableRows: streamingLoadSummary.tableRowCounts,
    observedTableRows: res.observedTableRowCounts,
  });
}

function parseTransitionMetadataRecord(rawMetadata) {
  if (rawMetadata && typeof rawMetadata === 'object') return rawMetadata;
  if (typeof rawMetadata !== 'string' || rawMetadata.length === 0) return null;
  try {
    return JSON.parse(rawMetadata);
  } catch (parseError) {
    return {parseError: String(parseError?.message || parseError)};
  }
}
function assignTransitionMetadataDiagnostics(entry, meta) {
  if (meta.workflowId) entry.workflowId = String(meta.workflowId);
  const attempts = meta.retry?.attemptCount;
  if (Number.isFinite(attempts)) entry.attemptCount = Number(attempts);
  const cls = meta.failure?.classification;
  if (cls) entry.failureClassification = String(cls);
  if (meta.failure?.message) entry.failureMessage = String(meta.failure.message);
  const reasons = meta.admission?.blockingReasons;
  if (Array.isArray(reasons) && reasons.length > 0) {
    entry.admissionBlockingReasons = objectFreeze([...reasons]);
  }
}
function buildObservedTransitionEntry(row, tableName, transitionState) {
  const entry = {
    tableName, partitionCount: Number(row?.partition_count ?? 0),
    partitionTransitionState: transitionState,
  };
  const meta = parseTransitionMetadataRecord(row?.partition_transition_metadata);
  if (meta) assignTransitionMetadataDiagnostics(entry, meta);
  return objectFreeze(entry);
}
function optionalDiagnosticText(value) {
  return value === null || value === undefined || value === '' ? null : String(value);
}
function parseOperationStepsHistorySummary(stepsHistory) {
  if (typeof stepsHistory !== 'string' || stepsHistory.length === 0) {
    return {bootstrapDeferred: null, stepCount: 0};
  }
  try {
    const parsed = JSON.parse(stepsHistory);
    if (!Array.isArray(parsed)) return {bootstrapDeferred: null, stepCount: 0};
    const deferred = Boolean(parsed[0]?.bootstrapTopologyDispatchDeferred);
    return {bootstrapDeferred: deferred, stepCount: parsed.length};
  } catch {
    return {bootstrapDeferred: null, stepCount: 0};
  }
}
function summarizeLeaderlessReplicaOperationRow(row) {
  const r = row || {};
  const history = parseOperationStepsHistorySummary(r.steps_history);
  return objectFreeze({
    operationId: String(r.operation_id ?? ''), partitionId: String(r.partition_id ?? ''),
    type: String(r.type ?? ''), sourceNodeId: optionalDiagnosticText(r.source_node_id),
    targetNodeId: optionalDiagnosticText(r.target_node_id),
    workflowStep: optionalDiagnosticText(r.workflow_step), status: optionalDiagnosticText(r.status),
    createAdmissionState: optionalDiagnosticText(r.create_admission_state),
    errorMessage: optionalDiagnosticText(r.error_message), completedAt: r.completed_at ?? null,
    bootstrapDeferred: history.bootstrapDeferred, stepCount: history.stepCount,
  });
}
function summarizeLeaderlessServiceRow(row) {
  return objectFreeze({
    serviceId: String(row?.service_id ?? ''), partitionId: String(row?.partition_id ?? ''),
    nodeId: optionalDiagnosticText(row?.node_id), status: optionalDiagnosticText(row?.status),
    raftRole: optionalDiagnosticText(row?.raft_role),
  });
}
function formatStreamingSnapshotResult(res) {
  return objectFreeze({
    tableRows: res.observedTableRowCounts, tableDigests: res.observedTableDigests,
    tableLogicalBytes: res.observedTableLogicalBytes, logicalChecksum: res.observedDatasetDigest,
    valkeyLogicalChecksum: null, corruptedRowCount: res.corruptedRowCount,
    checksumSource: 'observed-storage-readback', method: res.method,
  });
}

async function createScenarioBTargetAdapter(opts) {
  const {
    targetId, dataset, createPgClient, createMysqlConnection,
    createValkeyClient, createHttpServiceClient,
    endpoint, sqlEndpoints = null, valkeyEndpoint, httpEndpoint, httpEndpoints,
    credentials, databaseName, serviceInvoker, trialIdempotencyPrefix = '',
  } = opts;
  const config = getScenarioBConfiguration(targetId);
  const isMysql = config.protocolFamily === SCENARIO_B_PROTOCOL_FAMILY.MYSQL_WIRE;
  const requiresValkey = Boolean(config.adapters.requiresCachePreloadVerification);
  const dialect = isMysql ? 'mysql' : 'pg';
  const isStreamingV3 = dataset?.materialized === false;
  const readbackDialect = config.engineFamily === 'lagrange' ? 'lagrange' : dialect;
  let adminClient = null;
  let adminValkeyClient = null;
  let valkeyPreloadState = null;
  let streamingLoadSummary = null;
  let datasetVerified = false;
  let activeHttpInvoker = null;
  let deployedServicesManifest = null;
  let bindingPlacementReceipt = null;
  const adminParallelClients = [];
  const workerClientPools = new Map();
  const workerValkeyPools = new Map();
  const httpClients = [];
  const toSqlParams = (ep) => resolveConnectionParams(ep, credentials, databaseName, isMysql);
  const connParams = toSqlParams(endpoint);
  const sqlPoolParams = Array.isArray(sqlEndpoints) && sqlEndpoints.length > 0 ?
    arrayMap(sqlEndpoints, toSqlParams) : [connParams];
  const valkeyParams = resolveValkeyConnectionParams(endpoint, credentials, valkeyEndpoint);
  const httpTargets = resolveHttpTargets(endpoint, credentials, httpEndpoint, httpEndpoints);
  const hasHttpIngress = config.adapters.requiresCompiledServiceInstall === true &&
    typeof serviceInvoker !== 'function' && typeof createHttpServiceClient === 'function' &&
    httpTargets.length > 0;

  const createNewSqlClient = async (paramsOverride = connParams) => {
    if (isMysql) return createMysqlConnection(paramsOverride);
    const pgClient = createPgClient(paramsOverride);
    await pgClient.connect();
    return pgClient;
  };
  const createNewValkeyClient = async () => {
    if (typeof createValkeyClient !== 'function') {
      throw createTypedError(
        'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
        `Target "${targetId}" requires a real TCP/RESP2 Valkey client factory`,
      );
    }
    try {
      const client = createValkeyClient(valkeyParams);
      if (typeof client.connect === 'function') await client.connect();
      const pong = await client.ping();
      if (pong !== 'PONG') throw new Error(`Unexpected Valkey PING reply: ${String(pong)}`);
      return client;
    } catch (err) {
      if (err?.code === 'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE') throw err;
      throw createTypedError(
        'SCENARIO_B_VALKEY_CLIENT_UNAVAILABLE',
        `Valkey connection failed for "${targetId}": ${String(err?.message || err)}`,
      );
    }
  };
  const ensureAdminClient = async () => {
    if (!adminClient) adminClient = await createNewSqlClient();
    return adminClient;
  };
  const ensureAdminValkeyClient = async () => {
    if (!adminValkeyClient) adminValkeyClient = await createNewValkeyClient();
    return adminValkeyClient;
  };
  const getOrCreatePool = async (poolsMap, workerId, factory) => {
    const key = Number.isInteger(workerId) && workerId >= 1 ? workerId : 1;
    let pool = poolsMap.get(key);
    if (!pool) {
      pool = [];
      for (let slot = 0; slot < FANOUT_CONCURRENCY_WIDTH; slot += 1) pool.push(await factory(key));
      poolsMap.set(key, pool);
    }
    return pool;
  };
  const runSqlOnClient = async (targetClient, sql, params = []) => {
    if (isMysql) {
      const [rows] = await targetClient.execute(sql, params);
      return rows;
    }
    return targetClient.query(sql, params);
  };
  const runAdminSqlOnClient = async (targetClient, sql, params = []) => {
    if (isMysql) {
      const runner = typeof targetClient.query === 'function' ?
        targetClient.query.bind(targetClient) :
        targetClient.execute.bind(targetClient);
      const [rows] = await runner(sql, params);
      return rows;
    }
    return targetClient.query(sql, params);
  };
  const dispatchSqlModeDecision = async (cleanReq, adapterId, executeSql, executeSlotSql) => {
    const profileConfig = dataset?.profileConfig || null;
    if (config.executionMode === SCENARIO_B_EXECUTION_MODE.SERVER_FUNCTION_OR_PROCEDURE) {
      return executeServerFunctionDecision({
        executeSql, profileConfig, request: cleanReq, targetId, adapterId,
        preloadVerified: datasetVerified,
      });
    }
    if (config.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE) {
      return executeColocatedServiceDecision({
        config, serviceInvoker, request: cleanReq, targetId, adapterId,
        preloadVerified: datasetVerified,
      });
    }
    return executeAppCoordinatorPushdownDecision({
      executeSql, executeSlotSql, dialect, profileConfig, request: cleanReq, targetId, adapterId,
      preloadVerified: datasetVerified,
    });
  };
  const createWorkerSqlClient = (key) =>
    createNewSqlClient(sqlPoolParams[(key - 1) % sqlPoolParams.length]);
  const executeTransactionalSqlDecision = async (cleanReq, workerId, adapterId, checkOracle) => {
    const sqlPool = await getOrCreatePool(workerClientPools, workerId, createWorkerSqlClient);
    for (const sc of sqlPool) {
      if (!isMysql && typeof sc.connect === 'function') await sc.connect();
    }
    const primary = sqlPool[0];
    const executeSql = (sql, params = []) => runSqlOnClient(primary, sql, params);
    const executeSlotSql = (slotIdx, sql, params = []) =>
      runSqlOnClient(sqlPool[Math.max(0, Number(slotIdx) || 0) % sqlPool.length], sql, params);
    await (isMysql ? primary.beginTransaction() : primary.query('BEGIN'));
    let response;
    try {
      response = checkOracle(
        await dispatchSqlModeDecision(cleanReq, adapterId, executeSql, executeSlotSql),
      );
    } catch (err) {
      try {
        await (isMysql ? primary.rollback() : primary.query('ROLLBACK'));
      } catch {
        // Transport failure cleanup is owned by benchmark-oltp-attempt-capture.
      }
      throw err;
    }
    await (isMysql ? primary.commit() : primary.query('COMMIT'));
    return response;
  };

  const executeAdminSql = async (sql, params = []) =>
    runAdminSqlOnClient(await ensureAdminClient(), sql, params);
  const ensureAdminParallelPool = async () => {
    const primary = await ensureAdminClient();
    while (adminParallelClients.length < ADMIN_PARALLEL_POOL_SIZE - 1) {
      const slot = adminParallelClients.length + 1;
      const params = sqlPoolParams[slot % sqlPoolParams.length];
      adminParallelClients.push(await createNewSqlClient(params));
    }
    return arrayMap(
      [primary, ...adminParallelClients],
      (client) => (sql, params = []) => runAdminSqlOnClient(client, sql, params),
    );
  };

  return {
    targetId, adapterId: config.adapters.workloadAdapterId, config,
    requiresServiceDeployment: hasHttpIngress,
    async prepareDataset() {
      if (config.executionMode === SCENARIO_B_EXECUTION_MODE.COLOCATED_COMPUTE_SERVICE &&
          !hasHttpIngress) {
        requireColocatedServiceInvoker(serviceInvoker, config, targetId);
      }
      if (isMysql) await ensureMysqlDatabaseExists(createMysqlConnection, connParams);
      if (isStreamingV3) {
        const executeSqlPool = await ensureAdminParallelPool();
        streamingLoadSummary = await prepareStreamingDataset({
          ensureAdminClient, executeAdminSql, executeSqlPool, dataset, config, dialect,
          requiresValkey, targetId,
        });
      } else {
        await ensureAdminClient();
        if (requiresValkey) {
          valkeyPreloadState = await prepareMaterializedValkeyDataset({
            executeAdminSql, ensureAdminValkeyClient, dataset, config, dialect, targetId,
          });
        } else {
          const executeSqlPool = await ensureAdminParallelPool();
          await populateScenarioBSqlTables(
            executeAdminSql, dialect, dataset, config, null, {executeSqlPool},
          );
        }
      }
      return {resetMethod: 'created-and-loaded'};
    },
    async deployServices(options = {}) {
      if (!hasHttpIngress) {
        throw createTypedError(
          'COMPILED_RISK_SERVICE_MISSING',
          `Target "${targetId}" is not configured for Lagrange HTTP service deployment`,
        );
      }
      deployedServicesManifest = await deployLagrangeScenarioBServices({
        executeSql: executeAdminSql, extractRowsArray, ...options,
      });
      return deployedServicesManifest;
    },
    async verifyRetainedServices(options = {}, expectedServiceManifest = null) {
      if (!hasHttpIngress) {
        throw createTypedError(
          'COMPILED_RISK_SERVICE_MISSING',
          `Target "${targetId}" is not configured for Lagrange HTTP service verification`,
        );
      }
      deployedServicesManifest = await verifyRetainedScenarioBServices({
        executeSql: executeAdminSql, extractRowsArray, expectedServiceManifest, ...options,
      });
      return deployedServicesManifest;
    },
    async verifyBindingPlacement(options = {}) {
      if (!deployedServicesManifest) {
        throw Object.assign(
          createTypedError('SCENARIO_B_SERVICES_NOT_DEPLOYED', `Services not deployed for "${targetId}"`),
          {phase: 'binding_cells_ready'},
        );
      }
      bindingPlacementReceipt = await awaitScenarioBBindingPlacement({
        deployedBindings: deployedServicesManifest.deployedBindings,
        executeSql: executeAdminSql, extractRowsArray,
        expectedClusterNodeCount: httpTargets.length,
        expectedReplicationFactor: dataset?.profileConfig?.replicationFactor, ...options,
      });
      return bindingPlacementReceipt;
    },
    async verifyIngress(options = {}) {
      if (!deployedServicesManifest) {
        throw Object.assign(
          createTypedError('SCENARIO_B_SERVICES_NOT_DEPLOYED', `Services not deployed for "${targetId}"`),
          {phase: 'ingress_verified'},
        );
      }
      if (!bindingPlacementReceipt) {
        throw Object.assign(
          createTypedError(
            'SCENARIO_B_BINDING_PLACEMENT_NOT_VERIFIED',
            `Binding placement not verified for "${targetId}"`,
          ),
          {phase: 'ingress_verified'},
        );
      }
      await connectLagrangeHttpClients(httpTargets, httpClients, createHttpServiceClient);
      const ingressReceipt = await verifyScenarioBHttpAndCallIngress({
        deployedBindings: deployedServicesManifest.deployedBindings,
        executeSql: executeAdminSql, extractRowsArray, httpClients,
        oracleLookup: (probeReq) => evaluateScenarioBRequestOracle(dataset, probeReq),
        profileId: dataset.profileId, trialIdempotencyPrefix,
        workloadVersion: dataset.workloadVersion || SCENARIO_B_WORKLOAD_VERSION.V1_SHALLOW,
        ...options,
      });
      activeHttpInvoker = createLagrangeHttpRoundRobinInvoker(
        httpClients, deployedServicesManifest, trialIdempotencyPrefix,
      );
      return ingressReceipt;
    },
    async verifyDataset(verifyOpts = {}) {
      if (isStreamingV3) {
        if (!streamingLoadSummary) {
          if (verifyOpts?.retained === true &&
              typeof dataset.computeStreamingVerification === 'function') {
            streamingLoadSummary = dataset.computeStreamingVerification();
          } else {
            throw createTypedError(
              'SCENARIO_B_STREAMING_LOAD_NOT_PREPARED',
              'Streaming v3 dataset must be prepared before verification',
            );
          }
        }
        const executeSqlPool = await ensureAdminParallelPool();
        const res = await verifyObservedDatasetSnapshotStreaming(
          executeAdminSql, streamingLoadSummary, {dialect: readbackDialect, executeSqlPool},
        );
        datasetVerified = res.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED;
        return formatStreamingVerifyResult(res, streamingLoadSummary);
      }
      const vClient = requiresValkey ? await ensureAdminValkeyClient() : null;
      const executeSqlPool = await ensureAdminParallelPool();
      const result = await verifyScenarioBLoadedDataset({
        executeSql: executeAdminSql, executeSqlPool, dataset, valkeyClient: vClient,
        valkeyPreloadState, requiresValkeyPreload: requiresValkey,
      });
      datasetVerified = result.status === OLTP_DATASET_VERIFICATION_STATUS.VERIFIED;
      return result;
    },
    async observeDatasetSnapshot() {
      if (isStreamingV3) {
        if (!streamingLoadSummary) {
          throw createTypedError(
            'SCENARIO_B_STREAMING_LOAD_NOT_PREPARED',
            'Streaming v3 dataset must be prepared before snapshot observation',
          );
        }
        const executeSqlPool = await ensureAdminParallelPool();
        const res = await verifyObservedDatasetSnapshotStreaming(
          executeAdminSql, streamingLoadSummary, {dialect: readbackDialect, executeSqlPool},
        );
        return formatStreamingSnapshotResult(res);
      }
      const vClient = requiresValkey ? await ensureAdminValkeyClient() : null;
      const executeSqlPool = await ensureAdminParallelPool();
      return readObservedDatasetSnapshot({
        executeSql: executeAdminSql, executeSqlPool, valkeyClient: vClient,
        requiresValkeyPreload: requiresValkey,
      });
    },
    async observePartitionTransitions() {
      if (config.engineFamily !== 'lagrange') return objectFreeze([]);
      const raw = await executeAdminSql(
        'SELECT table_name, partition_count, partition_transition_state, ' +
          'partition_transition_metadata FROM tables', [],
      );
      const scenarioTables = new Set(arrayMap(TABLE_TO_DATASET_KEY, ([t]) => t));
      const active = [];
      for (const row of extractRowsArray(raw)) {
        const tableName = String(row?.table_name ?? '');
        const transitionState = row?.partition_transition_state;
        if (!scenarioTables.has(tableName) || typeof transitionState !== 'string' ||
            stringTrim(transitionState) === '') continue;
        active.push(buildObservedTransitionEntry(row, tableName, transitionState));
      }
      return objectFreeze(active);
    },
    async observeLeaderlessPartitionDiagnostics(partitionIds) {
      if (config.engineFamily !== 'lagrange' || !Array.isArray(partitionIds)) {
        return objectFreeze({replicaOperations: objectFreeze([]), services: objectFreeze([])});
      }
      const targetIds = new Set(
        arrayFilter(partitionIds, (id) => typeof id === 'string' && id.length > 0).slice(0, 8),
      );
      if (targetIds.size === 0) {
        return objectFreeze({replicaOperations: objectFreeze([]), services: objectFreeze([])});
      }
      const [opsRaw, svcRaw] = await Promise.all([
        executeAdminSql(
          'SELECT operation_id, partition_id, type, source_node_id, target_node_id, ' +
            'workflow_step, status, create_admission_state, error_message, completed_at, ' +
            'steps_history FROM replica_operations', [],
        ),
        executeAdminSql(
          'SELECT service_id, partition_id, node_id, status, raft_role FROM services', [],
        ),
      ]);
      const match = (raw) => arrayFilter(
        extractRowsArray(raw), (row) => targetIds.has(String(row?.partition_id ?? '')),
      ).slice(0, 32);
      const ops = arrayMap(match(opsRaw), summarizeLeaderlessReplicaOperationRow);
      return objectFreeze({
        replicaOperations: objectFreeze(ops),
        services: objectFreeze(arrayMap(match(svcRaw), summarizeLeaderlessServiceRow)),
      });
    },
    getExpectedDatasetVerification() {
      if (isStreamingV3 && streamingLoadSummary) {
        return objectFreeze({
          expectedTableRows: streamingLoadSummary.tableRowCounts,
          expectedLogicalChecksum: streamingLoadSummary.datasetDigest,
          expectedValkeyLogicalChecksum: null, streaming: true,
          verificationMethod: streamingLoadSummary.verificationMethod,
        });
      }
      return computeExpectedDatasetVerification(dataset);
    },
    async executeDecision(request) {
      const cleanReq = toScenarioBProductRequestPayload(request);
      assertScenarioBProductRequestClean(cleanReq);
      const workerId = request?.workerId || 1;
      const adapterId = config.adapters.workloadAdapterId;
      const checkOracle = (res) => {
        verifyScenarioBDecisionResult(evaluateScenarioBRequestOracle(dataset, cleanReq), res);
        return res;
      };
      if (requiresValkey) {
        const valkeyPool =
          await getOrCreatePool(workerValkeyPools, workerId, createNewValkeyClient);
        return checkOracle(await executeValkeyPreloadDecision({
          valkeyPool, valkeyPreloadState, request: cleanReq, targetId, adapterId,
        }));
      }
      if (activeHttpInvoker) {
        return checkOracle(await executeColocatedServiceDecision({
          config, serviceInvoker: activeHttpInvoker, request: cleanReq, targetId, adapterId,
          preloadVerified: datasetVerified, statementsExecuted: 1,
        }));
      }
      if (hasHttpIngress) {
        throw createTypedError(
          'SCENARIO_B_INGRESS_NOT_VERIFIED',
          `Target "${targetId}" must verify HTTP ingress before executing decisions`,
        );
      }
      return executeTransactionalSqlDecision(cleanReq, workerId, adapterId, checkOracle);
    },
    retireIdleHttpConnections: (options = {}) => retireHttpClientsIdleSockets(httpClients, options),
    async close() {
      const clientsToClose = [...httpClients, ...adminParallelClients];
      httpClients.length = 0;
      adminParallelClients.length = 0;
      if (adminClient) clientsToClose.push(adminClient);
      if (adminValkeyClient) clientsToClose.push(adminValkeyClient);
      adminClient = null;
      adminValkeyClient = null;
      for (const pool of workerClientPools.values()) clientsToClose.push(...pool);
      workerClientPools.clear();
      for (const pool of workerValkeyPools.values()) clientsToClose.push(...pool);
      workerValkeyPools.clear();
      for (const c of clientsToClose) {
        if (typeof c.end === 'function') await c.end();
      }
    },
  };
}

export {
  TABLE_TO_DATASET_KEY, buildLagrangeHttpServiceResponse, computeExpectedDatasetVerification,
  createScenarioBTargetAdapter, hasGenuineOverlappingFanOutStageSpans, readObservedDatasetSnapshot,
};

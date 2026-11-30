import {createHash} from 'node:crypto';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const arraySlice = Function.call.bind(Array.prototype.slice);
const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const objectFreeze = Object.freeze;
const objectKeys = Object.keys;

export const SCENARIO_B_DECISION_OUTCOME = objectFreeze({
  APPROVE: 'APPROVE',
  REVIEW: 'REVIEW',
  BLOCK: 'BLOCK',
});

export const SCENARIO_B_MAX_DECISION_BYTES = 1024;

export const SCENARIO_B_STAGE_CONFIG = objectFreeze({
  'account': objectFreeze({tableName: 'accountEvents', idKey: 'accountId'}),
  'merchant': objectFreeze({tableName: 'merchantEvents', idKey: 'merchantId'}),
  'device': objectFreeze({tableName: 'deviceEvents', idKey: 'deviceId'}),
  'related-account': objectFreeze({tableName: 'relatedAccountEvents', idKey: 'relatedAccountId'}),
});

const GRAPH_SHAPES = objectFreeze(['local-only', 'one-remote-stage', 'sequential', 'fan-out']);

function isRowFlagged(row) {
  return (row.flagged || row.chargebackFlag || row.failedAuthCount || 0) > 0;
}

function resolveRowBytesScanned(row) {
  if (typeof row.byteSize === 'number' && row.byteSize > 0) return row.byteSize;
  if (typeof row.eventPayload === 'string') {
    return Buffer.byteLength(row.eventPayload, 'utf8') + 64;
  }
  return 0;
}

function aggregateMatchingRows(matchingRows) {
  let bytesScanned = 0;
  let sumAmountCents = 0;
  let sumRiskPoints = 0;
  let flaggedCount = 0;
  let crossEntityAlertCount = 0;

  for (let i = 0; i < matchingRows.length; i += 1) {
    const r = matchingRows[i];
    bytesScanned += resolveRowBytesScanned(r);
    sumAmountCents += (r.amountCents || 0);
    sumRiskPoints += (r.riskPoints || 0);
    if (isRowFlagged(r)) flaggedCount += 1;
    if ((r.crossEntityAlert || 0) > 0) crossEntityAlertCount += 1;
  }

  return {
    bytesScanned,
    sumAmountCents,
    sumRiskPoints,
    flaggedCount,
    crossEntityAlertCount,
  };
}

function getStageEvents(dataset, stageName) {
  const config = SCENARIO_B_STAGE_CONFIG[stageName];
  if (!config) throw new Error(`Unknown stageName: ${stageName}`);
  const events = dataset?.tables?.[config.tableName];
  if (!Array.isArray(events)) throw new Error(`Table ${config.tableName} is not an array`);
  return {config, events};
}

export function computeScenarioBStageReductionFromAggregates({
  stageName,
  entityId,
  rowsScanned,
  bytesScanned,
  sumAmountCents,
  sumRiskPoints,
  flaggedCount,
  crossEntityAlertCount,
}) {
  const scoreBps = sumRiskPoints + (flaggedCount * 25);
  const emittedBytes = 64;
  const stageDigest = createHash('sha256').update(JSON.stringify({
    stageName,
    entityId,
    rowsScanned,
    bytesScanned,
    sumAmountCents,
    sumRiskPoints,
    flaggedCount,
    crossEntityAlertCount,
    scoreBps,
  })).digest('hex');

  return objectFreeze({
    stageName,
    entityId,
    rowsScanned,
    bytesScanned,
    emittedBytes,
    sumAmountCents,
    sumRiskPoints,
    flaggedCount,
    crossEntityAlertCount,
    scoreBps,
    stageDigest,
  });
}

export function reduceScenarioBEntityStage(dataset, stageName, entityId) {
  const {config, events} = getStageEvents(dataset, stageName);
  const matchingRows = arrayFilter(events, (row) => row?.[config.idKey] === entityId);
  if (matchingRows.length === 0) {
    throw new Error(`No matching rows for stage "${stageName}" and entityId "${entityId}"`);
  }

  const aggregates = aggregateMatchingRows(matchingRows);
  return computeScenarioBStageReductionFromAggregates({
    stageName,
    entityId,
    rowsScanned: matchingRows.length,
    ...aggregates,
  });
}

export function buildScenarioBDecisionFromStages(requestId, actualGraphShape, stages) {
  const sequentialRemoteRounds = actualGraphShape === 'local-only' ? 0 :
    (actualGraphShape === 'sequential' ? 2 : 1);
  let totalScoreBps = 0;
  let totalRowsScanned = 0;
  let totalBytesScanned = 0;
  let totalEmittedBytes = 0;
  for (let i = 0; i < stages.length; i += 1) {
    totalScoreBps += stages[i].scoreBps;
    totalRowsScanned += stages[i].rowsScanned;
    totalBytesScanned += stages[i].bytesScanned;
    totalEmittedBytes += stages[i].emittedBytes;
  }

  const decision = totalScoreBps >= 6000 ?
    SCENARIO_B_DECISION_OUTCOME.BLOCK :
    (totalScoreBps >= 1500 ?
      SCENARIO_B_DECISION_OUTCOME.REVIEW :
      SCENARIO_B_DECISION_OUTCOME.APPROVE);

  const stageDigests = objectFreeze(
    Object.fromEntries(arrayMap(stages, (s) => [s.stageName, s.stageDigest])),
  );
  const decisionPayload = {
    requestId,
    actualGraphShape,
    decision,
    totalScoreBps,
    stageDigests,
  };
  const decisionBytes = Buffer.byteLength(JSON.stringify(decisionPayload), 'utf8');
  if (decisionBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error('Scenario B decision payload exceeds 1 KiB limit');
  }
  const oracleDigest = createHash('sha256').update(JSON.stringify(decisionPayload)).digest('hex');

  const result = {
    requestId,
    actualGraphShape,
    decision,
    totalScoreBps,
    sequentialRemoteRounds,
    totalRowsScanned,
    totalBytesScanned,
    totalEmittedBytes,
    decisionBytes,
    stageDigests,
    oracleDigest,
  };
  Object.defineProperty(result, 'stages', {
    value: objectFreeze([...stages]),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return objectFreeze(result);
}

export function evaluateScenarioBRequestOracle(dataset, request) {
  const accountStage = reduceScenarioBEntityStage(dataset, 'account', request.accountId);
  let actualGraphShape;
  let stages;

  if (accountStage.scoreBps < 1000) {
    actualGraphShape = 'local-only';
    stages = [accountStage];
  } else if (accountStage.scoreBps >= 5000 && accountStage.crossEntityAlertCount > 0) {
    actualGraphShape = 'fan-out';
    stages = [
      accountStage,
      reduceScenarioBEntityStage(dataset, 'merchant', request.merchantId),
      reduceScenarioBEntityStage(dataset, 'device', request.deviceId),
      reduceScenarioBEntityStage(dataset, 'related-account', request.relatedAccountId),
    ];
  } else {
    const merchantStage = reduceScenarioBEntityStage(dataset, 'merchant', request.merchantId);
    if (merchantStage.scoreBps >= 2000) {
      actualGraphShape = 'sequential';
      stages = [
        accountStage,
        merchantStage,
        reduceScenarioBEntityStage(dataset, 'device', request.deviceId),
      ];
    } else {
      actualGraphShape = 'one-remote-stage';
      stages = [accountStage, merchantStage];
    }
  }

  return buildScenarioBDecisionFromStages(request.requestId, actualGraphShape, stages);
}

function verifyExactStageDigests(expectedDigests, observedDigests) {
  if (!expectedDigests || typeof expectedDigests !== 'object') {
    throw new Error('oracleExpected.stageDigests must be an object');
  }
  if (!observedDigests || typeof observedDigests !== 'object') {
    throw new Error('observedResult.stageDigests must be an object');
  }
  const expectedKeys = arraySort(objectKeys(expectedDigests));
  const observedKeys = arraySort(objectKeys(observedDigests));
  if (expectedKeys.length !== observedKeys.length) {
    throw new Error(
      `stageDigests stage count mismatch: expected ${expectedKeys.length}, got ${observedKeys.length}`,
    );
  }
  for (let i = 0; i < expectedKeys.length; i += 1) {
    const stageKey = expectedKeys[i];
    if (stageKey !== observedKeys[i]) {
      throw new Error(`stageDigests stage key mismatch: expected ${stageKey}, got ${observedKeys[i]}`);
    }
    if (expectedDigests[stageKey] !== observedDigests[stageKey]) {
      throw new Error(
        `stageDigests[${stageKey}] mismatch: expected ${expectedDigests[stageKey]}, ` +
          `got ${observedDigests[stageKey]}`,
      );
    }
  }
}

export function verifyScenarioBDecisionResult(oracleExpected, observedResult) {
  if (!oracleExpected || typeof oracleExpected !== 'object') {
    throw new Error('oracleExpected must be an object');
  }
  if (!observedResult || typeof observedResult !== 'object') {
    throw new Error('observedResult must be an object');
  }
  const matchFields = ['requestId', 'actualGraphShape', 'decision', 'totalScoreBps', 'oracleDigest'];
  for (let i = 0; i < matchFields.length; i += 1) {
    const key = matchFields[i];
    if (oracleExpected[key] !== observedResult[key]) {
      throw new Error(`${key} mismatch: expected ${oracleExpected[key]}, got ${observedResult[key]}`);
    }
  }
  verifyExactStageDigests(oracleExpected.stageDigests, observedResult.stageDigests);

  // Measure actual serialized response byte length directly; never trust
  // self-reported `decisionBytes` when a response exceeds 1 KiB.
  const actualSerializedBytes = Buffer.byteLength(JSON.stringify(observedResult), 'utf8');
  if (actualSerializedBytes > SCENARIO_B_MAX_DECISION_BYTES) {
    throw new Error(
      `Serialized response byte length (${actualSerializedBytes}) exceeds ` +
        `1 KiB limit (${SCENARIO_B_MAX_DECISION_BYTES})`,
    );
  }
  if (
    typeof observedResult.decisionBytes !== 'number' ||
    observedResult.decisionBytes <= 0 ||
    observedResult.decisionBytes > SCENARIO_B_MAX_DECISION_BYTES
  ) {
    throw new Error(
      `decisionBytes exceeds limit ${SCENARIO_B_MAX_DECISION_BYTES}: ` +
        `got ${observedResult.decisionBytes}`,
    );
  }
  return true;
}

function percentile(sortedNums, p) {
  if (!sortedNums || sortedNums.length === 0) return 0;
  const rank = p > 1 ? p / 100 : p;
  const index = Math.min(sortedNums.length - 1, Math.max(0, Math.floor(rank * sortedNums.length)));
  return sortedNums[index];
}

function validateSummarizeOptions(observedRuns, workloadPlan) {
  if (!Array.isArray(observedRuns)) throw new Error('observedRuns must be an array');
  if (!workloadPlan || !Array.isArray(workloadPlan.requests)) {
    throw new Error('workloadPlan.requests must be an array');
  }
  if (observedRuns.length !== workloadPlan.requests.length) {
    throw new Error(
      `observedRuns count (${observedRuns.length}) does not match ` +
        `requests count (${workloadPlan.requests.length})`,
    );
  }
}

function createInitialShapeStats() {
  return {
    'local-only': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'one-remote-stage': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'sequential': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
    'fan-out': {latencies: [], totalEdgeBytes: 0, totalRounds: 0},
  };
}

function extractRunLatency(run) {
  if (typeof run.latencyMs === 'number') return run.latencyMs;
  return run.latency || 0;
}

function extractRunEdgeBytes(run, oracle) {
  if (typeof run.remoteEdgeBytes === 'number') return run.remoteEdgeBytes;
  if (typeof run.result?.remoteEdgeBytes === 'number') return run.result.remoteEdgeBytes;
  const total = oracle.totalEmittedBytes || 0;
  const stage0 = oracle.stages[0]?.emittedBytes || 0;
  return Math.max(0, total - stage0);
}

function extractRunRounds(run, oracle) {
  if (typeof run.sequentialRemoteRounds === 'number') return run.sequentialRemoteRounds;
  if (typeof run.result?.sequentialRemoteRounds === 'number') {
    return run.result.sequentialRemoteRounds;
  }
  return oracle.sequentialRemoteRounds;
}

function extractRunCoordinatorCpu(run) {
  if (typeof run.coordinatorCpuMs === 'number') return run.coordinatorCpuMs;
  if (typeof run.result?.coordinatorCpuMs === 'number') {
    return run.result.coordinatorCpuMs;
  }
  return 0;
}

function processObservedRun(context, i) {
  const {dataset, workloadPlan, observedRuns, shapeStats, allLatencies} = context;
  const request = workloadPlan.requests[i];
  const run = observedRuns[i];
  if (!run || typeof run !== 'object') throw new Error(`observedRuns[${i}] must be an object`);

  const oracle = evaluateScenarioBRequestOracle(dataset, request);
  verifyScenarioBDecisionResult(oracle, run.result);

  const shape = run.result.actualGraphShape;
  const stats = shapeStats[shape] ||
    (shapeStats[shape] = {latencies: [], totalEdgeBytes: 0, totalRounds: 0});

  const latency = extractRunLatency(run);
  allLatencies.push(latency);
  stats.latencies.push(latency);

  const edgeBytes = extractRunEdgeBytes(run, oracle);
  stats.totalEdgeBytes += edgeBytes;

  const rounds = extractRunRounds(run, oracle);
  stats.totalRounds += rounds;

  const cpu = extractRunCoordinatorCpu(run);

  return {edgeBytes, rounds, cpu};
}

function accumulateObservedRuns(dataset, workloadPlan, observedRuns) {
  const shapeStats = createInitialShapeStats();
  const allLatencies = [];
  let totalRemoteEdgeBytes = 0;
  let totalSequentialRemoteRounds = 0;
  let totalCoordinatorCpuMs = 0;

  const context = {dataset, workloadPlan, observedRuns, shapeStats, allLatencies};
  for (let i = 0; i < observedRuns.length; i += 1) {
    const {edgeBytes, rounds, cpu} = processObservedRun(context, i);
    totalRemoteEdgeBytes += edgeBytes;
    totalSequentialRemoteRounds += rounds;
    totalCoordinatorCpuMs += cpu;
  }

  return {
    shapeStats,
    allLatencies,
    totalRemoteEdgeBytes,
    totalSequentialRemoteRounds,
    totalCoordinatorCpuMs,
  };
}

function buildPerShapeSummary(shapeStats) {
  const perShape = {};
  for (let i = 0; i < GRAPH_SHAPES.length; i += 1) {
    const shape = GRAPH_SHAPES[i];
    const stats = shapeStats[shape] || {latencies: [], totalEdgeBytes: 0, totalRounds: 0};
    const count = stats.latencies.length;
    const sorted = count > 0 ? arraySort(stats.latencies, (a, b) => a - b) : [];
    perShape[shape] = objectFreeze({
      count,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      avgRemoteEdgeBytes: count > 0 ? stats.totalEdgeBytes / count : 0,
      avgSequentialRemoteRounds: count > 0 ? stats.totalRounds / count : 0,
    });
  }
  return perShape;
}

export function summarizeScenarioBSystemRun(options = {}) {
  const {
    dataset,
    workloadPlan,
    systemId,
    comparatorMode,
    observedRuns,
    durationMs = 1000,
    sloP99Ms = 100,
    maxErrorRate = 0.01,
  } = options;

  validateSummarizeOptions(observedRuns, workloadPlan);

  const {
    shapeStats,
    allLatencies,
    totalRemoteEdgeBytes,
    totalSequentialRemoteRounds,
    totalCoordinatorCpuMs,
  } = accumulateObservedRuns(dataset, workloadPlan, observedRuns);

  const sortedLatencies = arraySort(arraySlice(allLatencies, 0), (a, b) => a - b);
  const p50 = percentile(sortedLatencies, 50);
  const p95 = percentile(sortedLatencies, 95);
  const p99 = percentile(sortedLatencies, 99);
  const latencyMs = objectFreeze({p50, p95, p99});

  const opsPerSec = Number(
    numberToFixed((observedRuns.length * 1000) / Math.max(1, durationMs), 6),
  );
  const runCount = observedRuns.length;
  const avgRemoteEdgeBytes = runCount > 0 ? totalRemoteEdgeBytes / runCount : 0;
  const avgSequentialRemoteRounds = runCount > 0 ? totalSequentialRemoteRounds / runCount : 0;
  const sloMet = p99 <= sloP99Ms;

  const perShape = buildPerShapeSummary(shapeStats);

  return objectFreeze({
    systemId,
    comparatorMode,
    totalDecisions: runCount,
    opsPerSec,
    committedPerSec: opsPerSec,
    terminalCompletedPerSec: opsPerSec,
    conflictExhaustedPerSec: 0,
    conflictExhaustedRate: 0,
    drainMs: durationMs,
    rateDenominators: objectFreeze({
      throughputWindow: 'max(scheduledMs, drainMs)',
      errorAndConflictRateDenominator: 'issued',
    }),
    latencyMs,
    avgRemoteEdgeBytes,
    avgSequentialRemoteRounds,
    totalCoordinatorCpuMs,
    errorRate: 0,
    sloP99Ms,
    maxErrorRate,
    sloMet,
    perShape: objectFreeze(perShape),
  });
}

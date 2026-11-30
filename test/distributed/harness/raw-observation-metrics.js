// Derived metrics of one v2 run record, computed from its retained observations
// only (design note: "Derived metrics are computed by the store from
// observations only"). The latency summaries, the quantile method and the
// completion rate are owned by benchmark-operation-outcome.js; the window is
// max(scheduledMs, drainMs). A statistic without samples is null, never 0.
import {
  OPERATION_OUTCOME, benchmarkTerminalCompletedCount, summarizeBenchmarkLatencies,
  summarizeBenchmarkRates,
} from './benchmark-operation-outcome.js';
import {summarizeOltpBaselineLatencies} from './oltp-baseline-workload.js';
import {
  AGGREGATION_METHOD_MEDIAN, aggregateStrategyClientStatementsAndRetries,
  aggregateStrategyExecutionLatencyByKind, deriveExecutionLatencyByKind,
  summarizeClientStatementsAndRetries, summarizeStrategyTransactionTelemetry,
  summarizeTrialTransactionTelemetry,
} from './raw-observation-transaction-telemetry.js';
import {
  arrayFilter, arrayFind, arrayIncludes, arrayIsArray, arrayMap, arrayPush, dateParse,
  numberIsFinite, objectFreeze,
} from './real-product-captured-intrinsics.js';

const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const arraySort = Function.call.bind(Array.prototype.sort);

const OBSERVATIONS_FIELD = Object.freeze({
  REQUESTS: 'requests', ACCOUNTING: 'accounting', WINDOW: 'window',
  RUN_STATUS: 'runStatus', STATEMENT_CATALOG: 'statementCatalog',
});
const WINDOW_FIELD = Object.freeze({
  SCHEDULED_MS: 'scheduledMs', DRAIN_MS: 'drainMs', DRAIN_OVERRUN_MS: 'drainOverrunMs',
});
const HEADER_RECORD_TYPE = 'campaign-header';
const RUN_RECORD_TYPE = 'run';
const VERIFIED_STATUS = 'verified';
const SERIALIZATION_SQLSTATE = '40001';
const MATRIX_SIDES = Object.freeze(['atDeployment', 'before', 'after']);
const INITIAL_EPOCH = 1;
const MIN_DRIFT_TRIALS = 2;

const METRIC_DIGITS = 3;
const SEC_DIGITS = 2;
const MS_PER_SEC = 1000;
const EXPECTED_RESET_CASE_IDS = Object.freeze([
  'visibility', 'payment', 'order-status', 'delivery', 'stock-level',
  'failure-atomicity', 'retryable-conflict', 'durability',
]);
const COMPLETED_STATUS = 'completed';
const DATASET_RESET_KIND = 'dataset-reset';
const QUANTILES = Object.freeze(['p50', 'p95', 'p99']);

function round(value, digits = METRIC_DIGITS) {
  return value === null || !numberIsFinite(value) ? null : Number(numberToFixed(value, digits));
}

function parseIsoMs(iso) {
  if (typeof iso !== 'string' || iso.length === 0) return null;
  const parsed = dateParse(iso);
  return numberIsFinite(parsed) ? parsed : null;
}

function diffSec(startMs, endMs) {
  if (startMs === null || endMs === null || endMs < startMs) return null;
  return round((endMs - startMs) / MS_PER_SEC, SEC_DIGITS);
}

function deriveWarmupSec(observations) {
  const records = observations?.warmup?.records;
  if (!Array.isArray(records) || records.length === 0) return null;
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = Number.NEGATIVE_INFINITY;
  for (const r of records) {
    if (numberIsFinite(r?.issuedAtMs) && r.issuedAtMs < minStart) minStart = r.issuedAtMs;
    if (numberIsFinite(r?.completedAtMs) && r.completedAtMs > maxEnd) maxEnd = r.completedAtMs;
  }
  return minStart <= maxEnd ? round((maxEnd - minStart) / MS_PER_SEC, SEC_DIGITS) : null;
}

function deriveMaxRequestFieldSec(requests, field) {
  if (!Array.isArray(requests)) return null;
  let maxMs = -1;
  for (const r of requests) {
    const val = r?.[field];
    if (numberIsFinite(val) && val >= 0 && val > maxMs) maxMs = val;
  }
  return maxMs >= 0 ? round(maxMs / MS_PER_SEC, METRIC_DIGITS) : null;
}

function hasExpectedResetSequence(resets) {
  if (resets.length !== EXPECTED_RESET_CASE_IDS.length) return false;
  for (let i = 0; i < EXPECTED_RESET_CASE_IDS.length; i += 1) {
    if (resets[i]?.caseId !== EXPECTED_RESET_CASE_IDS[i]) return false;
  }
  return true;
}

// Each dataset-reset event in EXPECTED_RESET_CASE_IDS is emitted when dataset
// preparation finishes before the named case executes (Case 1 runs on the
// initial dataset; resets[0] prepares Case 2 visibility, ..., resets[7]
// prepares Case 9 durability before pre-restart commit, restart, recovery, and
// pre-measurement workload reload).
function derivePartsSec(run, tReadyMs, tMeasureStartMs, warmupSec) {
  const resets = arrayFilter(run.harnessEvents || [], (e) => e?.kind === DATASET_RESET_KIND);
  if (!hasExpectedResetSequence(resets) || tReadyMs === null || tMeasureStartMs === null) {
    return null;
  }
  const times = arrayMap(resets, (e) => parseIsoMs(e.at));
  if (arrayIncludes(times, null)) return null;
  const gateEndMs = tMeasureStartMs - ((warmupSec ?? 0) * MS_PER_SEC);
  return {
    case1NewOrderAndVisibilityResetSec: diffSec(tReadyMs, times[0]),
    case2VisibilityAndPaymentResetSec: diffSec(times[0], times[1]),
    case3PaymentAndOrderStatusResetSec: diffSec(times[1], times[2]),
    case4OrderStatusAndDeliveryResetSec: diffSec(times[2], times[3]),
    case5DeliveryAndStockLevelResetSec: diffSec(times[3], times[4]),
    case6StockLevelAndFailureAtomicityResetSec: diffSec(times[4], times[5]),
    case7FailureAtomicityAndRetryableConflictResetSec: diffSec(times[5], times[6]),
    case8RetryableConflictAndDurabilityResetSec: diffSec(times[6], times[7]),
    case9DurabilityAndWorkloadReloadSec: round(Math.max(0, (gateEndMs - times[7]) / MS_PER_SEC),
      SEC_DIGITS),
  };
}

function deriveRunTimingsSec(run, latencies) {
  const observations = run.observations;
  if (observations?.[OBSERVATIONS_FIELD.RUN_STATUS] !== COMPLETED_STATUS ||
      (observations?.[OBSERVATIONS_FIELD.ACCOUNTING]?.committed ?? 0) === 0) {
    return null;
  }
  const tStartMs = parseIsoMs(run.execution?.startedAt);
  const tEndMs = parseIsoMs(run.execution?.endedAt);
  const tReadyMs = parseIsoMs(run.deployment?.readiness?.observedAt);
  const window = observations[OBSERVATIONS_FIELD.WINDOW] ?? null;
  const tMeasureStartMs = parseIsoMs(window?.startedAt);
  const tMeasureEndMs = parseIsoMs(window?.endedAt);
  const warmupSec = deriveWarmupSec(observations);
  const rawGateAndWarmupSec = diffSec(tReadyMs, tMeasureStartMs);
  const semanticGateTotalSec = rawGateAndWarmupSec === null ? null :
    round(Math.max(0, rawGateAndWarmupSec - (warmupSec ?? 0)), SEC_DIGITS);
  const drainMs = window?.[WINDOW_FIELD.DRAIN_MS];
  const workloadDrainSec = numberIsFinite(drainMs) && drainMs >= 0 ?
    round(drainMs / MS_PER_SEC, SEC_DIGITS) : null;
  const requests = observations[OBSERVATIONS_FIELD.REQUESTS];
  const maxSingleTxnExecutionSec = deriveMaxRequestFieldSec(requests, 'executionElapsedMs');
  const maxLatencyMs = latencies?.maxLatencyMs;
  const maxSingleRequestSec = deriveMaxRequestFieldSec(requests, 'latencyMs') ??
    (numberIsFinite(maxLatencyMs) && maxLatencyMs >= 0 ?
      round(maxLatencyMs / MS_PER_SEC, METRIC_DIGITS) : null);
  return {
    totalScenarioSec: diffSec(tStartMs, tEndMs),
    clusterReadySec: diffSec(tStartMs, tReadyMs),
    semanticGateTotalSec,
    warmupSec,
    workloadDrainSec,
    postVerifySec: diffSec(tMeasureEndMs, tEndMs),
    maxSingleTxnExecutionSec,
    maxSingleRequestSec,
    partsSec: derivePartsSec(run, tReadyMs, tMeasureStartMs, warmupSec),
  };
}

function quantiles(summary) {
  if (summary.count === 0) return null;
  const out = {samples: summary.count};
  for (const name of QUANTILES) out[name] = round(summary[name]);
  return out;
}

function deriveRunMetrics(run) {
  const observations = run.observations;
  const accounting = observations[OBSERVATIONS_FIELD.ACCOUNTING];
  const window = observations[OBSERVATIONS_FIELD.WINDOW] ?? null;
  const latencies = summarizeBenchmarkLatencies(observations[OBSERVATIONS_FIELD.REQUESTS],
    accounting);
  const rates = summarizeBenchmarkRates(accounting, window);
  return {
    runId: run.runId, runStatus: observations[OBSERVATIONS_FIELD.RUN_STATUS],
    offeredRatePerSec: run.plan.offeredRatePerSec, repetition: run.plan.repetition,
    windowMs: round(rates.accountingWindowMs), scheduledMs: round(rates.scheduledMs),
    drainMs: round(rates.drainMs), terminalCompleted: rates.terminalCompleted,
    committedPerSec: round(rates.committedPerSec),
    terminalCompletedPerSec: round(rates.terminalCompletedPerSec),
    conflictExhaustedPerSec: round(rates.conflictExhaustedPerSec),
    conflictExhaustedRate: round(rates.conflictExhaustedRate),
    rateDenominators: window ? rates.rateDenominators : null,
    quantileMethod: latencies.quantileMethod, latencyMs: quantiles(latencies.latency),
    attemptLatencyMs: quantiles(latencies.attemptLatency),
    maxLatencyMs: round(latencies.maxLatencyMs), drainOverrunMs: round(rates.drainOverrunMs),
    timingsSec: deriveRunTimingsSec(run, latencies), accounting,
  };
}

function extractSessionRecords(input) {
  if (arrayIsArray(input)) {
    const header = arrayFind(input, (rec) => rec?.recordType === HEADER_RECORD_TYPE) ?? null;
    const runs = arrayFilter(input, (rec) => rec?.recordType === RUN_RECORD_TYPE ||
      (rec && typeof rec === 'object' && rec.recordType !== HEADER_RECORD_TYPE));
    return {header, runs};
  }
  const header = input?.header ?? null;
  const runs = input?.runs ?? input?.records ?? [];
  return {header, runs};
}

function numericMedian(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  const sorted = [...valid];
  arraySort(sorted, (a, b) => a - b);
  const mid = Math.floor(sorted.length / MIN_DRIFT_TRIALS);
  const value = sorted.length % MIN_DRIFT_TRIALS === 1 ?
    sorted[mid] : (sorted[mid - 1] + sorted[mid]) / MIN_DRIFT_TRIALS;
  return round(value);
}

function numericMean(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  let sum = 0;
  for (const val of valid) sum += val;
  return round(sum / valid.length);
}

function requestExecutionElapsedOf(request) {
  if (numberIsFinite(request?.executionElapsedMs)) return request.executionElapsedMs;
  const attempts = request?.attempts;
  if (!arrayIsArray(attempts) || attempts.length === 0) return null;
  const last = attempts[attempts.length - 1];
  if (numberIsFinite(last?.startedMs) && numberIsFinite(last?.endedMs)) {
    return Math.max(0, last.endedMs - last.startedMs);
  }
  return null;
}

function requestQueueDelayOf(request) {
  if (numberIsFinite(request?.queueDelayMs)) return request.queueDelayMs;
  if (numberIsFinite(request?.executionStartedAtMs) && numberIsFinite(request?.intendedStartMs)) {
    return Math.max(0, request.executionStartedAtMs - request.intendedStartMs);
  }
  return null;
}

function requestEndToEndLatencyOf(request) {
  if (numberIsFinite(request?.latencyMs)) return request.latencyMs;
  if (numberIsFinite(request?.completedAtMs) && numberIsFinite(request?.intendedStartMs)) {
    return Math.max(0, request.completedAtMs - request.intendedStartMs);
  }
  return null;
}

function deriveCommittedRequestQuantiles(requests, extractor) {
  if (!arrayIsArray(requests)) return null;
  const committed = arrayFilter(requests, (r) => r?.outcome === OPERATION_OUTCOME.COMMITTED);
  const samples = arrayFilter(arrayMap(committed, extractor), numberIsFinite);
  if (samples.length === 0) return null;
  return quantiles(summarizeOltpBaselineLatencies(samples));
}

function deriveExecutionLatencyQuantiles(requests) {
  return deriveCommittedRequestQuantiles(requests, requestExecutionElapsedOf);
}

function deriveQueueDelayLatencyQuantiles(requests) {
  return deriveCommittedRequestQuantiles(requests, requestQueueDelayOf);
}

function deriveEndToEndLatencyQuantiles(requests) {
  return deriveCommittedRequestQuantiles(requests, requestEndToEndLatencyOf);
}

function accumulateAttemptTimeline(attempt, isCommitted, totals, byCatalogIndex) {
  const timeline = attempt?.timeline;
  if (!arrayIsArray(timeline)) return;
  for (const entry of timeline) {
    if (!arrayIsArray(entry)) continue;
    const [catalogIndex, startedMs, endedMs] = entry;
    const elapsed = numberIsFinite(startedMs) && numberIsFinite(endedMs) ?
      Math.max(0, endedMs - startedMs) : 0;
    totals.statementCount += 1;
    totals.totalStatementElapsedMs += elapsed;
    if (isCommitted) {
      totals.committedStatementCount += 1;
      totals.committedStatementElapsedMs += elapsed;
    } else {
      totals.discardedStatementCount += 1;
      totals.discardedStatementElapsedMs += elapsed;
    }
    const bucket = byCatalogIndex.get(catalogIndex) ?? {count: 0, totalElapsedMs: 0};
    bucket.count += 1;
    bucket.totalElapsedMs += elapsed;
    byCatalogIndex.set(catalogIndex, bucket);
  }
}

function summarizeStatementTimeline(observations) {
  const requests = observations?.[OBSERVATIONS_FIELD.REQUESTS];
  const catalog = observations?.[OBSERVATIONS_FIELD.STATEMENT_CATALOG] ?? [];
  const totals = {
    statementCount: 0,
    committedStatementCount: 0,
    discardedStatementCount: 0,
    totalStatementElapsedMs: 0,
    committedStatementElapsedMs: 0,
    discardedStatementElapsedMs: 0,
  };
  const byCatalogIndex = new Map();
  for (const request of requests ?? []) {
    const attempts = request?.attempts ?? [];
    for (const attempt of attempts) {
      const isCommitted = attempt?.outcome === OPERATION_OUTCOME.COMMITTED;
      accumulateAttemptTimeline(attempt, isCommitted, totals, byCatalogIndex);
    }
  }
  const bySql = arrayMap(catalog, (sql, idx) => {
    const bucket = byCatalogIndex.get(idx) ?? {count: 0, totalElapsedMs: 0};
    return {sql, count: bucket.count, totalElapsedMs: round(bucket.totalElapsedMs)};
  });
  return {
    statementCount: totals.statementCount,
    committedStatementCount: totals.committedStatementCount,
    discardedStatementCount: totals.discardedStatementCount,
    totalStatementElapsedMs: round(totals.totalStatementElapsedMs),
    committedStatementElapsedMs: round(totals.committedStatementElapsedMs),
    discardedStatementElapsedMs: round(totals.discardedStatementElapsedMs),
    bySql,
  };
}

function summarizeRoundTripMatrix(matrix) {
  const entries = matrix?.entries;
  if (!arrayIsArray(entries) || entries.length === 0) return null;
  const avgs = arrayFilter(arrayMap(entries, (e) => e?.avgMs), numberIsFinite);
  const losses = arrayFilter(arrayMap(entries, (e) => e?.lossPercent), numberIsFinite);
  return {
    pairCount: entries.length,
    medianAvgMs: numericMedian(avgs),
    maxAvgMs: avgs.length > 0 ? round(Math.max(...avgs)) : null,
    maxLossPercent: losses.length > 0 ? round(Math.max(...losses)) : null,
  };
}

function summarizeTrialRoundTrip(roundTrip) {
  if (!roundTrip || typeof roundTrip !== 'object') return null;
  const out = {};
  for (const side of MATRIX_SIDES) {
    out[side] = summarizeRoundTripMatrix(roundTrip[side]);
  }
  return out;
}

function isConflictAttempt(attempt) {
  return Boolean(attempt && (attempt.sqlstate === SERIALIZATION_SQLSTATE ||
    attempt.outcome === 'conflict' ||
    attempt.outcome === OPERATION_OUTCOME.SERIALIZATION_CONFLICT));
}

function countRetryableConflicts(requests, accounting) {
  if (numberIsFinite(accounting?.retryableConflicts)) return accounting.retryableConflicts;
  let count = 0;
  for (const request of requests ?? []) {
    for (const attempt of request?.attempts ?? []) {
      if (isConflictAttempt(attempt)) count += 1;
    }
  }
  return count;
}

function countTotalAttempts(requests, accounting) {
  if (numberIsFinite(accounting.totalAttempts)) return accounting.totalAttempts;
  let total = 0;
  for (const req of requests) {
    if (arrayIsArray(req?.attempts)) total += req.attempts.length;
  }
  return total;
}

function resolveConflictExhaustedCount(accounting) {
  if (numberIsFinite(accounting.conflictExhausted)) return accounting.conflictExhausted;
  return accounting.terminalFailures?.conflict_exhausted ?? 0;
}

function countOrZero(value) {
  return numberIsFinite(value) ? value : 0;
}

function extractTrialRates(metrics) {
  const m = metrics || {};
  return {
    committedPerSec: m.committedPerSec ?? null,
    terminalCompleted: m.terminalCompleted ?? null,
    terminalCompletedPerSec: m.terminalCompletedPerSec ?? null,
    conflictExhaustedPerSec: m.conflictExhaustedPerSec ?? null,
    conflictExhaustedRate: m.conflictExhaustedRate ?? null,
    rateDenominators: m.rateDenominators ?? null,
  };
}

function summarizeTrialAccounting(observations, metrics) {
  const accounting = observations ? observations[OBSERVATIONS_FIELD.ACCOUNTING] : null;
  if (!accounting) return null;
  const requests = observations[OBSERVATIONS_FIELD.REQUESTS];
  const terminal = accounting.terminalFailures;
  const conflictExhausted = resolveConflictExhaustedCount(accounting);
  const rates = extractTrialRates(metrics);
  return {
    offered: countOrZero(accounting.offered), issued: countOrZero(accounting.issued),
    unissued: countOrZero(accounting.unissued), committed: countOrZero(accounting.committed),
    aborted: countOrZero(accounting.aborted), unresolved: countOrZero(accounting.unresolved),
    ambiguousCommits: countOrZero(accounting.ambiguousCommits),
    totalAttempts: countTotalAttempts(requests, accounting),
    retryableConflicts: countRetryableConflicts(requests, accounting),
    conflictExhausted, transportFailures: terminal ? countOrZero(terminal.transport_failure) : 0,
    ...rates,
    terminalCompleted: rates.terminalCompleted ??
      benchmarkTerminalCompletedCount({...accounting, conflictExhausted}),
  };
}

function safeDeriveMetrics(run) {
  const obs = run ? run.observations : null;
  if (!obs || !arrayIsArray(obs[OBSERVATIONS_FIELD.REQUESTS]) ||
      !obs[OBSERVATIONS_FIELD.ACCOUNTING]) {
    return null;
  }
  try {
    return deriveRunMetrics(run);
  } catch {
    return null;
  }
}

function resolveScenarioDurationSec(run, timings) {
  if (timings.totalScenarioSec !== null && timings.totalScenarioSec !== undefined) {
    return timings.totalScenarioSec;
  }
  const exec = run.execution || {};
  return diffSec(parseIsoMs(exec.startedAt), parseIsoMs(exec.endedAt));
}

function summarizeWindowSpans(window, m) {
  return {
    windowMs: m.windowMs ?? window[WINDOW_FIELD.SCHEDULED_MS] ?? null,
    drainMs: window[WINDOW_FIELD.DRAIN_MS] ?? null,
    drainOverrunMs: m.drainOverrunMs ?? null,
  };
}

function summarizeTimingSpans(safeRun, obs, timings) {
  return {
    warmupSec: timings.warmupSec ?? deriveWarmupSec(obs),
    totalScenarioSec: resolveScenarioDurationSec(safeRun, timings),
    semanticGateTotalSec: timings.semanticGateTotalSec ?? null,
    postVerifySec: timings.postVerifySec ?? null,
  };
}

function summarizeTrialPhaseSpans(run, metrics) {
  const safeRun = run || {};
  const obs = safeRun.observations || {};
  const window = obs[OBSERVATIONS_FIELD.WINDOW] || {};
  const m = metrics || {};
  const timings = m.timingsSec || {};
  const formation = safeRun.formation || {};
  return {
    formationReadyMs: formation.readyAfterMs ?? null,
    ...summarizeWindowSpans(window, m),
    ...summarizeTimingSpans(safeRun, obs, timings),
  };
}

function resolveTrialIndex(plan, settle, index) {
  if (numberIsFinite(plan.trialIndex)) return plan.trialIndex;
  if (numberIsFinite(settle.trialIndex)) return settle.trialIndex;
  return index + 1;
}

function resolveTrialPlacementInfo(run, index, totalTrials) {
  const safeRun = run || {};
  const plan = safeRun.plan || {};
  const dep = safeRun.deployment || {};
  const settle = safeRun.settle || {};
  return {
    deploymentGroup: plan.deploymentGroup ?? dep.deploymentGroup ?? null,
    trialIndex: resolveTrialIndex(plan, settle, index),
    trialCount: plan.trialCount ?? totalTrials,
    freshDeployment: typeof plan.freshDeployment === 'boolean' ?
      plan.freshDeployment : index === 0,
    placementEpoch: dep.placementEpoch ?? INITIAL_EPOCH,
  };
}

function resolveTrialClosureAndDataset(safeRun) {
  const dep = safeRun.deployment || {};
  const dataset = dep.dataset || {};
  const verification = dataset.verification || {};
  const closure = dep.closure || safeRun.cleanup || {};
  return {
    closureStatus: closure.status ?? null,
    resetMethod: dataset.resetMethod ?? null,
    seedVerified: verification.status === VERIFIED_STATUS,
  };
}

function resolveTrialSettle(safeRun) {
  if (safeRun.settle) return safeRun.settle;
  const obs = safeRun.observations;
  return obs ? obs.settle ?? null : null;
}

function resolveTrialStrategy(safeRun, settle) {
  if (safeRun.strategy) return safeRun.strategy;
  if (settle && settle.strategy) return settle.strategy;
  const plan = safeRun.plan;
  return plan ? plan.strategy ?? null : null;
}

function resolveTrialFinalStateStatus(safeRun) {
  const correctness = safeRun.correctness;
  const finalState = correctness ? correctness.finalState : null;
  return finalState ? finalState.status ?? null : null;
}

function resolveTrialAnnotations(run) {
  const safeRun = run || {};
  const settle = resolveTrialSettle(safeRun);
  const strategy = resolveTrialStrategy(safeRun, settle);
  const exec = safeRun.execution || {};
  const failure = exec.failure || {};
  return {
    state: exec.state ?? null,
    failureCode: failure.code ?? null,
    ...resolveTrialClosureAndDataset(safeRun),
    finalStateStatus: resolveTrialFinalStateStatus(safeRun),
    strategy,
    settle,
  };
}

function summarizeTrialRecord(run, index, totalTrials) {
  const metrics = safeDeriveMetrics(run);
  const observations = run ? run.observations : null;
  const requests = observations ? observations[OBSERVATIONS_FIELD.REQUESTS] : null;
  const executionLatencyMs = deriveExecutionLatencyQuantiles(requests);
  const queueDelayLatencyMs = deriveQueueDelayLatencyQuantiles(requests);
  const executionLatencyByKind = deriveExecutionLatencyByKind(requests);
  const transactionTelemetry = summarizeTrialTransactionTelemetry(observations);
  const clientStatementAndRetrySummary = summarizeClientStatementsAndRetries(observations);
  const endToEndLatencyMs = metrics ? metrics.latencyMs : null;
  return {
    runId: run ? run.runId : null,
    ...resolveTrialPlacementInfo(run, index, totalTrials),
    ...resolveTrialAnnotations(run),
    ...extractTrialRates(metrics),
    phaseSpansSec: summarizeTrialPhaseSpans(run, metrics),
    accounting: summarizeTrialAccounting(observations, metrics),
    latencyMs: endToEndLatencyMs, endToEndLatencyMs, executionLatencyMs,
    queueDelayLatencyMs, executionLatencyByKind,
    attemptLatencyMs: metrics ? metrics.attemptLatencyMs : null,
    statementTimeline: summarizeStatementTimeline(observations),
    clientStatementAndRetrySummary,
    roundTrip: summarizeTrialRoundTrip(observations?.network?.roundTrip),
    ...(transactionTelemetry ? {transactionTelemetry} : {}),
  };
}

function summarizePlacementEpochs(trials) {
  const transitions = [];
  let currentEpoch = trials[0]?.placementEpoch ?? INITIAL_EPOCH;
  for (let i = 1; i < trials.length; i += 1) {
    const nextEpoch = trials[i].placementEpoch ?? currentEpoch;
    if (nextEpoch !== currentEpoch) {
      arrayPush(transitions, {
        fromTrialIndex: trials[i - 1].trialIndex,
        toTrialIndex: trials[i].trialIndex,
        fromEpoch: currentEpoch,
        toEpoch: nextEpoch,
      });
      currentEpoch = nextEpoch;
    }
  }
  return {
    initialEpoch: trials[0]?.placementEpoch ?? INITIAL_EPOCH,
    finalEpoch: currentEpoch,
    epochCount: transitions.length + 1,
    transitions,
  };
}

function buildMedianQuantileSummary(quantileEntries) {
  const valid = arrayFilter(quantileEntries, Boolean);
  const samples = valid.reduce((sum, e) => sum + (e.samples ?? 0), 0);
  if (samples === 0) return null;
  return {
    aggregationMethod: AGGREGATION_METHOD_MEDIAN,
    samples,
    p50: numericMedian(arrayMap(valid, (e) => e.p50)),
    p95: numericMedian(arrayMap(valid, (e) => e.p95)),
    p99: numericMedian(arrayMap(valid, (e) => e.p99)),
  };
}

function collectPooledRequests(completedEntries) {
  const pooled = [];
  for (const entry of completedEntries) {
    const reqs = entry.run?.observations?.[OBSERVATIONS_FIELD.REQUESTS];
    if (!arrayIsArray(reqs)) continue;
    for (const r of reqs) arrayPush(pooled, r);
  }
  return pooled;
}

function quantileFieldOrNull(summary, key) {
  return summary ? summary[key] ?? null : null;
}

function buildMedianPercentilesBlock(prefix, summary) {
  return {
    [`${prefix}P50Ms`]: quantileFieldOrNull(summary, 'p50'),
    [`${prefix}P95Ms`]: quantileFieldOrNull(summary, 'p95'),
    [`${prefix}P99Ms`]: quantileFieldOrNull(summary, 'p99'),
  };
}

function buildStrategyLatencyFields(completed, pooledRequests) {
  const executionLatencyMs = buildMedianQuantileSummary(
    arrayMap(completed, (t) => t.executionLatencyMs),
  );
  const endToEndLatencyMs = buildMedianQuantileSummary(
    arrayMap(completed, (t) => t.endToEndLatencyMs),
  );
  const queueDelayLatencyMs = buildMedianQuantileSummary(
    arrayMap(completed, (t) => t.queueDelayLatencyMs),
  );
  return {
    aggregationMethod: AGGREGATION_METHOD_MEDIAN,
    ...buildMedianPercentilesBlock('medianExecution', executionLatencyMs),
    executionLatencyMs,
    executionLatencyByKind: aggregateStrategyExecutionLatencyByKind(completed),
    ...buildMedianPercentilesBlock('medianLatency', endToEndLatencyMs),
    endToEndLatencyMs,
    ...buildMedianPercentilesBlock('medianQueueDelay', queueDelayLatencyMs),
    queueDelayLatencyMs,
    pooledExecutionLatencyMs: deriveExecutionLatencyQuantiles(pooledRequests),
    pooledEndToEndLatencyMs: deriveEndToEndLatencyQuantiles(pooledRequests),
    pooledQueueDelayLatencyMs: deriveQueueDelayLatencyQuantiles(pooledRequests),
    pooledExecutionLatencyByKind: deriveExecutionLatencyByKind(pooledRequests),
  };
}

function trialDrainSecOf(trial) {
  const drainMs = trial?.phaseSpansSec?.drainMs;
  return numberIsFinite(drainMs) && drainMs >= 0 ? round(drainMs / MS_PER_SEC, SEC_DIGITS) : null;
}

function sumAccountingField(completed, field) {
  return completed.reduce((acc, t) => acc + (t.accounting?.[field] ?? 0), 0);
}

function buildStrategyBucketSummary(strategyId, groupEntries) {
  const group = arrayMap(groupEntries, (e) => e.trial);
  const completedEntries = arrayFilter(groupEntries, (e) => e.trial.state === COMPLETED_STATUS);
  const completed = arrayMap(completedEntries, (e) => e.trial);
  const pooledRequests = collectPooledRequests(completedEntries);
  const parameters = group[0]?.strategy?.parameters ?? {};
  const transactionTelemetry = summarizeStrategyTransactionTelemetry(completed);
  return {
    strategyId, parameters, trialIndices: arrayMap(group, (t) => t.trialIndex),
    trialCount: group.length, completedTrialCount: completed.length,
    meanCommittedPerSec: numericMean(arrayMap(completed, (t) => t.committedPerSec)),
    meanTerminalCompletedPerSec: numericMean(arrayMap(completed, (t) => t.terminalCompletedPerSec)),
    meanConflictExhaustedPerSec: numericMean(arrayMap(completed, (t) => t.conflictExhaustedPerSec)),
    meanConflictExhaustedRate: numericMean(arrayMap(completed, (t) => t.conflictExhaustedRate)),
    meanWorkloadDrainSec: numericMean(arrayMap(completed, trialDrainSecOf)),
    ...buildStrategyLatencyFields(completed, pooledRequests),
    totalCommitted: sumAccountingField(completed, 'committed'),
    totalTerminalCompleted: sumAccountingField(completed, 'terminalCompleted'),
    totalConflictExhausted: sumAccountingField(completed, 'conflictExhausted'),
    totalRetryableConflicts: sumAccountingField(completed, 'retryableConflicts'),
    totalDiscardedStatementElapsedMs: round(completed.reduce(
      (acc, t) => acc + (t.statementTimeline?.discardedStatementElapsedMs ?? 0), 0)),
    clientStatementAndRetrySummary: aggregateStrategyClientStatementsAndRetries(completed),
    ...(transactionTelemetry ? {transactionTelemetry} : {}),
  };
}

function summarizeByStrategy(trials, runs = []) {
  const byId = new Map();
  for (let i = 0; i < trials.length; i += 1) {
    const trial = trials[i];
    const run = runs[i] ?? null;
    const id = trial.strategy?.strategyId;
    if (!id) continue;
    const list = byId.get(id) ?? [];
    arrayPush(list, {trial, run});
    byId.set(id, list);
  }
  const summaries = [];
  for (const [strategyId, groupEntries] of byId.entries()) {
    arrayPush(summaries, buildStrategyBucketSummary(strategyId, groupEntries));
  }
  return summaries;
}

function metricDelta(a, b) {
  return numberIsFinite(a) && numberIsFinite(b) ? round(b - a) : null;
}

function metricRatio(a, b) {
  return numberIsFinite(a) && a > 0 && numberIsFinite(b) ? round(b / a) : null;
}

function strategyIdOfTrial(trial) {
  return trial.strategy ? trial.strategy.strategyId : null;
}

function summarizeTrialDrift(trials) {
  const completed = arrayFilter(trials, (t) => t.state === COMPLETED_STATUS);
  if (completed.length < MIN_DRIFT_TRIALS) return null;
  const first = completed[0];
  const last = completed[completed.length - 1];
  const firstExec = first.executionLatencyMs || {};
  const lastExec = last.executionLatencyMs || {};
  const firstE2e = first.endToEndLatencyMs || {};
  const lastE2e = last.endToEndLatencyMs || {};
  return {
    firstTrialIndex: first.trialIndex, lastTrialIndex: last.trialIndex,
    firstRunId: first.runId, lastRunId: last.runId,
    sameStrategy: strategyIdOfTrial(first) === strategyIdOfTrial(last),
    samePlacementEpoch: first.placementEpoch === last.placementEpoch,
    committedPerSecDelta: metricDelta(first.committedPerSec, last.committedPerSec),
    committedPerSecRatio: metricRatio(first.committedPerSec, last.committedPerSec),
    terminalCompletedPerSecDelta: metricDelta(
      first.terminalCompletedPerSec, last.terminalCompletedPerSec),
    terminalCompletedPerSecRatio: metricRatio(
      first.terminalCompletedPerSec, last.terminalCompletedPerSec),
    conflictExhaustedPerSecDelta: metricDelta(
      first.conflictExhaustedPerSec, last.conflictExhaustedPerSec),
    conflictExhaustedRateDelta: metricDelta(
      first.conflictExhaustedRate, last.conflictExhaustedRate),
    drainMsDelta: metricDelta(first.phaseSpansSec?.drainMs, last.phaseSpansSec?.drainMs),
    executionP50DeltaMs: metricDelta(firstExec.p50, lastExec.p50),
    executionP95DeltaMs: metricDelta(firstExec.p95, lastExec.p95),
    latencyP50DeltaMs: metricDelta(firstE2e.p50, lastE2e.p50),
    latencyP95DeltaMs: metricDelta(firstE2e.p95, lastE2e.p95),
    statementElapsedDeltaMs: metricDelta(
      first.statementTimeline.totalStatementElapsedMs,
      last.statementTimeline.totalStatementElapsedMs,
    ),
  };
}

function stopReasonOfRun(run) {
  if (!run) return null;
  if (run.sessionStop && run.sessionStop.reason) return run.sessionStop.reason;
  return run.execution?.failure?.reason ?? null;
}

function resolveStoppedReason(runs) {
  for (const run of runs) {
    const reason = stopReasonOfRun(run);
    if (reason) return reason;
  }
  return null;
}

function resolveSessionContext(header, firstRun) {
  const src = header || firstRun || {};
  return {
    campaignId: src.campaignId || null,
    substrate: src.substrate || (firstRun && firstRun.substrate) || null,
    product: src.product || (firstRun && firstRun.product) || null,
  };
}

function summarizeResearchSession(input) {
  const {header, runs} = extractSessionRecords(input);
  const trials = arrayMap(runs, (run, index) => summarizeTrialRecord(run, index, runs.length));
  const groups = [...new Set(arrayFilter(arrayMap(trials, (t) => t.deploymentGroup), Boolean))];
  const completedTrials = arrayFilter(trials, (t) => t.state === COMPLETED_STATUS);
  return objectFreeze({
    ...resolveSessionContext(header, runs[0]),
    deploymentGroups: groups,
    trialCount: trials.length,
    completedTrialCount: completedTrials.length,
    stoppedReason: resolveStoppedReason(runs),
    trials,
    placementEpochs: summarizePlacementEpochs(trials),
    byStrategy: summarizeByStrategy(trials, runs),
    drift: summarizeTrialDrift(trials),
  });
}

export {deriveRunMetrics, summarizeResearchSession};

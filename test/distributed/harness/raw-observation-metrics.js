// Derived metrics of one v2 run record, computed from its retained observations
// only (design note: "Derived metrics are computed by the store from
// observations only"). The latency summaries, the quantile method and the
// completion rate are owned by benchmark-operation-outcome.js; the window is
// max(scheduledMs, drainMs). A statistic without samples is null, never 0.
import {
  OPERATION_OUTCOME, benchmarkTerminalCompletedCount, summarizeBenchmarkLatencies,
  summarizeBenchmarkRates,
} from './benchmark-operation-outcome.js';
import {
  RUN_STATE,
  isNotExecutedRun,
} from './comparative-benchmark-campaign-fail-fast.js';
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
import {observedProductRevisionOf} from './real-product-identity.js';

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
const COMPARABLE_SCENARIO = Object.freeze({A: 'scenarioA', B: 'scenarioB'});
const PASSED_STATUS = 'passed';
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

function deriveAchievedToOfferedRatio(committedPerSec, offeredRatePerSec) {
  if (!numberIsFinite(committedPerSec) || !numberIsFinite(offeredRatePerSec) ||
      offeredRatePerSec <= 0) {
    return null;
  }
  return round(committedPerSec / offeredRatePerSec);
}

function deriveDrainOverrunRatio(drainOverrunMs, scheduledMs) {
  if (!numberIsFinite(drainOverrunMs) || !numberIsFinite(scheduledMs) || scheduledMs <= 0) {
    return null;
  }
  return round(drainOverrunMs / scheduledMs);
}

const ERROR_RATE_DIGITS = 6;

function deriveRunMetrics(run) {
  const observations = run.observations;
  const requests = observations[OBSERVATIONS_FIELD.REQUESTS];
  const accounting = observations[OBSERVATIONS_FIELD.ACCOUNTING];
  const window = observations[OBSERVATIONS_FIELD.WINDOW] ?? null;
  const latencies = summarizeBenchmarkLatencies(requests, accounting);
  const rates = summarizeBenchmarkRates(accounting, window);
  const offeredRatePerSec = run.plan.offeredRatePerSec;
  const committedPerSec = round(rates.committedPerSec);
  const terminalCompletedPerSec = round(rates.terminalCompletedPerSec);
  const achievedToOfferedRatio = deriveAchievedToOfferedRatio(
    rates.committedPerSec, offeredRatePerSec,
  );
  const drainOverrunMs = round(rates.drainOverrunMs);
  const drainOverrunRatio = deriveDrainOverrunRatio(rates.drainOverrunMs, rates.scheduledMs);
  return {
    runId: run.runId, runStatus: observations[OBSERVATIONS_FIELD.RUN_STATUS],
    offeredRatePerSec, repetition: run.plan.repetition,
    windowMs: round(rates.accountingWindowMs), scheduledMs: round(rates.scheduledMs),
    drainMs: round(rates.drainMs), terminalCompleted: rates.terminalCompleted,
    committedPerSec,
    terminalCompletedPerSec,
    achievedToOfferedRatio,
    throughput: {
      offeredPerSec: offeredRatePerSec,
      achievedCommittedPerSec: committedPerSec,
      achievedTerminalPerSec: terminalCompletedPerSec,
      achievedToOfferedRatio,
    },
    conflictExhaustedPerSec: round(rates.conflictExhaustedPerSec),
    conflictExhaustedRate: round(rates.conflictExhaustedRate),
    errorRate: round(latencies.errorRate, ERROR_RATE_DIGITS),
    rateDenominators: window ? rates.rateDenominators : null,
    quantileMethod: latencies.quantileMethod, latencyMs: quantiles(latencies.latency),
    attemptLatencyMs: quantiles(latencies.attemptLatency),
    queueDelayMs: deriveQueueDelayLatencyQuantiles(requests),
    maxLatencyMs: round(latencies.maxLatencyMs),
    drainOverrunMs,
    drainOverrunRatio,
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
  if (isNotExecutedRun(run)) return null;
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
  const notExecuted = exec.state === RUN_STATE.NOT_EXECUTED;
  return {
    state: exec.state ?? null,
    failureCode: failure.code ?? null,
    ...(notExecuted ? {
      dependencyRunId: failure.dependencyRunId ?? null,
      dependencyTargetId: failure.dependencyTargetId ?? null,
    } : {}),
    ...resolveTrialClosureAndDataset(safeRun),
    finalStateStatus: resolveTrialFinalStateStatus(safeRun),
    strategy,
    settle,
  };
}

function resolveScheduledDecisionsOf(plan, observations, workers, workload) {
  if (numberIsFinite(plan.scheduledDecisions)) return plan.scheduledDecisions;
  if (numberIsFinite(observations?.plannedOffered)) return observations.plannedOffered;
  if (workers !== null && numberIsFinite(workload.measurementOperationsPerWorker)) {
    return workers * workload.measurementOperationsPerWorker;
  }
  return null;
}

function resolveTrialWorkloadPoint(run, observations, metrics) {
  const plan = run?.plan || {};
  const workload = plan.workload || {};
  const workers = numberIsFinite(workload.workers) ? workload.workers : null;
  const offeredRatePerSec = numberIsFinite(plan.offeredRatePerSec) ?
    plan.offeredRatePerSec : (metrics?.offeredRatePerSec ?? null);
  const scheduledDecisions = resolveScheduledDecisionsOf(plan, observations, workers, workload);
  return {workers, offeredRatePerSec, scheduledDecisions};
}

function summarizeSingleSetupPhaseEntry(entry) {
  const safe = entry || {};
  return {
    phase: safe.phase ?? null,
    status: safe.status ?? null,
    elapsedMs: numberIsFinite(safe.elapsedMs) ? round(safe.elapsedMs) : null,
    ...(safe.detail !== undefined && safe.detail !== null ? {detail: safe.detail} : {}),
    ...(safe.error ? {error: safe.error} : {}),
  };
}

function summarizeTrialSetupPhases(observations) {
  const sp = observations?.setupPhases;
  if (!sp || typeof sp !== 'object') return null;
  const phases = arrayIsArray(sp.phases) ? arrayMap(sp.phases, summarizeSingleSetupPhaseEntry) : [];
  const byName = {};
  for (const entry of phases) {
    if (entry.phase) byName[entry.phase] = entry;
  }
  return {failingPhase: sp.failingPhase ?? null, phases, byName};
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
  const setupPhases = summarizeTrialSetupPhases(observations);
  return {
    runId: run ? run.runId : null,
    ...resolveTrialWorkloadPoint(run, observations, metrics),
    ...resolveTrialPlacementInfo(run, index, totalTrials),
    ...resolveTrialAnnotations(run),
    ...extractTrialRates(metrics),
    ...(setupPhases ? {setupPhases} : {}),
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
  const notExecutedTrialCount = arrayFilter(
    group, (t) => t.state === RUN_STATE.NOT_EXECUTED,
  ).length;
  const pooledRequests = collectPooledRequests(completedEntries);
  const parameters = group[0]?.strategy?.parameters ?? {};
  const transactionTelemetry = summarizeStrategyTransactionTelemetry(completed);
  return {
    strategyId, parameters, trialIndices: arrayMap(group, (t) => t.trialIndex),
    trialCount: group.length, completedTrialCount: completed.length,
    notExecutedTrialCount,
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
  const notExecutedTrials = arrayFilter(trials, (t) => t.state === RUN_STATE.NOT_EXECUTED);
  return objectFreeze({
    ...resolveSessionContext(header, runs[0]),
    deploymentGroups: groups,
    trialCount: trials.length,
    completedTrialCount: completedTrials.length,
    notExecutedTrialCount: notExecutedTrials.length,
    stoppedReason: resolveStoppedReason(runs),
    trials,
    placementEpochs: summarizePlacementEpochs(trials),
    byStrategy: summarizeByStrategy(trials, runs),
    drift: summarizeTrialDrift(trials),
  });
}

const CAPACITY_BOUND_KIND = objectFreeze({
  LOWER_BOUND: 'lower_bound',
  BOUNDED_CEILING: 'bounded_ceiling',
  NO_ELIGIBLE_RATE: 'no_eligible_rate',
  SLO_NOT_PREREGISTERED: 'slo_not_preregistered',
});

const SLO_SUSTAINABILITY_RULE = objectFreeze({
  id: 'comparative-capacity-slo-sustainability-v1',
  minCommittedPerRun: 100,
  minRepetitionsPerRate: 2,
  defaultMaxDrainOverrunRatio: 0.25,
});

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function numericDispersionOf(values) {
  const finite = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (finite.length === 0) return null;
  return {
    min: Math.min(...finite),
    max: Math.max(...finite),
    mean: round(finite.reduce((a, b) => a + b, 0) / finite.length),
  };
}

function maxFiniteOf(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  return valid.length > 0 ? Math.max(...valid) : null;
}

function isValidPreregisteredSlo(slo) {
  if (!slo || typeof slo !== 'object') return false;
  return numberIsFinite(slo.p99Ms) && slo.p99Ms > 0 &&
    numberIsFinite(slo.maxErrorRate) && slo.maxErrorRate >= 0 && slo.maxErrorRate <= 1;
}

function extractPreregisteredSlo(entries) {
  const firstSlo = entries[0]?.run?.plan?.slo ?? null;
  if (!isValidPreregisteredSlo(firstSlo)) return null;
  const serialized = JSON.stringify(firstSlo);
  for (const entry of entries.slice(1)) {
    if (JSON.stringify(entry.run?.plan?.slo ?? null) !== serialized) return null;
  }
  return firstSlo;
}

function checkRunQueueAndDrainBounds(m, slo) {
  const failures = [];
  const maxQueueP99 = numberIsFinite(slo.maxQueueDelayP99Ms) ? slo.maxQueueDelayP99Ms : slo.p99Ms;
  const qP99 = m.queueDelayMs?.p99;
  if (numberIsFinite(qP99) && qP99 > maxQueueP99) failures.push('queue_delay_unbounded');
  const maxOverrunRatio = numberIsFinite(slo.maxDrainOverrunRatio) ?
    slo.maxDrainOverrunRatio : SLO_SUSTAINABILITY_RULE.defaultMaxDrainOverrunRatio;
  if (numberIsFinite(m.drainOverrunMs) && numberIsFinite(m.scheduledMs) && m.scheduledMs > 0) {
    const allowedOverrunMs = Math.max(slo.p99Ms, maxOverrunRatio * m.scheduledMs);
    if (m.drainOverrunMs > allowedOverrunMs) failures.push('drain_overrun_unbounded');
  }
  return failures;
}

function checkRunAgainstRateSlo(m, slo) {
  const failures = [];
  if (m.accounting.committed < SLO_SUSTAINABILITY_RULE.minCommittedPerRun) {
    failures.push('insufficient_committed_samples');
  }
  const p99 = m.latencyMs?.p99;
  if (!numberIsFinite(p99) || p99 > slo.p99Ms) failures.push('p99_exceeds_slo');
  if (!numberIsFinite(m.errorRate) || m.errorRate > slo.maxErrorRate) {
    failures.push('error_rate_exceeds_slo');
  }
  failures.push(...checkRunQueueAndDrainBounds(m, slo));
  return failures;
}

function evaluateRateBucketSlo(rate, runs, slo) {
  const reasons = [];
  if (runs.length < SLO_SUSTAINABILITY_RULE.minRepetitionsPerRate) {
    reasons.push('insufficient_repetitions');
  }
  for (const m of runs) reasons.push(...checkRunAgainstRateSlo(m, slo));
  const uniqueReasons = uniqueSorted(reasons);
  return {
    offeredRatePerSec: rate,
    eligible: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    observedCommittedPerSec: numericDispersionOf(arrayMap(runs, (m) => m.committedPerSec)),
    observedMaxP99Ms: maxFiniteOf(arrayMap(runs, (m) => m.latencyMs?.p99 ?? null)),
    observedMaxErrorRate: maxFiniteOf(arrayMap(runs, (m) => m.errorRate)),
    observedMaxQueueDelayP99Ms: maxFiniteOf(arrayMap(runs, (m) => m.queueDelayMs?.p99 ?? null)),
    observedMaxDrainOverrunMs: maxFiniteOf(arrayMap(runs, (m) => m.drainOverrunMs)),
  };
}

function classifySloCapacityBound(byRateEligibility) {
  const highestTestedRatePerSec = byRateEligibility.length > 0 ?
    byRateEligibility[byRateEligibility.length - 1].offeredRatePerSec : null;
  const eligibleBuckets = arrayFilter(byRateEligibility, (b) => b.eligible);
  if (eligibleBuckets.length === 0) {
    return {
      sloEligible: null,
      capacityBoundKind: CAPACITY_BOUND_KIND.NO_ELIGIBLE_RATE,
      highestTestedRatePerSec,
      firstFailingHigherRatePerSec: byRateEligibility[0]?.offeredRatePerSec ?? null,
    };
  }
  const highestEligible = eligibleBuckets[eligibleBuckets.length - 1];
  const higherFailing = arrayFind(
    byRateEligibility,
    (b) => b.offeredRatePerSec > highestEligible.offeredRatePerSec && !b.eligible,
  );
  return {
    sloEligible: {
      offeredRatePerSec: highestEligible.offeredRatePerSec,
      observedCommittedPerSec: highestEligible.observedCommittedPerSec,
      observedMaxP99Ms: highestEligible.observedMaxP99Ms,
      observedMaxErrorRate: highestEligible.observedMaxErrorRate,
    },
    capacityBoundKind: higherFailing ?
      CAPACITY_BOUND_KIND.BOUNDED_CEILING : CAPACITY_BOUND_KIND.LOWER_BOUND,
    highestTestedRatePerSec,
    firstFailingHigherRatePerSec: higherFailing ? higherFailing.offeredRatePerSec : null,
  };
}

function evaluateCapacitySloAdmission(entries, runMetrics) {
  const slo = extractPreregisteredSlo(entries);
  const byRateMap = new Map();
  for (const m of runMetrics) {
    byRateMap.set(m.offeredRatePerSec, [...(byRateMap.get(m.offeredRatePerSec) || []), m]);
  }
  const sortedRates = [...byRateMap.entries()].sort((a, b) => a[0] - b[0]);
  const highestTestedRatePerSec = sortedRates.length > 0 ?
    sortedRates[sortedRates.length - 1][0] : null;
  if (!slo) {
    return {
      sloEligible: null,
      capacityBoundKind: CAPACITY_BOUND_KIND.SLO_NOT_PREREGISTERED,
      sloEvaluation: {
        ruleId: SLO_SUSTAINABILITY_RULE.id, slo: null, highestTestedRatePerSec,
        firstFailingHigherRatePerSec: null, byRate: [],
      },
    };
  }
  const byRateEligibility = arrayMap(
    sortedRates, ([rate, runs]) => evaluateRateBucketSlo(rate, runs, slo),
  );
  const classified = classifySloCapacityBound(byRateEligibility);
  return {
    sloEligible: classified.sloEligible,
    capacityBoundKind: classified.capacityBoundKind,
    sloEvaluation: {
      ruleId: SLO_SUSTAINABILITY_RULE.id, slo,
      highestTestedRatePerSec: classified.highestTestedRatePerSec,
      firstFailingHigherRatePerSec: classified.firstFailingHigherRatePerSec,
      byRate: byRateEligibility,
    },
  };
}

function nonEmptyText(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function profileIdOfRun(run, header = null) {
  return nonEmptyText(header?.manifest?.profileId) ??
    nonEmptyText(run?.plan?.workloadProfileId) ??
    nonEmptyText(run?.plan?.profileClass) ??
    'unknown-profile';
}

function cohortIdentityOf(run, header = null) {
  const campaignId = nonEmptyText(run?.campaignId) ?? 'unknown-campaign';
  const profileId = profileIdOfRun(run, header);
  const startedAt = nonEmptyText(header?.startedAt) ??
    nonEmptyText(run?.execution?.startedAt) ?? null;
  return {
    cohortKey: `${campaignId}::${profileId}`,
    campaignId,
    profileId,
    profileClass: nonEmptyText(run?.plan?.profileClass),
    startedAt,
  };
}

function matchesCohortScope(run, header, claim) {
  if (claim.campaignId !== undefined && claim.campaignId !== null &&
      run?.campaignId !== claim.campaignId) return false;
  if (claim.profileId !== undefined && claim.profileId !== null &&
      profileIdOfRun(run, header) !== claim.profileId) return false;
  if (claim.cohortKey !== undefined && claim.cohortKey !== null &&
      cohortIdentityOf(run, header).cohortKey !== claim.cohortKey) return false;
  return true;
}

function matchesRequiredRevision(run, claim) {
  const requiredRevision = claim.requiredRevision ?? null;
  if (requiredRevision === null) return true;
  return observedProductRevisionOf(run.identity?.products) === requiredRevision;
}

function matchesClaimRunSelection(entry, claim, campaignHeaders = null) {
  const run = entry.run;
  if (!run || run.targetId !== claim.targetId || run.subkind !== claim.subkind) return false;
  const header = campaignHeaders ? campaignHeaders.get(run.campaignId) ?? null : null;
  if (!matchesCohortScope(run, header, claim)) return false;
  return matchesRequiredRevision(run, claim);
}

function compareCohortOrder(a, b) {
  const aMs = a.startedAt ? dateParse(a.startedAt) : NaN;
  const bMs = b.startedAt ? dateParse(b.startedAt) : NaN;
  if (numberIsFinite(aMs) && numberIsFinite(bMs) && aMs !== bMs) return aMs - bMs;
  if (a.firstIndex !== b.firstIndex) return a.firstIndex - b.firstIndex;
  return a.cohortKey < b.cohortKey ? -1 : (a.cohortKey > b.cohortKey ? 1 : 0);
}

function groupEntriesByCohort(entries, campaignHeaders) {
  const groups = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const header = campaignHeaders?.get(entry.run?.campaignId) ?? null;
    const identity = cohortIdentityOf(entry.run, header);
    const existing = groups.get(identity.cohortKey);
    if (existing) existing.entries.push(entry);
    else groups.set(identity.cohortKey, {...identity, firstIndex: i, entries: [entry]});
  }
  return [...groups.values()].sort(compareCohortOrder);
}

function fieldOrNull(obj, key) {
  return obj && obj[key] !== undefined ? obj[key] : null;
}

function extractArmIdentitySummary(first) {
  const plan = first?.plan || null;
  const harness = first?.identity?.harness || null;
  return {
    scenario: fieldOrNull(first, 'scenario'),
    profileClass: fieldOrNull(plan, 'profileClass'),
    executionTarget: fieldOrNull(first, 'executionTarget'),
    manifestDigest: fieldOrNull(plan, 'manifestDigest'),
    harnessGitCommit: fieldOrNull(harness, 'gitCommit'),
    driverSourceSha256: fieldOrNull(harness, 'driverSourceSha256'),
    checkoutDirty: fieldOrNull(harness, 'checkoutDirty'),
  };
}

function checkArmCorrectnessIssue(run) {
  const scenario = run ? run.scenario : null;
  const corr = run ? run.correctness : null;
  if (scenario === COMPARABLE_SCENARIO.B) {
    return corr?.scenarioBVerification?.status === VERIFIED_STATUS ?
      null :
      'arm_scenario_b_verification_not_verified';
  }
  if (scenario === COMPARABLE_SCENARIO.A) {
    return corr?.semanticGate?.status === PASSED_STATUS ?
      null :
      'arm_semantic_gate_not_passed';
  }
  return 'arm_scenario_invalid';
}

function checkSingleArmRunOutcomes(run) {
  if (isNotExecutedRun(run)) return ['arm_run_not_executed', 'arm_run_not_completed'];
  const obs = run ? run.observations : null;
  const acct = obs ? obs.accounting : null;
  const issues = [];
  if (!obs || obs.runStatus !== COMPLETED_STATUS) issues.push('arm_run_not_completed');
  if (!acct || !(acct.committed > 0)) issues.push('arm_run_product_failure');
  const correctnessIssue = checkArmCorrectnessIssue(run);
  if (correctnessIssue) issues.push(correctnessIssue);
  return issues;
}

function checkSingleArmRunEligibility(run, baselineIdentity) {
  const issues = checkSingleArmRunOutcomes(run);
  if (!run || !run.plan || run.plan.profileClass !== 'capacity') {
    issues.push('non_comparable_profile_class');
  }
  if (!armsHaveSameIdentity(extractArmIdentitySummary(run), baselineIdentity)) {
    issues.push('profile_or_identity_mismatch');
  }
  return issues;
}

function armSignatureOfRuns(armRuns) {
  const rates = uniqueSorted(arrayMap(armRuns, (r) => r.plan?.offeredRatePerSec));
  const repsByRate = {};
  for (const rate of rates) {
    const rateRuns = arrayFilter(armRuns, (r) => r.plan?.offeredRatePerSec === rate);
    repsByRate[rate] = uniqueSorted(arrayMap(rateRuns, (r) => r.plan?.repetition));
  }
  const baselineIdentity = extractArmIdentitySummary(armRuns[0]);
  const armIssues = [];
  for (const run of armRuns) {
    armIssues.push(...checkSingleArmRunEligibility(run, baselineIdentity));
  }
  return {rates, repsByRate, ...baselineIdentity, armIssues: uniqueSorted(armIssues)};
}

function armsHaveSameIdentity(sig, baseline) {
  return sig.scenario === baseline.scenario &&
    sig.profileClass === baseline.profileClass &&
    sig.executionTarget === baseline.executionTarget &&
    sig.manifestDigest === baseline.manifestDigest &&
    sig.harnessGitCommit === baseline.harnessGitCommit &&
    sig.driverSourceSha256 === baseline.driverSourceSha256 &&
    sig.checkoutDirty === false && baseline.checkoutDirty === false;
}

function compareArmAgainstBaseline(sig, baseline) {
  const mismatches = [];
  if (JSON.stringify(sig.rates) !== JSON.stringify(baseline.rates)) {
    mismatches.push('offered_rates_mismatch');
  }
  if (JSON.stringify(sig.repsByRate) !== JSON.stringify(baseline.repsByRate)) {
    mismatches.push('repetitions_mismatch');
  }
  if (!armsHaveSameIdentity(sig, baseline)) mismatches.push('profile_or_identity_mismatch');
  return mismatches;
}

function checkCrossArmSignatures(armsByTarget, expectedTargets) {
  const reasons = [];
  const observedTargets = [...armsByTarget.keys()].sort();
  if (observedTargets.length < 2) reasons.push('insufficient_arms_for_comparison');
  if (arrayIsArray(expectedTargets) && expectedTargets.length > 0) {
    const sortedExpected = [...new Set(expectedTargets)].sort();
    if (JSON.stringify(observedTargets) !== JSON.stringify(sortedExpected)) {
      reasons.push('arm_membership_mismatch');
    }
  }
  const signatures = arrayMap(observedTargets, (t) => [t, armSignatureOfRuns(armsByTarget.get(t))]);
  for (const [, sig] of signatures) reasons.push(...sig.armIssues);
  if (signatures.length >= 2) {
    const [, baseline] = signatures[0];
    for (const [, sig] of signatures.slice(1)) {
      reasons.push(...compareArmAgainstBaseline(sig, baseline));
    }
  }
  return {comparable: reasons.length === 0, reasons: uniqueSorted(reasons), observedTargets};
}

function verifyCrossArmCohortComparability({
  campaignId, runs, header = null, expectedTargets = null, invalidatedRunIds = null,
}) {
  const invalidatedSet = invalidatedRunIds ? new Set(invalidatedRunIds) : null;
  const campaignRuns = arrayFilter(
    arrayMap(runs, (item) => (item?.run ? item.run : item)),
    (r) => r && r.campaignId === campaignId && !(invalidatedSet && invalidatedSet.has(r.runId)),
  );
  const armsByTarget = new Map();
  for (const run of campaignRuns) {
    const list = armsByTarget.get(run.targetId) || [];
    list.push(run);
    armsByTarget.set(run.targetId, list);
  }
  const expected = expectedTargets ?? header?.manifest?.targets ?? null;
  const result = checkCrossArmSignatures(armsByTarget, expected);
  return {
    campaignId, comparable: result.comparable, reasons: result.reasons,
    observedTargets: result.observedTargets,
    expectedTargets: expected ? [...expected].sort() : null,
  };
}

function sumRunAccountings(runMetrics) {
  const first = runMetrics[0].accounting;
  const total = {...first, terminalFailures: {...first.terminalFailures}};
  for (const m of runMetrics.slice(1)) {
    for (const [key, value] of Object.entries(m.accounting)) {
      if (typeof value === 'number') total[key] += value;
    }
    for (const [cls, n] of Object.entries(m.accounting.terminalFailures)) {
      total.terminalFailures[cls] += n;
    }
  }
  return total;
}

function countsOnlyRunMetrics(m) {
  return {
    runId: m.runId, runStatus: m.runStatus, offeredRatePerSec: m.offeredRatePerSec,
    repetition: m.repetition, terminalCompleted: m.terminalCompleted,
    accounting: m.accounting, drainOverrunMs: m.drainOverrunMs, maxLatencyMs: m.maxLatencyMs,
    ...(m.timingsSec ? {timingsSec: m.timingsSec} : {}),
  };
}

function summarizeRateBucketDenominators(runs) {
  return {
    windowBasis: 'max(scheduledMs,drainMs)',
    offered: runs.reduce((sum, m) => sum + (m.accounting?.offered ?? 0), 0),
    issued: runs.reduce((sum, m) => sum + (m.accounting?.issued ?? 0), 0),
    terminalCompleted: runs.reduce((sum, m) => sum + (m.terminalCompleted ?? 0), 0),
    committed: runs.reduce((sum, m) => sum + (m.accounting?.committed ?? 0), 0),
    conflictExhausted: runs.reduce((sum, m) => sum + (m.accounting?.conflictExhausted ?? 0), 0),
    runs: arrayMap(runs, (m) => ({
      runId: m.runId, repetition: m.repetition, ...(m.rateDenominators || {}),
    })),
  };
}

function dispersionByRate(runMetrics) {
  const byRate = new Map();
  for (const m of runMetrics) {
    byRate.set(m.offeredRatePerSec, [...(byRate.get(m.offeredRatePerSec) || []), m]);
  }
  return arrayMap([...byRate.entries()].sort((a, b) => a[0] - b[0]), ([rate, runs]) => ({
    offeredRatePerSec: rate,
    repetitions: runs.length,
    committedPerSec: numericDispersionOf(arrayMap(runs, (m) => m.committedPerSec)),
    terminalCompletedPerSec: numericDispersionOf(arrayMap(runs, (m) => m.terminalCompletedPerSec)),
    conflictExhaustedPerSec: numericDispersionOf(arrayMap(runs, (m) => m.conflictExhaustedPerSec)),
    conflictExhaustedRate: numericDispersionOf(arrayMap(runs, (m) => m.conflictExhaustedRate)),
    errorRate: numericDispersionOf(arrayMap(runs, (m) => m.errorRate)),
    latencyP99Ms: numericDispersionOf(arrayMap(runs, (m) => m.latencyMs?.p99 ?? null)),
    queueDelayP99Ms: numericDispersionOf(arrayMap(runs, (m) => m.queueDelayMs?.p99 ?? null)),
    drainMs: numericDispersionOf(arrayMap(runs, (m) => m.drainMs)),
    drainOverrunMs: numericDispersionOf(arrayMap(runs, (m) => m.drainOverrunMs)),
    rateDenominators: summarizeRateBucketDenominators(runs),
  }));
}

export {
  CAPACITY_BOUND_KIND,
  countsOnlyRunMetrics,
  deriveRunMetrics,
  dispersionByRate,
  evaluateCapacitySloAdmission,
  groupEntriesByCohort,
  matchesClaimRunSelection,
  sumRunAccountings,
  summarizeResearchSession,
  verifyCrossArmCohortComparability,
};

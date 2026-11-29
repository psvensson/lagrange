/**
 * Attempt-level client-to-server transaction telemetry joiner, strict
 * compatibility/ambiguity classifier, normalized COMMIT sub-phase summarizer,
 * and client statement & retry-waste summarizer for warm-cluster research
 * sessions.
 */
import {OPERATION_OUTCOME} from './benchmark-operation-outcome.js';
import {summarizeOltpBaselineLatencies} from './oltp-baseline-workload.js';
import {
  MapConstructor, arrayEvery, arrayFilter, arrayIncludes, arrayIsArray,
  arrayMap, arrayPush, arraySome, mapGet, mapSet, numberIsFinite,
  objectKeys, stringIncludes, stringStartsWith, stringToLowerCase, stringTrim,
} from './real-product-captured-intrinsics.js';

const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const arraySort = Function.call.bind(Array.prototype.sort);

const METRIC_DIGITS = 3;
const QUANTILES = Object.freeze(['p50', 'p95', 'p99']);
const COMMITTED_SERVER_OUTCOME = 'COMMITTED';
const ROLLED_BACK_SERVER_OUTCOME = 'ROLLED_BACK';
const AGGREGATION_METHOD_MEDIAN = 'median-of-trial-percentiles';

const JOIN_STATE = Object.freeze({
  EXACT: 'exact',
  AMBIGUOUS: 'ambiguous',
  UNMATCHED: 'unmatched',
});

const CANONICAL_OLTP_KINDS = Object.freeze([
  'new_order', 'payment', 'order_status', 'delivery', 'stock_level',
]);

const STATEMENT_CATEGORIES = Object.freeze([
  'COMMIT',
  'districtNextOrderIdUpdate',
  'stockSelectAndUpdate',
  'BEGIN',
  'ROLLBACK',
  'other',
]);

function round(value, digits = METRIC_DIGITS) {
  return value === null || !numberIsFinite(value) ? null : Number(numberToFixed(value, digits));
}

function numericMedian(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  const sorted = [...valid];
  arraySort(sorted, (a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ?
    sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(value);
}

function quantiles3(samples) {
  const valid = arrayFilter(samples, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  const summary = summarizeOltpBaselineLatencies(valid);
  const out = {samples: summary.count};
  for (const name of QUANTILES) out[name] = round(summary[name]);
  return out;
}

function attemptElapsedOf(attempt) {
  if (numberIsFinite(attempt?.startedMs) && numberIsFinite(attempt?.endedMs)) {
    return Math.max(0, attempt.endedMs - attempt.startedMs);
  }
  return null;
}

function requestExecutionElapsedOf(request) {
  if (numberIsFinite(request?.executionElapsedMs)) return request.executionElapsedMs;
  const attempts = request?.attempts;
  if (!arrayIsArray(attempts) || attempts.length === 0) return null;
  return attemptElapsedOf(attempts[attempts.length - 1]);
}

function orderedOperationKindsPresent(kindsSet) {
  const ordered = [];
  for (const canonical of CANONICAL_OLTP_KINDS) {
    if (kindsSet.has(canonical)) arrayPush(ordered, canonical);
  }
  for (const kind of kindsSet) {
    if (!arrayIncludes(ordered, kind)) arrayPush(ordered, kind);
  }
  return ordered;
}

function deriveExecutionLatencyByKind(requests) {
  if (!arrayIsArray(requests)) return null;
  const byKind = new MapConstructor();
  const kindsSet = new Set();
  for (const req of requests) {
    const kind = req?.operationKind;
    if (typeof kind !== 'string' || kind === '') continue;
    kindsSet.add(kind);
    if (req?.outcome !== OPERATION_OUTCOME.COMMITTED) continue;
    const elapsed = requestExecutionElapsedOf(req);
    if (!numberIsFinite(elapsed)) continue;
    const list = mapGet(byKind, kind) ?? [];
    arrayPush(list, elapsed);
    mapSet(byKind, kind, list);
  }
  const out = {};
  for (const kind of orderedOperationKindsPresent(kindsSet)) {
    out[kind] = quantiles3(mapGet(byKind, kind) ?? []);
  }
  return out;
}

function aggregateStrategyExecutionLatencyByKind(completedTrials) {
  const kindsSet = new Set();
  for (const trial of completedTrials) {
    for (const kind of objectKeys(trial?.executionLatencyByKind ?? {})) kindsSet.add(kind);
  }
  const out = {};
  for (const kind of orderedOperationKindsPresent(kindsSet)) {
    const entries = arrayFilter(
      arrayMap(completedTrials, (t) => t?.executionLatencyByKind?.[kind]), Boolean);
    const totalSamples = entries.reduce((sum, e) => sum + (e.samples ?? 0), 0);
    out[kind] = totalSamples === 0 ? null : {
      aggregationMethod: AGGREGATION_METHOD_MEDIAN,
      samples: totalSamples,
      p50: numericMedian(arrayMap(entries, (e) => e.p50)),
      p95: numericMedian(arrayMap(entries, (e) => e.p95)),
      p99: numericMedian(arrayMap(entries, (e) => e.p99)),
    };
  }
  return out;
}

function classifySqlStatementVerb(sql) {
  if (typeof sql !== 'string') return 'OTHER';
  const word = stringToLowerCase(stringTrim(sql));
  if (stringStartsWith(word, 'select')) return 'READ';
  if (stringStartsWith(word, 'insert') ||
      stringStartsWith(word, 'update') ||
      stringStartsWith(word, 'delete')) {
    return 'WRITE';
  }
  return 'CONTROL';
}

function hasExplicitStatementCounts(attempt) {
  return Boolean(
    attempt &&
    numberIsFinite(attempt.writeStatementCount) &&
    numberIsFinite(attempt.readStatementCount),
  );
}

function countAttemptTimelineStatements(attempt, catalog) {
  if (hasExplicitStatementCounts(attempt)) {
    return {
      writeCount: attempt.writeStatementCount,
      readCount: attempt.readStatementCount,
      hasCounts: true,
    };
  }
  const timeline = attempt ? attempt.timeline : null;
  if (!arrayIsArray(timeline) || !arrayIsArray(catalog) || catalog.length === 0) {
    return {writeCount: null, readCount: null, hasCounts: false};
  }
  let writeCount = 0;
  let readCount = 0;
  for (const entry of timeline) {
    const kind = classifySqlStatementVerb(catalog[entry[0]]);
    if (kind === 'WRITE') writeCount += 1;
    else if (kind === 'READ') readCount += 1;
  }
  return {writeCount, readCount, hasCounts: writeCount + readCount > 0};
}

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function resolveClientSessionKey(req, attempt) {
  const sessionId = nonEmptyStringOrNull(attempt.sessionId || req.sessionId);
  if (sessionId) return `session:${sessionId}`;
  const connId = attempt.serverConnectionId ?? req.serverConnectionId;
  if (connId !== undefined && connId !== null) return `conn:${connId}`;
  if (req.workerId !== undefined && req.workerId !== null) return `worker:${req.workerId}`;
  return null;
}

function isIssuedRequestWithAttempts(req) {
  if (!req || req.outcome === OPERATION_OUTCOME.UNISSUED) return false;
  return arrayIsArray(req.attempts) && req.attempts.length > 0;
}

function resolveAttemptStartedMs(req, attempt, attemptIndex) {
  if (numberIsFinite(attempt?.startedMs)) return attempt.startedMs;
  if (numberIsFinite(req?.executionStartedAtMs)) {
    return req.executionStartedAtMs + attemptIndex * 0.001;
  }
  return (req?.intendedStartMs ?? 0) + attemptIndex * 0.001;
}

function resolveAttemptExpectedOutcome(req, attempt, isFinalAttempt) {
  const rawOutcome = attempt?.outcome ?? (isFinalAttempt ? req?.outcome : null);
  return rawOutcome === OPERATION_OUTCOME.COMMITTED ?
    COMMITTED_SERVER_OUTCOME :
    ROLLED_BACK_SERVER_OUTCOME;
}

function buildSingleAttemptCandidate(req, attempt, attemptIndex, catalog) {
  const attempts = req.attempts;
  const isFinalAttempt = attemptIndex === attempts.length - 1;
  const counts = countAttemptTimelineStatements(attempt, catalog);
  const attemptTxId = nonEmptyStringOrNull(attempt?.transactionId);
  const transactionId = attemptTxId ??
    (isFinalAttempt ? nonEmptyStringOrNull(req.transactionId) : null);
  const sessionId = nonEmptyStringOrNull(attempt?.sessionId || req.sessionId);
  return {
    attemptKey: `${req.opId}#${attemptIndex + 1}`,
    request: req,
    attempt,
    attemptIndex,
    attemptNo: attempt?.attemptNo ?? (attemptIndex + 1),
    attemptCount: attempts.length,
    isFinalAttempt,
    transactionId,
    sessionId,
    sessionGroupKey: resolveClientSessionKey(req, attempt),
    operationKind: req.operationKind || null,
    expectedOutcome: resolveAttemptExpectedOutcome(req, attempt, isFinalAttempt),
    writeCount: counts.writeCount,
    readCount: counts.readCount,
    hasCounts: counts.hasCounts,
    startedMs: resolveAttemptStartedMs(req, attempt, attemptIndex),
    executionElapsedMs: isFinalAttempt ?
      requestExecutionElapsedOf(req) :
      attemptElapsedOf(attempt),
    joinState: JOIN_STATE.UNMATCHED,
  };
}

function buildClientJoinCandidates(requests, catalog) {
  if (!arrayIsArray(requests)) return [];
  const candidates = [];
  for (const req of requests) {
    if (!isIssuedRequestWithAttempts(req)) continue;
    for (let idx = 0; idx < req.attempts.length; idx += 1) {
      arrayPush(candidates, buildSingleAttemptCandidate(req, req.attempts[idx], idx, catalog));
    }
  }
  return candidates;
}

function compareServerSamplesOrder(a, b) {
  const startDiff = (a?.startedAtMonotonicMs ?? 0) - (b?.startedAtMonotonicMs ?? 0);
  if (startDiff !== 0) return startDiff;
  return (a?.completionSequence ?? 0) - (b?.completionSequence ?? 0);
}

function compareCandidateOrder(a, b) {
  const startDiff = a.startedMs - b.startedMs;
  if (startDiff !== 0) return startDiff;
  return a.attemptIndex - b.attemptIndex;
}

function matchesHeuristicKindCounts(operationKind, w, r) {
  if (operationKind === 'payment') return w === 4 && r === 0;
  if (operationKind === 'new_order') return w >= 5 && r >= 3;
  if (operationKind === 'order_status' || operationKind === 'stock_level') {
    return w === 0 && r >= 1;
  }
  if (operationKind === 'delivery') {
    return (w === 0 && r >= 1) || (w >= 4 && r >= 3);
  }
  return false;
}

function doesSampleMatchOperationKind(candidate, sample) {
  const w = sample ? sample.writeStatementCount : null;
  const r = sample ? sample.readStatementCount : null;
  if (!numberIsFinite(w) || !numberIsFinite(r)) return false;
  if (candidate.hasCounts) {
    return candidate.writeCount === w && candidate.readCount === r;
  }
  return matchesHeuristicKindCounts(candidate.operationKind, w, r);
}

function isNonNegativeNumberPair(w, r) {
  return numberIsFinite(w) && numberIsFinite(r) && w >= 0 && r >= 0;
}

function matchesRolledBackHeuristicKindCounts(operationKind, w, r) {
  if (operationKind === 'payment') return r === 0 && w <= 4;
  if (operationKind === 'order_status' || operationKind === 'stock_level') {
    return w === 0 && r <= 2;
  }
  return true;
}

function doesRolledBackSampleMatchCandidate(candidate, sample) {
  const w = sample ? sample.writeStatementCount : null;
  const r = sample ? sample.readStatementCount : null;
  if (!isNonNegativeNumberPair(w, r)) return false;
  if (candidate.hasCounts) {
    return w <= candidate.writeCount && r <= candidate.readCount;
  }
  return matchesRolledBackHeuristicKindCounts(candidate.operationKind, w, r);
}

function hasConflictingIdentity(candidate, sample) {
  return arraySome(['transactionId', 'sessionId'], (key) => {
    const expected = candidate[key];
    const observed = nonEmptyStringOrNull(sample.identity?.[key]);
    return expected !== null && observed !== null && expected !== observed;
  });
}

function isCompatibleAttemptSample(candidate, sample) {
  if (!candidate || !sample) return false;
  if (hasConflictingIdentity(candidate, sample)) return false;
  if (sample.outcome !== candidate.expectedOutcome) return false;
  if (candidate.expectedOutcome === COMMITTED_SERVER_OUTCOME) {
    return doesSampleMatchOperationKind(candidate, sample);
  }
  return doesRolledBackSampleMatchCandidate(candidate, sample);
}

function alignGroupToTrailingSamples(candidates, sampleIndices, sortedSamples) {
  const m = candidates.length;
  const n = sampleIndices.length;
  if (m === 0 || n < m) return [];
  const offset = n - m;
  const pairs = [];
  for (let i = 0; i < m; i += 1) {
    const cand = candidates[i];
    const sampleIdx = sampleIndices[offset + i];
    arrayPush(pairs, {cand, sampleIdx, sample: sortedSamples[sampleIdx]});
  }
  return pairs;
}

function addRecordWarmupTxIds(rec, warmupTxIds) {
  const recTxId = nonEmptyStringOrNull(rec?.transactionId);
  if (recTxId) warmupTxIds.add(recTxId);
  for (const att of rec?.attempts ?? []) {
    const attTxId = nonEmptyStringOrNull(att?.transactionId);
    if (attTxId) warmupTxIds.add(attTxId);
  }
}

function collectWarmupSampleIndices(sortedSamples, observations) {
  const warmupTxIds = new Set();
  const records = observations?.warmup?.records;
  if (arrayIsArray(records)) {
    for (const rec of records) addRecordWarmupTxIds(rec, warmupTxIds);
  }
  const indices = new Set();
  if (warmupTxIds.size === 0) return indices;
  sortedSamples.forEach((sample, idx) => {
    const txId = sample?.identity?.transactionId;
    if (typeof txId === 'string' && warmupTxIds.has(txId)) indices.add(idx);
  });
  return indices;
}

function assignJoinedPair(cand, sampleIdx, sample, usedSamples, joinedByAttemptKey) {
  usedSamples.add(sampleIdx);
  cand.joinState = JOIN_STATE.EXACT;
  mapSet(joinedByAttemptKey, cand.attemptKey, sample);
}

function matchByDirectTransactionId(
  candidates,
  sortedSamples,
  usedSamples,
  warmupSampleIndices,
  joinedByAttemptKey,
) {
  const byTxId = new MapConstructor();
  sortedSamples.forEach((sample, idx) => {
    if (warmupSampleIndices.has(idx)) return;
    const txId = sample?.identity?.transactionId;
    if (typeof txId === 'string' && txId !== '' && mapGet(byTxId, txId) === undefined) {
      mapSet(byTxId, txId, idx);
    }
  });
  for (const cand of candidates) {
    if (!cand.transactionId) continue;
    const sampleIdx = mapGet(byTxId, cand.transactionId);
    if (sampleIdx === undefined || usedSamples.has(sampleIdx)) continue;
    const sample = sortedSamples[sampleIdx];
    if (isCompatibleAttemptSample(cand, sample)) {
      assignJoinedPair(cand, sampleIdx, sample, usedSamples, joinedByAttemptKey);
    }
  }
}

function groupUnmatchedCandidatesByKey(candidates, joinedByAttemptKey, keyOf) {
  const groups = new MapConstructor();
  for (const cand of candidates) {
    if (mapGet(joinedByAttemptKey, cand.attemptKey) !== undefined) continue;
    const key = keyOf(cand);
    if (!key) continue;
    const list = mapGet(groups, key) ?? [];
    arrayPush(list, cand);
    mapSet(groups, key, list);
  }
  for (const list of groups.values()) {
    arraySort(list, compareCandidateOrder);
  }
  return groups;
}

function groupUnmatchedSamplesBySession(sortedSamples, usedSamples, warmupSampleIndices) {
  const groups = new MapConstructor();
  sortedSamples.forEach((sample, idx) => {
    if (usedSamples.has(idx) || warmupSampleIndices.has(idx)) return;
    const sessionId = sample?.identity?.sessionId || 'default';
    const list = mapGet(groups, sessionId) ?? [];
    arrayPush(list, idx);
    mapSet(groups, sessionId, list);
  });
  return groups;
}

function buildCompatibleSessionAlignment(candList, sampleIdxList, sortedSamples) {
  if (!sampleIdxList || sampleIdxList.length < candList.length) return null;
  const pairs = alignGroupToTrailingSamples(candList, sampleIdxList, sortedSamples);
  if (pairs.length !== candList.length) return null;
  if (!arrayEvery(pairs, (p) => isCompatibleAttemptSample(p.cand, p.sample))) return null;
  const exactLengthBonus = sampleIdxList.length === candList.length ? 5 : 0;
  return {
    score: pairs.length * 10 + exactLengthBonus,
    pairs,
  };
}

function matchByExactSessionId(
  candidates,
  sortedSamples,
  usedSamples,
  warmupSampleIndices,
  joinedByAttemptKey,
) {
  const clientGroups = groupUnmatchedCandidatesByKey(
    candidates,
    joinedByAttemptKey,
    (cand) => cand.sessionId,
  );
  if (clientGroups.size === 0) return;
  const serverGroups = groupUnmatchedSamplesBySession(
    sortedSamples,
    usedSamples,
    warmupSampleIndices,
  );
  for (const [sessionId, candList] of clientGroups.entries()) {
    const sampleIdxList = mapGet(serverGroups, sessionId);
    const aligned = buildCompatibleSessionAlignment(candList, sampleIdxList, sortedSamples);
    if (!aligned) continue;
    for (const {cand, sampleIdx, sample} of aligned.pairs) {
      assignJoinedPair(cand, sampleIdx, sample, usedSamples, joinedByAttemptKey);
    }
  }
}

function isUniquelyBestPairing(candidatePairing, availablePairings) {
  for (const other of availablePairings) {
    if (other === candidatePairing) continue;
    const sharesSide = other.clientKey === candidatePairing.clientKey ||
      other.serverSessionId === candidatePairing.serverSessionId;
    if (sharesSide && other.score >= candidatePairing.score) return false;
  }
  return true;
}

function collectCompatibleSessionPairings(clientGroups, serverGroups, sortedSamples) {
  const pairings = [];
  for (const [clientKey, candList] of clientGroups.entries()) {
    for (const [serverSessionId, sampleIdxList] of serverGroups.entries()) {
      const aligned = buildCompatibleSessionAlignment(candList, sampleIdxList, sortedSamples);
      if (aligned) {
        arrayPush(pairings, {clientKey, serverSessionId, ...aligned});
      }
    }
  }
  arraySort(pairings, (a, b) => b.score - a.score);
  return pairings;
}

function matchByDeterministicSessionGroups(
  candidates,
  sortedSamples,
  usedSamples,
  warmupSampleIndices,
  joinedByAttemptKey,
) {
  const clientGroups = groupUnmatchedCandidatesByKey(
    candidates,
    joinedByAttemptKey,
    (cand) => cand.sessionGroupKey,
  );
  const serverGroups = groupUnmatchedSamplesBySession(
    sortedSamples,
    usedSamples,
    warmupSampleIndices,
  );
  if (clientGroups.size === 0 || serverGroups.size === 0) return;
  const pairings = collectCompatibleSessionPairings(clientGroups, serverGroups, sortedSamples);
  const assignedClient = new Set();
  const assignedServer = new Set();
  let progress = true;
  while (progress) {
    progress = false;
    const available = arrayFilter(
      pairings,
      (p) => !assignedClient.has(p.clientKey) && !assignedServer.has(p.serverSessionId),
    );
    for (const pairing of available) {
      if (!isUniquelyBestPairing(pairing, available)) continue;
      assignedClient.add(pairing.clientKey);
      assignedServer.add(pairing.serverSessionId);
      for (const {cand, sampleIdx, sample} of pairing.pairs) {
        assignJoinedPair(cand, sampleIdx, sample, usedSamples, joinedByAttemptKey);
      }
      progress = true;
      break;
    }
  }
}

function classifyRemainingUnmatchedCandidates(
  candidates,
  sortedSamples,
  usedSamples,
  warmupSampleIndices,
  joinedByAttemptKey,
) {
  const unusedSamples = [];
  sortedSamples.forEach((sample, idx) => {
    if (!usedSamples.has(idx) && !warmupSampleIndices.has(idx)) {
      arrayPush(unusedSamples, sample);
    }
  });
  for (const cand of candidates) {
    if (mapGet(joinedByAttemptKey, cand.attemptKey) !== undefined) {
      cand.joinState = JOIN_STATE.EXACT;
      continue;
    }
    const hasCompatibleSample = arraySome(
      unusedSamples,
      (sample) => isCompatibleAttemptSample(cand, sample),
    );
    cand.joinState = hasCompatibleSample ? JOIN_STATE.AMBIGUOUS : JOIN_STATE.UNMATCHED;
  }
}

function countWarmupAttemptsFromObservations(observations) {
  const records = observations?.warmup?.records;
  if (!arrayIsArray(records)) return 0;
  let total = 0;
  for (const rec of records) {
    const attemptsLen = arrayIsArray(rec?.attempts) && rec.attempts.length > 0 ?
      rec.attempts.length : 1;
    total += attemptsLen;
  }
  return total;
}

function partitionWarmupAndMeasurementSamples(
  sortedSamples,
  usedSamples,
  warmupSampleIndices,
  candidates,
  observations,
) {
  const totalServerSamples = sortedSamples.length;
  const totalClientMeasurementAttempts = candidates.length;
  const excessSamples = Math.max(0, totalServerSamples - totalClientMeasurementAttempts);
  const recordedWarmup = countWarmupAttemptsFromObservations(observations);
  const targetWarmupCount = Math.max(
    warmupSampleIndices.size,
    recordedWarmup > 0 ? Math.min(recordedWarmup, excessSamples) : 0,
  );
  const measurementSamples = [];
  let warmupServerSamples = 0;
  sortedSamples.forEach((sample, idx) => {
    if (warmupSampleIndices.has(idx)) {
      warmupServerSamples += 1;
    } else if (!usedSamples.has(idx) && warmupServerSamples < targetWarmupCount) {
      warmupServerSamples += 1;
    } else {
      arrayPush(measurementSamples, sample);
    }
  });
  return {
    totalServerSamples,
    warmupServerSamples,
    measurementServerSamples: measurementSamples.length,
    measurementSamples,
  };
}

function buildJoinSummary(candidates, joinedPairs, partitioned, withoutSampleCount) {
  let exactJoinedAttempts = 0;
  let ambiguousAttempts = 0;
  let unmatchedAttempts = 0;
  let exactJoinedRequests = 0;
  let ambiguousRequests = 0;
  let unmatchedRequests = 0;
  let joinedCommitted = 0;
  let joinedRolledBack = 0;

  for (const cand of candidates) {
    if (cand.joinState === JOIN_STATE.EXACT) exactJoinedAttempts += 1;
    else if (cand.joinState === JOIN_STATE.AMBIGUOUS) ambiguousAttempts += 1;
    else unmatchedAttempts += 1;
    if (cand.isFinalAttempt) {
      if (cand.joinState === JOIN_STATE.EXACT) exactJoinedRequests += 1;
      else if (cand.joinState === JOIN_STATE.AMBIGUOUS) ambiguousRequests += 1;
      else unmatchedRequests += 1;
    }
  }
  for (const pair of joinedPairs) {
    if (pair.sample?.outcome === COMMITTED_SERVER_OUTCOME) joinedCommitted += 1;
    else joinedRolledBack += 1;
  }
  return {
    totalClientAttempts: candidates.length,
    exactJoinedAttempts,
    ambiguousAttempts,
    unmatchedAttempts,
    joinedAttempts: exactJoinedAttempts,
    joinedAttemptsByOutcome: {
      committed: joinedCommitted,
      rolledBack: joinedRolledBack,
    },
    totalServerSamples: partitioned.totalServerSamples,
    warmupServerSamples: partitioned.warmupServerSamples,
    measurementServerSamples: partitioned.measurementServerSamples,
    joinedRequests: exactJoinedRequests,
    exactJoinedRequests,
    ambiguousRequests,
    unmatchedRequests,
    withoutSampleCount,
  };
}

function joinClientRequestsToServerTelemetry(observations) {
  const txTelemetry = observations?.transactionTelemetry;
  const rawSamples = arrayIsArray(txTelemetry?.samples) ? txTelemetry.samples : [];
  const sortedSamples = [...rawSamples];
  arraySort(sortedSamples, compareServerSamplesOrder);
  const catalog = observations?.statementCatalog ?? [];
  const candidates = buildClientJoinCandidates(observations?.requests, catalog);
  const usedSamples = new Set();
  const warmupSampleIndices = collectWarmupSampleIndices(sortedSamples, observations);
  const joinedByAttemptKey = new MapConstructor();

  matchByDirectTransactionId(
    candidates, sortedSamples, usedSamples, warmupSampleIndices, joinedByAttemptKey,
  );
  matchByExactSessionId(
    candidates, sortedSamples, usedSamples, warmupSampleIndices, joinedByAttemptKey,
  );
  matchByDeterministicSessionGroups(
    candidates, sortedSamples, usedSamples, warmupSampleIndices, joinedByAttemptKey,
  );
  classifyRemainingUnmatchedCandidates(
    candidates, sortedSamples, usedSamples, warmupSampleIndices, joinedByAttemptKey,
  );

  const partitioned = partitionWarmupAndMeasurementSamples(
    sortedSamples, usedSamples, warmupSampleIndices, candidates, observations,
  );
  const joinedPairs = [];
  for (const cand of candidates) {
    const sample = mapGet(joinedByAttemptKey, cand.attemptKey);
    if (sample) {
      arrayPush(joinedPairs, {
        candidate: cand,
        request: cand.request,
        attempt: cand.attempt,
        sample,
      });
    }
  }
  const withoutSampleCount = arrayIsArray(txTelemetry?.withoutSample) ?
    txTelemetry.withoutSample.length : 0;
  return {
    joinSummary: buildJoinSummary(candidates, joinedPairs, partitioned, withoutSampleCount),
    measurementSamples: partitioned.measurementSamples,
    joinedPairs,
    candidates,
  };
}

function classifyClientSqlCategory(sql) {
  if (typeof sql !== 'string') return 'other';
  const trimmed = stringTrim(sql);
  const lower = stringToLowerCase(trimmed);
  if (lower === 'commit') return 'COMMIT';
  if (lower === 'begin') return 'BEGIN';
  if (lower === 'rollback') return 'ROLLBACK';
  if (stringStartsWith(lower, 'update district') && stringIncludes(lower, 'next_order_id')) {
    return 'districtNextOrderIdUpdate';
  }
  if ((stringStartsWith(lower, 'select') && stringIncludes(lower, 'from stock')) ||
      stringStartsWith(lower, 'update stock')) {
    return 'stockSelectAndUpdate';
  }
  return 'other';
}

function createEmptyCategoryAccumulators() {
  const byCategory = {};
  for (const cat of STATEMENT_CATEGORIES) {
    byCategory[cat] = {count: 0, elapsedMs: 0};
  }
  return byCategory;
}

function accumulateAttemptStatementsForSummary(attempt, isCommitted, catalog, acc) {
  const timeline = attempt?.timeline;
  if (!arrayIsArray(timeline)) return;
  for (const entry of timeline) {
    if (!arrayIsArray(entry)) continue;
    const [catalogIndex, startedMs, endedMs] = entry;
    const elapsed = numberIsFinite(startedMs) && numberIsFinite(endedMs) ?
      Math.max(0, endedMs - startedMs) : 0;
    acc.totalCount += 1;
    acc.totalElapsedMs += elapsed;
    if (isCommitted) {
      acc.committedCount += 1;
      acc.committedElapsedMs += elapsed;
    } else {
      acc.discardedCount += 1;
      acc.discardedElapsedMs += elapsed;
    }
    const category = classifyClientSqlCategory(catalog[catalogIndex]);
    const bucket = acc.byCategory[category] ?? acc.byCategory.other;
    bucket.count += 1;
    bucket.elapsedMs += elapsed;
  }
}

function formatClientStatementAndRetrySummary(acc) {
  const byCategory = {};
  for (const cat of STATEMENT_CATEGORIES) {
    const raw = acc.byCategory[cat] ?? {count: 0, elapsedMs: 0};
    byCategory[cat] = {
      count: raw.count,
      elapsedMs: round(raw.elapsedMs) ?? 0,
      shareOfTotalElapsed: acc.totalElapsedMs > 0 ?
        round(raw.elapsedMs / acc.totalElapsedMs) : null,
      meanMs: raw.count > 0 ? round(raw.elapsedMs / raw.count) : null,
    };
  }
  const totalElapsedMs = round(acc.totalElapsedMs) ?? 0;
  const committedElapsedMs = round(acc.committedElapsedMs) ?? 0;
  const discardedElapsedMs = round(acc.discardedElapsedMs) ?? 0;
  return {
    total: {
      count: acc.totalCount,
      statementCount: acc.totalCount,
      elapsedMs: totalElapsedMs,
    },
    committedAttempts: {
      count: acc.committedCount,
      statementCount: acc.committedCount,
      elapsedMs: committedElapsedMs,
    },
    discardedAttempts: {
      count: acc.discardedCount,
      statementCount: acc.discardedCount,
      elapsedMs: discardedElapsedMs,
    },
    discardedShare: acc.totalElapsedMs > 0 ?
      round(acc.discardedElapsedMs / acc.totalElapsedMs) : 0,
    discardedElapsedPerCommittedTxMs: acc.committedTxCount > 0 ?
      round(acc.discardedElapsedMs / acc.committedTxCount) : null,
    byCategory,
    ...byCategory,
  };
}

function summarizeClientStatementsAndRetries(observations) {
  const requests = observations?.requests;
  const catalog = observations?.statementCatalog ?? [];
  const acc = {
    totalCount: 0,
    totalElapsedMs: 0,
    committedCount: 0,
    committedElapsedMs: 0,
    discardedCount: 0,
    discardedElapsedMs: 0,
    committedTxCount: 0,
    byCategory: createEmptyCategoryAccumulators(),
  };
  for (const req of requests ?? []) {
    if (req?.outcome === OPERATION_OUTCOME.COMMITTED) acc.committedTxCount += 1;
    for (const attempt of req?.attempts ?? []) {
      const isCommitted = attempt?.outcome === OPERATION_OUTCOME.COMMITTED;
      accumulateAttemptStatementsForSummary(attempt, isCommitted, catalog, acc);
    }
  }
  return formatClientStatementAndRetrySummary(acc);
}

function addCountAndElapsed(target, block) {
  if (!block) return;
  target.count += block.count ?? 0;
  target.elapsedMs += block.elapsedMs ?? 0;
}

function addBlockCount(block) {
  return block ? block.count ?? 0 : 0;
}

function addBlockElapsed(block) {
  return block ? block.elapsedMs ?? 0 : 0;
}

function accumulateTrialTopLevelTotals(acc, s, trial) {
  acc.totalCount += addBlockCount(s.total);
  acc.totalElapsedMs += addBlockElapsed(s.total);
  acc.committedCount += addBlockCount(s.committedAttempts);
  acc.committedElapsedMs += addBlockElapsed(s.committedAttempts);
  acc.discardedCount += addBlockCount(s.discardedAttempts);
  acc.discardedElapsedMs += addBlockElapsed(s.discardedAttempts);
  acc.committedTxCount += trial?.accounting?.committed ?? 0;
}

function accumulateTrialStatementSummary(acc, trial) {
  const s = trial?.clientStatementAndRetrySummary;
  if (!s) return;
  accumulateTrialTopLevelTotals(acc, s, trial);
  const byCategory = s.byCategory ?? s;
  for (const cat of STATEMENT_CATEGORIES) {
    addCountAndElapsed(acc.byCategory[cat], byCategory[cat]);
  }
}

function aggregateStrategyClientStatementsAndRetries(completedTrials) {
  const acc = {
    totalCount: 0,
    totalElapsedMs: 0,
    committedCount: 0,
    committedElapsedMs: 0,
    discardedCount: 0,
    discardedElapsedMs: 0,
    committedTxCount: 0,
    byCategory: createEmptyCategoryAccumulators(),
  };
  for (const trial of completedTrials ?? []) {
    accumulateTrialStatementSummary(acc, trial);
  }
  return formatClientStatementAndRetrySummary(acc);
}

export {
  AGGREGATION_METHOD_MEDIAN,
  COMMITTED_SERVER_OUTCOME,
  ROLLED_BACK_SERVER_OUTCOME,
  aggregateStrategyClientStatementsAndRetries,
  aggregateStrategyExecutionLatencyByKind,
  deriveExecutionLatencyByKind,
  joinClientRequestsToServerTelemetry,
  orderedOperationKindsPresent,
  summarizeClientStatementsAndRetries,
};

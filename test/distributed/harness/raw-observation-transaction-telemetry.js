/**
 * Server transaction-path telemetry (T-B) collector, validator, client-timeline
 * joiner, and trial/strategy summary owner for Lagrange warm-cluster research
 * sessions.
 *
 * Pre-window baseline cursors are captured per `lagrange-node` role right before
 * the trial workload window (`GET /api/admin/diagnostics/transactions?sinceSequence=0`)
 * and post-window pages are collected right after the workload window, paging
 * forward while `samples.moreFollows === true`.
 */
import {OPERATION_OUTCOME} from './benchmark-operation-outcome.js';
import {summarizeOltpBaselineLatencies} from './oltp-baseline-workload.js';
import {
  DateConstructor, MapConstructor, arrayFilter, arrayFind, arrayIncludes, arrayIsArray,
  arrayMap, arrayPush, dateNow, dateToISOString, mapGet, mapSet, numberIsFinite,
  numberIsSafeInteger, objectKeys, stringStartsWith, stringToLowerCase, stringTrim,
} from './real-product-captured-intrinsics.js';

const numberToFixed = Function.call.bind(Number.prototype.toFixed);
const arraySort = Function.call.bind(Array.prototype.sort);

const TRANSACTION_TELEMETRY_ADMIN_PORT = 8081;
const TRANSACTION_TELEMETRY_ADMIN_PATH = '/api/admin/diagnostics/transactions';
const SERVICE_DIAGNOSTICS_ADMIN_PATH = '/api/admin/diagnostics/services';
const LAGRANGE_NODE_ROLE = 'lagrange-node';
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const MAX_TELEMETRY_PAGES = 128;
const METRIC_DIGITS = 3;
const QUANTILES = Object.freeze(['p50', 'p95', 'p99']);
const COMMITTED_SERVER_OUTCOME = 'COMMITTED';
const ROLLED_BACK_SERVER_OUTCOME = 'ROLLED_BACK';

const TRANSACTION_TELEMETRY_STATUS = Object.freeze({
  MEASURED: 'measured', UNAVAILABLE: 'unavailable',
});

const TRANSACTION_TELEMETRY_NODE_STATE = Object.freeze({
  ANSWERED: 'ANSWERED', UNAVAILABLE: 'UNAVAILABLE', HTTP_REFUSED: 'HTTP_REFUSED',
  UNREACHABLE: 'UNREACHABLE', TIMED_OUT: 'TIMED_OUT', MALFORMED: 'MALFORMED',
});

const VALID_TELEMETRY_STATUSES = Object.freeze([
  TRANSACTION_TELEMETRY_STATUS.MEASURED, TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE,
]);

const TRANSACTION_OPERATION_KINDS = Object.freeze([
  'BEGIN', 'WRITE', 'READ', 'COMMIT', 'ROLLBACK',
]);

const COMMIT_SUB_PHASE_NAMES = Object.freeze([
  'FREEZE', 'PREPARE_FANOUT', 'PREPARED_STATUS', 'DECISION',
  'COMMIT_FANOUT', 'ROLLBACK_FANOUT', 'SETTLEMENT',
]);

const COMMIT_UNATTRIBUTED_KEY = 'commitUnattributedMs';
const COMMIT_SUB_PHASE_KEYS = Object.freeze([...COMMIT_SUB_PHASE_NAMES, COMMIT_UNATTRIBUTED_KEY]);
const METADATA_PERSIST_PURPOSES = Object.freeze([
  'registration', 'participantAdmission', 'statementOutcome',
  'manifestFreeze', 'preparing', 'decisionAndCommitting', 'settlement',
]);
const CANONICAL_OLTP_KINDS = Object.freeze([
  'new_order', 'payment', 'order_status', 'delivery', 'stock_level',
]);

function round(value, digits = METRIC_DIGITS) {
  return value === null || !numberIsFinite(value) ? null : Number(numberToFixed(value, digits));
}

function numericMean(values) {
  const valid = arrayFilter(values, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) return null;
  let sum = 0;
  for (const val of valid) sum += val;
  return round(sum / valid.length);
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

function statsMeanP50P95(samples) {
  const valid = arrayFilter(samples, (v) => typeof v === 'number' && numberIsFinite(v));
  if (valid.length === 0) {
    return {samples: 0, mean: null, p50: null, p95: null};
  }
  const summary = summarizeOltpBaselineLatencies(valid);
  return {
    samples: summary.count,
    mean: numericMean(valid),
    p50: round(summary.p50),
    p95: round(summary.p95),
  };
}

function isoFromClock(clock) {
  const fn = typeof clock === 'function' ? clock : dateNow;
  return dateToISOString(new DateConstructor(fn()));
}

function buildTransactionTelemetryUrl(address, {
  sinceSequence = 0,
  bootIncarnation = null,
  telemetryEpoch = null,
  port = TRANSACTION_TELEMETRY_ADMIN_PORT,
} = {}) {
  const seq = numberIsSafeInteger(sinceSequence) && sinceSequence > 0 ? sinceSequence : 0;
  const cursorParams = seq > 0 &&
    numberIsSafeInteger(bootIncarnation) &&
    numberIsSafeInteger(telemetryEpoch) ?
    `&bootIncarnation=${bootIncarnation}&telemetryEpoch=${telemetryEpoch}` : '';
  return `http://${address}:${port}${TRANSACTION_TELEMETRY_ADMIN_PATH}` +
    `?sinceSequence=${seq}${cursorParams}`;
}

function lagrangeNodeRolesOf(deployment) {
  const roles = arrayIsArray(deployment?.roles) ? deployment.roles : [];
  return arrayFilter(roles, (r) => r?.role === LAGRANGE_NODE_ROLE);
}

function roleAddressOf(role) {
  return role?.address ?? role?.host ?? '';
}

function fallbackNodeIdOf(role, index) {
  return role?.nodeId ?? role?.name ?? role?.containerId ??
    (roleAddressOf(role) || `node-${index + 1}`);
}

function maxCompletionSequenceOf(entries) {
  if (!arrayIsArray(entries) || entries.length === 0) return 0;
  let maxSeq = 0;
  for (const entry of entries) {
    const seq = entry?.completionSequence;
    if (numberIsSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

function extractResponseBody(response) {
  if (!response || typeof response !== 'object') return null;
  if (response.json && typeof response.json === 'object') return response.json;
  if (response.body && typeof response.body === 'object') return response.body;
  return null;
}

function isTelemetryAnswerBody(body) {
  return Boolean(body && typeof body === 'object' && !arrayIsArray(body) &&
    body.sections && typeof body.sections === 'object');
}

function isTimedOutResponse(response) {
  if (!response) return false;
  return response.timedOut === true || response.httpTimedOut === true;
}

function classifyFailedFetchResponse(base, response) {
  const status = response ? response.status : null;
  if (status === HTTP_NOT_FOUND) {
    return {...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE, httpStatus: status};
  }
  if (numberIsSafeInteger(status) && status !== HTTP_OK) {
    const body = extractResponseBody(response);
    return {
      ...base,
      state: TRANSACTION_TELEMETRY_NODE_STATE.HTTP_REFUSED,
      httpStatus: status,
      reason: body ? body.reason ?? null : null,
    };
  }
  if (isTimedOutResponse(response)) {
    return {...base, state: TRANSACTION_TELEMETRY_NODE_STATE.TIMED_OUT};
  }
  if (status === HTTP_OK) {
    return {...base, state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED, httpStatus: HTTP_OK};
  }
  return {
    ...base,
    state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
    error: response?.error || 'unreachable',
  };
}

function classifySingleTelemetryPage(base, response) {
  const body = extractResponseBody(response);
  if (response?.status !== HTTP_OK || !isTelemetryAnswerBody(body)) {
    return classifyFailedFetchResponse(base, response);
  }
  const hasNodeId = typeof body.nodeId === 'string' && body.nodeId !== '';
  return {
    ...base,
    nodeId: hasNodeId ? body.nodeId : base.nodeId,
    state: TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED,
    httpStatus: HTTP_OK,
    answer: body,
  };
}

function emptyPreWindowCursorFields() {
  return {sinceSequence: 0, bootIncarnation: null, telemetryEpoch: null,
    lastWithoutSampleSequence: 0, answerBuildMs: 0, answer: null};
}

async function fetchNodeResourceDiagnostics(address, nodeId, {
  fetchHttpJson, port, signal, timeoutMs,
}) {
  const url = `http://${address}:${port}${SERVICE_DIAGNOSTICS_ADMIN_PATH}`;
  try {
    const res = await fetchHttpJson({nodeId, address, url, signal, timeoutMs});
    const latest = extractResponseBody(res)?.diagnostics?.resources?.latest;
    if (res?.status !== HTTP_OK || !latest?.process) return null;
    const p = latest.process;
    const io = latest.io || {};
    return {
      sampleId: latest.sampleId ?? null,
      sampleIntervalMs: round(p.sampleIntervalMs),
      eventLoopDelayMs: round(p.eventLoopDelayMs),
      eventLoopUtilizationPercent: round(p.eventLoopUtilizationPercent),
      mainThreadCpuPercent: round(p.mainThreadCpuPercent),
      processCpuCores: round(p.processCpuCores),
      hostCpuUtilizationPercent: round(p.hostCpuUtilizationPercent),
      writeBytesDelta: numberIsFinite(io.writeBytesDelta) ? io.writeBytesDelta : null,
      writeBytesPerSec: round(io.writeBytesPerSec),
    };
  } catch {
    return null;
  }
}

function extractAnsweredPreWindowCursor(classified, address) {
  const body = classified.answer;
  const coord = body.sections.coordinator || {};
  const samples = coord.samples || {};
  const withoutSample = coord.withoutSample || {};
  return {
    nodeId: classified.nodeId, address, state: TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED,
    httpStatus: HTTP_OK, sinceSequence: samples.lastCompletionSequence ?? 0,
    bootIncarnation: body.bootIncarnation ?? null, telemetryEpoch: coord.telemetryEpoch ?? null,
    lastWithoutSampleSequence: maxCompletionSequenceOf(withoutSample.entries),
    answerBuildMs: numberIsFinite(body.answerBuildMs) ? body.answerBuildMs : 0, answer: body,
  };
}

async function capturePreWindowNodeCursor(role, index, {
  fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics = false,
}) {
  const address = roleAddressOf(role);
  const base = {nodeId: fallbackNodeIdOf(role, index), address};
  const url = buildTransactionTelemetryUrl(address, {sinceSequence: 0, port});
  let response;
  try {
    response = await fetchHttpJson({nodeId: base.nodeId, address, url, signal, timeoutMs});
  } catch (error) {
    return {...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
      error: String(error?.message || error), ...emptyPreWindowCursorFields()};
  }
  const classified = classifySingleTelemetryPage(base, response);
  if (classified.state !== TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED) {
    return {...classified, ...emptyPreWindowCursorFields()};
  }
  if (collectServiceDiagnostics) {
    await fetchNodeResourceDiagnostics(address, classified.nodeId, {
      fetchHttpJson, port, signal, timeoutMs,
    });
  }
  return extractAnsweredPreWindowCursor(classified, address);
}

function subtractObservationEntry(postObs, preObs) {
  if (!postObs || typeof postObs !== 'object') return {count: 0};
  const preCount = numberIsFinite(preObs?.count) ? preObs.count : 0;
  const count = Math.max(0, (postObs.count ?? 0) - preCount);
  if (!numberIsFinite(postObs.sumMs)) {
    return {count};
  }
  const preSumMs = numberIsFinite(preObs?.sumMs) ? preObs.sumMs : 0;
  return {
    count,
    sumMs: round(Math.max(0, postObs.sumMs - preSumMs)),
  };
}

function computeSectionObservationDeltas(preSection, postSection) {
  const postObsMap = postSection?.observations;
  if (!postObsMap || typeof postObsMap !== 'object') return null;
  const preObsMap = preSection?.observations ?? {};
  const deltas = {};
  for (const key of objectKeys(postObsMap)) {
    deltas[key] = subtractObservationEntry(postObsMap[key], preObsMap[key]);
  }
  return deltas;
}

function isSameSectionEpoch(preSection, postSection) {
  if (!preSection || !postSection) return true;
  if (preSection.telemetryEpoch === undefined || postSection.telemetryEpoch === undefined) {
    return true;
  }
  return preSection.telemetryEpoch === postSection.telemetryEpoch;
}

function isComparableNodeWindow(preAnswer, postAnswer) {
  if (!preAnswer || !postAnswer) return true;
  if (preAnswer.bootIncarnation !== undefined &&
      postAnswer.bootIncarnation !== undefined &&
      preAnswer.bootIncarnation !== postAnswer.bootIncarnation) {
    return false;
  }
  return isSameSectionEpoch(preAnswer.sections?.coordinator, postAnswer.sections?.coordinator) &&
    isSameSectionEpoch(preAnswer.sections?.delivery, postAnswer.sections?.delivery);
}

function sectionObsCountDelta(preSection, postSection, comparable) {
  const postCount = numberIsFinite(postSection?.observationCount) ?
    postSection.observationCount : 0;
  if (!comparable || !numberIsFinite(preSection?.observationCount)) return postCount;
  return Math.max(0, postCount - preSection.observationCount);
}

function collectSamplesAcrossPages(pages, nodeId) {
  let postBuildMs = 0;
  let droppedSamples = 0;
  const samples = [];
  for (const page of pages) {
    if (numberIsFinite(page.answerBuildMs)) postBuildMs += page.answerBuildMs;
    const pageSamples = page.sections?.coordinator?.samples;
    if (numberIsFinite(pageSamples?.droppedCount)) droppedSamples += pageSamples.droppedCount;
    for (const entry of pageSamples?.entries || []) {
      arrayPush(samples, {...entry, nodeId});
    }
  }
  return {postBuildMs, droppedSamples, samples};
}

function filterPostWindowWithoutSampleEntries(postCoord, minWithoutSeq, nodeId) {
  const entries = postCoord?.withoutSample?.entries || [];
  const withoutSample = [];
  for (const entry of entries) {
    const seq = entry?.completionSequence ?? 1;
    if (seq > minWithoutSeq) {
      arrayPush(withoutSample, {...entry, nodeId});
    }
  }
  return withoutSample;
}

function resolveAnsweredNodeId(lastPage, fallbackNodeId) {
  return typeof lastPage.nodeId === 'string' && lastPage.nodeId !== '' ?
    lastPage.nodeId : fallbackNodeId;
}

function resolveComparablePreSections(preNode, lastPage) {
  const preAnswer = preNode ? preNode.answer : null;
  const comparable = isComparableNodeWindow(preAnswer, lastPage);
  const preSections = comparable && preAnswer ? preAnswer.sections : null;
  return {
    comparable,
    preCoord: preSections ? preSections.coordinator : null,
    preDelivery: preSections ? preSections.delivery : null,
    minWithoutSeq: comparable && preNode ? (preNode.lastWithoutSampleSequence ?? 0) : 0,
    preBuildMs: preNode && numberIsFinite(preNode.answerBuildMs) ? preNode.answerBuildMs : 0,
  };
}

function buildAnsweredNodeTelemetryResult({base, preNode, pages}) {
  const lastPage = pages[pages.length - 1];
  const nodeId = resolveAnsweredNodeId(lastPage, base.nodeId);
  const {comparable, preCoord, preDelivery, minWithoutSeq, preBuildMs} =
    resolveComparablePreSections(preNode, lastPage);
  const postCoord = lastPage.sections.coordinator;
  const postDelivery = lastPage.sections.delivery;
  const coordDeltaCount = sectionObsCountDelta(preCoord, postCoord, comparable);
  const deliveryDeltaCount = sectionObsCountDelta(preDelivery, postDelivery, comparable);
  const {postBuildMs, droppedSamples, samples} = collectSamplesAcrossPages(pages, nodeId);
  const withoutSample = filterPostWindowWithoutSampleEntries(postCoord, minWithoutSeq, nodeId);
  return {
    nodeId,
    address: base.address,
    state: TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED,
    windowComparable: comparable,
    pageCount: pages.length,
    preWindowAnswerBuildMs: round(preBuildMs),
    postWindowAnswerBuildMs: round(postBuildMs),
    answerBuildMs: round(preBuildMs + postBuildMs),
    observationCountDelta: coordDeltaCount + deliveryDeltaCount,
    samplesDroppedCount: droppedSamples,
    withoutSampleDroppedCount: postCoord.withoutSample ? postCoord.withoutSample.droppedCount : 0,
    observations: {
      coordinator: computeSectionObservationDeltas(preCoord, postCoord),
      delivery: computeSectionObservationDeltas(preDelivery, postDelivery),
    },
    samples,
    withoutSample,
  };
}

function nextCursorFromPage(currentCursor, pageAnswer) {
  const coord = pageAnswer?.sections?.coordinator;
  const samples = coord?.samples;
  if (samples?.moreFollows !== true) return null;
  const nextSeq = samples.nextSinceSequence;
  if (!numberIsSafeInteger(nextSeq) || nextSeq <= currentCursor.sinceSequence) return null;
  return {
    sinceSequence: nextSeq,
    bootIncarnation: pageAnswer.bootIncarnation ?? currentCursor.bootIncarnation,
    telemetryEpoch: coord.telemetryEpoch ?? currentCursor.telemetryEpoch,
  };
}

function buildUnansweredNodeResult(classified, preNode, pageCount = 0) {
  const preBuild = preNode && numberIsFinite(preNode.answerBuildMs) ? preNode.answerBuildMs : 0;
  return {
    nodeId: classified.nodeId,
    address: classified.address,
    state: classified.state,
    ...(classified.httpStatus !== undefined ? {httpStatus: classified.httpStatus} : {}),
    ...(classified.reason ? {reason: classified.reason} : {}),
    ...(classified.error ? {error: classified.error} : {}),
    pageCount,
    answerBuildMs: round(preBuild) ?? 0,
    observationCountDelta: 0,
    observations: null,
    samples: [],
    withoutSample: [],
  };
}

function initialPostWindowCursor(preNode) {
  const answered = preNode && preNode.state === TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED;
  return {
    sinceSequence: answered ? (preNode.sinceSequence ?? 0) : 0,
    bootIncarnation: preNode ? preNode.bootIncarnation : null,
    telemetryEpoch: preNode ? preNode.telemetryEpoch : null,
  };
}

async function fetchOnePostWindowPage(base, url, {fetchHttpJson, signal, timeoutMs}) {
  try {
    const response = await fetchHttpJson({
      nodeId: base.nodeId,
      address: base.address,
      url,
      signal,
      timeoutMs,
    });
    return classifySingleTelemetryPage(base, response);
  } catch (error) {
    return {
      ...base,
      state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
      error: String(error?.message || error),
    };
  }
}

async function attachOptionalResourceDiagnostics(nodeResult, collectServiceDiagnostics, opts) {
  if (!collectServiceDiagnostics) return nodeResult;
  const resourceDiagnostics = await fetchNodeResourceDiagnostics(
    nodeResult.address, nodeResult.nodeId, opts,
  );
  return resourceDiagnostics ? {...nodeResult, resourceDiagnostics} : nodeResult;
}

async function collectPostWindowNodeTelemetry(role, index, preNode, {
  fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics = false,
}) {
  const address = roleAddressOf(role);
  const base = {nodeId: preNode?.nodeId || fallbackNodeIdOf(role, index), address};
  const diagOpts = {fetchHttpJson, port, signal, timeoutMs};
  if (preNode?.state === TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE) {
    return attachOptionalResourceDiagnostics(buildUnansweredNodeResult({
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE, httpStatus: HTTP_NOT_FOUND,
    }, preNode, 0), collectServiceDiagnostics, diagOpts);
  }
  let cursor = initialPostWindowCursor(preNode);
  const pages = [];
  for (let pageNo = 0; pageNo < MAX_TELEMETRY_PAGES && cursor !== null; pageNo += 1) {
    const url = buildTransactionTelemetryUrl(address, {...cursor, port});
    const classified = await fetchOnePostWindowPage(base, url, {fetchHttpJson, signal, timeoutMs});
    if (classified.state !== TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED) {
      return attachOptionalResourceDiagnostics(
        buildUnansweredNodeResult(classified, preNode, pages.length),
        collectServiceDiagnostics, diagOpts,
      );
    }
    arrayPush(pages, classified.answer);
    cursor = nextCursorFromPage(cursor, classified.answer);
  }
  const answered = buildAnsweredNodeTelemetryResult({base, preNode, pages});
  return attachOptionalResourceDiagnostics(answered, collectServiceDiagnostics, diagOpts);
}

function summarizeNodeResultForRecord(node) {
  const {samples, withoutSample, ...nodeSummary} = node;
  return {
    ...nodeSummary,
    sampleCount: samples.length,
    withoutSampleCount: withoutSample.length,
  };
}

function aggregateCollectedNodeTelemetry(nodeResults, {
  preWindowCaptureElapsedMs = 0,
  collectionElapsedMs = 0,
} = {}) {
  let totalAnswerBuildMs = 0;
  let pageCount = 0;
  let totalObservationCountDelta = 0;
  let anyAnswered = false;
  const samples = [];
  const withoutSample = [];
  const nodes = [];
  for (const node of nodeResults) {
    if (node.state === TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED) anyAnswered = true;
    totalAnswerBuildMs += node.answerBuildMs;
    pageCount += node.pageCount;
    totalObservationCountDelta += node.observationCountDelta;
    for (const s of node.samples) arrayPush(samples, s);
    for (const w of node.withoutSample) arrayPush(withoutSample, w);
    arrayPush(nodes, summarizeNodeResultForRecord(node));
  }
  return {
    status: anyAnswered ?
      TRANSACTION_TELEMETRY_STATUS.MEASURED :
      TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE,
    preWindowCaptureElapsedMs: round(preWindowCaptureElapsedMs) ?? 0,
    collectionElapsedMs: round(collectionElapsedMs) ?? 0,
    totalAnswerBuildMs: round(totalAnswerBuildMs) ?? 0,
    pageCount,
    totalObservationCountDelta,
    nodes,
    samples,
    withoutSample,
  };
}

function findPreNodeForRole(preWindowCursor, role, index) {
  const preNodes = preWindowCursor?.nodes;
  if (!arrayIsArray(preNodes)) return null;
  const address = roleAddressOf(role);
  return arrayFind(preNodes, (n) => n?.address === address) ?? preNodes[index] ?? null;
}

function createTransactionTelemetryCollectors({
  fetchHttpJson,
  now = dateNow,
  port = TRANSACTION_TELEMETRY_ADMIN_PORT,
  collectServiceDiagnostics = false,
} = {}) {
  const clock = typeof now === 'function' ? now : dateNow;
  async function captureTransactionTelemetryCursor({deployment, signal, timeoutMs} = {}) {
    const roles = lagrangeNodeRolesOf(deployment);
    const startedAtMs = clock();
    const nodes = await Promise.all(
      arrayMap(roles, (role, index) => capturePreWindowNodeCursor(role, index, {
        fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics,
      })),
    );
    const preWindowCaptureElapsedMs = round(Math.max(0, clock() - startedAtMs)) ?? 0;
    return {capturedAt: isoFromClock(clock), preWindowCaptureElapsedMs, nodes};
  }

  async function collectTransactionTelemetryWindow({
    deployment, preWindowCursor = null, signal, timeoutMs,
  } = {}) {
    const roles = lagrangeNodeRolesOf(deployment);
    const startedAtMs = clock();
    const nodeResults = await Promise.all(
      arrayMap(roles, (role, index) => {
        const preNode = findPreNodeForRole(preWindowCursor, role, index);
        return collectPostWindowNodeTelemetry(role, index, preNode, {
          fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics,
        });
      }),
    );
    const collectionElapsedMs = round(Math.max(0, clock() - startedAtMs)) ?? 0;
    return aggregateCollectedNodeTelemetry(nodeResults, {
      preWindowCaptureElapsedMs: preWindowCursor?.preWindowCaptureElapsedMs ?? 0,
      collectionElapsedMs,
    });
  }

  return {captureTransactionTelemetryCursor, collectTransactionTelemetryWindow};
}

function validateTransactionTelemetryObservation(
  checks,
  txTelemetry,
  at = 'observations.transactionTelemetry',
) {
  if (txTelemetry === undefined || txTelemetry === null) return;
  const obj = checks.requireObject(txTelemetry, at);
  const status = checks.requireText(obj.status, `${at}.status`);
  if (!arrayIncludes(VALID_TELEMETRY_STATUSES, status)) {
    checks.reject(
      checks.invalidTiming,
      `${at}.status must be one of ${VALID_TELEMETRY_STATUSES.join('|')}`,
    );
  }
  checks.requireTiming(obj.collectionElapsedMs, `${at}.collectionElapsedMs`);
  if (obj.preWindowCaptureElapsedMs !== undefined) {
    checks.requireTiming(obj.preWindowCaptureElapsedMs, `${at}.preWindowCaptureElapsedMs`);
  }
  if (obj.totalAnswerBuildMs !== undefined) {
    checks.requireTiming(obj.totalAnswerBuildMs, `${at}.totalAnswerBuildMs`);
  }
  if (obj.pageCount !== undefined) {
    checks.requireCount(obj.pageCount, `${at}.pageCount`);
  }
  if (obj.totalObservationCountDelta !== undefined) {
    checks.requireCount(obj.totalObservationCountDelta, `${at}.totalObservationCountDelta`);
  }
  const nodes = checks.requireArray(obj.nodes, `${at}.nodes`);
  nodes.forEach((node, idx) => {
    const nodeAt = `${at}.nodes[${idx}]`;
    checks.requireObject(node, nodeAt);
    checks.requireText(node.state, `${nodeAt}.state`);
  });
  if (obj.samples !== undefined) {
    checks.requireArray(obj.samples, `${at}.samples`);
  }
  if (obj.withoutSample !== undefined) {
    checks.requireArray(obj.withoutSample, `${at}.withoutSample`);
  }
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
  return 'session:default';
}

function isIssuedRequestWithAttempts(req) {
  if (!req || req.outcome === OPERATION_OUTCOME.UNISSUED) return false;
  return arrayIsArray(req.attempts) && req.attempts.length > 0;
}

function resolveCandidateStartedMs(req, lastAttempt) {
  if (numberIsFinite(lastAttempt.startedMs)) return lastAttempt.startedMs;
  if (numberIsFinite(req.executionStartedAtMs)) return req.executionStartedAtMs;
  return req.intendedStartMs ?? 0;
}

function buildSingleJoinCandidate(req, catalog) {
  const attempts = req.attempts;
  const lastAttempt = attempts[attempts.length - 1];
  const counts = countAttemptTimelineStatements(lastAttempt, catalog);
  const outcome = lastAttempt.outcome || req.outcome;
  const expectedOutcome = outcome === OPERATION_OUTCOME.COMMITTED ?
    COMMITTED_SERVER_OUTCOME : ROLLED_BACK_SERVER_OUTCOME;
  return {
    request: req,
    attempt: lastAttempt,
    attemptCount: attempts.length,
    transactionId: nonEmptyStringOrNull(lastAttempt.transactionId || req.transactionId),
    sessionId: nonEmptyStringOrNull(lastAttempt.sessionId || req.sessionId),
    sessionGroupKey: resolveClientSessionKey(req, lastAttempt),
    operationKind: req.operationKind || null,
    expectedOutcome,
    writeCount: counts.writeCount,
    readCount: counts.readCount,
    hasCounts: counts.hasCounts,
    startedMs: resolveCandidateStartedMs(req, lastAttempt),
    executionElapsedMs: requestExecutionElapsedOf(req),
  };
}

function buildClientJoinCandidates(requests, catalog) {
  if (!arrayIsArray(requests)) return [];
  const candidates = [];
  for (const req of requests) {
    if (isIssuedRequestWithAttempts(req)) {
      arrayPush(candidates, buildSingleJoinCandidate(req, catalog));
    }
  }
  return candidates;
}

function compareServerSamplesOrder(a, b) {
  const startDiff = (a?.startedAtMonotonicMs ?? 0) - (b?.startedAtMonotonicMs ?? 0);
  if (startDiff !== 0) return startDiff;
  return (a?.completionSequence ?? 0) - (b?.completionSequence ?? 0);
}

function matchesHeuristicKindCounts(operationKind, w, r) {
  if (operationKind === 'payment') return w === 4 && r === 0;
  if (operationKind === 'new_order') return w >= 10 && r >= 5;
  if (operationKind === 'order_status' || operationKind === 'stock_level') {
    return w === 0 && r >= 1;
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

function scoreCandidateSamplePair(candidate, sample) {
  let score = 1;
  if (sample?.outcome === candidate.expectedOutcome) score += 4;
  if (doesSampleMatchOperationKind(candidate, sample)) score += 4;
  return score;
}

function alignGroupToTrailingSamples(candidates, sampleIndices, sortedSamples) {
  const m = candidates.length;
  const n = sampleIndices.length;
  if (m === 0 || n === 0) return [];
  const offset = n > m ? n - m : 0;
  const count = Math.min(m, n);
  const pairs = [];
  for (let i = 0; i < count; i += 1) {
    const cand = candidates[i];
    const sampleIdx = sampleIndices[offset + i];
    arrayPush(pairs, {cand, sampleIdx, sample: sortedSamples[sampleIdx]});
  }
  return pairs;
}

function matchByDirectTransactionId(candidates, sortedSamples, usedSamples, joinedByOpId) {
  const byTxId = new MapConstructor();
  sortedSamples.forEach((sample, idx) => {
    const txId = sample?.identity?.transactionId;
    if (typeof txId === 'string' && txId !== '' && mapGet(byTxId, txId) === undefined) {
      mapSet(byTxId, txId, idx);
    }
  });
  for (const cand of candidates) {
    if (!cand.transactionId) continue;
    const sampleIdx = mapGet(byTxId, cand.transactionId);
    if (sampleIdx !== undefined && !usedSamples.has(sampleIdx)) {
      usedSamples.add(sampleIdx);
      mapSet(joinedByOpId, cand.request.opId, sortedSamples[sampleIdx]);
    }
  }
}

function groupUnmatchedCandidates(candidates, joinedByOpId) {
  const groups = new MapConstructor();
  for (const cand of candidates) {
    if (mapGet(joinedByOpId, cand.request.opId) !== undefined) continue;
    const list = mapGet(groups, cand.sessionGroupKey) ?? [];
    arrayPush(list, cand);
    mapSet(groups, cand.sessionGroupKey, list);
  }
  for (const list of groups.values()) {
    arraySort(list, (a, b) => a.startedMs - b.startedMs);
  }
  return groups;
}

function groupUnmatchedSamplesBySession(sortedSamples, usedSamples) {
  const groups = new MapConstructor();
  sortedSamples.forEach((sample, idx) => {
    if (usedSamples.has(idx)) return;
    const sessionId = sample?.identity?.sessionId || 'default';
    const list = mapGet(groups, sessionId) ?? [];
    arrayPush(list, idx);
    mapSet(groups, sessionId, list);
  });
  return groups;
}

function scoreGroupAlignment(candList, sampleIdxList, sortedSamples, exactSessionMatch) {
  const pairs = alignGroupToTrailingSamples(candList, sampleIdxList, sortedSamples);
  let score = exactSessionMatch ? 1000 : 0;
  if (sampleIdxList.length >= candList.length) score += 20;
  for (const pair of pairs) {
    score += scoreCandidateSamplePair(pair.cand, pair.sample);
  }
  return {score, pairs};
}

function matchBySessionGroups(candidates, sortedSamples, usedSamples, joinedByOpId) {
  const clientGroups = groupUnmatchedCandidates(candidates, joinedByOpId);
  const serverGroups = groupUnmatchedSamplesBySession(sortedSamples, usedSamples);
  if (clientGroups.size === 0 || serverGroups.size === 0) return;
  const pairings = [];
  for (const [clientKey, candList] of clientGroups.entries()) {
    for (const [serverSessionId, sampleIdxList] of serverGroups.entries()) {
      const exact = clientKey === `session:${serverSessionId}`;
      const evaluated = scoreGroupAlignment(candList, sampleIdxList, sortedSamples, exact);
      arrayPush(pairings, {clientKey, serverSessionId, ...evaluated});
    }
  }
  arraySort(pairings, (a, b) => b.score - a.score);
  const assignedClient = new Set();
  const assignedServer = new Set();
  for (const pairing of pairings) {
    if (assignedClient.has(pairing.clientKey) || assignedServer.has(pairing.serverSessionId)) {
      continue;
    }
    assignedClient.add(pairing.clientKey);
    assignedServer.add(pairing.serverSessionId);
    for (const {cand, sampleIdx, sample} of pairing.pairs) {
      usedSamples.add(sampleIdx);
      mapSet(joinedByOpId, cand.request.opId, sample);
    }
  }
}

function matchRemainingInGlobalOrder(candidates, sortedSamples, usedSamples, joinedByOpId) {
  const remainingCands = arrayFilter(
    candidates,
    (c) => mapGet(joinedByOpId, c.request.opId) === undefined,
  );
  if (remainingCands.length === 0) return;
  arraySort(remainingCands, (a, b) => a.startedMs - b.startedMs);
  const remainingSampleIndices = [];
  sortedSamples.forEach((_s, idx) => {
    if (!usedSamples.has(idx)) arrayPush(remainingSampleIndices, idx);
  });
  for (const {cand, sampleIdx, sample} of alignGroupToTrailingSamples(
    remainingCands,
    remainingSampleIndices,
    sortedSamples,
  )) {
    usedSamples.add(sampleIdx);
    mapSet(joinedByOpId, cand.request.opId, sample);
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
  candidates,
  observations,
) {
  const totalServerSamples = sortedSamples.length;
  let totalClientMeasurementAttempts = 0;
  for (const cand of candidates) totalClientMeasurementAttempts += cand.attemptCount;
  const excessSamples = Math.max(0, totalServerSamples - totalClientMeasurementAttempts);
  const recordedWarmup = countWarmupAttemptsFromObservations(observations);
  const targetWarmupCount = recordedWarmup > 0 ?
    Math.min(recordedWarmup, excessSamples) : excessSamples;
  const measurementSamples = [];
  let warmupServerSamples = 0;
  sortedSamples.forEach((sample, idx) => {
    if (!usedSamples.has(idx) && warmupServerSamples < targetWarmupCount) {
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

function joinClientRequestsToServerTelemetry(observations) {
  const txTelemetry = observations?.transactionTelemetry;
  const rawSamples = arrayIsArray(txTelemetry?.samples) ? txTelemetry.samples : [];
  const sortedSamples = [...rawSamples];
  arraySort(sortedSamples, compareServerSamplesOrder);
  const catalog = observations?.statementCatalog ?? [];
  const candidates = buildClientJoinCandidates(observations?.requests, catalog);
  const usedSamples = new Set();
  const joinedByOpId = new MapConstructor();

  matchByDirectTransactionId(candidates, sortedSamples, usedSamples, joinedByOpId);
  matchBySessionGroups(candidates, sortedSamples, usedSamples, joinedByOpId);
  matchRemainingInGlobalOrder(candidates, sortedSamples, usedSamples, joinedByOpId);

  const partitioned = partitionWarmupAndMeasurementSamples(
    sortedSamples,
    usedSamples,
    candidates,
    observations,
  );
  const joinedPairs = [];
  for (const cand of candidates) {
    const sample = mapGet(joinedByOpId, cand.request.opId);
    if (sample) arrayPush(joinedPairs, {candidate: cand, request: cand.request, sample});
  }
  const withoutSampleCount = arrayIsArray(txTelemetry?.withoutSample) ?
    txTelemetry.withoutSample.length : 0;
  return {
    joinSummary: {
      totalServerSamples: partitioned.totalServerSamples,
      warmupServerSamples: partitioned.warmupServerSamples,
      measurementServerSamples: partitioned.measurementServerSamples,
      joinedRequests: joinedPairs.length,
      unmatchedRequests: Math.max(0, candidates.length - joinedPairs.length),
      withoutSampleCount,
    },
    measurementSamples: partitioned.measurementSamples,
    joinedPairs,
  };
}

function sumPurposeMap(purposeMap) {
  if (!purposeMap || typeof purposeMap !== 'object') return null;
  let total = 0;
  let any = false;
  for (const purpose of METADATA_PERSIST_PURPOSES) {
    const val = purposeMap[purpose];
    if (numberIsFinite(val)) {
      total += val;
      any = true;
    }
  }
  return any ? total : null;
}

function summarizeMetadataSubmissions(committedSamples) {
  const totals = [];
  const byPurposeLists = {};
  for (const purpose of METADATA_PERSIST_PURPOSES) byPurposeLists[purpose] = [];
  for (const sample of committedSamples) {
    const map = sample?.metadata?.submissionCountByPurpose;
    const total = sumPurposeMap(map);
    if (total !== null) arrayPush(totals, total);
    for (const purpose of METADATA_PERSIST_PURPOSES) {
      const v = map?.[purpose];
      if (numberIsFinite(v)) arrayPush(byPurposeLists[purpose], v);
    }
  }
  const stats = statsMeanP50P95(totals);
  const byPurposeMean = {};
  for (const purpose of METADATA_PERSIST_PURPOSES) {
    byPurposeMean[purpose] = numericMean(byPurposeLists[purpose]);
  }
  return {
    mean: stats.mean,
    p50: stats.p50,
    p95: stats.p95,
    byPurposeMean,
  };
}

function summarizeMetadataPersistMs(committedSamples) {
  const totals = [];
  const byPurposeLists = {};
  for (const purpose of METADATA_PERSIST_PURPOSES) byPurposeLists[purpose] = [];
  for (const sample of committedSamples) {
    const map = sample?.metadata?.persistMsByPurpose;
    const total = sumPurposeMap(map);
    if (total !== null) arrayPush(totals, total);
    for (const purpose of METADATA_PERSIST_PURPOSES) {
      const v = map?.[purpose];
      if (numberIsFinite(v)) arrayPush(byPurposeLists[purpose], v);
    }
  }
  const byPurposeMeanMs = {};
  for (const purpose of METADATA_PERSIST_PURPOSES) {
    byPurposeMeanMs[purpose] = numericMean(byPurposeLists[purpose]);
  }
  return {
    meanTotalMs: numericMean(totals),
    byPurposeMeanMs,
  };
}

function summarizePhaseTimings(measurementSamples) {
  const waitByKind = {};
  const runByKind = {};
  for (const kind of TRANSACTION_OPERATION_KINDS) {
    waitByKind[kind] = [];
    runByKind[kind] = [];
  }
  for (const sample of measurementSamples) {
    for (const op of sample?.operations ?? []) {
      const kind = op?.kind;
      if (!waitByKind[kind]) continue;
      if (numberIsFinite(op.waitBehindOtherWorkMs)) {
        arrayPush(waitByKind[kind], op.waitBehindOtherWorkMs);
      }
      if (numberIsFinite(op.runMs)) {
        arrayPush(runByKind[kind], op.runMs);
      }
    }
  }
  const out = {};
  for (const kind of TRANSACTION_OPERATION_KINDS) {
    const waitStats = statsMeanP50P95(waitByKind[kind]);
    const runStats = statsMeanP50P95(runByKind[kind]);
    out[kind] = {
      samples: Math.max(waitStats.samples, runStats.samples),
      waitBehindOtherWorkMs: waitStats,
      runMs: runStats,
    };
  }
  return out;
}

function recordCommitOpSubPhases(op, valuesByPhase) {
  if (!op || op.kind !== 'COMMIT') return;
  for (const sub of op.subPhases || []) {
    const bucket = valuesByPhase[sub.phase];
    if (bucket && numberIsFinite(sub.ms)) {
      arrayPush(bucket, sub.ms);
    }
  }
  if (numberIsFinite(op.commitUnattributedMs)) {
    arrayPush(valuesByPhase[COMMIT_UNATTRIBUTED_KEY], op.commitUnattributedMs);
  }
}

function summarizeCommitSubPhases(measurementSamples) {
  const valuesByPhase = {};
  for (const key of COMMIT_SUB_PHASE_KEYS) valuesByPhase[key] = [];
  for (const sample of measurementSamples) {
    for (const op of sample.operations || []) {
      recordCommitOpSubPhases(op, valuesByPhase);
    }
  }
  const out = {};
  for (const key of COMMIT_SUB_PHASE_KEYS) {
    out[key] = statsMeanP50P95(valuesByPhase[key]);
  }
  return out;
}

function extractSampleCommitRunMs(sample) {
  for (const op of sample?.operations || []) {
    if (op.kind === 'COMMIT' && numberIsFinite(op.runMs)) return op.runMs;
  }
  return null;
}

function pushIfFinite(list, value) {
  if (value !== null && numberIsFinite(value)) arrayPush(list, value);
}

function isCommittedJoinedPair(request, sample) {
  return request.outcome === OPERATION_OUTCOME.COMMITTED ||
    sample.outcome === COMMITTED_SERVER_OUTCOME;
}

function buildSingleKindJoinedTelemetrySummary(pairsForKind) {
  const clientExecSamples = [];
  const serverTotalSamples = [];
  const submissionsSamples = [];
  const persistMsSamples = [];
  const commitRunSamples = [];
  for (const {candidate, request, sample} of pairsForKind) {
    if (!isCommittedJoinedPair(request, sample)) continue;
    pushIfFinite(clientExecSamples, candidate.executionElapsedMs);
    pushIfFinite(serverTotalSamples, sample.accounting ? sample.accounting.totalMs : null);
    pushIfFinite(submissionsSamples, sumPurposeMap(sample.metadata?.submissionCountByPurpose));
    pushIfFinite(persistMsSamples, sumPurposeMap(sample.metadata?.persistMsByPurpose));
    pushIfFinite(commitRunSamples, extractSampleCommitRunMs(sample));
  }
  const totalMsStats = statsMeanP50P95(serverTotalSamples);
  return {
    joinedCount: pairsForKind.length,
    samples: clientExecSamples.length,
    executionLatencyMs: quantiles3(clientExecSamples),
    totalMs: totalMsStats,
    serverTotalMs: totalMsStats,
    metadataSubmissionsMean: numericMean(submissionsSamples),
    metadataPersistTotalMsMean: numericMean(persistMsSamples),
    commitRunMsMean: numericMean(commitRunSamples),
  };
}

function summarizeJoinedByOperationKind(joinedPairs, requests) {
  const byKind = new MapConstructor();
  const kindsSet = new Set();
  for (const req of requests || []) {
    if (typeof req?.operationKind === 'string' && req.operationKind !== '') {
      kindsSet.add(req.operationKind);
    }
  }
  for (const pair of joinedPairs) {
    const kind = pair.candidate.operationKind;
    if (!kind) continue;
    kindsSet.add(kind);
    const list = mapGet(byKind, kind) ?? [];
    arrayPush(list, pair);
    mapSet(byKind, kind, list);
  }
  const out = {};
  for (const kind of orderedOperationKindsPresent(kindsSet)) {
    out[kind] = buildSingleKindJoinedTelemetrySummary(mapGet(byKind, kind) ?? []);
  }
  return out;
}

function resolveMeanObservationsPerSample(allSamples, delta) {
  const sampleObsCounts = arrayFilter(
    arrayMap(allSamples, (s) => s.observationCount),
    numberIsFinite,
  );
  const directMean = numericMean(sampleObsCounts);
  if (directMean !== null) return directMean;
  return allSamples.length > 0 && delta > 0 ? round(delta / allSamples.length) : null;
}

function summarizeObserverOverhead(txTelemetry, allSamples) {
  const delta = txTelemetry.totalObservationCountDelta ?? 0;
  return {
    preWindowCaptureElapsedMs: round(txTelemetry.preWindowCaptureElapsedMs) ?? 0,
    collectionElapsedMs: round(txTelemetry.collectionElapsedMs) ?? 0,
    totalAnswerBuildMs: round(txTelemetry.totalAnswerBuildMs) ?? 0,
    totalObservationCountDelta: delta,
    meanObservationsPerSample: resolveMeanObservationsPerSample(allSamples, delta),
  };
}

function summarizeTrialResourceDiagnostics(nodes) {
  const withDiag = arrayFilter(nodes || [], (n) => n?.resourceDiagnostics);
  if (withDiag.length === 0) return null;
  let coordinator = withDiag[0];
  for (const node of withDiag) {
    if ((node.sampleCount ?? 0) > (coordinator.sampleCount ?? 0)) coordinator = node;
  }
  const c = coordinator.resourceDiagnostics;
  return {
    coordinatorNodeId: coordinator.nodeId,
    coordinatorEventLoopDelayMs: c.eventLoopDelayMs,
    coordinatorEventLoopUtilizationPercent: c.eventLoopUtilizationPercent,
    coordinatorMainThreadCpuPercent: c.mainThreadCpuPercent,
    coordinatorWriteBytesDelta: c.writeBytesDelta,
    clusterMeanEventLoopDelayMs: numericMean(
      arrayMap(withDiag, (n) => n.resourceDiagnostics.eventLoopDelayMs)),
    clusterMeanEventLoopUtilizationPercent: numericMean(
      arrayMap(withDiag, (n) => n.resourceDiagnostics.eventLoopUtilizationPercent)),
    nodes: arrayMap(withDiag, (n) => ({
      nodeId: n.nodeId, sampleCount: n.sampleCount ?? 0, ...n.resourceDiagnostics,
    })),
  };
}

function summarizeTrialTransactionTelemetry(observations) {
  const txTelemetry = observations?.transactionTelemetry;
  if (!txTelemetry || typeof txTelemetry !== 'object') return null;
  const allSamples = arrayIsArray(txTelemetry.samples) ? txTelemetry.samples : [];
  const joined = joinClientRequestsToServerTelemetry(observations);
  const observerOverhead = summarizeObserverOverhead(txTelemetry, allSamples);
  const resourceDiagnostics = summarizeTrialResourceDiagnostics(txTelemetry.nodes);
  if (txTelemetry.status === TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE) {
    return {
      status: TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE, observerOverhead,
      joinSummary: joined.joinSummary, metadataSubmissionsPerCommittedTx: null,
      metadataPersistMsPerCommittedTx: null, phaseTimingsMs: null,
      commitSubPhaseTimingsMs: null, byOperationKind: {},
      ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
    };
  }
  const committedSamples = arrayFilter(
    joined.measurementSamples, (s) => s?.outcome === COMMITTED_SERVER_OUTCOME,
  );
  return {
    status: TRANSACTION_TELEMETRY_STATUS.MEASURED, observerOverhead,
    joinSummary: joined.joinSummary,
    metadataSubmissionsPerCommittedTx: summarizeMetadataSubmissions(committedSamples),
    metadataPersistMsPerCommittedTx: summarizeMetadataPersistMs(committedSamples),
    phaseTimingsMs: summarizePhaseTimings(joined.measurementSamples),
    commitSubPhaseTimingsMs: summarizeCommitSubPhases(joined.measurementSamples),
    byOperationKind: summarizeJoinedByOperationKind(joined.joinedPairs, observations?.requests),
    ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
  };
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
      samples: totalSamples,
      p50: numericMedian(arrayMap(entries, (e) => e.p50)),
      p95: numericMedian(arrayMap(entries, (e) => e.p95)),
      p99: numericMedian(arrayMap(entries, (e) => e.p99)),
    };
  }
  return out;
}

function aggregateStatEntries(entries) {
  const samples = entries.reduce((sum, e) => sum + (e.samples ?? 0), 0);
  return {
    samples,
    mean: numericMean(arrayMap(entries, (e) => e.mean)),
    p50: numericMedian(arrayMap(entries, (e) => e.p50)),
    p95: numericMedian(arrayMap(entries, (e) => e.p95)),
  };
}

function aggregateStrategyPhaseTimings(measuredTelemetries) {
  const out = {};
  for (const kind of TRANSACTION_OPERATION_KINDS) {
    const entries = arrayFilter(
      arrayMap(measuredTelemetries, (t) => t.phaseTimingsMs?.[kind]), Boolean);
    const waitStats = aggregateStatEntries(
      arrayFilter(arrayMap(entries, (e) => e.waitBehindOtherWorkMs), Boolean));
    const runStats = aggregateStatEntries(
      arrayFilter(arrayMap(entries, (e) => e.runMs), Boolean));
    out[kind] = {
      samples: Math.max(waitStats.samples, runStats.samples),
      waitBehindOtherWorkMs: waitStats,
      runMs: runStats,
    };
  }
  return out;
}

function aggregateStrategyCommitSubPhases(measuredTelemetries) {
  const out = {};
  for (const key of COMMIT_SUB_PHASE_KEYS) {
    const entries = arrayFilter(
      arrayMap(measuredTelemetries, (t) => t.commitSubPhaseTimingsMs?.[key]), Boolean);
    out[key] = aggregateStatEntries(entries);
  }
  return out;
}

function aggregateStrategyByOperationKind(measuredTelemetries) {
  const kindsSet = new Set();
  for (const t of measuredTelemetries) {
    for (const kind of objectKeys(t.byOperationKind ?? {})) kindsSet.add(kind);
  }
  const out = {};
  for (const kind of orderedOperationKindsPresent(kindsSet)) {
    const entries = arrayFilter(
      arrayMap(measuredTelemetries, (t) => t.byOperationKind?.[kind]), Boolean);
    const joinedCount = entries.reduce((sum, e) => sum + (e.joinedCount ?? 0), 0);
    const samples = entries.reduce((sum, e) => sum + (e.samples ?? 0), 0);
    const execEntries = arrayFilter(arrayMap(entries, (e) => e.executionLatencyMs), Boolean);
    const totalEntries = arrayFilter(arrayMap(entries, (e) => e.totalMs), Boolean);
    const totalMsSummary = {...aggregateStatEntries(totalEntries), samples};
    out[kind] = {
      joinedCount,
      samples,
      executionLatencyMs: samples > 0 ? {
        samples,
        p50: numericMedian(arrayMap(execEntries, (e) => e.p50)),
        p95: numericMedian(arrayMap(execEntries, (e) => e.p95)),
        p99: numericMedian(arrayMap(execEntries, (e) => e.p99)),
      } : null,
      totalMs: totalMsSummary,
      serverTotalMs: totalMsSummary,
      metadataSubmissionsMean: numericMean(arrayMap(entries, (e) => e.metadataSubmissionsMean)),
      metadataPersistTotalMsMean: numericMean(
        arrayMap(entries, (e) => e.metadataPersistTotalMsMean)),
      commitRunMsMean: numericMean(arrayMap(entries, (e) => e.commitRunMsMean)),
    };
  }
  return out;
}

function aggregateStrategyMetadataSummaries(measuredTelemetries) {
  const subEntries = arrayFilter(
    arrayMap(measuredTelemetries, (t) => t.metadataSubmissionsPerCommittedTx), Boolean);
  const persistEntries = arrayFilter(
    arrayMap(measuredTelemetries, (t) => t.metadataPersistMsPerCommittedTx), Boolean);
  const byPurposeMean = {};
  const byPurposeMeanMs = {};
  for (const purpose of METADATA_PERSIST_PURPOSES) {
    byPurposeMean[purpose] = numericMean(arrayMap(subEntries, (e) => e.byPurposeMean?.[purpose]));
    byPurposeMeanMs[purpose] = numericMean(
      arrayMap(persistEntries, (e) => e.byPurposeMeanMs?.[purpose]));
  }
  return {
    metadataSubmissionsPerCommittedTx: {
      mean: numericMean(arrayMap(subEntries, (e) => e.mean)),
      p50: numericMedian(arrayMap(subEntries, (e) => e.p50)),
      p95: numericMedian(arrayMap(subEntries, (e) => e.p95)),
      byPurposeMean,
    },
    metadataPersistMsPerCommittedTx: {
      meanTotalMs: numericMean(arrayMap(persistEntries, (e) => e.meanTotalMs)),
      byPurposeMeanMs,
    },
  };
}

function sumJoinSummaries(telemetries) {
  const sumField = (field) =>
    telemetries.reduce((sum, t) => sum + (t.joinSummary?.[field] ?? 0), 0);
  return {
    totalServerSamples: sumField('totalServerSamples'),
    warmupServerSamples: sumField('warmupServerSamples'),
    measurementServerSamples: sumField('measurementServerSamples'),
    joinedRequests: sumField('joinedRequests'),
    unmatchedRequests: sumField('unmatchedRequests'),
    withoutSampleCount: sumField('withoutSampleCount'),
  };
}

function aggregateObserverOverhead(telemetries) {
  const overheads = arrayFilter(arrayMap(telemetries, (t) => t.observerOverhead), Boolean);
  return {
    preWindowCaptureElapsedMs: numericMean(
      arrayMap(overheads, (o) => o.preWindowCaptureElapsedMs),
    ),
    collectionElapsedMs: numericMean(arrayMap(overheads, (o) => o.collectionElapsedMs)),
    totalAnswerBuildMs: numericMean(arrayMap(overheads, (o) => o.totalAnswerBuildMs)),
    totalObservationCountDelta: overheads.reduce(
      (sum, o) => sum + (o.totalObservationCountDelta ?? 0),
      0,
    ),
    meanObservationsPerSample: numericMean(
      arrayMap(overheads, (o) => o.meanObservationsPerSample),
    ),
  };
}

function aggregateStrategyResourceDiagnostics(measuredTelemetries) {
  const entries = arrayFilter(
    arrayMap(measuredTelemetries, (t) => t.resourceDiagnostics), Boolean);
  if (entries.length === 0) return null;
  const delayVals = arrayMap(entries, (e) => e.coordinatorEventLoopDelayMs);
  const eluVals = arrayMap(entries, (e) => e.coordinatorEventLoopUtilizationPercent);
  const cpuVals = arrayMap(entries, (e) => e.coordinatorMainThreadCpuPercent);
  return {
    coordinatorEventLoopDelayMs: {mean: numericMean(delayVals), p50: numericMedian(delayVals)},
    coordinatorEventLoopUtilizationPercent: {
      mean: numericMean(eluVals), p50: numericMedian(eluVals),
    },
    coordinatorMainThreadCpuPercent: {mean: numericMean(cpuVals), p50: numericMedian(cpuVals)},
    coordinatorWriteBytesDeltaMean: numericMean(
      arrayMap(entries, (e) => e.coordinatorWriteBytesDelta)),
    clusterMeanEventLoopDelayMs: numericMean(
      arrayMap(entries, (e) => e.clusterMeanEventLoopDelayMs)),
    clusterMeanEventLoopUtilizationPercent: numericMean(
      arrayMap(entries, (e) => e.clusterMeanEventLoopUtilizationPercent)),
  };
}

function summarizeStrategyTransactionTelemetry(completedTrials) {
  const telemetries = arrayFilter(
    arrayMap(completedTrials, (t) => t?.transactionTelemetry), Boolean,
  );
  if (telemetries.length === 0) return null;
  const measured = arrayFilter(
    telemetries, (t) => t.status === TRANSACTION_TELEMETRY_STATUS.MEASURED,
  );
  const observerOverhead = aggregateObserverOverhead(telemetries);
  const joinSummary = sumJoinSummaries(telemetries);
  const resourceDiagnostics = aggregateStrategyResourceDiagnostics(measured);
  if (measured.length === 0) {
    return {
      status: TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE, observerOverhead, joinSummary,
      metadataSubmissionsPerCommittedTx: null, metadataPersistMsPerCommittedTx: null,
      phaseTimingsMs: null, commitSubPhaseTimingsMs: null, byOperationKind: {},
    };
  }
  return {
    status: TRANSACTION_TELEMETRY_STATUS.MEASURED, observerOverhead, joinSummary,
    ...aggregateStrategyMetadataSummaries(measured),
    phaseTimingsMs: aggregateStrategyPhaseTimings(measured),
    commitSubPhaseTimingsMs: aggregateStrategyCommitSubPhases(measured),
    byOperationKind: aggregateStrategyByOperationKind(measured),
    ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
  };
}

export {
  COMMIT_SUB_PHASE_KEYS,
  METADATA_PERSIST_PURPOSES,
  TRANSACTION_OPERATION_KINDS,
  TRANSACTION_TELEMETRY_ADMIN_PATH,
  TRANSACTION_TELEMETRY_ADMIN_PORT,
  TRANSACTION_TELEMETRY_NODE_STATE,
  TRANSACTION_TELEMETRY_STATUS,
  aggregateStrategyExecutionLatencyByKind,
  buildTransactionTelemetryUrl,
  createTransactionTelemetryCollectors,
  deriveExecutionLatencyByKind,
  joinClientRequestsToServerTelemetry,
  summarizeStrategyTransactionTelemetry,
  summarizeTrialTransactionTelemetry,
  validateTransactionTelemetryObservation,
};

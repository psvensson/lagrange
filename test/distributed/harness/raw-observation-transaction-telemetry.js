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
import {
  TRANSACTION_METADATA_PERSIST_PURPOSE,
} from '../../../src/diagnostics/transaction-telemetry-collection.js';
import {readScenarioBTransactionPages} from './scenario-b-transaction-window.js';
import {summarizeOltpBaselineLatencies} from './oltp-baseline-workload.js';
import {buildPlacementWindowObservation} from './raw-observation-placement-window.js';
import {
  AGGREGATION_METHOD_MEDIAN,
  COMMITTED_SERVER_OUTCOME,
  ROLLED_BACK_SERVER_OUTCOME,
  aggregateStrategyClientStatementsAndRetries,
  aggregateStrategyExecutionLatencyByKind,
  deriveExecutionLatencyByKind,
  joinClientRequestsToServerTelemetry,
  orderedOperationKindsPresent,
  summarizeClientStatementsAndRetries,
} from './raw-observation-transaction-telemetry-join.js';
import {
  RAFT_DURABILITY_REASON,
  aggregateStrategyRaftDurability,
  aggregateStrategyResourceDiagnostics,
  buildMeasuredResourceDiagnostics,
  buildNodeRaftDurabilityWindowDelta,
  buildUnavailableResourceDiagnostics,
  buildUnreachableRaftDurabilitySnapshot,
  extractNodeRaftDurabilitySnapshot,
  summarizeTrialRaftDurability,
  summarizeTrialResourceDiagnostics,
  validateNodeRaftDurability,
  validateNodeResourceDiagnostics,
} from './raw-observation-transaction-telemetry-services.js';
import {
  DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS,
  buildEndCursorNode,
  countRoleAddresses,
  defaultLocalFetchHttpJson,
  emptyPreWindowCursorFields,
  explicitRoleNodeId,
  finalizePreWindowClassified,
  hasClusterTelemetryIntegrityFailure,
  initialPostWindowCursor,
  isComparableNodeWindow,
  isUniqueRoleAddress,
  normalizeTelemetryNodeRoles,
  readOrdinaryPostWindowPages,
  resolvePreNodeForRole,
  resolvePreWindowStartCursor,
} from './raw-observation-transaction-telemetry-cursor.js';
import {
  DateConstructor, MapConstructor, arrayFilter, arrayIncludes, arrayIsArray,
  arrayMap, arrayPush, arraySome, dateNow, dateToISOString, mapGet, mapSet, numberIsFinite,
  numberIsSafeInteger, objectKeys,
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
const METADATA_SUBMISSIONS_UNIT = 'coordinator-metadata-submissions-per-committed-tx';
const METADATA_PERSIST_MS_UNIT = 'coordinator-metadata-persist-ms-per-committed-tx';
const METADATA_SCOPE = 'committed-coordinator-transactions';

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

const VALID_TELEMETRY_NODE_STATES = Object.freeze([
  TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED,
  TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE,
  TRANSACTION_TELEMETRY_NODE_STATE.HTTP_REFUSED,
  TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
  TRANSACTION_TELEMETRY_NODE_STATE.TIMED_OUT,
  TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED,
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
const METADATA_PERSIST_PURPOSES = Object.freeze(
  Object.values(TRANSACTION_METADATA_PERSIST_PURPOSE),
);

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
  return response.timedOut === true || response.httpTimedOut === true ||
    response.deadlineExpired === true;
}

function httpOkBodyReasonFields(status, reason) {
  return status === HTTP_OK ? {httpStatus: status, reason} : {};
}

function classifyBodyOrNetworkFailure(base, response, status) {
  const errField = response?.error ? {error: response.error} : {};
  if (isTimedOutResponse(response)) {
    return {
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.TIMED_OUT,
      ...httpOkBodyReasonFields(status, 'response body timed out'), ...errField,
    };
  }
  if (response?.transportError === true) {
    return {
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
      ...httpOkBodyReasonFields(status, 'response body disconnected'),
      error: response.error || 'unreachable',
    };
  }
  if (status === HTTP_OK) {
    return {
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED, httpStatus: HTTP_OK, ...errField,
    };
  }
  return {
    ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
    error: response?.error || 'unreachable',
  };
}

function classifyFailedFetchResponse(base, response) {
  const status = response ? response.status : null;
  if (status === HTTP_NOT_FOUND) {
    return {...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE, httpStatus: status};
  }
  if (numberIsSafeInteger(status) && status !== HTTP_OK) {
    const body = extractResponseBody(response);
    return {
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.HTTP_REFUSED,
      httpStatus: status, reason: body?.reason ?? null,
    };
  }
  return classifyBodyOrNetworkFailure(base, response, status);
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

// The placement window rides in the same answer: a decision, no decision (typed), or the typed
// failure of the request; a missing decision is never a window of zeros.
function classifyPlacementWindowResponse(base, res) {
  const diagnostics = extractResponseBody(res)?.diagnostics;
  const answered = res?.status === HTTP_OK && diagnostics !== null &&
    typeof diagnostics === 'object' && !arrayIsArray(diagnostics);
  return answered ?
    buildPlacementWindowObservation(diagnostics) :
    classifyFailedFetchResponse(base, res);
}

function classifyServiceDiagnosticsResponse(base, res) {
  const latest = extractResponseBody(res)?.diagnostics?.resources?.latest;
  const httpStatusOk = res?.status === HTTP_OK;
  const hasProcess = Boolean(httpStatusOk && latest?.process);
  const classified = hasProcess ? null : classifyFailedFetchResponse(base, res);
  const resourceDiagnostics = hasProcess ?
    buildMeasuredResourceDiagnostics(latest) :
    buildUnavailableResourceDiagnostics(classified);
  const raftDurabilitySnapshot = extractNodeRaftDurabilitySnapshot(
    latest, classified, {httpStatusOk},
  );
  return {resourceDiagnostics, raftDurabilitySnapshot,
    placementWindow: classifyPlacementWindowResponse(base, res)};
}

async function fetchNodeServiceDiagnostics(address, nodeId, {
  fetchHttpJson, port, signal, timeoutMs,
}) {
  const url = `http://${address}:${port}${SERVICE_DIAGNOSTICS_ADMIN_PATH}`;
  const base = {nodeId, address};
  try {
    const res = await fetchHttpJson({nodeId, address, url, signal, timeoutMs});
    return classifyServiceDiagnosticsResponse(base, res);
  } catch (error) {
    return {
      resourceDiagnostics: {
        status: TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE,
        state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
        error: String(error?.message || error),
      },
      raftDurabilitySnapshot: buildUnreachableRaftDurabilitySnapshot(error),
      placementWindow: {
        state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
        error: String(error?.message || error),
      },
    };
  }
}

function malformedPreCursor(base, stage, reason) {
  return {
    ...base, stage, state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED,
    reason, ...emptyPreWindowCursorFields(),
  };
}

function preWindowTelemetryUrl(address, start, port) {
  return buildTransactionTelemetryUrl(address, start ? {
    sinceSequence: start.sinceSequence, bootIncarnation: start.bootIncarnation,
    telemetryEpoch: start.telemetryEpoch, port,
  } : {sinceSequence: 0, port});
}

function shouldAttachPreServiceDiag(collectServiceDiagnostics, state) {
  return Boolean(collectServiceDiagnostics) && (
    state === TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED ||
    state === TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE
  );
}

async function capturePreWindowNodeCursor(role, index, opts) {
  const {fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics, aligned,
    priorCursor, addressCounts} = opts;
  const address = roleAddressOf(role);
  const base = {nodeId: fallbackNodeIdOf(role, index), address};
  const stage = aligned ? 'aligned-pre' : 'outer-pre';
  if (addressCounts && !isUniqueRoleAddress(address, addressCounts)) {
    return malformedPreCursor(base, stage, 'Ambiguous or missing telemetry role address');
  }
  const resolvedStart = resolvePreWindowStartCursor(role, address, priorCursor);
  if (!resolvedStart.ok) return malformedPreCursor(base, stage, resolvedStart.reason);
  const {start} = resolvedStart;
  const url = preWindowTelemetryUrl(address, start, port);
  let response;
  try {
    response = await fetchHttpJson({nodeId: base.nodeId, address, url, signal, timeoutMs});
  } catch (error) {
    return {...base, stage, state: TRANSACTION_TELEMETRY_NODE_STATE.UNREACHABLE,
      error: String(error?.message || error), ...emptyPreWindowCursorFields()};
  }
  const classified = classifySingleTelemetryPage(base, response);
  const cursor = finalizePreWindowClassified(classified, {
    base, role, start, address, stage, maxCompletionSequenceOf,
  });
  if (!shouldAttachPreServiceDiag(collectServiceDiagnostics, cursor.state)) return cursor;
  const serviceDiag = await fetchNodeServiceDiagnostics(
    address, cursor.nodeId, {fetchHttpJson, port, signal, timeoutMs},
  );
  return {
    ...cursor,
    preWindowResourceDiagnostics: serviceDiag.resourceDiagnostics,
    preWindowRaftDurabilitySnapshot: serviceDiag.raftDurabilitySnapshot,
  };
}

function windowRequestOptions(runtime) {
  const fetchHttpJson = typeof runtime?.fetchTelemetryHttpJson === 'function' ?
    runtime.fetchTelemetryHttpJson : defaultLocalFetchHttpJson;
  const port = runtime?.telemetryPort ?? TRANSACTION_TELEMETRY_ADMIN_PORT;
  const timeoutMs = runtime?.telemetryTimeoutMs ?? DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS;
  return {fetchHttpJson, port, timeoutMs};
}

async function captureWindowAlignedPreMeasurementCursor(telemetryNodes, runtime = {}) {
  const roles = normalizeTelemetryNodeRoles(telemetryNodes, roleAddressOf, fallbackNodeIdOf);
  if (roles.length === 0) return null;
  const opts = windowRequestOptions(runtime);
  const priorCursor = runtime?.priorCursor ?? null;
  const addressCounts = countRoleAddresses(roles, roleAddressOf);
  const clock = typeof runtime?.telemetryNow === 'function' ? runtime.telemetryNow : dateNow;
  const startedAtMs = clock();
  const preMeasurementNodes = await Promise.all(
    arrayMap(roles, (role, index) => capturePreWindowNodeCursor(role, index, {
      ...opts, collectServiceDiagnostics: true, aligned: true, priorCursor, addressCounts,
    })),
  );
  const preWindowCaptureElapsedMs = round(Math.max(0, clock() - startedAtMs)) ?? 0;
  return {
    capturedAt: isoFromClock(clock),
    preWindowCaptureElapsedMs,
    roles,
    preMeasurementNodes,
  };
}

function indexPostNodeField(postEntries, field) {
  const map = {};
  for (const entry of postEntries) {
    if (!entry[field]) continue;
    if (entry.address) map[entry.address] = entry[field];
    if (entry.nodeId) map[entry.nodeId] = entry[field];
  }
  return map;
}

async function captureWindowAlignedPostMeasurementDiagnostics(
  preAligned, runtime = {}, {captureTransactions = false} = {},
) {
  if (!preAligned || !arrayIsArray(preAligned.roles) || preAligned.roles.length === 0) {
    return null;
  }
  const opts = windowRequestOptions(runtime);
  const postEntries = await Promise.all(
    arrayMap(preAligned.roles, async (role, index) => {
      const preNode = preAligned.preMeasurementNodes?.[index];
      const nodeId = preNode?.nodeId || fallbackNodeIdOf(role, index);
      const address = roleAddressOf(role);
      const [serviceDiag, transaction] = await Promise.all([
        fetchNodeServiceDiagnostics(address, nodeId, opts),
        captureTransactions && preNode?.answer ?
          fetchOnePostWindowPage({nodeId, address}, buildTransactionTelemetryUrl(address, {
            ...initialPostWindowCursor(preNode), port: opts.port,
          }), opts) : null,
      ]);
      return {nodeId, address, ...serviceDiag, transaction};
    }),
  );
  return {
    capturedAt: preAligned.capturedAt,
    preWindowCaptureElapsedMs: preAligned.preWindowCaptureElapsedMs,
    preMeasurementNodes: preAligned.preMeasurementNodes,
    ...(captureTransactions ? {
      postMeasurementTransactions: arrayMap(postEntries, (e) => e.transaction),
    } : {}),
    postMeasurementResourceDiagnostics: indexPostNodeField(postEntries, 'resourceDiagnostics'),
    postMeasurementRaftDurabilitySnapshots: indexPostNodeField(
      postEntries, 'raftDurabilitySnapshot',
    ),
  };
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

function sectionObsCountDelta(preSection, postSection, comparable) {
  const postCount = numberIsFinite(postSection?.observationCount) ?
    postSection.observationCount : 0;
  if (!comparable || !numberIsFinite(preSection?.observationCount)) return postCount;
  return Math.max(0, postCount - preSection.observationCount);
}

function collectSamplesAcrossPages(pages, nodeId, end) {
  let postBuildMs = 0;
  let droppedSamples = 0;
  const samples = [];
  for (const page of pages) {
    if (numberIsFinite(page.answerBuildMs)) postBuildMs += page.answerBuildMs;
    const pageSamples = page.sections?.coordinator?.samples;
    if (numberIsFinite(pageSamples?.droppedCount)) droppedSamples += pageSamples.droppedCount;
    for (const entry of pageSamples?.entries || []) {
      if (end === undefined || entry.completionSequence <= end) {
        arrayPush(samples, {...entry, nodeId});
      }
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

function buildAnsweredNodeTelemetryResult({
  base, preNode, pages, end, capture, truncatedPages = false,
}) {
  const boundary = capture ? pages[0] : pages[pages.length - 1];
  const nodeId = resolveAnsweredNodeId(boundary, base.nodeId);
  const {comparable, preCoord, preDelivery, minWithoutSeq, preBuildMs} =
    resolveComparablePreSections(preNode, boundary);
  const postCoord = boundary.sections.coordinator;
  const postDelivery = boundary.sections.delivery;
  const coordDeltaCount = sectionObsCountDelta(preCoord, postCoord, comparable);
  const deliveryDeltaCount = sectionObsCountDelta(preDelivery, postDelivery, comparable);
  const {postBuildMs, droppedSamples, samples} = collectSamplesAcrossPages(pages, nodeId, end);
  const withoutSample = filterPostWindowWithoutSampleEntries(postCoord, minWithoutSeq, nodeId);
  const endCursorNode = buildEndCursorNode({
    comparable, truncatedPages, capture, boundary, postCoord, nodeId, address: base.address,
  });
  return {
    nodeId,
    address: base.address,
    state: TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED,
    windowComparable: comparable,
    ...(capture ? {capture} : {}),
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
    endCursorNode,
  };
}

function buildUnansweredNodeResult(classified, preNode, pageCount = 0) {
  const preBuild = preNode && numberIsFinite(preNode.answerBuildMs) ? preNode.answerBuildMs : 0;
  return {
    nodeId: classified.nodeId,
    address: classified.address,
    state: classified.state,
    windowComparable: false,
    ...(classified.httpStatus !== undefined ? {httpStatus: classified.httpStatus} : {}),
    ...(classified.reason ? {reason: classified.reason} : {}),
    ...(classified.error ? {error: classified.error} : {}),
    ...(classified.samplesDroppedCount !== undefined ?
      {samplesDroppedCount: classified.samplesDroppedCount} : {}),
    stage: classified.stage ?? 'post',
    pageCount,
    answerBuildMs: round(preBuild) ?? 0,
    observationCountDelta: 0,
    observations: null,
    samples: [],
    withoutSample: [],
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

function lookupWindowAlignedNodeDiagnostics(nodeResult, alignedDiagMap) {
  if (!alignedDiagMap || typeof alignedDiagMap !== 'object') return null;
  return alignedDiagMap[nodeResult.address] ?? alignedDiagMap[nodeResult.nodeId] ?? null;
}

async function resolvePostWindowServiceDiagnostics(
  nodeResult,
  collectServiceDiagnostics,
  opts,
  alignedMaps,
) {
  const preCapturedDiag = lookupWindowAlignedNodeDiagnostics(
    nodeResult, alignedMaps.alignedDiagMap,
  );
  const preCapturedRaft = lookupWindowAlignedNodeDiagnostics(
    nodeResult, alignedMaps.alignedRaftMap,
  );
  if (preCapturedDiag || !collectServiceDiagnostics) {
    return {resourceDiagnostics: preCapturedDiag, postRaftSnap: preCapturedRaft};
  }
  const fetched = await fetchNodeServiceDiagnostics(nodeResult.address, nodeResult.nodeId, opts);
  return {
    resourceDiagnostics: fetched.resourceDiagnostics,
    postRaftSnap: preCapturedRaft ?? fetched.raftDurabilitySnapshot,
  };
}

async function attachOptionalServiceDiagnostics(
  nodeResult,
  preNode,
  collectServiceDiagnostics,
  opts,
  alignedMaps = {},
) {
  const {resourceDiagnostics, postRaftSnap} = await resolvePostWindowServiceDiagnostics(
    nodeResult, collectServiceDiagnostics, opts, alignedMaps,
  );
  const preRaftSnap = preNode?.preWindowRaftDurabilitySnapshot ?? null;
  const raftDurability = postRaftSnap || preRaftSnap ?
    buildNodeRaftDurabilityWindowDelta(preRaftSnap, postRaftSnap) : null;
  return {
    ...nodeResult,
    ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
    ...(raftDurability ? {raftDurability} : {}),
  };
}

function findUniqueAddressEntry(entries, address) {
  const matches = arrayFilter(entries ?? [], (n) => n?.address === address);
  return matches.length === 1 ? matches[0] : null;
}

function resolveScenarioBPreRejection(role, base, preNode) {
  if (preNode?.state && preNode.state !== TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED) {
    return buildUnansweredNodeResult(preNode, preNode, 0);
  }
  const roleNodeId = explicitRoleNodeId(role);
  if (roleNodeId !== null && preNode?.state === TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED &&
      preNode.nodeId !== roleNodeId) {
    return buildUnansweredNodeResult({
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED, stage: preNode.stage ?? 'pre',
      reason: 'Pre-window telemetry node identity mismatch',
    }, preNode, 0);
  }
  return null;
}

async function collectScenarioBNode(role, index, aligned, opts, alignedMaps, addressCounts) {
  const address = roleAddressOf(role);
  if (addressCounts && !isUniqueRoleAddress(address, addressCounts)) {
    const invalidRole = buildUnansweredNodeResult({
      nodeId: fallbackNodeIdOf(role, index), address, stage: 'pre',
      state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED,
      reason: 'Ambiguous or missing telemetry role address',
    }, null, 0);
    return attachOptionalServiceDiagnostics(invalidRole, null, false, opts, alignedMaps);
  }
  const preNode = findUniqueAddressEntry(aligned?.preMeasurementNodes, address);
  const first = findUniqueAddressEntry(aligned?.postMeasurementTransactions, address);
  const base = {nodeId: preNode?.nodeId ?? fallbackNodeIdOf(role, index), address};
  const rejected = resolveScenarioBPreRejection(role, base, preNode);
  if (rejected) {
    return attachOptionalServiceDiagnostics(rejected, preNode, false, opts, alignedMaps);
  }
  const result = await readScenarioBTransactionPages({
    preNode, first, pageLimit: MAX_TELEMETRY_PAGES,
    fetchNext: (sinceSequence) => fetchOnePostWindowPage(
      base, buildTransactionTelemetryUrl(address, {
        ...initialPostWindowCursor(preNode), sinceSequence, port: opts.port,
      }), opts,
    ),
  });
  const node = result.pages ? buildAnsweredNodeTelemetryResult({base, preNode, ...result}) :
    buildUnansweredNodeResult({
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.UNAVAILABLE, reason: result.reason,
    }, preNode, 0);
  // Only service snapshots captured alongside the workload are applicable.
  return attachOptionalServiceDiagnostics(node, preNode, false, opts, alignedMaps);
}

function preFailureResultForPost(base, resolvedPre) {
  const preNode = resolvedPre?.preNode ?? null;
  if (resolvedPre?.status === 'invalid') {
    return buildUnansweredNodeResult({
      ...base, state: TRANSACTION_TELEMETRY_NODE_STATE.MALFORMED,
      stage: preNode?.stage ?? 'pre', reason: resolvedPre.reason,
    }, preNode, 0);
  }
  if (resolvedPre?.status === 'failed-pre') {
    return buildUnansweredNodeResult(preNode, preNode, 0);
  }
  return null;
}

async function collectPostWindowNodeTelemetry(role, index, resolvedPre, opts) {
  const {fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics,
    alignedDiagMap, alignedRaftMap} = opts;
  const address = roleAddressOf(role);
  const preNode = resolvedPre?.preNode ?? null;
  const base = {nodeId: preNode?.nodeId || fallbackNodeIdOf(role, index), address};
  const diagOpts = {fetchHttpJson, port, signal, timeoutMs};
  const alignedMaps = {alignedDiagMap, alignedRaftMap};
  const preFailure = preFailureResultForPost(base, resolvedPre);
  if (preFailure) {
    return attachOptionalServiceDiagnostics(
      preFailure, preNode, collectServiceDiagnostics, diagOpts, alignedMaps,
    );
  }
  const paged = await readOrdinaryPostWindowPages({
    base, role, preNode, maxPages: MAX_TELEMETRY_PAGES,
    fetchPage: (cursor) => fetchOnePostWindowPage(
      base, buildTransactionTelemetryUrl(address, {...cursor, port}),
      {fetchHttpJson, signal, timeoutMs},
    ),
  });
  const nodeResult = paged.ok ?
    buildAnsweredNodeTelemetryResult({base, preNode, pages: paged.pages, truncatedPages: false}) :
    buildUnansweredNodeResult(paged.failure, preNode, paged.pageCount);
  return attachOptionalServiceDiagnostics(
    nodeResult, preNode, collectServiceDiagnostics, diagOpts, alignedMaps,
  );
}

function summarizeNodeResultForRecord(node) {
  const {samples, withoutSample, endCursorNode, ...nodeSummary} = node;
  void endCursorNode;
  return {
    ...nodeSummary,
    sampleCount: samples.length,
    withoutSampleCount: withoutSample.length,
  };
}

function accumulateNodeTelemetry(acc, node) {
  if (node.state === TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED) acc.anyAnswered = true;
  acc.totalAnswerBuildMs += node.answerBuildMs;
  acc.pageCount += node.pageCount;
  acc.totalObservationCountDelta += node.observationCountDelta;
  for (const s of node.samples) arrayPush(acc.samples, s);
  for (const w of node.withoutSample) arrayPush(acc.withoutSample, w);
  if (node.endCursorNode) arrayPush(acc.endCursorNodes, node.endCursorNode);
  arrayPush(acc.nodes, summarizeNodeResultForRecord(node));
}

function aggregateCollectedNodeTelemetry(nodeResults, timings) {
  const acc = {
    totalAnswerBuildMs: 0, pageCount: 0, totalObservationCountDelta: 0, anyAnswered: false,
    samples: [], withoutSample: [], nodes: [], endCursorNodes: [],
  };
  for (const node of nodeResults) accumulateNodeTelemetry(acc, node);
  const allEndCursorsReady = nodeResults.length > 0 &&
    acc.endCursorNodes.length === nodeResults.length;
  return {
    status: acc.anyAnswered ?
      TRANSACTION_TELEMETRY_STATUS.MEASURED :
      TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE,
    preWindowCaptureElapsedMs: round(timings?.preWindowCaptureElapsedMs ?? 0) ?? 0,
    collectionElapsedMs: round(timings?.collectionElapsedMs ?? 0) ?? 0,
    totalAnswerBuildMs: round(acc.totalAnswerBuildMs) ?? 0,
    pageCount: acc.pageCount,
    totalObservationCountDelta: acc.totalObservationCountDelta,
    nodes: acc.nodes,
    samples: acc.samples,
    withoutSample: acc.withoutSample,
    ...(allEndCursorsReady ? {endCursor: {nodes: acc.endCursorNodes}} : {}),
  };
}

function resolveEffectivePreWindowCursor(preWindowCursor, windowAlignedTelemetry) {
  const alignedNodes = windowAlignedTelemetry?.preMeasurementNodes;
  if (arrayIsArray(alignedNodes) && alignedNodes.length > 0) {
    return {
      capturedAt: windowAlignedTelemetry.capturedAt ?? preWindowCursor?.capturedAt ?? null,
      preWindowCaptureElapsedMs: windowAlignedTelemetry.preWindowCaptureElapsedMs ??
        preWindowCursor?.preWindowCaptureElapsedMs ?? 0,
      nodes: alignedNodes,
    };
  }
  return preWindowCursor;
}

function resolveAlignedServiceMaps(windowAlignedTelemetry, preWindowCursor) {
  const src = windowAlignedTelemetry || preWindowCursor || null;
  return {
    alignedDiagMap: windowAlignedTelemetry?.postMeasurementResourceDiagnostics ??
      src?.postMeasurementResourceDiagnostics ?? null,
    alignedRaftMap: windowAlignedTelemetry?.postMeasurementRaftDurabilitySnapshots ??
      src?.postMeasurementRaftDurabilitySnapshots ?? null,
  };
}

function createTransactionTelemetryCollectors({
  fetchHttpJson,
  now = dateNow,
  port = TRANSACTION_TELEMETRY_ADMIN_PORT,
  collectServiceDiagnostics = false,
} = {}) {
  const clock = typeof now === 'function' ? now : dateNow;
  async function captureTransactionTelemetryCursor({
    deployment, priorCursor = null, signal, timeoutMs,
  } = {}) {
    const roles = lagrangeNodeRolesOf(deployment);
    const addressCounts = countRoleAddresses(roles, roleAddressOf);
    const startedAtMs = clock();
    const nodes = await Promise.all(
      arrayMap(roles, (role, index) => capturePreWindowNodeCursor(role, index, {
        fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics,
        aligned: false, priorCursor, addressCounts,
      })),
    );
    const preWindowCaptureElapsedMs = round(Math.max(0, clock() - startedAtMs)) ?? 0;
    return {capturedAt: isoFromClock(clock), preWindowCaptureElapsedMs, nodes};
  }

  async function collectTransactionTelemetryWindow({
    deployment,
    preWindowCursor = null,
    windowAlignedTelemetry = null,
    requireScenarioBCutoff = false,
    signal,
    timeoutMs,
  } = {}) {
    const effectiveCursor = resolveEffectivePreWindowCursor(
      preWindowCursor,
      windowAlignedTelemetry,
    );
    const {alignedDiagMap, alignedRaftMap} = resolveAlignedServiceMaps(
      windowAlignedTelemetry, preWindowCursor,
    );
    const roles = lagrangeNodeRolesOf(deployment);
    const addressCounts = countRoleAddresses(roles, roleAddressOf);
    const startedAtMs = clock();
    const nodeResults = await Promise.all(
      arrayMap(roles, (role, index) => {
        if (requireScenarioBCutoff) {
          return collectScenarioBNode(role, index, windowAlignedTelemetry, {
            fetchHttpJson, port, signal, timeoutMs,
          }, {alignedDiagMap, alignedRaftMap}, addressCounts);
        }
        const resolvedPre = resolvePreNodeForRole(
          effectiveCursor, role, roleAddressOf(role), addressCounts,
        );
        return collectPostWindowNodeTelemetry(role, index, resolvedPre, {
          fetchHttpJson, port, signal, timeoutMs, collectServiceDiagnostics,
          alignedDiagMap, alignedRaftMap,
        });
      }),
    );
    const collectionElapsedMs = round(Math.max(0, clock() - startedAtMs)) ?? 0;
    const summary = aggregateCollectedNodeTelemetry(nodeResults, {
      preWindowCaptureElapsedMs: effectiveCursor?.preWindowCaptureElapsedMs ?? 0,
      collectionElapsedMs,
    });
    const hasEffectiveCursor = effectiveCursor !== null && effectiveCursor !== undefined;
    const integrityFailed = requireScenarioBCutoff ?
      arraySome(nodeResults, (n) => !n.windowComparable) :
      hasClusterTelemetryIntegrityFailure(nodeResults, hasEffectiveCursor);
    if (integrityFailed) {
      summary.status = TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE;
    }
    return summary;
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
    validateNodeResourceDiagnostics(
      checks,
      node.resourceDiagnostics,
      `${nodeAt}.resourceDiagnostics`,
      VALID_TELEMETRY_NODE_STATES,
    );
    validateNodeRaftDurability(
      checks,
      node.raftDurability,
      `${nodeAt}.raftDurability`,
      VALID_TELEMETRY_NODE_STATES,
    );
  });
  if (obj.samples !== undefined) {
    checks.requireArray(obj.samples, `${at}.samples`);
  }
  if (obj.withoutSample !== undefined) {
    checks.requireArray(obj.withoutSample, `${at}.withoutSample`);
  }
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
    samples: stats.samples,
    unit: METADATA_SUBMISSIONS_UNIT,
    scope: METADATA_SCOPE,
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
    samples: totals.length,
    unit: METADATA_PERSIST_MS_UNIT,
    scope: METADATA_SCOPE,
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

function recordCommitOpSubPhases(op, valuesByPhase, sumByPhase) {
  if (!op || op.kind !== 'COMMIT') return false;
  for (const sub of op.subPhases || []) {
    const bucket = valuesByPhase[sub.phase];
    if (bucket && numberIsFinite(sub.ms)) {
      arrayPush(bucket, sub.ms);
      sumByPhase[sub.phase] += sub.ms;
    }
  }
  if (numberIsFinite(op.commitUnattributedMs)) {
    arrayPush(valuesByPhase[COMMIT_UNATTRIBUTED_KEY], op.commitUnattributedMs);
    sumByPhase[COMMIT_UNATTRIBUTED_KEY] += op.commitUnattributedMs;
  }
  return true;
}

function summarizeCommitSubPhases(measurementSamples) {
  const valuesByPhase = {};
  const sumByPhase = {};
  let totalCommitSamples = 0;
  for (const key of COMMIT_SUB_PHASE_KEYS) {
    valuesByPhase[key] = [];
    sumByPhase[key] = 0;
  }
  for (const sample of measurementSamples) {
    for (const op of sample.operations || []) {
      if (recordCommitOpSubPhases(op, valuesByPhase, sumByPhase)) {
        totalCommitSamples += 1;
      }
    }
  }
  const out = {};
  for (const key of COMMIT_SUB_PHASE_KEYS) {
    const whenEntered = statsMeanP50P95(valuesByPhase[key]);
    const meanPerCommitMs = totalCommitSamples > 0 ?
      round(sumByPhase[key] / totalCommitSamples) : null;
    out[key] = {
      samples: whenEntered.samples,
      totalCommitSamples,
      meanPerCommitMs,
      mean: whenEntered.mean,
      p50: whenEntered.p50,
      p95: whenEntered.p95,
      whenEntered,
    };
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

function isCommittedJoinedPair(candidate, sample) {
  return candidate.expectedOutcome === COMMITTED_SERVER_OUTCOME &&
    sample.outcome === COMMITTED_SERVER_OUTCOME;
}

function buildSingleKindJoinedTelemetrySummary(pairsForKind) {
  const clientExecSamples = [];
  const serverTotalSamples = [];
  const submissionsSamples = [];
  const persistMsSamples = [];
  const commitRunSamples = [];
  const rolledBackServerTotalSamples = [];
  let rolledBackAttemptsCount = 0;

  for (const {candidate, sample} of pairsForKind) {
    if (isCommittedJoinedPair(candidate, sample)) {
      pushIfFinite(clientExecSamples, candidate.executionElapsedMs);
      pushIfFinite(serverTotalSamples, sample.accounting ? sample.accounting.totalMs : null);
      pushIfFinite(submissionsSamples, sumPurposeMap(sample.metadata?.submissionCountByPurpose));
      pushIfFinite(persistMsSamples, sumPurposeMap(sample.metadata?.persistMsByPurpose));
      pushIfFinite(commitRunSamples, extractSampleCommitRunMs(sample));
    } else if (sample?.outcome === ROLLED_BACK_SERVER_OUTCOME) {
      rolledBackAttemptsCount += 1;
      pushIfFinite(
        rolledBackServerTotalSamples,
        sample.accounting ? sample.accounting.totalMs : null,
      );
    }
  }
  const totalMsStats = statsMeanP50P95(serverTotalSamples);
  return {
    joinedCount: pairsForKind.length,
    samples: clientExecSamples.length,
    rolledBackAttemptsCount,
    rolledBackServerTotalMsMean: numericMean(rolledBackServerTotalSamples),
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

function summarizeTrialTransactionTelemetry(observations) {
  const txTelemetry = observations?.transactionTelemetry;
  if (!txTelemetry || typeof txTelemetry !== 'object') return null;
  const allSamples = arrayIsArray(txTelemetry.samples) ? txTelemetry.samples : [];
  const joined = joinClientRequestsToServerTelemetry(observations);
  const observerOverhead = summarizeObserverOverhead(txTelemetry, allSamples);
  const resourceDiagnostics = summarizeTrialResourceDiagnostics(txTelemetry.nodes);
  const raftDurability = summarizeTrialRaftDurability(txTelemetry.nodes);
  if (txTelemetry.status === TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE) {
    return {
      status: TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE, observerOverhead,
      joinSummary: joined.joinSummary, metadataSubmissionsPerCommittedTx: null,
      metadataPersistMsPerCommittedTx: null, phaseTimingsMs: null,
      commitSubPhaseTimingsMs: null, byOperationKind: {},
      ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
      ...(raftDurability ? {raftDurability} : {}),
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
    ...(raftDurability ? {raftDurability} : {}),
  };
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
    const whenEnteredEntries = arrayFilter(
      arrayMap(entries, (e) => e.whenEntered ?? e), Boolean);
    const whenEntered = aggregateStatEntries(whenEnteredEntries);
    const totalCommitSamples = entries.reduce(
      (sum, e) => sum + (e.totalCommitSamples ?? 0), 0);
    let weightedSumMs = 0;
    let hasWeighted = false;
    for (const e of entries) {
      if (numberIsFinite(e.meanPerCommitMs) && numberIsFinite(e.totalCommitSamples)) {
        weightedSumMs += e.meanPerCommitMs * e.totalCommitSamples;
        hasWeighted = true;
      }
    }
    const meanPerCommitMs = hasWeighted && totalCommitSamples > 0 ?
      round(weightedSumMs / totalCommitSamples) :
      numericMean(arrayMap(entries, (e) => e.meanPerCommitMs));
    out[key] = {
      samples: whenEntered.samples,
      totalCommitSamples,
      meanPerCommitMs,
      mean: whenEntered.mean,
      p50: whenEntered.p50,
      p95: whenEntered.p95,
      whenEntered,
    };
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
    const rolledBackAttemptsCount = entries.reduce(
      (sum, e) => sum + (e.rolledBackAttemptsCount ?? 0), 0);
    const execEntries = arrayFilter(arrayMap(entries, (e) => e.executionLatencyMs), Boolean);
    const totalEntries = arrayFilter(arrayMap(entries, (e) => e.totalMs), Boolean);
    const totalMsSummary = {...aggregateStatEntries(totalEntries), samples};
    out[kind] = {
      joinedCount,
      samples,
      rolledBackAttemptsCount,
      rolledBackServerTotalMsMean: numericMean(
        arrayMap(entries, (e) => e.rolledBackServerTotalMsMean)),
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
      samples: subEntries.reduce((sum, e) => sum + (e.samples ?? 0), 0),
      unit: METADATA_SUBMISSIONS_UNIT,
      scope: METADATA_SCOPE,
      mean: numericMean(arrayMap(subEntries, (e) => e.mean)),
      p50: numericMedian(arrayMap(subEntries, (e) => e.p50)),
      p95: numericMedian(arrayMap(subEntries, (e) => e.p95)),
      byPurposeMean,
    },
    metadataPersistMsPerCommittedTx: {
      samples: persistEntries.reduce((sum, e) => sum + (e.samples ?? 0), 0),
      unit: METADATA_PERSIST_MS_UNIT,
      scope: METADATA_SCOPE,
      meanTotalMs: numericMean(arrayMap(persistEntries, (e) => e.meanTotalMs)),
      byPurposeMeanMs,
    },
  };
}

function sumJoinSummaries(telemetries) {
  const sumField = (field) =>
    telemetries.reduce((sum, t) => sum + (t.joinSummary?.[field] ?? 0), 0);
  const committed = telemetries.reduce(
    (sum, t) => sum + (t.joinSummary?.joinedAttemptsByOutcome?.committed ?? 0), 0);
  const rolledBack = telemetries.reduce(
    (sum, t) => sum + (t.joinSummary?.joinedAttemptsByOutcome?.rolledBack ?? 0), 0);
  return {
    totalClientAttempts: sumField('totalClientAttempts'),
    exactJoinedAttempts: sumField('exactJoinedAttempts'),
    ambiguousAttempts: sumField('ambiguousAttempts'),
    unmatchedAttempts: sumField('unmatchedAttempts'),
    joinedAttempts: sumField('joinedAttempts'),
    joinedAttemptsByOutcome: {committed, rolledBack},
    totalServerSamples: sumField('totalServerSamples'),
    warmupServerSamples: sumField('warmupServerSamples'),
    measurementServerSamples: sumField('measurementServerSamples'),
    joinedRequests: sumField('joinedRequests'),
    exactJoinedRequests: sumField('exactJoinedRequests'),
    ambiguousRequests: sumField('ambiguousRequests'),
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
  const resourceDiagnostics = aggregateStrategyResourceDiagnostics(telemetries);
  const raftDurability = aggregateStrategyRaftDurability(telemetries);
  if (measured.length === 0) {
    return {
      status: TRANSACTION_TELEMETRY_STATUS.UNAVAILABLE, observerOverhead, joinSummary,
      metadataSubmissionsPerCommittedTx: null, metadataPersistMsPerCommittedTx: null,
      phaseTimingsMs: null, commitSubPhaseTimingsMs: null, byOperationKind: {},
      ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
      ...(raftDurability ? {raftDurability} : {}),
    };
  }
  return {
    status: TRANSACTION_TELEMETRY_STATUS.MEASURED, observerOverhead, joinSummary,
    ...aggregateStrategyMetadataSummaries(measured),
    phaseTimingsMs: aggregateStrategyPhaseTimings(measured),
    commitSubPhaseTimingsMs: aggregateStrategyCommitSubPhases(measured),
    byOperationKind: aggregateStrategyByOperationKind(measured),
    ...(resourceDiagnostics ? {resourceDiagnostics} : {}),
    ...(raftDurability ? {raftDurability} : {}),
  };
}

export {
  AGGREGATION_METHOD_MEDIAN,
  COMMIT_SUB_PHASE_KEYS,
  RAFT_DURABILITY_REASON,
  aggregateStrategyClientStatementsAndRetries,
  aggregateStrategyExecutionLatencyByKind,
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
  createTransactionTelemetryCollectors,
  deriveExecutionLatencyByKind,
  fetchNodeServiceDiagnostics,
  joinClientRequestsToServerTelemetry,
  summarizeClientStatementsAndRetries,
  summarizeStrategyTransactionTelemetry,
  summarizeTrialTransactionTelemetry,
  validateTransactionTelemetryObservation,
};

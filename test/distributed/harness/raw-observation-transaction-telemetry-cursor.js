/**
 * Fenced pre-window / cross-trial transaction-telemetry cursor helpers and
 * local HTTP JSON reader (preserving timeout, parse error, and disconnect).
 */
import {
  arrayFilter,
  arrayIsArray,
  arrayPush,
  numberIsFinite,
  numberIsSafeInteger,
  objectHasOwn,
} from './real-product-captured-intrinsics.js';

const DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS = 5000;
const ANSWERED_STATE = 'ANSWERED';
const HTTP_OK = 200;
const LAGRANGE_NODE_ROLE = 'lagrange-node';

function isValidFencedCursorStart(role, address, start) {
  if (!start || typeof start !== 'object' || arrayIsArray(start)) return false;
  if (start.address !== undefined && start.address !== address) return false;
  if (start.nodeId !== undefined) {
    if (typeof start.nodeId !== 'string' || start.nodeId === '') return false;
    if (typeof role?.nodeId === 'string' && role.nodeId !== '' && start.nodeId !== role.nodeId) {
      return false;
    }
  }
  if (start.state !== undefined && start.state !== ANSWERED_STATE) return false;
  return numberIsSafeInteger(start.sinceSequence) && start.sinceSequence >= 0 &&
    numberIsSafeInteger(start.bootIncarnation) && start.bootIncarnation > 0 &&
    numberIsSafeInteger(start.telemetryEpoch) && start.telemetryEpoch > 0;
}

function resolvePreWindowStartCursor(role, address, priorCursor) {
  if (objectHasOwn(role, 'startAfter')) {
    return isValidFencedCursorStart(role, address, role.startAfter) ?
      {ok: true, start: role.startAfter} :
      {ok: false, reason: 'Invalid fenced telemetry cursor start'};
  }
  if (priorCursor === null || priorCursor === undefined) return {ok: true, start: null};
  const priorNodes = priorCursor?.nodes;
  if (!arrayIsArray(priorNodes)) {
    return {ok: false, reason: 'Invalid prior telemetry cursor'};
  }
  const matches = arrayFilter(priorNodes, (entry) => entry?.address === address);
  if (matches.length !== 1 || !isValidFencedCursorStart(role, address, matches[0])) {
    return {ok: false, reason: 'Missing, invalid, or ambiguous prior telemetry cursor'};
  }
  return {ok: true, start: matches[0]};
}

function matchesFencedCursorBoundary(start, cursor) {
  if (start.nodeId !== undefined && cursor.nodeId !== start.nodeId) return false;
  if (cursor.bootIncarnation !== start.bootIncarnation) return false;
  if (cursor.telemetryEpoch !== start.telemetryEpoch) return false;
  if (!numberIsSafeInteger(cursor.sinceSequence) || cursor.sinceSequence < start.sinceSequence) {
    return false;
  }
  const reportedSince = cursor.answer?.sinceSequence;
  return reportedSince === undefined || reportedSince === start.sinceSequence;
}

function buildEndCursorNode({comparable, truncatedPages, boundary, postCoord, nodeId, address}) {
  const lastSeq = postCoord.samples?.lastCompletionSequence ?? 0;
  const ready = comparable && !truncatedPages &&
    numberIsSafeInteger(boundary.bootIncarnation) && boundary.bootIncarnation > 0 &&
    numberIsSafeInteger(postCoord.telemetryEpoch) && postCoord.telemetryEpoch > 0 &&
    numberIsSafeInteger(lastSeq) && lastSeq >= 0;
  return ready ? {
    nodeId, address, state: ANSWERED_STATE, sinceSequence: lastSeq,
    bootIncarnation: boundary.bootIncarnation, telemetryEpoch: postCoord.telemetryEpoch,
  } : null;
}

async function defaultLocalFetchHttpJson({
  url,
  signal = undefined,
  timeoutMs = DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const effectiveSignal = signal && typeof globalThis.AbortSignal?.any === 'function' ?
    globalThis.AbortSignal.any([controller.signal, signal]) : controller.signal;
  try {
    const res = await fetch(url, {signal: effectiveSignal});
    try {
      return {status: res.status, json: await res.json()};
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const parseError = !timedOut && error instanceof SyntaxError;
      return {
        status: res.status,
        json: null,
        timedOut,
        ...(!timedOut && !parseError ? {transportError: true} : {}),
        ...(parseError ? {parseError: String(error?.message || error)} : {}),
        error: String(error?.message || error),
      };
    }
  } catch (error) {
    const timedOut = controller.signal.aborted;
    return {
      status: null,
      json: null,
      timedOut,
      ...(!timedOut ? {transportError: true} : {}),
      error: String(error?.message || error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function takeRetainedGroupPriorCursor(groupState) {
  const priorCursor = groupState?.isSessionGroup === true ?
    (groupState.previousTelemetryCursor ?? null) : null;
  if (groupState) groupState.previousTelemetryCursor = null;
  return priorCursor;
}

function recordRetainedGroupEndCursor(groupState, attempt, transactionTelemetry) {
  if (groupState) {
    const workloadHealthy = !attempt?.workload?.failure && !attempt?.workload?.productFailure;
    groupState.previousTelemetryCursor = groupState.isSessionGroup === true &&
      workloadHealthy &&
      transactionTelemetry?.endCursor?.nodes?.length > 0 ?
      transactionTelemetry.endCursor : null;
  }
  if (!transactionTelemetry) return null;
  const {endCursor, ...persistedTelemetry} = transactionTelemetry;
  void endCursor;
  return persistedTelemetry;
}

function emptyPreWindowCursorFields() {
  return {
    sinceSequence: 0, bootIncarnation: null, telemetryEpoch: null,
    lastWithoutSampleSequence: 0, answerBuildMs: 0, answer: null,
  };
}

function extractAnsweredPreWindowCursor(classified, address, maxCompletionSequenceOf) {
  const body = classified.answer;
  const coord = body.sections.coordinator || {};
  const samples = coord.samples || {};
  const withoutSample = coord.withoutSample || {};
  return {
    nodeId: classified.nodeId, address, state: ANSWERED_STATE,
    httpStatus: HTTP_OK, sinceSequence: samples.lastCompletionSequence ?? 0,
    bootIncarnation: body.bootIncarnation ?? null, telemetryEpoch: coord.telemetryEpoch ?? null,
    lastWithoutSampleSequence: maxCompletionSequenceOf(withoutSample.entries),
    answerBuildMs: numberIsFinite(body.answerBuildMs) ? body.answerBuildMs : 0, answer: body,
  };
}

function normalizeTelemetryNodeRoles(telemetryNodes, roleAddressOf, fallbackNodeIdOf) {
  if (!arrayIsArray(telemetryNodes) || telemetryNodes.length === 0) return [];
  const roles = [];
  for (let i = 0; i < telemetryNodes.length; i += 1) {
    const entry = telemetryNodes[i];
    if (typeof entry === 'string' && entry !== '') {
      arrayPush(roles, {role: LAGRANGE_NODE_ROLE, address: entry, nodeId: `node-${i + 1}`});
    } else if (entry && typeof entry === 'object') {
      const address = roleAddressOf(entry);
      if (address) {
        arrayPush(roles, {
          role: LAGRANGE_NODE_ROLE,
          address,
          nodeId: fallbackNodeIdOf(entry, i),
          ...(objectHasOwn(entry, 'startAfter') ? {startAfter: entry.startAfter} : {}),
        });
      }
    }
  }
  return roles;
}

export {
  DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS,
  buildEndCursorNode,
  defaultLocalFetchHttpJson,
  emptyPreWindowCursorFields,
  extractAnsweredPreWindowCursor,
  isValidFencedCursorStart,
  matchesFencedCursorBoundary,
  normalizeTelemetryNodeRoles,
  recordRetainedGroupEndCursor,
  resolvePreWindowStartCursor,
  takeRetainedGroupPriorCursor,
};

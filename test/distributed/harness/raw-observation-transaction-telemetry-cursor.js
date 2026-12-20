/**
 * Fenced pre-window / cross-trial transaction-telemetry cursor, strict
 * page/identity/continuity validators, and local HTTP JSON reader (preserving
 * timeout, parse error, and disconnect).
 */
import {
  MapConstructor,
  arrayEvery,
  arrayFilter,
  arrayIsArray,
  arrayPush,
  mapGet,
  mapSet,
  numberIsFinite,
  numberIsSafeInteger,
  objectHasOwn,
  objectKeys,
} from './real-product-captured-intrinsics.js';

const DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS = 5000;
const ANSWERED_STATE = 'ANSWERED';
const UNAVAILABLE_STATE = 'UNAVAILABLE';
const MALFORMED_STATE = 'MALFORMED';
const MEASURED_STATUS = 'measured';
const HTTP_OK = 200;
const LAGRANGE_NODE_ROLE = 'lagrange-node';

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !arrayIsArray(value));
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value !== '';
}

function isNonNegativeInteger(value) {
  return numberIsSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value) {
  return numberIsSafeInteger(value) && value > 0;
}

function isSectionMeasured(section) {
  if (!isPlainObject(section)) return false;
  if (section.availability === MEASURED_STATUS) return true;
  return section.availability?.state === MEASURED_STATUS;
}

function explicitRoleNodeId(role) {
  if (!role || role.syntheticNodeId === true) return null;
  return isNonEmptyString(role.nodeId) ? role.nodeId : null;
}

function countRoleAddresses(roles, roleAddressOf) {
  const counts = new MapConstructor();
  for (const role of roles || []) {
    const address = roleAddressOf(role);
    if (!isNonEmptyString(address)) continue;
    mapSet(counts, address, (mapGet(counts, address) ?? 0) + 1);
  }
  return counts;
}

function isUniqueRoleAddress(address, addressCounts) {
  return isNonEmptyString(address) && mapGet(addressCounts, address) === 1;
}

function isValidFencedCursorStart(role, address, start) {
  if (!isPlainObject(start)) return false;
  if (!isNonEmptyString(start.nodeId)) return false;
  if (start.address !== undefined && start.address !== address) return false;
  const roleNodeId = explicitRoleNodeId(role);
  if (roleNodeId !== null && start.nodeId !== roleNodeId) return false;
  if (start.state !== undefined && start.state !== ANSWERED_STATE) return false;
  return isNonNegativeInteger(start.sinceSequence) &&
    isPositiveInteger(start.bootIncarnation) &&
    isPositiveInteger(start.telemetryEpoch);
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
  if (cursor.nodeId !== start.nodeId) return false;
  if (cursor.bootIncarnation !== start.bootIncarnation) return false;
  if (cursor.telemetryEpoch !== start.telemetryEpoch) return false;
  if (!isNonNegativeInteger(cursor.sinceSequence) || cursor.sinceSequence < start.sinceSequence) {
    return false;
  }
  return cursor.answer?.sinceSequence === start.sinceSequence;
}

function maxCompletionSequenceInEntries(entries) {
  if (!arrayIsArray(entries)) return 0;
  let maxSeq = 0;
  for (const entry of entries) {
    if (isPositiveInteger(entry?.completionSequence) && entry.completionSequence > maxSeq) {
      maxSeq = entry.completionSequence;
    }
  }
  return maxSeq;
}

function isValidWithoutSampleRing(withoutSample) {
  if (withoutSample === undefined) return true;
  if (!isPlainObject(withoutSample) || !isNonNegativeInteger(withoutSample.droppedCount) ||
      !arrayIsArray(withoutSample.entries)) {
    return false;
  }
  let prev = withoutSample.droppedCount;
  for (const entry of withoutSample.entries) {
    if (!isPositiveInteger(entry?.completionSequence) || entry.completionSequence <= prev) {
      return false;
    }
    prev = entry.completionSequence;
  }
  return true;
}

function validatePageIdentityFields(body, requestedSince, expectedNodeId) {
  if (!isPlainObject(body)) return {ok: false, reason: 'Invalid telemetry response body'};
  if (!isNonEmptyString(body.nodeId)) {
    return {ok: false, reason: 'Missing telemetry response nodeId'};
  }
  if (expectedNodeId !== null && body.nodeId !== expectedNodeId) {
    return {ok: false, reason: 'Telemetry response node identity mismatch'};
  }
  if (!isPositiveInteger(body.bootIncarnation)) {
    return {ok: false, reason: 'Invalid telemetry bootIncarnation'};
  }
  if (!isNonNegativeInteger(body.sinceSequence)) {
    return {ok: false, reason: 'Invalid telemetry sinceSequence'};
  }
  if (requestedSince !== undefined && body.sinceSequence !== requestedSince) {
    return {ok: false, reason: 'Telemetry response sinceSequence mismatch'};
  }
  return {ok: true};
}

function validatePageHeaderAndSections(body, requestedSince, expectedNodeId) {
  const identity = validatePageIdentityFields(body, requestedSince, expectedNodeId);
  if (!identity.ok) return identity;
  const coord = body.sections?.coordinator;
  const delivery = body.sections?.delivery;
  if (!isSectionMeasured(coord) || !isSectionMeasured(delivery)) {
    return {ok: false, reason: 'Telemetry section unavailable'};
  }
  if (!isPositiveInteger(coord.telemetryEpoch) || !isPositiveInteger(delivery.telemetryEpoch)) {
    return {ok: false, reason: 'Invalid telemetry section epoch'};
  }
  if (!isValidWithoutSampleRing(coord.withoutSample)) {
    return {ok: false, reason: 'Invalid telemetry withoutSample ring'};
  }
  return {ok: true, coord, delivery};
}

function hasValidSamplesEnvelopeFields(samples) {
  return isPlainObject(samples) && isNonNegativeInteger(samples.lastCompletionSequence) &&
    isNonNegativeInteger(samples.droppedCount) && typeof samples.moreFollows === 'boolean' &&
    isNonNegativeInteger(samples.nextSinceSequence) && arrayIsArray(samples.entries);
}

function validateSampleEntriesOrder(samples, sinceSequence) {
  let prev = sinceSequence;
  for (const entry of samples.entries) {
    const seq = entry?.completionSequence;
    if (!isPlainObject(entry) || !isPositiveInteger(seq) ||
        seq <= prev || seq > samples.lastCompletionSequence) {
      return {ok: false, reason: 'Invalid telemetry sample sequence order'};
    }
    prev = seq;
  }
  return {
    ok: true,
    lastEntrySeq: samples.entries.length > 0 ? prev : samples.lastCompletionSequence,
  };
}

function validateSamplesPagination(samples, sinceSequence, lastEntrySeq) {
  if (samples.moreFollows) {
    const validNext = samples.entries.length > 0 && samples.nextSinceSequence === lastEntrySeq &&
      samples.nextSinceSequence > sinceSequence &&
      samples.nextSinceSequence < samples.lastCompletionSequence;
    return validNext ? {ok: true} : {ok: false, reason: 'Invalid telemetry page continuation'};
  }
  const validEnd = samples.nextSinceSequence === lastEntrySeq &&
    samples.nextSinceSequence === samples.lastCompletionSequence;
  return validEnd ? {ok: true} : {ok: false, reason: 'Invalid telemetry page end cursor'};
}

function validateSamplesEnvelope(samples, sinceSequence) {
  if (!hasValidSamplesEnvelopeFields(samples)) {
    return {ok: false, reason: 'Invalid telemetry samples envelope'};
  }
  if (samples.firstRetainedSequence !== undefined &&
      !isNonNegativeInteger(samples.firstRetainedSequence)) {
    return {ok: false, reason: 'Invalid telemetry firstRetainedSequence'};
  }
  if (samples.lastCompletionSequence < sinceSequence) {
    return {ok: false, reason: 'Telemetry lastCompletionSequence behind sinceSequence'};
  }
  const order = validateSampleEntriesOrder(samples, sinceSequence);
  if (!order.ok) return order;
  return validateSamplesPagination(samples, sinceSequence, order.lastEntrySeq);
}

function validatePreWindowTelemetryAnswer(body, {requestedSince, expectedNodeId = null} = {}) {
  const header = validatePageHeaderAndSections(body, requestedSince, expectedNodeId);
  if (!header.ok) return header;
  return validateSamplesEnvelope(header.coord.samples, body.sinceSequence);
}

function isObservationEntryNonRegressing(start, end) {
  if (!isPlainObject(start)) return true;
  if (!isPlainObject(end)) return false;
  if (numberIsFinite(start.count) && (!numberIsFinite(end.count) || end.count < start.count)) {
    return false;
  }
  return !numberIsFinite(start.sumMs) || (numberIsFinite(end.sumMs) && end.sumMs >= start.sumMs);
}

function isObservationMapNonRegressing(preObs, postObs) {
  if (preObs === undefined && postObs === undefined) return true;
  if (!isPlainObject(preObs) || !isPlainObject(postObs)) return false;
  for (const key of objectKeys(preObs)) {
    if (!isObservationEntryNonRegressing(preObs[key], postObs[key])) return false;
  }
  return true;
}

function withoutSampleWatermark(ring) {
  return Math.max(
    ring.droppedCount + ring.entries.length,
    maxCompletionSequenceInEntries(ring.entries),
  );
}

function isWithoutSampleRingComplete(preWithout, postWithout) {
  if (preWithout === undefined && postWithout === undefined) return true;
  if (!preWithout || !postWithout) return false;
  if (!isValidWithoutSampleRing(preWithout) || !isValidWithoutSampleRing(postWithout)) {
    return false;
  }
  if (postWithout.droppedCount < preWithout.droppedCount) return false;
  const preWatermark = withoutSampleWatermark(preWithout);
  const postWatermark = withoutSampleWatermark(postWithout);
  return postWithout.droppedCount <= preWatermark && postWatermark >= preWatermark;
}

function isSameMeasuredSectionPair(preSection, postSection) {
  if (!isSectionMeasured(preSection) || !isSectionMeasured(postSection)) return false;
  if (!isPositiveInteger(preSection.telemetryEpoch) ||
      !isPositiveInteger(postSection.telemetryEpoch) ||
      preSection.telemetryEpoch !== postSection.telemetryEpoch) {
    return false;
  }
  if (isNonNegativeInteger(preSection.observationCount) &&
      (!isNonNegativeInteger(postSection.observationCount) ||
        postSection.observationCount < preSection.observationCount)) {
    return false;
  }
  return isObservationMapNonRegressing(preSection.observations, postSection.observations);
}

function isComparableWindowHeader(preAnswer, postAnswer) {
  if (!isPlainObject(preAnswer) || !isPlainObject(postAnswer)) return false;
  if (!isNonEmptyString(preAnswer.nodeId) || preAnswer.nodeId !== postAnswer.nodeId) return false;
  if (!isPositiveInteger(preAnswer.bootIncarnation) ||
      preAnswer.bootIncarnation !== postAnswer.bootIncarnation) {
    return false;
  }
  return !numberIsFinite(preAnswer.capturedAtMonotonicMs) ||
    (numberIsFinite(postAnswer.capturedAtMonotonicMs) &&
      postAnswer.capturedAtMonotonicMs >= preAnswer.capturedAtMonotonicMs);
}

function isComparableSampleLastSequence(preCoord, postCoord) {
  const preLast = preCoord.samples?.lastCompletionSequence;
  const postLast = postCoord.samples?.lastCompletionSequence;
  return !isNonNegativeInteger(preLast) || (isNonNegativeInteger(postLast) && postLast >= preLast);
}

function isComparableNodeWindow(preAnswer, postAnswer) {
  if (!isComparableWindowHeader(preAnswer, postAnswer)) return false;
  const preCoord = preAnswer.sections?.coordinator;
  const postCoord = postAnswer.sections?.coordinator;
  if (!isSameMeasuredSectionPair(preCoord, postCoord) ||
      !isSameMeasuredSectionPair(preAnswer.sections?.delivery, postAnswer.sections?.delivery)) {
    return false;
  }
  return isComparableSampleLastSequence(preCoord, postCoord) &&
    isWithoutSampleRingComplete(preCoord.withoutSample, postCoord.withoutSample);
}

function validatePostSampleContiguity(samples, sinceSequence) {
  if (samples.droppedCount > 0) {
    return {
      ok: false, state: UNAVAILABLE_STATE, reason: 'Telemetry samples dropped during window',
      droppedCount: samples.droppedCount,
    };
  }
  const hasNewCompletions = samples.lastCompletionSequence > sinceSequence;
  if (hasNewCompletions && samples.firstRetainedSequence !== undefined &&
      samples.firstRetainedSequence > sinceSequence + 1) {
    return {ok: false, state: UNAVAILABLE_STATE, reason: 'Telemetry samples evicted before cursor'};
  }
  if (hasNewCompletions && samples.entries.length === 0) {
    return {ok: false, state: UNAVAILABLE_STATE, reason: 'Missing telemetry samples in window'};
  }
  for (let i = 0; i < samples.entries.length; i += 1) {
    if (samples.entries[i].completionSequence !== sinceSequence + i + 1) {
      return {ok: false, state: UNAVAILABLE_STATE, reason: 'Telemetry sample sequence gap'};
    }
  }
  return {ok: true};
}

function validateOrdinaryPostPage(body, {
  requestedSince, expectedNodeId = null, preAnswer = null, previousPage = null,
} = {}) {
  const header = validatePageHeaderAndSections(body, requestedSince, expectedNodeId);
  if (!header.ok) return {ok: false, state: MALFORMED_STATE, reason: header.reason};
  const envelope = validateSamplesEnvelope(header.coord.samples, body.sinceSequence);
  if (!envelope.ok) return {ok: false, state: MALFORMED_STATE, reason: envelope.reason};
  if (previousPage !== null && !isComparableNodeWindow(previousPage, body)) {
    return {ok: false, state: UNAVAILABLE_STATE, reason: 'Incomparable telemetry page transition'};
  }
  if (preAnswer !== null && !isComparableNodeWindow(preAnswer, body)) {
    return {ok: false, state: UNAVAILABLE_STATE, reason: 'Incomparable telemetry window'};
  }
  return validatePostSampleContiguity(header.coord.samples, body.sinceSequence);
}

function resolveNextPageCursor(currentCursor, pageAnswer) {
  const coord = pageAnswer?.sections?.coordinator;
  const samples = coord?.samples;
  if (!isPlainObject(samples) || typeof samples.moreFollows !== 'boolean') {
    return {ok: false, reason: 'Invalid telemetry page continuation'};
  }
  if (!samples.moreFollows) return {ok: true, done: true, cursor: null};
  const nextSeq = samples.nextSinceSequence;
  if (!isPositiveInteger(nextSeq) || nextSeq <= currentCursor.sinceSequence ||
      !isPositiveInteger(samples.lastCompletionSequence) ||
      nextSeq >= samples.lastCompletionSequence) {
    return {ok: false, reason: 'Invalid telemetry page continuation'};
  }
  return {
    ok: true,
    done: false,
    cursor: {
      sinceSequence: nextSeq,
      bootIncarnation: pageAnswer.bootIncarnation,
      telemetryEpoch: coord.telemetryEpoch,
    },
  };
}

function isValidAnsweredPreNode(preNode) {
  if (!isPlainObject(preNode) || preNode.state !== ANSWERED_STATE) return false;
  if (!isPlainObject(preNode.answer)) return false;
  const check = validatePreWindowTelemetryAnswer(preNode.answer, {
    requestedSince: preNode.answer.sinceSequence,
    expectedNodeId: isNonEmptyString(preNode.nodeId) ? preNode.nodeId : null,
  });
  if (!check.ok) return false;
  const coord = preNode.answer.sections.coordinator;
  return preNode.sinceSequence === coord.samples.lastCompletionSequence &&
    preNode.bootIncarnation === preNode.answer.bootIncarnation &&
    preNode.telemetryEpoch === coord.telemetryEpoch;
}

function resolvePreNodeForRole(effectiveCursor, role, address, addressCounts) {
  if (!isUniqueRoleAddress(address, addressCounts)) {
    return {status: 'invalid', preNode: null, reason: 'Ambiguous or missing telemetry role address'};
  }
  if (effectiveCursor === null || effectiveCursor === undefined) {
    return {status: 'absent', preNode: null};
  }
  const preNodes = effectiveCursor.nodes;
  if (!arrayIsArray(preNodes)) {
    return {status: 'invalid', preNode: null, reason: 'Invalid pre-window telemetry cursor'};
  }
  const matches = arrayFilter(preNodes, (entry) => entry?.address === address);
  if (matches.length === 0) {
    return {status: 'invalid', preNode: null, reason: 'Missing pre-window telemetry cursor for role'};
  }
  if (matches.length > 1) {
    return {
      status: 'invalid', preNode: null, reason: 'Ambiguous pre-window telemetry cursor for role',
    };
  }
  const preNode = matches[0];
  if (preNode.state !== ANSWERED_STATE) {
    return {status: 'failed-pre', preNode};
  }
  const roleNodeId = explicitRoleNodeId(role);
  if (roleNodeId !== null && preNode.nodeId !== roleNodeId) {
    return {status: 'invalid', preNode, reason: 'Pre-window telemetry node identity mismatch'};
  }
  if (!isValidAnsweredPreNode(preNode)) {
    return {status: 'invalid', preNode, reason: 'Incomplete pre-window telemetry cursor'};
  }
  return {status: 'ok', preNode};
}

function isValidEndCursorBoundary(boundary, nodeId, address) {
  return isNonEmptyString(nodeId) && isNonEmptyString(address) &&
    isPlainObject(boundary) && boundary.nodeId === nodeId &&
    isPositiveInteger(boundary.bootIncarnation) &&
    isSectionMeasured(boundary.sections?.delivery) &&
    isPositiveInteger(boundary.sections.delivery.telemetryEpoch);
}

function isValidEndCursorCoord(postCoord, capture) {
  const samples = postCoord?.samples;
  const completedPages = Boolean(capture) || samples?.moreFollows === false;
  return completedPages && isSectionMeasured(postCoord) &&
    isPositiveInteger(postCoord.telemetryEpoch) &&
    isNonNegativeInteger(samples?.lastCompletionSequence) && samples.droppedCount === 0;
}

function buildEndCursorNode({
  comparable, truncatedPages, capture = null, boundary, postCoord, nodeId, address,
}) {
  if (comparable !== true || truncatedPages ||
      !isValidEndCursorBoundary(boundary, nodeId, address) ||
      !isValidEndCursorCoord(postCoord, capture)) {
    return null;
  }
  return {
    nodeId, address, state: ANSWERED_STATE,
    sinceSequence: postCoord.samples.lastCompletionSequence,
    bootIncarnation: boundary.bootIncarnation, telemetryEpoch: postCoord.telemetryEpoch,
  };
}

function combineFetchAbortSignal(controller, signal) {
  if (signal && typeof globalThis.AbortSignal?.any === 'function') {
    return globalThis.AbortSignal.any([controller.signal, signal]);
  }
  return controller.signal;
}

function formatHttpJsonError(status, timedOut, error, isBodyRead) {
  const parseError = isBodyRead && !timedOut && error instanceof SyntaxError;
  const message = String(error?.message || error);
  return {
    status, json: null, timedOut,
    ...(!timedOut && !parseError ? {transportError: true} : {}),
    ...(parseError ? {parseError: message} : {}),
    error: message,
  };
}

async function defaultLocalFetchHttpJson({
  url, signal = undefined, timeoutMs = DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {signal: combineFetchAbortSignal(controller, signal)});
    try {
      return {status: res.status, json: await res.json()};
    } catch (error) {
      return formatHttpJsonError(res.status, controller.signal.aborted, error, true);
    }
  } catch (error) {
    return formatHttpJsonError(null, controller.signal.aborted, error, false);
  } finally {
    clearTimeout(timer);
  }
}

function clearRetainedGroupCursor(groupState) {
  if (groupState) groupState.previousTelemetryCursor = null;
}

function takeRetainedGroupPriorCursor(groupState) {
  const priorCursor = groupState?.isSessionGroup === true ?
    (groupState.previousTelemetryCursor ?? null) : null;
  clearRetainedGroupCursor(groupState);
  return priorCursor;
}

const HTTP_NOT_FOUND = 404;

function isNodeIntegrityFailure(node, hasEffectiveCursor) {
  if (!node) return true;
  if (node.state === ANSWERED_STATE) {
    return hasEffectiveCursor && node.windowComparable !== true;
  }
  return !(node.state === UNAVAILABLE_STATE && node.httpStatus === HTTP_NOT_FOUND);
}

function hasClusterTelemetryIntegrityFailure(nodeResults, hasEffectiveCursor) {
  for (const node of nodeResults || []) {
    if (isNodeIntegrityFailure(node, hasEffectiveCursor)) return true;
  }
  return false;
}

function indexUniqueValidEndCursors(endNodes) {
  const endAddrCounts = countRoleAddresses(endNodes, (entry) => entry?.address ?? '');
  const endByAddress = new MapConstructor();
  for (const endNode of endNodes) {
    if (!isUniqueRoleAddress(endNode?.address, endAddrCounts) ||
        !isValidFencedCursorStart(null, endNode.address, endNode)) {
      return null;
    }
    mapSet(endByAddress, endNode.address, endNode);
  }
  return endByAddress;
}

function isReusableEndCursor(transactionTelemetry) {
  if (transactionTelemetry?.status !== MEASURED_STATUS) return false;
  const nodes = transactionTelemetry.nodes;
  const endNodes = transactionTelemetry.endCursor?.nodes;
  if (!arrayIsArray(nodes) || nodes.length === 0 ||
      !arrayIsArray(endNodes) || endNodes.length !== nodes.length) {
    return false;
  }
  const endByAddress = indexUniqueValidEndCursors(endNodes);
  if (endByAddress === null) return false;
  return arrayEvery(nodes, (node) => {
    if (node?.state !== ANSWERED_STATE || node?.windowComparable !== true) return false;
    if (!isNonEmptyString(node.address) || !isNonEmptyString(node.nodeId)) return false;
    const matched = mapGet(endByAddress, node.address);
    return Boolean(matched && matched.nodeId === node.nodeId);
  });
}

function recordRetainedGroupEndCursor(groupState, attempt, transactionTelemetry) {
  if (groupState) {
    const workloadHealthy = !attempt?.workload?.failure && !attempt?.workload?.productFailure;
    groupState.previousTelemetryCursor = groupState.isSessionGroup === true &&
      workloadHealthy &&
      isReusableEndCursor(transactionTelemetry) ?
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

function normalizeTelemetryNodeEntry(entry, index, roleAddressOf, fallbackNodeIdOf) {
  if (typeof entry === 'string' && entry !== '') {
    return {
      role: LAGRANGE_NODE_ROLE, address: entry, nodeId: `node-${index + 1}`, syntheticNodeId: true,
    };
  }
  if (!isPlainObject(entry)) return null;
  const address = roleAddressOf(entry);
  if (!address) return null;
  const hasExplicitId = entry.syntheticNodeId !== true && isNonEmptyString(entry.nodeId);
  return {
    role: LAGRANGE_NODE_ROLE,
    address,
    nodeId: hasExplicitId ? entry.nodeId : fallbackNodeIdOf(entry, index),
    ...(!hasExplicitId ? {syntheticNodeId: true} : {}),
    ...(objectHasOwn(entry, 'startAfter') ? {startAfter: entry.startAfter} : {}),
  };
}

function normalizeTelemetryNodeRoles(telemetryNodes, roleAddressOf, fallbackNodeIdOf) {
  if (!arrayIsArray(telemetryNodes) || telemetryNodes.length === 0) return [];
  const roles = [];
  for (let i = 0; i < telemetryNodes.length; i += 1) {
    const normalized = normalizeTelemetryNodeEntry(
      telemetryNodes[i], i, roleAddressOf, fallbackNodeIdOf,
    );
    if (normalized) arrayPush(roles, normalized);
  }
  return roles;
}

function initialPostWindowCursor(preNode) {
  const answered = preNode && preNode.state === ANSWERED_STATE;
  return {
    sinceSequence: answered ? (preNode.sinceSequence ?? 0) : 0,
    bootIncarnation: preNode ? preNode.bootIncarnation : null,
    telemetryEpoch: preNode ? preNode.telemetryEpoch : null,
  };
}

function finalizePreWindowClassified(classified, {
  base, role, start, address, stage, maxCompletionSequenceOf,
}) {
  if (classified.state !== ANSWERED_STATE) {
    return {...classified, stage, ...emptyPreWindowCursorFields()};
  }
  const requestedSince = start ? start.sinceSequence : 0;
  const preCheck = validatePreWindowTelemetryAnswer(classified.answer, {
    requestedSince,
    expectedNodeId: start ? start.nodeId : explicitRoleNodeId(role),
  });
  if (!preCheck.ok) {
    return {
      ...base, nodeId: classified.nodeId, stage, httpStatus: HTTP_OK,
      state: MALFORMED_STATE, reason: preCheck.reason, ...emptyPreWindowCursorFields(),
    };
  }
  const cursor = extractAnsweredPreWindowCursor(classified, address, maxCompletionSequenceOf);
  if (start !== null && !matchesFencedCursorBoundary(start, cursor)) {
    return {
      ...base, nodeId: cursor.nodeId, stage, httpStatus: HTTP_OK, state: MALFORMED_STATE,
      reason: 'Inconsistent fenced telemetry cursor boundary', ...emptyPreWindowCursorFields(),
    };
  }
  return cursor;
}

function postPageFailureResult(base, nodeId, pageCount, state, reason, droppedCount) {
  return {
    ok: false,
    pageCount,
    failure: {
      ...base, nodeId, state, httpStatus: HTTP_OK, reason, stage: 'post',
      ...(droppedCount !== undefined ? {samplesDroppedCount: droppedCount} : {}),
    },
  };
}

function evaluateOrdinaryPostPageStep({
  classified, cursor, expectedNodeId, preNode, pages, base,
}) {
  if (classified.state !== ANSWERED_STATE) {
    return {ok: false, failure: classified, pageCount: pages.length};
  }
  const pageCheck = validateOrdinaryPostPage(classified.answer, {
    requestedSince: cursor.sinceSequence, expectedNodeId,
    preAnswer: preNode?.answer ?? null,
    previousPage: pages.length > 0 ? pages[pages.length - 1] : null,
  });
  if (!pageCheck.ok) {
    return postPageFailureResult(
      base, classified.nodeId, pages.length + 1, pageCheck.state,
      pageCheck.reason, pageCheck.droppedCount,
    );
  }
  arrayPush(pages, classified.answer);
  const nextStep = resolveNextPageCursor(cursor, classified.answer);
  if (!nextStep.ok) {
    return postPageFailureResult(
      base, classified.nodeId, pages.length, MALFORMED_STATE, nextStep.reason,
    );
  }
  return {ok: true, nextCursor: nextStep.cursor, nodeId: classified.answer.nodeId};
}

async function readOrdinaryPostWindowPages({
  base, role, preNode, fetchPage, maxPages,
}) {
  let cursor = initialPostWindowCursor(preNode);
  let expectedNodeId = preNode?.answer?.nodeId ?? explicitRoleNodeId(role);
  const pages = [];
  for (let pageNo = 0; pageNo < maxPages && cursor !== null; pageNo += 1) {
    const classified = await fetchPage(cursor);
    const step = evaluateOrdinaryPostPageStep({
      classified, cursor, expectedNodeId, preNode, pages, base,
    });
    if (!step.ok) return step;
    expectedNodeId = expectedNodeId ?? step.nodeId;
    cursor = step.nextCursor;
  }
  if (cursor !== null) {
    const last = pages[pages.length - 1];
    return postPageFailureResult(
      base, isNonEmptyString(last?.nodeId) ? last.nodeId : base.nodeId,
      pages.length, UNAVAILABLE_STATE, 'Telemetry page limit exceeded',
    );
  }
  return {ok: true, pages};
}

export {
  DEFAULT_WINDOW_TELEMETRY_TIMEOUT_MS,
  buildEndCursorNode,
  clearRetainedGroupCursor,
  countRoleAddresses,
  defaultLocalFetchHttpJson,
  emptyPreWindowCursorFields,
  explicitRoleNodeId,
  extractAnsweredPreWindowCursor,
  finalizePreWindowClassified,
  hasClusterTelemetryIntegrityFailure,
  initialPostWindowCursor,
  isComparableNodeWindow,
  isUniqueRoleAddress,
  isValidFencedCursorStart,
  matchesFencedCursorBoundary,
  normalizeTelemetryNodeRoles,
  readOrdinaryPostWindowPages,
  recordRetainedGroupEndCursor,
  resolveNextPageCursor,
  resolvePreNodeForRole,
  resolvePreWindowStartCursor,
  takeRetainedGroupPriorCursor,
  validateOrdinaryPostPage,
  validatePreWindowTelemetryAnswer,
};

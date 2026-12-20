/**
 * A transaction window belongs to one node. The first page taken at drain
 * fixes both counters and the end of the sample ring. Subsequent reads may
 * supply missing entries up to that end, never a later snapshot.
 */
import {
  TRANSACTION_TELEMETRY_AVAILABILITY,
  validateTransactionTelemetryAnswer,
} from '../../../src/diagnostics/transaction-telemetry-collection.js';
import {arrayEvery, arrayPush, objectKeys} from './real-product-captured-intrinsics.js';

function measured(answer) {
  return validateTransactionTelemetryAnswer(answer).valid &&
    answer.sections.coordinator.availability.state ===
      TRANSACTION_TELEMETRY_AVAILABILITY.MEASURED &&
    answer.sections.delivery.availability.state === TRANSACTION_TELEMETRY_AVAILABILITY.MEASURED;
}

function consistentSection(before, after) {
  return before.telemetryEpoch === after.telemetryEpoch &&
    before.observationCount <= after.observationCount &&
    arrayEvery(objectKeys(before.observations), (key) => {
      const start = before.observations[key];
      const end = after.observations[key];
      return start.count <= end.count && (start.sumMs === undefined || start.sumMs <= end.sumMs);
    });
}

function sameWindow(before, answer) {
  return before.nodeId === answer.nodeId &&
    before.bootIncarnation === answer.bootIncarnation &&
    before.capturedAtMonotonicMs <= answer.capturedAtMonotonicMs &&
    consistentSection(before.sections.coordinator, answer.sections.coordinator) &&
    consistentSection(before.sections.delivery, answer.sections.delivery);
}

// This ring is returned whole and counts drops since startup. Only loss
// after the pre-window watermark invalidates this interval.
function completeWithoutSampleRing(before, after) {
  const start = before.droppedCount + before.entries.length;
  return after.droppedCount <= start && after.droppedCount >= before.droppedCount &&
    after.droppedCount + after.entries.length >= start &&
    arrayEvery([before, after], (ring) => arrayEvery(ring.entries, (entry, index) =>
      entry.completionSequence === ring.droppedCount + index + 1));
}

function contiguousPage(samples, since, end) {
  if (samples.droppedCount || samples.lastCompletionSequence < end ||
      samples.firstRetainedSequence > since + 1) return false;
  if (since < end && samples.entries.length === 0) return false;
  return arrayEvery(samples.entries, (sample, index) =>
    sample.completionSequence === since + index + 1);
}

function comparablePage(previous, page, since) {
  return measured(page) && page.sinceSequence === since && sameWindow(previous, page);
}

async function collectThroughCutoff(first, end, fetchNext, pageLimit) {
  const pages = [];
  let page = first;
  while (pages.length < pageLimit) {
    const {samples} = page.sections.coordinator;
    if (!contiguousPage(samples, page.sinceSequence, end)) return {reason: 'transaction_sample_gap'};
    arrayPush(pages, page);
    if (samples.nextSinceSequence >= end) return {pages, end};
    if (!samples.moreFollows || pages.length === pageLimit) break;
    const since = samples.nextSinceSequence;
    const next = await fetchNext(since);
    if (!next.answer) return {reason: 'missing_transaction_page'};
    if (!comparablePage(page, next.answer, since)) return {reason: 'incomparable_transaction_page'};
    page = next.answer;
  }
  return {reason: 'incomplete_transaction_pages'};
}

export async function readScenarioBTransactionPages({preNode, first, fetchNext, pageLimit}) {
  const before = preNode?.answer;
  const after = first?.answer;
  if (!measured(before) || !after) {
    return {reason: 'missing_transaction_boundary'};
  }
  const start = before.sections.coordinator.samples.lastCompletionSequence;
  if (!Number.isSafeInteger(before.sinceSequence) || before.sinceSequence < 0 ||
      before.sinceSequence > start) {
    return {reason: 'missing_transaction_boundary'};
  }
  if (!comparablePage(before, after, start)) return {reason: 'incomparable_transaction_page'};
  const {samples, withoutSample} = after.sections.coordinator;
  const end = samples.lastCompletionSequence;
  if (end < start || !completeWithoutSampleRing(
    before.sections.coordinator.withoutSample, withoutSample,
  )) return {reason: 'incomplete_transaction_window'};
  const result = await collectThroughCutoff(after, end, fetchNext, pageLimit);
  if (result.reason) return result;
  return {...result, capture: {
    preEpochMs: before.capturedAtEpochMs,
    postEpochMs: after.capturedAtEpochMs,
    elapsedMs: after.capturedAtMonotonicMs - before.capturedAtMonotonicMs,
  }};
}

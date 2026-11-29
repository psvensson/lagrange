/**
 * The node-local answer of GET /api/admin/diagnostics/transactions (quest
 * transaction-path-telemetry-export): built synchronously from memory, with
 * no I/O, no await and no system cache, so it answers while the control
 * plane is stalled. Each owner's section is read through the owner's own
 * read; a section whose owner is absent is named unavailable.
 *
 * The whole serialized answer never exceeds TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES.
 * The node-level sections and the ring of transactions completed without a
 * sample are always included; joined participant requests on without-sample
 * entries and on the first sample of a page are bounded with a typed
 * `state: 'truncated'` and `droppedCount` when they would cross the bound, and
 * further samples follow in completion order while their full entries fit, at
 * least one sample per answer. `samples.moreFollows` says whether the reader
 * must continue from `samples.nextSinceSequence`. Each part is serialized once
 * and the body is assembled from those texts, so the size is exact, not
 * estimated.
 *
 * The answer builder is bound in the admin composition with the node's
 * durable boot incarnation (lagrange-runtime-startup.js reserves it). It is
 * never read from the admin API's bootIncarnation field: that field feeds
 * load-lane admission and keeps its own semantics.
 */
import {
  PARTICIPANT_REQUESTS_STATE,
  PARTICIPANT_REQUESTS_UNAVAILABLE_REASON,
  TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES,
  TRANSACTION_TELEMETRY_CURSOR_PARAM,
  TRANSACTION_TELEMETRY_CURSOR_REFUSAL,
  TRANSACTION_TELEMETRY_SCHEMA_VERSION,
  TRANSACTION_TELEMETRY_SECTION,
  TRANSACTION_TELEMETRY_UNAVAILABLE_REASON,
  unavailableTelemetrySection,
} from '../diagnostics/transaction-telemetry-collection.js';
import {
  readTelemetryClockMs,
  readTelemetryTimeOriginEpochMs,
} from '../diagnostics/telemetry-histogram.js';
import {
  indexParticipantRequests,
  participantRequestsOfSample,
  readParticipantRequestTelemetrySection,
} from '../query/query-executor-delivery-telemetry.js';

const CURSOR_PATTERN = /^\d+$/u;
const PARAM = TRANSACTION_TELEMETRY_CURSOR_PARAM;
const UTF8 = 'utf8';
const COMMA_BYTES = 1;
const EMPTY_OBJECT_JSON = '{}';
const JSON_LIST_SEPARATOR = ',';
// The members the body is assembled around, as the answer names them.
const MEMBER = Object.freeze({
  SECTIONS: 'sections',
  SAMPLES: 'samples',
  WITHOUT_SAMPLE: 'withoutSample',
  ENTRIES: 'entries',
  PARTICIPANT_REQUESTS: 'participantRequests',
});
// The longest JSON text of any finite number (sign, 17 digits, point and a
// three-digit exponent): a number of the answer not known before the samples
// are chosen is counted at this length.
const LONGEST_NUMBER = -Number.MAX_VALUE;
const PARTICIPANT_REQUESTS_MEMBER_BYTES =
  byteLengthOf(`,${JSON.stringify(MEMBER.PARTICIPANT_REQUESTS)}:`);
const MEASURED_REQUESTS_SHELL_BYTES = byteLengthOf(
  JSON.stringify({state: PARTICIPANT_REQUESTS_STATE.MEASURED, entries: []}));
const TRUNCATED_REQUESTS_SHELL_BASE_BYTES = byteLengthOf(
  JSON.stringify({state: PARTICIPANT_REQUESTS_STATE.TRUNCATED, droppedCount: 0,
    entries: []})) - 1;
const MAX_EMPTY_REQUESTS_SHELL_BYTES = Math.max(
  byteLengthOf(JSON.stringify({state: PARTICIPANT_REQUESTS_STATE.TRUNCATED,
    droppedCount: LONGEST_NUMBER, entries: []})),
  byteLengthOf(JSON.stringify({state: PARTICIPANT_REQUESTS_STATE.UNAVAILABLE,
    reason: PARTICIPANT_REQUESTS_UNAVAILABLE_REASON.EVICTED})),
  MEASURED_REQUESTS_SHELL_BYTES,
);
const BUILDER_ARGUMENTS_ERR =
  'createTransactionTelemetryAnswerBuilder requires a nodeId and a positive integer ' +
  'bootIncarnation from its durable owner';

function notComposed() {
  return unavailableTelemetrySection(TRANSACTION_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED);
}

function byteLengthOf(text) {
  return Buffer.byteLength(text, UTF8);
}

function minEntryBytesOf(entryBaseJson) {
  return byteLengthOf(entryBaseJson) + PARTICIPANT_REQUESTS_MEMBER_BYTES +
    MAX_EMPTY_REQUESTS_SHELL_BYTES;
}

function truncatedRequestsShellBytesOf(droppedCount) {
  return TRUNCATED_REQUESTS_SHELL_BASE_BYTES + String(droppedCount).length;
}

// The JSON text of an object with one more member, from the object's own
// JSON text and the member value's.
function withMember(objectJson, key, valueJson) {
  const member = `${JSON.stringify(key)}:${valueJson}`;
  return objectJson === EMPTY_OBJECT_JSON ? `{${member}}` :
    `${objectJson.slice(0, -1)},${member}}`;
}

// Without the executor's section the coordinator section is not composed.
function coordinatorReadOf(sqlQueryEngine, sinceSequence) {
  const coordinator = sqlQueryEngine?.transactionCoordinator;
  const requests = sqlQueryEngine?.queryExecutor?.participantRequestTelemetry;
  if (coordinator === undefined || requests === undefined) return null;
  return {
    section: coordinator.readTransactionTelemetrySection({sinceSequence}),
    index: indexParticipantRequests(requests),
  };
}

function deliverySectionOf(sqlQueryEngine) {
  const store = sqlQueryEngine?.queryExecutor?.participantRequestTelemetry;
  return store === undefined ? notComposed() : readParticipantRequestTelemetrySection(store);
}

// A non-negative integer query value; anything else is NaN.
function parseCursorInteger(raw) {
  return typeof raw === 'string' && CURSOR_PATTERN.test(raw) ? Number(raw) : Number.NaN;
}

/**
 * Read the cursor query parameters. An absent sinceSequence means 0 (from
 * the start of the ring) and needs no window; a sinceSequence above 0 needs
 * the bootIncarnation and telemetryEpoch of the answer it came from.
 * Anything else is refused.
 * @param {Object} [query]
 * @return {Object|null} {sinceSequence, bootIncarnation, telemetryEpoch};
 *   the window is 0 for a cursor of 0.
 */
function parseTransactionTelemetryCursor(query = {}) {
  const raw = query?.[PARAM.SINCE_SEQUENCE];
  const sinceSequence = raw === undefined ? 0 : parseCursorInteger(raw);
  if (!Number.isSafeInteger(sinceSequence)) return null;
  if (sinceSequence === 0) return {sinceSequence, bootIncarnation: null, telemetryEpoch: null};
  const bootIncarnation = parseCursorInteger(query[PARAM.BOOT_INCARNATION]);
  const telemetryEpoch = parseCursorInteger(query[PARAM.TELEMETRY_EPOCH]);
  if (!Number.isSafeInteger(bootIncarnation) || bootIncarnation <= 0 ||
      !Number.isSafeInteger(telemetryEpoch) || telemetryEpoch <= 0) {
    return null;
  }
  return {sinceSequence, bootIncarnation, telemetryEpoch};
}

// A cursor above 0 read in another window would page an unrelated ring; one
// ahead of this window's last completion was never issued by it.
function cursorRefusalOf(cursor, bootIncarnation, section) {
  if (cursor.sinceSequence === 0) return null;
  if (cursor.bootIncarnation !== bootIncarnation) {
    return TRANSACTION_TELEMETRY_CURSOR_REFUSAL.OTHER_BOOT_INCARNATION;
  }
  if (section.telemetryEpoch !== cursor.telemetryEpoch) {
    return TRANSACTION_TELEMETRY_CURSOR_REFUSAL.OTHER_TELEMETRY_EPOCH;
  }
  return cursor.sinceSequence > section.samples.lastCompletionSequence ?
    TRANSACTION_TELEMETRY_CURSOR_REFUSAL.AHEAD_OF_RING : null;
}

// The samples part without its entries; the reader continues from the last
// sample returned, and nothing more follows exactly when that is the ring's
// last completion.
function samplesHeadOf(samples, chosen) {
  const nextSinceSequence = chosen.length > 0 ? chosen.at(-1).completionSequence :
    samples.lastCompletionSequence;
  return {capacity: samples.capacity, firstRetainedSequence: samples.firstRetainedSequence,
    lastCompletionSequence: samples.lastCompletionSequence, droppedCount: samples.droppedCount,
    nextSinceSequence, moreFollows: nextSinceSequence < samples.lastCompletionSequence};
}

function bodyOf(header, coordinatorRestJson, samplesHead, entryTexts, deliveryJson) {
  const {COORDINATOR, DELIVERY} = TRANSACTION_TELEMETRY_SECTION;
  const samplesJson = withMember(JSON.stringify(samplesHead), MEMBER.ENTRIES,
    `[${entryTexts.join(JSON_LIST_SEPARATOR)}]`);
  const sectionsJson = withMember(withMember(EMPTY_OBJECT_JSON, COORDINATOR,
    withMember(coordinatorRestJson, MEMBER.SAMPLES, samplesJson)), DELIVERY, deliveryJson);
  return withMember(JSON.stringify(header), MEMBER.SECTIONS, sectionsJson);
}

// Attach joined participant requests to one without-sample or sample entry
// within `budgetBytes` for the entry's complete JSON text, truncating the
// request list with `state: 'truncated'` and `droppedCount` when needed
// (ruling 247).
function attachBoundedParticipantRequests(entry, entryBaseJson, requests, budgetBytes) {
  if (requests.state === PARTICIPANT_REQUESTS_STATE.UNAVAILABLE) {
    entry.participantRequests = requests;
    return withMember(entryBaseJson, MEMBER.PARTICIPANT_REQUESTS, JSON.stringify(requests));
  }
  const requestsBudgetBytes = budgetBytes - byteLengthOf(entryBaseJson) -
    PARTICIPANT_REQUESTS_MEMBER_BYTES;
  const allEntries = requests.entries;
  const kept = [];
  const texts = [];
  let entriesBytes = 0;
  for (let index = 0; index < allEntries.length; index += 1) {
    const request = allEntries[index];
    const text = JSON.stringify(request);
    const nextEntriesBytes = entriesBytes + byteLengthOf(text) +
      (texts.length > 0 ? COMMA_BYTES : 0);
    const shellBytes = index === allEntries.length - 1 ?
      MEASURED_REQUESTS_SHELL_BYTES :
      truncatedRequestsShellBytesOf(allEntries.length - index - 1);
    if (nextEntriesBytes + shellBytes > requestsBudgetBytes) break;
    kept.push(request);
    texts.push(text);
    entriesBytes = nextEntriesBytes;
  }
  const droppedCount = allEntries.length - kept.length;
  const head = droppedCount === 0 ?
    {state: PARTICIPANT_REQUESTS_STATE.MEASURED} :
    {state: PARTICIPANT_REQUESTS_STATE.TRUNCATED, droppedCount};
  entry.participantRequests = {...head, entries: kept};
  const requestsJson = withMember(JSON.stringify(head), MEMBER.ENTRIES,
    `[${texts.join(JSON_LIST_SEPARATOR)}]`);
  return withMember(entryBaseJson, MEMBER.PARTICIPANT_REQUESTS, requestsJson);
}

function boundWithoutSample(withoutSample, index, budgetBytes) {
  const entries = withoutSample.entries;
  const baseJsons = entries.map((entry) => JSON.stringify(entry));
  let laterMinBytes = 0;
  for (let offset = 1; offset < baseJsons.length; offset += 1) {
    laterMinBytes += COMMA_BYTES + minEntryBytesOf(baseJsons[offset]);
  }
  const texts = [];
  let remainingBytes = budgetBytes;
  for (let offset = 0; offset < entries.length; offset += 1) {
    const commaBytes = offset > 0 ? COMMA_BYTES : 0;
    const entryBudget = remainingBytes - commaBytes - laterMinBytes;
    const entry = entries[offset];
    const text = attachBoundedParticipantRequests(entry, baseJsons[offset],
      participantRequestsOfSample(index, entry), entryBudget);
    texts.push(text);
    remainingBytes -= commaBytes + byteLengthOf(text);
    if (offset + 1 < baseJsons.length) {
      laterMinBytes -= COMMA_BYTES + minEntryBytesOf(baseJsons[offset + 1]);
    }
  }
  const head = {capacity: withoutSample.capacity, droppedCount: withoutSample.droppedCount};
  return withMember(JSON.stringify(head), MEMBER.ENTRIES,
    `[${texts.join(JSON_LIST_SEPARATOR)}]`);
}

// Samples in completion order while the answer stays under the bound, at
// least one: the first sample truncates its joined requests if it would
// otherwise cross the bound; later samples that would cross the bound wait
// for the next page.
function chooseSamples(read, firstSampleBaseJson, budgetBytes) {
  const chosen = [];
  const texts = [];
  let usedBytes = 0;
  const entries = read.section.samples.entries;
  for (let offset = 0; offset < entries.length; offset += 1) {
    const sample = entries[offset];
    const baseJson = offset === 0 ? firstSampleBaseJson : JSON.stringify(sample);
    const commaBytes = texts.length > 0 ? COMMA_BYTES : 0;
    const remainingBytes = budgetBytes - usedBytes - commaBytes;
    if (texts.length > 0 && minEntryBytesOf(baseJson) > remainingBytes) break;
    const text = attachBoundedParticipantRequests(sample, baseJson,
      participantRequestsOfSample(read.index, sample), remainingBytes);
    if (texts.length > 0 &&
        sample.participantRequests.state === PARTICIPANT_REQUESTS_STATE.TRUNCATED) {
      break;
    }
    chosen.push(sample);
    texts.push(text);
    usedBytes += commaBytes + byteLengthOf(text);
    if (sample.participantRequests.state === PARTICIPANT_REQUESTS_STATE.TRUNCATED) break;
  }
  return {chosen, texts};
}

function measuredAnswerOf(header, read, deliverySection, startedAtMs) {
  const {samples, withoutSample, ...coordinatorWithoutRings} = read.section;
  const coordinatorWithoutRingsJson = JSON.stringify(coordinatorWithoutRings);
  const deliveryJson = JSON.stringify(deliverySection);
  const longestHeader = {...header, capturedAtEpochMs: LONGEST_NUMBER,
    capturedAtMonotonicMs: LONGEST_NUMBER, answerBuildMs: LONGEST_NUMBER};
  const longestHead = {...samplesHeadOf(samples, []), nextSinceSequence: LONGEST_NUMBER,
    moreFollows: false};
  const emptyWithoutSampleJson = JSON.stringify({capacity: withoutSample.capacity,
    droppedCount: withoutSample.droppedCount, entries: []});
  const emptyCoordinatorRestJson = withMember(coordinatorWithoutRingsJson,
    MEMBER.WITHOUT_SAMPLE, emptyWithoutSampleJson);
  const emptyEnvelopeBytes = byteLengthOf(bodyOf(longestHeader, emptyCoordinatorRestJson,
    longestHead, [], deliveryJson));
  const firstSampleBaseJson = samples.entries.length > 0 ?
    JSON.stringify(samples.entries[0]) : null;
  const firstSampleMinBytes = firstSampleBaseJson === null ?
    0 : minEntryBytesOf(firstSampleBaseJson);
  const withoutSampleJson = boundWithoutSample(withoutSample, read.index,
    TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES - emptyEnvelopeBytes - firstSampleMinBytes);
  const coordinatorRestJson = withMember(coordinatorWithoutRingsJson,
    MEMBER.WITHOUT_SAMPLE, withoutSampleJson);
  const fixedBytes = byteLengthOf(bodyOf(longestHeader, coordinatorRestJson, longestHead, [],
    deliveryJson));
  const {chosen, texts} = chooseSamples(read, firstSampleBaseJson,
    TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES - fixedBytes);
  const samplesHead = samplesHeadOf(samples, chosen);
  const capturedAtMonotonicMs = readTelemetryClockMs();
  const final = {...header, capturedAtEpochMs: Date.now(), capturedAtMonotonicMs,
    answerBuildMs: capturedAtMonotonicMs - startedAtMs};
  return {
    answer: {...final, sections: {coordinator: {...coordinatorWithoutRings, withoutSample,
      samples: {...samplesHead, entries: chosen}}, delivery: deliverySection}},
    body: bodyOf(final, coordinatorRestJson, samplesHead, texts, deliveryJson),
  };
}

function unmeasuredAnswerOf(header, deliverySection, startedAtMs) {
  const capturedAtMonotonicMs = readTelemetryClockMs();
  const answer = {...header, capturedAtEpochMs: Date.now(), capturedAtMonotonicMs,
    answerBuildMs: capturedAtMonotonicMs - startedAtMs,
    sections: {coordinator: notComposed(), delivery: deliverySection}};
  return {answer, body: JSON.stringify(answer)};
}

/**
 * Bind the answer to this node's identity.
 * @param {Object} identity - {nodeId, bootIncarnation}.
 * @return {Function} ({sqlQueryEngine, cursor}) -> {answer, body} (the
 *   answer and its serialized text, within the bound) or
 *   {cursorRefusal: {reason, bootIncarnation, telemetryEpoch}} naming this
 *   node's window.
 */
function createTransactionTelemetryAnswerBuilder({nodeId, bootIncarnation}) {
  if (typeof nodeId !== 'string' || nodeId.length === 0 ||
      !Number.isSafeInteger(bootIncarnation) || bootIncarnation <= 0) {
    throw new TypeError(BUILDER_ARGUMENTS_ERR);
  }
  return function buildTransactionTelemetryAnswer({sqlQueryEngine, cursor}) {
    const {sinceSequence} = cursor;
    const startedAtMs = readTelemetryClockMs();
    const read = coordinatorReadOf(sqlQueryEngine, sinceSequence);
    const section = read === null ? notComposed() : read.section;
    const refusal = cursorRefusalOf(cursor, bootIncarnation, section);
    if (refusal !== null) {
      return {cursorRefusal: {reason: refusal, bootIncarnation,
        telemetryEpoch: section.telemetryEpoch}};
    }
    const header = {schemaVersion: TRANSACTION_TELEMETRY_SCHEMA_VERSION, nodeId,
      bootIncarnation, capturedAtEpochMs: 0, capturedAtMonotonicMs: 0,
      timeOriginEpochMs: readTelemetryTimeOriginEpochMs(), answerBuildMs: 0, sinceSequence};
    const delivery = deliverySectionOf(sqlQueryEngine);
    return read === null ? unmeasuredAnswerOf(header, delivery, startedAtMs) :
      measuredAnswerOf(header, read, delivery, startedAtMs);
  };
}

export {createTransactionTelemetryAnswerBuilder, parseTransactionTelemetryCursor};

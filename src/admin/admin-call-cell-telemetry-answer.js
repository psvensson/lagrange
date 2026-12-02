/**
 * The node-local answer of GET /api/admin/diagnostics/call-cells (quest
 * scenario-b-call-path-cost-attribution, B-R3): built synchronously from
 * memory, with no I/O, no await and no system cache, so it answers even while
 * the control plane is stalled.
 *
 * Mirrors `admin-transaction-telemetry-answer.js`: bound in the admin
 * composition with the node's durable boot incarnation (never read from a
 * cached nodes row), enforces CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES on the
 * serialized JSON payload, and returns explicit typed unavailability
 * (`availability: {state: 'unavailable', reason: 'NOT_COMPOSED'}`) when the
 * Call Cell telemetry owner is not composed on the SQL runtime.
 */

import {
  CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES,
  CALL_CELL_TELEMETRY_AVAILABILITY,
  CALL_CELL_TELEMETRY_SCHEMA_VERSION,
  CALL_CELL_TELEMETRY_UNAVAILABLE_REASON,
  readCallCellTelemetrySnapshot,
  unavailableCallCellTelemetrySnapshot,
} from '../diagnostics/call-cell-telemetry.js';
import {
  readTelemetryClockMs,
  readTelemetryTimeOriginEpochMs,
} from '../diagnostics/telemetry-histogram.js';

const UTF8 = 'utf8';
const BUILDER_ARGUMENTS_ERR =
  'createCallCellTelemetryAnswerBuilder requires a nodeId and a positive integer ' +
  'bootIncarnation from its durable owner';

function byteLengthOf(text) {
  return Buffer.byteLength(text, UTF8);
}

function fitAnswerWithinBound(answer) {
  let body = JSON.stringify(answer);
  if (byteLengthOf(body) <= CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES) {
    return {answer, body};
  }
  const entries = answer.recentInvocations?.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    return {answer, body};
  }
  const kept = [...entries];
  let truncatedCount = 0;
  while (kept.length > 0 && byteLengthOf(body) > CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES) {
    kept.shift();
    truncatedCount += 1;
    answer = {
      ...answer,
      recentInvocations: {
        ...answer.recentInvocations,
        truncated: true,
        truncatedCount,
        entries: kept,
      },
    };
    body = JSON.stringify(answer);
  }
  return {answer, body};
}

/**
 * Bind the Call Cell diagnostics answer builder to this node's durable identity.
 *
 * @param {Object} identity
 * @param {string} identity.nodeId
 * @param {number} identity.bootIncarnation
 * @return {Function} ({sqlQueryEngine}) -> {answer, body}
 */
function createCallCellTelemetryAnswerBuilder({nodeId, bootIncarnation}) {
  if (typeof nodeId !== 'string' || nodeId.length === 0 ||
      !Number.isSafeInteger(bootIncarnation) || bootIncarnation <= 0) {
    throw new TypeError(BUILDER_ARGUMENTS_ERR);
  }
  return function buildCallCellTelemetryAnswer({sqlQueryEngine} = {}) {
    const startedAtMs = readTelemetryClockMs();
    const store = sqlQueryEngine?.callCellTelemetry || null;
    const snapshot = store === null ?
      unavailableCallCellTelemetrySnapshot(CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED) :
      readCallCellTelemetrySnapshot(store);
    const capturedAtMonotonicMs = readTelemetryClockMs();
    const header = {
      schemaVersion: CALL_CELL_TELEMETRY_SCHEMA_VERSION,
      nodeId,
      bootIncarnation,
      capturedAtEpochMs: Date.now(),
      capturedAtMonotonicMs,
      timeOriginEpochMs: readTelemetryTimeOriginEpochMs(),
      answerBuildMs: Math.max(0, capturedAtMonotonicMs - startedAtMs),
    };
    if (snapshot.availability?.state !== CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED) {
      const answer = {...header, availability: snapshot.availability};
      return {answer, body: JSON.stringify(answer)};
    }
    return fitAnswerWithinBound({...header, ...snapshot});
  };
}

export {createCallCellTelemetryAnswerBuilder};

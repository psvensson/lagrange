/**
 * The placement window of one node's service diagnostics answer
 * (`GET /api/admin/diagnostics/services`, `diagnostics.lastPlacementDecision`; product owner:
 * `createServiceDiagnosticsProvider` in src/entrypoint-runtime-admin-composition.js, value built in
 * `ReplicaPlacementOwner` and `createPlacementDecisionDiagnostics`).
 *
 * Only the node holding the ledger leadership has a decision; every other node answers `null`.
 * An answer without a decision is the typed state `NO_DECISION`, never a window of zeros.
 * The retained fields are the few that say whether the copy window binds and on what signal.
 */
import {
  arrayIsArray,
  jsonStringify,
  numberIsFinite,
  objectKeys,
  stringSlice,
} from './real-product-captured-intrinsics.js';

const PLACEMENT_WINDOW_STATE = Object.freeze({
  DECIDED: 'DECIDED',
  NO_DECISION: 'NO_DECISION',
});

const MAX_WINDOW_NODES = 8;
const MAX_COUNTER_KEYS = 24;
// Every retained string, node id and counter name is cut to this many characters, so the bytes of
// a retained answer follow from these constants and not from what a node answered.
const MAX_TEXT_CHARS = 96;

// A text bounded to `maxChars`: a string is cut, any other present value is cut in its JSON form,
// an absent value stays null.
function clipText(value, maxChars = MAX_TEXT_CHARS) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : String(jsonStringify(value));
  return text.length > maxChars ? stringSlice(text, 0, maxChars) : text;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

function finiteOrNull(value) {
  return numberIsFinite(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' ? clipText(value) : null;
}

function compactWindow(window) {
  if (!isRecord(window)) return null;
  const sample = isRecord(window.sample) ? window.sample : {};
  const demand = isRecord(window.demand) ? window.demand : {};
  return {
    limit: finiteOrNull(window.limit),
    previousLimit: finiteOrNull(window.previousLimit),
    admissionLimit: finiteOrNull(window.admissionLimit),
    action: stringOrNull(window.action),
    reason: stringOrNull(window.reason),
    observationState: stringOrNull(window.observationState),
    hardAdmissionAllowed: typeof window.hardAdmissionAllowed === 'boolean' ?
      window.hardAdmissionAllowed : null,
    occupancy: finiteOrNull(demand.occupancy),
    waitingDemandCount: finiteOrNull(demand.waitingDemandCount),
    eventLoopDelayMs: finiteOrNull(sample.eventLoopDelayMs),
    eventLoopUtilizationPercent: finiteOrNull(sample.eventLoopUtilizationPercent),
  };
}

// The target window keeps its limits and the signal word only; the source window is the one
// that gates the copy of a partition.
function compactTargetWindow(window) {
  if (!isRecord(window)) return null;
  return {
    limit: finiteOrNull(window.limit),
    previousLimit: finiteOrNull(window.previousLimit),
    admissionLimit: finiteOrNull(window.admissionLimit),
    action: stringOrNull(window.action),
    reason: stringOrNull(window.reason),
  };
}

function compactNodeWindows(nodes) {
  const windows = {};
  if (!isRecord(nodes)) return windows;
  for (const nodeId of objectKeys(nodes).slice(0, MAX_WINDOW_NODES)) {
    const roles = isRecord(nodes[nodeId]) ? nodes[nodeId] : {};
    windows[clipText(nodeId)] = {source: compactWindow(roles.source),
      target: compactTargetWindow(roles.target)};
  }
  return windows;
}

function compactCounters(counters) {
  const kept = {};
  if (!isRecord(counters)) return kept;
  for (const key of objectKeys(counters).slice(0, MAX_COUNTER_KEYS)) {
    if (numberIsFinite(counters[key])) kept[clipText(key)] = counters[key];
  }
  return kept;
}

/**
 * @param {Object} diagnostics the `diagnostics` member of an HTTP 200 answer
 * @return {{state: string}} `DECIDED` with the retained fields, or `NO_DECISION`
 */
function buildPlacementWindowObservation(diagnostics) {
  const decision = diagnostics?.lastPlacementDecision;
  if (!isRecord(decision)) return {state: PLACEMENT_WINDOW_STATE.NO_DECISION};
  return {
    state: PLACEMENT_WINDOW_STATE.DECIDED,
    passSequence: finiteOrNull(decision.passSequence),
    evaluatedAtMs: finiteOrNull(decision.evaluatedAtMs),
    stopReason: stringOrNull(decision.stopReason),
    orderedCount: finiteOrNull(decision.orderedCount),
    admissionExamined: finiteOrNull(decision.admissionExamined),
    activeCopyCount: arrayIsArray(decision.activeCopies) ? decision.activeCopies.length : null,
    passesByTrigger: compactCounters(decision.passesByTrigger),
    serviceWakes: compactCounters(decision.serviceWakes),
    windowNodeCount: isRecord(decision.nodes) ? objectKeys(decision.nodes).length : 0,
    windows: compactNodeWindows(decision.nodes),
  };
}

export {
  MAX_COUNTER_KEYS,
  MAX_TEXT_CHARS,
  MAX_WINDOW_NODES,
  buildPlacementWindowObservation,
  clipText,
};

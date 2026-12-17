/**
 * Scenario B's window-aligned node diagnostics (quest
 * scenario-b-warm-path-phase-telemetry): around the measurement window, the
 * Call Cell telemetry capture runs concurrently with the same node cursor and
 * service diagnostics capture Scenario A takes
 * (`captureWindowAlignedPreMeasurementCursor` /
 * `captureWindowAlignedPostMeasurementDiagnostics`). The run's
 * windowAlignedTelemetry also carries the transaction page captured on each
 * node before final dataset verification. Other pages can be collected later
 * without moving the end of the window.
 *
 * Observation only: nothing here issues workload, moves the measurement
 * boundaries or changes accounting, and a failed node diagnostics capture is
 * recorded as unavailable rather than failing the run. The raw cursor carries
 * whole transaction telemetry answers, so the recorded copy drops it.
 */
import {
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
} from './raw-observation-transaction-telemetry.js';
import {
  captureScenarioBPostWindowTelemetry,
  captureScenarioBPreWindowTelemetry,
} from './scenario-b-call-cell-telemetry.js';
import {arrayFilter, arrayMap, objectFreeze} from './real-product-captured-intrinsics.js';

const MEASURED = 'measured';
const UNAVAILABLE = 'unavailable';

// Scenario A's aligned cursor fields: consumed by the transaction telemetry
// collector, never recorded with B's observations.
const RAW_NODE_CURSOR_FIELDS = objectFreeze([
  'capturedAt',
  'preMeasurementNodes',
  'postMeasurementTransactions',
  'postMeasurementResourceDiagnostics',
  'postMeasurementRaftDurabilitySnapshots',
]);

/**
 * @param {Array} telemetryNodes
 * @param {Object} [runtime]
 * @return {Promise<{callCells: Object|null, nodeCursor: Object|null}|null>}
 */
async function captureScenarioBPreWindow(telemetryNodes, runtime = {}) {
  const [callCells, nodeCursor] = await Promise.all([
    captureScenarioBPreWindowTelemetry(telemetryNodes, runtime),
    settleNodeDiagnostics(captureWindowAlignedPreMeasurementCursor(telemetryNodes, runtime)),
  ]);
  if (!callCells && !nodeCursor) return null;
  return {callCells, nodeCursor};
}

function settleNodeDiagnostics(capture) {
  return capture.then(
    (value) => value,
    (error) => ({captureError: String(error?.message || error)}),
  );
}

function lookupByNode(map, node) {
  if (!map || typeof map !== 'object') return null;
  return map[node.address] ?? map[node.nodeId] ?? null;
}

function isMeasuredResourceDiagnostics(entry) {
  return entry?.status === MEASURED;
}

function summarizeAlignedResourceDiagnostics(nodeDiagnostics) {
  const perNode = arrayMap(nodeDiagnostics.preMeasurementNodes || [], (node) =>
    objectFreeze({
      nodeId: node.nodeId ?? null,
      address: node.address ?? null,
      pre: node.preWindowResourceDiagnostics ?? null,
      post: lookupByNode(nodeDiagnostics.postMeasurementResourceDiagnostics, node),
    }));
  const measuredNodeCount = arrayFilter(perNode, (entry) =>
    isMeasuredResourceDiagnostics(entry.pre) || isMeasuredResourceDiagnostics(entry.post)).length;
  return objectFreeze({
    status: measuredNodeCount > 0 ? MEASURED : UNAVAILABLE,
    measuredNodeCount,
    totalNodeCount: perNode.length,
    perNode: objectFreeze(perNode),
  });
}

function attachAlignedNodeDiagnostics(callCellWindow, nodeDiagnostics) {
  if (!callCellWindow || !nodeDiagnostics) return callCellWindow;
  if (nodeDiagnostics.captureError !== undefined) {
    return objectFreeze({
      ...callCellWindow,
      resourceDiagnostics: objectFreeze({
        status: UNAVAILABLE, reason: nodeDiagnostics.captureError,
      }),
    });
  }
  return objectFreeze({
    ...callCellWindow,
    resourceDiagnostics: summarizeAlignedResourceDiagnostics(nodeDiagnostics),
    capturedAt: nodeDiagnostics.capturedAt,
    preMeasurementNodes: nodeDiagnostics.preMeasurementNodes,
    postMeasurementTransactions: nodeDiagnostics.postMeasurementTransactions,
    postMeasurementResourceDiagnostics: nodeDiagnostics.postMeasurementResourceDiagnostics,
    postMeasurementRaftDurabilitySnapshots: nodeDiagnostics.postMeasurementRaftDurabilitySnapshots,
  });
}

/**
 * @param {Object|null} preWindow - From captureScenarioBPreWindow.
 * @param {Object} [runtime]
 * @return {Promise<Object|null>} B's window-aligned telemetry.
 */
async function captureScenarioBPostWindow(
  preWindow, runtime = {}, {captureTransactions = false} = {},
) {
  if (!preWindow) return null;
  const nodeCursor = preWindow.nodeCursor ?? null;
  const [callCellWindow, nodeDiagnostics] = await Promise.all([
    captureScenarioBPostWindowTelemetry(preWindow.callCells ?? null, runtime),
    nodeCursor && nodeCursor.captureError === undefined ?
      settleNodeDiagnostics(captureWindowAlignedPostMeasurementDiagnostics(nodeCursor, runtime, {
        captureTransactions,
      })) :
      nodeCursor,
  ]);
  return attachAlignedNodeDiagnostics(callCellWindow, nodeDiagnostics);
}

/**
 * B's window-aligned telemetry as recorded with the run's observations: the
 * raw Scenario A cursor fields are dropped; everything else is kept as is.
 * @param {Object|null} telemetry
 * @return {Object|null}
 */
function recordableScenarioBWindowTelemetry(telemetry) {
  if (!telemetry || typeof telemetry !== 'object') return telemetry ?? null;
  const recordable = {...telemetry};
  for (const field of RAW_NODE_CURSOR_FIELDS) delete recordable[field];
  return objectFreeze(recordable);
}

export {
  captureScenarioBPostWindow,
  captureScenarioBPreWindow,
  recordableScenarioBWindowTelemetry,
};

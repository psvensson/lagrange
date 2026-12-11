/**
 * Receiver phase and request Cell journal sections of the Call Cell telemetry
 * owner (quest scenario-b-warm-path-phase-telemetry): bounded recording,
 * window diffs, explicit absence against a snapshot that predates the
 * sections, and exposure through the call-cells diagnostics answer.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {createCallCellTelemetryAnswerBuilder} from
  '../../src/admin/admin-call-cell-telemetry-answer.js';
import {
  CALL_CELL_TELEMETRY_DIFF_STATE,
  createCallCellTelemetryStore,
  diffCallCellTelemetrySnapshots,
} from '../../src/diagnostics/call-cell-telemetry.js';
import {
  CALL_CELL_RECEIVER_HISTOGRAM_FIELDS,
} from '../../src/diagnostics/call-cell-receiver-phase-telemetry.js';
import {
  REQUEST_CELL_TELEMETRY_COUNTER_FIELDS,
} from '../../src/diagnostics/request-cell-journal-telemetry.js';
import {TELEMETRY_HISTOGRAM_BUCKET_COUNT} from '../../src/diagnostics/telemetry-histogram.js';

const NODE_ID = 'node-phase-1';
const BOOT_INCARNATION = 3;

function receiverRecord(overrides) {
  return {
    admissionMs: 4,
    exportName: 'run',
    healthMs: 3,
    inputReadMs: 2,
    invokeMs: 10,
    succeeded: true,
    totalMs: 17,
    workerCpuMs: 1.5,
    ...overrides,
  };
}

test('receiver phases record per export into fixed counters and histograms', () => {
  const store = createCallCellTelemetryStore();
  store.recordReceiverPhases(receiverRecord({}));
  store.recordReceiverPhases(receiverRecord({
    admissionMs: 6, healthMs: 5, inputReadMs: null, invokeMs: null, succeeded: false,
    totalMs: 6, workerCpuMs: null,
  }));
  store.recordReceiverPhases(receiverRecord({
    exportName: 'reduce', inputReadMs: 0, invokeMs: 8, totalMs: 12, workerCpuMs: 0.25,
  }));
  // Neither an unknown export, an inherited key, nor a non-record grows state.
  store.recordReceiverPhases(receiverRecord({exportName: '__proto__'}));
  store.recordReceiverPhases(receiverRecord({exportName: 'other'}));
  store.recordReceiverPhases(null);

  const {receiverPhases} = store.snapshot({includeRaftDurability: false});
  assert.deepEqual(Object.keys(receiverPhases), ['run', 'reduce']);
  const run = receiverPhases.run;
  assert.equal(run.total, 2);
  assert.equal(run.succeeded, 1);
  assert.equal(run.failed, 1);
  assert.equal(run.histograms.admissionMs.count, 2);
  assert.equal(run.histograms.admissionMs.sumMs, 10);
  assert.equal(run.histograms.healthMs.sumMs, 8);
  assert.equal(run.histograms.inputReadMs.count, 1, 'an unmeasured phase records nothing');
  assert.equal(run.histograms.invokeMs.count, 1);
  assert.equal(run.histograms.totalMs.sumMs, 23);
  assert.equal(run.histograms.workerCpuMs.count, 1, 'absent worker CPU stays absent');
  assert.equal(run.histograms.workerCpuMs.sumMs, 1.5);
  assert.equal(receiverPhases.reduce.total, 1);
  assert.equal(receiverPhases.reduce.histograms.invokeMs.sumMs, 8);
  assert.equal(receiverPhases.reduce.histograms.workerCpuMs.sumMs, 0.25);
  for (const field of CALL_CELL_RECEIVER_HISTOGRAM_FIELDS) {
    assert.equal(run.histograms[field].bucketCounts.length, TELEMETRY_HISTOGRAM_BUCKET_COUNT);
  }
});

test('request Cell journal section counts claims, joins, settlements and ingress', () => {
  const store = createCallCellTelemetryStore();
  store.recordRequestCellInvocation({
    claimInsertMs: 2, driverMs: 30, ingress: 'local', kind: 'claimed',
    settlement: 'completed', settleUpdateMs: 3, totalMs: 36,
  });
  store.recordRequestCellInvocation({
    claimInsertMs: 4, driverMs: 5, ingress: 'forwarded', kind: 'claimed',
    settlement: 'failed', settleUpdateMs: 6, totalMs: 16,
  });
  // A replayed outcome inserts, finds the completed row and settles nothing.
  store.recordRequestCellInvocation({
    claimInsertMs: 1, driverMs: null, ingress: 'forwarded', kind: 'claimed',
    settlement: null, settleUpdateMs: null, totalMs: 2,
  });
  store.recordRequestCellInvocation({ingress: 'unknown', kind: 'joined'});
  store.recordRequestCellInvocation({ingress: '__proto__', kind: 'joined'});
  store.recordRequestCellInvocation({ingress: 'local', kind: 'bogus'});
  store.recordRequestCellInvocation('not-a-record');

  const {requestCells} = store.snapshot({includeRaftDurability: false});
  assert.deepEqual(
    Object.keys(requestCells).filter((key) => key !== 'histograms'),
    [...REQUEST_CELL_TELEMETRY_COUNTER_FIELDS],
    'the section keeps exactly its fixed counters',
  );
  assert.equal(requestCells.claimedInvocations, 3);
  assert.equal(requestCells.joinedInFlight, 2);
  assert.equal(requestCells.completedSettlements, 1);
  assert.equal(requestCells.failedSettlements, 1);
  assert.equal(requestCells.ingressLocal, 1);
  assert.equal(requestCells.ingressForwarded, 2);
  assert.equal(requestCells.ingressUnknown, 2);
  assert.equal(requestCells.histograms.claimInsertMs.count, 3);
  assert.equal(requestCells.histograms.claimInsertMs.sumMs, 7);
  assert.equal(requestCells.histograms.driverMs.count, 2);
  assert.equal(requestCells.histograms.settleUpdateMs.sumMs, 9);
  assert.equal(requestCells.histograms.totalMs.sumMs, 54);
});

test('window diff carries both sections and leaves them incomparable against an older ' +
  'snapshot while the invocation delta stays comparable', () => {
  const store = createCallCellTelemetryStore();
  store.recordReceiverPhases(receiverRecord({}));
  const earlier = store.snapshot({includeRaftDurability: false});
  store.recordReceiverPhases(receiverRecord({exportName: 'reduce', totalMs: 9}));
  store.recordRequestCellInvocation({
    claimInsertMs: 2, driverMs: 3, ingress: 'forwarded', kind: 'claimed',
    settlement: 'completed', settleUpdateMs: 4, totalMs: 10,
  });
  store.recordInvocation({failureCode: 'none', totalMs: 40});
  const later = store.snapshot({includeRaftDurability: false});

  const diff = diffCallCellTelemetrySnapshots(later, earlier);
  assert.equal(diff.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  assert.equal(diff.receiverPhases.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  assert.equal(diff.receiverPhases.run.total, 0, 'pre-window run is not in the window');
  assert.equal(diff.receiverPhases.reduce.total, 1);
  assert.equal(diff.receiverPhases.reduce.histograms.totalMs.sumMs, 9);
  assert.equal(diff.requestCells.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  assert.equal(diff.requestCells.claimedInvocations, 1);
  assert.equal(diff.requestCells.ingressForwarded, 1);
  assert.equal(diff.requestCells.histograms.settleUpdateMs.sumMs, 4);
  assert.equal(diff.invocations.histograms.totalMs.sumMs, 40);

  const {receiverPhases: _r, requestCells: _q, ...olderShape} = earlier;
  const mixed = diffCallCellTelemetrySnapshots(later, olderShape);
  assert.equal(mixed.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  assert.equal(mixed.invocations.totalInvocations, 1);
  assert.deepEqual(mixed.receiverPhases, {
    reason: 'SNAPSHOT_UNAVAILABLE', state: CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
  });
  assert.deepEqual(mixed.requestCells, {
    reason: 'SNAPSHOT_UNAVAILABLE', state: CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
  });

  const regressed = diffCallCellTelemetrySnapshots(earlier, later);
  assert.equal(regressed.state, CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
    'the existing sections still refuse a reversed window');
  const reversedSections = {
    ...later,
    receiverPhases: earlier.receiverPhases,
    requestCells: {...later.requestCells, claimedInvocations: 0},
  };
  const sectionRegressed = diffCallCellTelemetrySnapshots(reversedSections, later);
  assert.equal(sectionRegressed.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  assert.equal(sectionRegressed.receiverPhases.reason, 'COUNTER_REGRESSED');
  assert.equal(sectionRegressed.requestCells.reason, 'COUNTER_REGRESSED');
});

test('the call-cells diagnostics answer exposes both sections', () => {
  const store = createCallCellTelemetryStore();
  store.recordReceiverPhases(receiverRecord({}));
  store.recordRequestCellInvocation({ingress: 'local', kind: 'joined'});
  const {answer, body} = createCallCellTelemetryAnswerBuilder({
    bootIncarnation: BOOT_INCARNATION, nodeId: NODE_ID,
  })({sqlQueryEngine: {callCellTelemetry: store}});
  assert.equal(answer.nodeId, NODE_ID);
  assert.equal(answer.receiverPhases.run.total, 1);
  assert.equal(answer.receiverPhases.run.histograms.workerCpuMs.sumMs, 1.5);
  assert.equal(answer.requestCells.joinedInFlight, 1);
  assert.equal(answer.requestCells.ingressLocal, 1);
  assert.deepEqual(JSON.parse(body).requestCells, answer.requestCells);
});

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
  createTransactionTelemetryCollectors,
} from '../raw-observation-transaction-telemetry.js';
import {readScenarioBTransactionPages} from '../scenario-b-transaction-window.js';
import {
  arrayEvery, arrayMap, arrayPush, stringIncludes,
} from '../real-product-captured-intrinsics.js';
import {transactionFixture} from './scenario-b-transaction-fixture.js';

async function measure({change, absent, secondNode = false} = {}) {
  const sources = new Map([['10.0.0.1', transactionFixture('n1')]]);
  if (secondNode) sources.set('10.0.0.2', transactionFixture('n2'));
  const roles = arrayMap([...sources.keys()], (address) =>
    ({address, role: 'lagrange-node'}));
  const reads = [];
  const fetchHttpJson = async ({address, url}) => {
    if (!stringIncludes(url, '/transactions?')) return {status: 404};
    const body = sources.get(address).answer(url);
    if (address === roles[0].address) {
      arrayPush(reads, body.sinceSequence);
      change?.(body);
    }
    return {status: 200, json: body};
  };
  const runtime = {fetchTelemetryHttpJson: fetchHttpJson};
  const source = sources.get(roles[0].address);
  source.restore('before');
  const pre = await captureWindowAlignedPreMeasurementCursor(roles, runtime);
  source.advance(7, 4, 1, 13);
  source.restore('in-window');
  const aligned = await captureWindowAlignedPostMeasurementDiagnostics(pre, runtime, {
    captureTransactions: true,
  });
  const first = aligned.postMeasurementTransactions[0];
  source.advance(100, 20, 5, 15);
  source.restore('after');
  const collector = createTransactionTelemetryCollectors({fetchHttpJson});
  const result = await collector.collectTransactionTelemetryWindow({
    deployment: {roles: [...roles].reverse()},
    preWindowCursor: {...pre, nodes: pre.preMeasurementNodes},
    windowAlignedTelemetry: absent ? null : aligned,
    requireScenarioBCutoff: true,
  });
  return {result, reads, first, preNode: pre.preMeasurementNodes[0]};
}

test('reordered roles retain per-node samples, both counters and independent recovery ring',
  async () => {
    const {result, reads} = await measure({secondNode: true});
    assert.equal(result.status, 'measured');
    assert.deepEqual(reads, [0, 10, 12]);
    assert.deepEqual(arrayMap(result.nodes, (n) => n.nodeId), ['n2', 'n1']);
    assert.ok(arrayEvery(result.nodes, (n) => n.capture.elapsedMs >= 0));
    assert.deepEqual(arrayMap(result.samples, (s) => s.completionSequence), [11, 12, 13]);
    assert.deepEqual(arrayMap(result.withoutSample, (s) => s.identity.transactionId), ['in-window']);
    const {delivery, coordinator} = result.nodes[1].observations;
    assert.equal(delivery['participantRequestMs.QUERY_WRITE'].count, 4);
    assert.equal(coordinator['runMs.RECOVERY'].count, 1);
  });

test('absence of Scenario B boundary cannot trigger a new fetch using the outer cursor',
  async () => {
    const {result, reads} = await measure({absent: true});
    assert.deepEqual(reads, [0, 10]);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.nodes[0].windowComparable, false);
  });

test('an unfinished page at the limit is unavailable', async () => {
  const {first, preNode} = await measure();
  const result = await readScenarioBTransactionPages({
    preNode, first, fetchNext: assert.fail, pageLimit: 1,
  });
  assert.equal(result.reason, 'incomplete_transaction_pages');
});

const failures = [
  ['different node', (answer) => {
    answer.nodeId = 'n2';
  }],
  ['restart', (answer) => {
    answer.bootIncarnation++;
  }],
  ['coordinator epoch', (answer) => {
    answer.sections.coordinator.telemetryEpoch++;
  }],
  ['delivery epoch', (answer) => {
    answer.sections.delivery.telemetryEpoch++;
  }],
  ['wrong cursor', (answer) => {
    answer.sinceSequence--;
  }],
  ['regressing duration', (answer) => {
    answer.sections.delivery.observations['participantRequestMs.QUERY_WRITE'].sumMs = 1;
  }],
  ['missing sample', (answer) => {
    answer.sections.coordinator.samples.entries.shift();
  }],
  ['lost page', () => {
    throw new Error('unreachable');
  }],
  ['cursor stalled', (answer) => {
    answer.sections.coordinator.samples.nextSinceSequence = 12;
  }],
  ['evicted sample', (answer) => {
    answer.sections.coordinator.samples.droppedCount = 1;
  }],
];
for (const [label, mutate] of failures) {
  test('an incomplete second page leaves the cluster interval unavailable: ' + label, async () => {
    const {result} = await measure({secondNode: true, change: (answer) => {
      if (answer.sinceSequence === 12) mutate(answer);
    }});
    assert.equal(result.status, 'unavailable');
    assert.equal(result.nodes[0].windowComparable, true);
    assert.equal(result.nodes[1].windowComparable, false);
    assert.equal(result.nodes[1].observations, null);
    assert.deepEqual(result.samples, []);
  });
}

test('Scenario B accepts fenced aligned-pre cursor (sinceSequence > 0) and preserves ' +
  'failed aligned-pre state/stage', async () => {
  const source = transactionFixture('n1');
  const role = {address: '10.0.0.1', nodeId: 'n1', role: 'lagrange-node'};
  const reads = [];
  const fetchHttpJson = async ({url}) => {
    if (!stringIncludes(url, '/transactions?')) return {status: 404};
    const body = source.answer(url);
    arrayPush(reads, body.sinceSequence);
    return {status: 200, json: body};
  };
  const collector = createTransactionTelemetryCollectors({fetchHttpJson});
  const outer = await collector.captureTransactionTelemetryCursor({deployment: {roles: [role]}});
  assert.equal(outer.nodes[0].sinceSequence, 10);
  source.advance(1, 1, 0, 12);
  const startAfter = {
    nodeId: outer.nodes[0].nodeId,
    address: role.address,
    sinceSequence: outer.nodes[0].sinceSequence,
    bootIncarnation: outer.nodes[0].bootIncarnation,
    telemetryEpoch: outer.nodes[0].telemetryEpoch,
  };
  const runtime = {fetchTelemetryHttpJson: fetchHttpJson};
  const pre = await captureWindowAlignedPreMeasurementCursor([{...role, startAfter}], runtime);
  assert.equal(pre.preMeasurementNodes[0].sinceSequence, 12);
  source.advance(5, 3, 1, 15);
  const aligned = await captureWindowAlignedPostMeasurementDiagnostics(pre, runtime, {
    captureTransactions: true,
  });
  const result = await collector.collectTransactionTelemetryWindow({
    deployment: {roles: [role]},
    preWindowCursor: outer,
    windowAlignedTelemetry: aligned,
    requireScenarioBCutoff: true,
  });
  assert.equal(result.status, 'measured');
  assert.deepEqual(reads, [0, 10, 12, 14]);
  assert.deepEqual(arrayMap(result.samples, (s) => s.completionSequence), [13, 14, 15]);

  // Failed aligned-pre (TIMED_OUT) preserves typed state and stage with windowComparable=false:
  const timedOutPre = await captureWindowAlignedPreMeasurementCursor([role], {
    fetchTelemetryHttpJson: async () => ({
      status: 200, json: null, timedOut: true, error: 'body timeout',
    }),
  });
  const failed = await collector.collectTransactionTelemetryWindow({
    deployment: {roles: [role]},
    windowAlignedTelemetry: timedOutPre,
    requireScenarioBCutoff: true,
  });
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.nodes[0].state, 'TIMED_OUT');
  assert.equal(failed.nodes[0].stage, 'aligned-pre');
  assert.equal(failed.nodes[0].httpStatus, 200);
  assert.equal(failed.nodes[0].windowComparable, false);
});

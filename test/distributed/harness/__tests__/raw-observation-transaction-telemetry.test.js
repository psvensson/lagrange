import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  createTransactionTelemetryAnswerBuilder,
} from '../../../../src/admin/admin-transaction-telemetry-answer.js';
import {
  TRANSACTION_OPERATION_KIND,
  validateTransactionTelemetryAnswer,
} from '../../../../src/diagnostics/transaction-telemetry-collection.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from '../../../../src/query/distributed/distributed-transaction-telemetry.js';
import {
  createParticipantRequestTelemetryStore,
} from '../../../../src/query/query-executor-delivery-telemetry.js';
import {buildFixtureRun} from '../comparative-benchmark-fixtures.js';
import {validateRunRecord} from '../raw-observation-record.js';
import {
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
  createTransactionTelemetryCollectors,
  summarizeStrategyTransactionTelemetry,
  summarizeTrialTransactionTelemetry,
} from '../raw-observation-transaction-telemetry.js';
import {COMMITTED_SERVER_OUTCOME} from '../raw-observation-transaction-telemetry-join.js';
import {stringIncludes} from '../real-product-captured-intrinsics.js';

const TELEMETRY_PORT = 8081;
const NODE_1_ADDRESS = '10.0.0.1';
const NODE_2_ADDRESS = '10.0.0.2';
const WHOLE_CURSOR = Object.freeze({sinceSequence: 0, bootIncarnation: 0, telemetryEpoch: 0});

function buildAnsweredTelemetryEnvelope(nodeId, sampleCount = 0) {
  const coordinator = {
    transactionTelemetry: createCoordinatorTelemetryStore(),
    transactionsBySession: new Map(),
    ...distributedTransactionTelemetryReadMethods,
  };
  for (let i = 0; i < sampleCount; i += 1) {
    const tx = {
      sessionId: `session-${nodeId}`,
      transactionId: `tx-${nodeId}-${i + 1}`,
      transactionEpoch: 1,
    };
    tx.telemetry = createTransactionTelemetry(
      coordinator, tx.transactionId, tx.sessionId, tx.transactionEpoch,
    );
    coordinator.transactionsBySession.set(tx.sessionId, tx);
    const op = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.READ);
    startTransactionOperation(coordinator, tx.sessionId, op);
    settleTransactionOperation(coordinator, tx.sessionId, op);
    finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
  }
  const buildAnswer = createTransactionTelemetryAnswerBuilder({nodeId, bootIncarnation: 1});
  const {answer} = buildAnswer({
    sqlQueryEngine: {
      transactionCoordinator: coordinator,
      queryExecutor: {participantRequestTelemetry: createParticipantRequestTelemetryStore()},
    },
    cursor: WHOLE_CURSOR,
  });
  assert.deepEqual(validateTransactionTelemetryAnswer(answer), {valid: true, reason: null});
  return {status: 200, json: answer};
}

function buildHealthyResourceResponse({
  sampleId = 9,
  sampleIntervalMs = 82800,
  eventLoopDelayMs = 4.5,
  eventLoopUtilizationPercent = 61.2,
  mainThreadCpuPercent = 58.1,
  writeBytesDelta = 4096,
} = {}) {
  return {
    status: 200,
    json: {
      diagnostics: {
        resources: {
          latest: {
            sampleId,
            process: {
              sampleIntervalMs,
              eventLoopDelayMs,
              eventLoopUtilizationPercent,
              mainThreadCpuPercent,
              processCpuCores: 1.25,
              hostCpuUtilizationPercent: 34.0,
            },
            io: {
              writeBytesDelta,
              writeBytesPerSec: 1024,
            },
          },
        },
      },
    },
  };
}

test('resource-diagnostics-typed-unavailability: thrown resource read produces explicit ' +
  'unavailable outcome instead of null', async () => {
  const fetchTelemetryHttpJson = async ({url}) => {
    if (stringIncludes(url, '/services')) {
      throw new Error('ECONNRESET');
    }
    return buildAnsweredTelemetryEnvelope('node-1');
  };
  const alignedPre = await captureWindowAlignedPreMeasurementCursor(
    [NODE_1_ADDRESS],
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  const preDiag = alignedPre.preMeasurementNodes[0].preWindowResourceDiagnostics;
  assert.ok(preDiag, 'pre-window cursor must retain typed resourceDiagnostics outcome');
  assert.equal(preDiag.status, 'unavailable');
  assert.equal(preDiag.state, 'UNREACHABLE');
  assert.equal(preDiag.error, 'ECONNRESET');

  const alignedWindow = await captureWindowAlignedPostMeasurementDiagnostics(
    alignedPre,
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  const alignedDiag = alignedWindow.postMeasurementResourceDiagnostics[NODE_1_ADDRESS];
  assert.ok(alignedDiag, 'thrown resource read must not be dropped as null/undefined');
  assert.equal(alignedDiag.status, 'unavailable');
  assert.equal(alignedDiag.state, 'UNREACHABLE');
  assert.equal(alignedDiag.error, 'ECONNRESET');

  const deployment = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}]};
  const {collectTransactionTelemetryWindow} = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchTelemetryHttpJson,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const collected = await collectTransactionTelemetryWindow({
    deployment,
    windowAlignedTelemetry: alignedWindow,
  });
  const nodeDiag = collected.nodes[0].resourceDiagnostics;
  assert.ok(nodeDiag, 'collected node must retain typed unavailable resourceDiagnostics');
  assert.equal(nodeDiag.status, 'unavailable');
  assert.equal(nodeDiag.state, 'UNREACHABLE');
  assert.equal(nodeDiag.error, 'ECONNRESET');

  const summary = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: collected,
  });
  assert.ok(summary.resourceDiagnostics,
    'trial summary must surface typed unavailable resourceDiagnostics instead of omitting it');
  assert.equal(summary.resourceDiagnostics.status, 'unavailable');
  assert.equal(summary.resourceDiagnostics.unavailableNodeCount, 1);
  assert.equal(summary.resourceDiagnostics.coordinatorEventLoopDelayMs, null);
  assert.equal(summary.resourceDiagnostics.nodes[0].state, 'UNREACHABLE');
});

test('resource-diagnostics-typed-unavailability: non-200, 404, timeout, and malformed resource ' +
  'responses produce explicit unavailable outcomes', async () => {
  const responsesByAddress = {
    '10.0.0.1': {status: 503, json: {reason: 'overloaded'}},
    '10.0.0.2': {status: 200, json: {diagnostics: {resources: {}}}},
    '10.0.0.3': {status: 404, json: null},
    '10.0.0.4': {status: null, timedOut: true},
  };
  const fetchHttpJson = async ({address, nodeId, url}) => (
    stringIncludes(url, '/services') ?
      responsesByAddress[address] :
      buildAnsweredTelemetryEnvelope(nodeId)
  );
  const deployment = {
    roles: [
      {role: 'lagrange-node', address: '10.0.0.1', nodeId: 'node-1'},
      {role: 'lagrange-node', address: '10.0.0.2', nodeId: 'node-2'},
      {role: 'lagrange-node', address: '10.0.0.3', nodeId: 'node-3'},
      {role: 'lagrange-node', address: '10.0.0.4', nodeId: 'node-4'},
    ],
  };
  const {collectTransactionTelemetryWindow} = createTransactionTelemetryCollectors({
    fetchHttpJson,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const collected = await collectTransactionTelemetryWindow({deployment});

  const diag1 = collected.nodes[0].resourceDiagnostics;
  assert.ok(diag1, 'HTTP 503 resource read must retain typed unavailable outcome');
  assert.equal(diag1.status, 'unavailable');
  assert.equal(diag1.state, 'HTTP_REFUSED');
  assert.equal(diag1.httpStatus, 503);
  assert.equal(diag1.reason, 'overloaded');

  const diag2 = collected.nodes[1].resourceDiagnostics;
  assert.ok(diag2, 'HTTP 200 missing latest.process must retain typed malformed outcome');
  assert.equal(diag2.status, 'unavailable');
  assert.equal(diag2.state, 'MALFORMED');
  assert.equal(diag2.httpStatus, 200);

  const diag3 = collected.nodes[2].resourceDiagnostics;
  assert.ok(diag3, 'HTTP 404 resource read must retain typed UNAVAILABLE outcome');
  assert.equal(diag3.status, 'unavailable');
  assert.equal(diag3.state, 'UNAVAILABLE');
  assert.equal(diag3.httpStatus, 404);

  const diag4 = collected.nodes[3].resourceDiagnostics;
  assert.ok(diag4, 'timedOut resource read must retain typed TIMED_OUT outcome');
  assert.equal(diag4.status, 'unavailable');
  assert.equal(diag4.state, 'TIMED_OUT');
});

test('resource-diagnostics-typed-unavailability: unavailable coordinator never substitutes ' +
  'follower metrics while preserving measured cluster means', async () => {
  const fetchHttpJson = async ({address, nodeId, url}) => {
    if (!stringIncludes(url, '/services')) {
      return buildAnsweredTelemetryEnvelope(nodeId, address === NODE_1_ADDRESS ? 3 : 0);
    }
    if (address === NODE_1_ADDRESS) {
      throw new Error('coordinator resource endpoint closed');
    }
    return buildHealthyResourceResponse({
      eventLoopDelayMs: 3.2,
      eventLoopUtilizationPercent: 40.0,
      mainThreadCpuPercent: 25.0,
      writeBytesDelta: 2048,
    });
  };
  const deployment = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-coord'},
      {role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'node-follower'},
    ],
  };
  const {collectTransactionTelemetryWindow} = createTransactionTelemetryCollectors({
    fetchHttpJson,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const collected = await collectTransactionTelemetryWindow({deployment});
  const summary = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: collected,
  });
  const rd = summary.resourceDiagnostics;
  assert.ok(rd);
  assert.equal(rd.status, 'measured');
  assert.equal(rd.coordinatorNodeId, 'node-coord');
  assert.equal(rd.coordinatorSampleIntervalMs, null);
  assert.equal(rd.coordinatorEventLoopDelayMs, null);
  assert.equal(rd.coordinatorEventLoopUtilizationPercent, null);
  assert.equal(rd.coordinatorMainThreadCpuPercent, null);
  assert.equal(rd.coordinatorWriteBytesDelta, null);
  assert.equal(rd.clusterMeanEventLoopDelayMs, 3.2);
  assert.equal(rd.clusterMeanEventLoopUtilizationPercent, 40);
  assert.equal(rd.unavailableNodeCount, 1);
  assert.equal(rd.nodes.length, 2);
  assert.equal(rd.nodes[0].status, 'unavailable');
  assert.equal(rd.nodes[1].status, 'measured');
});

test('resource-diagnostics-typed-unavailability: strategy aggregation preserves all-unavailable ' +
  'and mixed measured+unavailable trial resource diagnostics', () => {
  const unavailableTrial = {
    transactionTelemetry: summarizeTrialTransactionTelemetry({
      requests: [],
      transactionTelemetry: {
        status: 'unavailable',
        collectionElapsedMs: 5,
        nodes: [{
          nodeId: 'node-1',
          state: 'UNAVAILABLE',
          sampleCount: 0,
          resourceDiagnostics: {status: 'unavailable', state: 'UNREACHABLE', error: 'down'},
        }],
        samples: [],
        withoutSample: [],
      },
    }),
  };
  const measuredTrial = {
    transactionTelemetry: summarizeTrialTransactionTelemetry({
      requests: [],
      transactionTelemetry: {
        status: 'measured',
        collectionElapsedMs: 5,
        nodes: [{
          nodeId: 'node-1',
          state: 'ANSWERED',
          sampleCount: 2,
          resourceDiagnostics: {
            status: 'measured',
            state: 'ANSWERED',
            sampleIntervalMs: 5000,
            eventLoopDelayMs: 6.0,
            eventLoopUtilizationPercent: 50.0,
            mainThreadCpuPercent: 45.0,
            writeBytesDelta: 1000,
          },
        }],
        samples: [],
        withoutSample: [],
      },
    }),
  };

  const allUnavailable = summarizeStrategyTransactionTelemetry([unavailableTrial]);
  assert.equal(allUnavailable.status, 'unavailable');
  assert.ok(allUnavailable.resourceDiagnostics,
    'all-unavailable strategy must still surface typed unavailable resourceDiagnostics');
  assert.equal(allUnavailable.resourceDiagnostics.status, 'unavailable');
  assert.equal(allUnavailable.resourceDiagnostics.unavailableTrialCount, 1);
  assert.equal(allUnavailable.resourceDiagnostics.coordinatorEventLoopDelayMs.mean, null);

  const mixed = summarizeStrategyTransactionTelemetry([unavailableTrial, measuredTrial]);
  assert.equal(mixed.status, 'measured');
  assert.equal(mixed.resourceDiagnostics.status, 'measured');
  assert.equal(mixed.resourceDiagnostics.unavailableTrialCount, 1);
  assert.equal(mixed.resourceDiagnostics.coordinatorEventLoopDelayMs.mean, 6);
  assert.equal(mixed.resourceDiagnostics.coordinatorEventLoopUtilizationPercent.mean, 50);
  assert.equal(mixed.resourceDiagnostics.coordinatorMainThreadCpuPercent.mean, 45);
});

test('resource-diagnostics-typed-unavailability: run-record validation accepts typed node ' +
  'resourceDiagnostics and rejects untyped or invalid entries', () => {
  function runWithNodeResourceDiagnostics(resourceDiagnostics) {
    const base = buildFixtureRun();
    return {
      ...base,
      observations: {
        ...base.observations,
        transactionTelemetry: {
          status: 'measured',
          collectionElapsedMs: 4,
          nodes: [{nodeId: 'node-1', state: 'ANSWERED', resourceDiagnostics}],
          samples: [],
          withoutSample: [],
        },
      },
    };
  }
  assert.doesNotThrow(() => validateRunRecord(runWithNodeResourceDiagnostics({
    status: 'measured', state: 'ANSWERED', sampleIntervalMs: 5000,
  })));
  assert.doesNotThrow(() => validateRunRecord(runWithNodeResourceDiagnostics({
    status: 'unavailable', state: 'UNREACHABLE', error: 'ECONNRESET',
  })));
  assert.throws(() => validateRunRecord(runWithNodeResourceDiagnostics(null)));
  assert.throws(() => validateRunRecord(runWithNodeResourceDiagnostics({sampleIntervalMs: 5000})));
  assert.throws(() => validateRunRecord(runWithNodeResourceDiagnostics({
    status: 'measured', state: 'NOT_A_STATE',
  })));
  assert.throws(() => validateRunRecord(runWithNodeResourceDiagnostics({
    status: 'bogus', state: 'ANSWERED',
  })));
});

test('resource-diagnostics-typed-unavailability: healthy control retains measured resource ' +
  'metrics across window capture and trial summary', async () => {
  const fetchTelemetryHttpJson = async ({url}) => (
    stringIncludes(url, '/services') ?
      buildHealthyResourceResponse() :
      buildAnsweredTelemetryEnvelope('node-1')
  );
  const alignedPre = await captureWindowAlignedPreMeasurementCursor(
    [NODE_1_ADDRESS],
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  assert.equal(alignedPre.preMeasurementNodes[0].preWindowResourceDiagnostics.status, 'measured');
  assert.equal(alignedPre.preMeasurementNodes[0].preWindowResourceDiagnostics.state, 'ANSWERED');

  const alignedWindow = await captureWindowAlignedPostMeasurementDiagnostics(
    alignedPre,
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  const alignedDiag = alignedWindow.postMeasurementResourceDiagnostics[NODE_1_ADDRESS];
  assert.ok(alignedDiag);
  assert.equal(alignedDiag.status, 'measured');
  assert.equal(alignedDiag.state, 'ANSWERED');
  assert.equal(alignedDiag.sampleIntervalMs, 82800);
  assert.equal(alignedDiag.eventLoopDelayMs, 4.5);
  assert.equal(alignedDiag.eventLoopUtilizationPercent, 61.2);
  assert.equal(alignedDiag.mainThreadCpuPercent, 58.1);

  const deployment = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}]};
  const {collectTransactionTelemetryWindow} = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchTelemetryHttpJson,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const collected = await collectTransactionTelemetryWindow({
    deployment,
    windowAlignedTelemetry: alignedWindow,
  });
  const summary = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: collected,
  });
  assert.ok(summary.resourceDiagnostics);
  assert.equal(summary.resourceDiagnostics.status, 'measured');
  assert.equal(summary.resourceDiagnostics.unavailableNodeCount, 0);
  assert.equal(summary.resourceDiagnostics.coordinatorNodeId, 'node-1');
  assert.equal(summary.resourceDiagnostics.coordinatorEventLoopDelayMs, 4.5);
  assert.equal(summary.resourceDiagnostics.coordinatorEventLoopUtilizationPercent, 61.2);
  assert.equal(summary.resourceDiagnostics.coordinatorMainThreadCpuPercent, 58.1);
  assert.equal(summary.resourceDiagnostics.coordinatorWriteBytesDelta, 4096);
});

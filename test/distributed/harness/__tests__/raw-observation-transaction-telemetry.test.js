import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  createTransactionTelemetryAnswerBuilder,
} from '../../../../src/admin/admin-transaction-telemetry-answer.js';
import {
  createPlacementDecisionDiagnostics,
} from '../../../../src/rebalancer/replica-placement-owner-capacity.js';
import {
  readRaftDurabilityCensusSnapshot,
  recordRaftApplySlice,
  recordRaftCommitIndexWrite,
  recordRaftInboundDrainTurn,
  recordRaftInboundEnvelopeStepped,
  recordRaftInboundReady,
  recordRaftPersistReady,
  recordRaftProposalBatch,
  recordRaftSyncedCommit,
  recordRaftWalCheckpoint,
} from '../../../../src/diagnostics/raft-durability-census.js';
import {
  TRANSACTION_METADATA_PERSIST_PURPOSE,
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
  RAFT_DURABILITY_REASON,
  captureWindowAlignedPostMeasurementDiagnostics,
  captureWindowAlignedPreMeasurementCursor,
  createTransactionTelemetryCollectors,
  fetchNodeServiceDiagnostics,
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
  raftDurability = undefined,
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
            ...(raftDurability !== undefined ? {components: {raftDurability}} : {}),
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

const NODE_3_ADDRESS = '10.0.0.3';
const RAFT_STATE_LEADER = 2;
const RAFT_STATE_FOLLOWER = 0;

function recordNodeCensusActivity({
  raftState,
  syncedReadies,
  entriesPerReady,
  syncMsEach,
  emptyReadies,
  proposalBatchSize,
  inboundDepth,
  applyEntries,
  applyMs,
  walMs,
}) {
  for (let i = 0; i < syncedReadies; i += 1) {
    recordRaftSyncedCommit(syncMsEach, true);
    recordRaftPersistReady({
      raftState,
      storageBearing: true,
      synced: true,
      snapshot: false,
      entriesCount: entriesPerReady,
      syncDurationMs: syncMsEach,
    });
  }
  for (let i = 0; i < emptyReadies; i += 1) {
    recordRaftPersistReady({
      raftState,
      storageBearing: false,
      synced: false,
      snapshot: false,
      entriesCount: 0,
      syncDurationMs: 0,
    });
  }
  if (proposalBatchSize > 0) recordRaftProposalBatch(proposalBatchSize);
  if (inboundDepth > 0) {
    recordRaftInboundDrainTurn(inboundDepth);
    recordRaftInboundEnvelopeStepped();
    recordRaftInboundReady();
  }
  if (applyEntries > 0) {
    recordRaftApplySlice(applyEntries, applyMs);
    recordRaftCommitIndexWrite();
  }
  if (walMs > 0) {
    recordRaftWalCheckpoint({
      durationMs: walMs,
      busyPages: 1,
      logPages: 12,
      checkpointedPages: 11,
    });
  }
}

function captureIsolatedCensusPair(activity) {
  const pre = readRaftDurabilityCensusSnapshot();
  recordNodeCensusActivity(activity);
  const post = readRaftDurabilityCensusSnapshot();
  return {pre, post};
}

test('raft-durability-census: live pre/post components.raftDurability snapshots diff ' +
  'accurately across a 3-node cluster through window capture, trial summary, validation, ' +
  'and strategy aggregation', async () => {
  const node1Pair = captureIsolatedCensusPair({
    raftState: RAFT_STATE_LEADER, syncedReadies: 3, entriesPerReady: 2, syncMsEach: 2.5,
    emptyReadies: 1, proposalBatchSize: 4, inboundDepth: 2, applyEntries: 6, applyMs: 1.5,
    walMs: 3.0,
  });
  const node2Pair = captureIsolatedCensusPair({
    raftState: RAFT_STATE_FOLLOWER, syncedReadies: 2, entriesPerReady: 3, syncMsEach: 1.5,
    emptyReadies: 2, proposalBatchSize: 0, inboundDepth: 5, applyEntries: 6, applyMs: 1.2,
    walMs: 0,
  });
  const node3Pair = captureIsolatedCensusPair({
    raftState: RAFT_STATE_FOLLOWER, syncedReadies: 2, entriesPerReady: 3, syncMsEach: 2.0,
    emptyReadies: 0, proposalBatchSize: 0, inboundDepth: 3, applyEntries: 6, applyMs: 1.3,
    walMs: 2.0,
  });

  const pairsByAddress = {
    [NODE_1_ADDRESS]: node1Pair,
    [NODE_2_ADDRESS]: node2Pair,
    [NODE_3_ADDRESS]: node3Pair,
  };
  let phase = 'pre';
  let servicesFetchCount = 0;
  const fetchTelemetryHttpJson = async ({address, nodeId, url}) => {
    if (stringIncludes(url, '/services')) {
      servicesFetchCount += 1;
      return buildHealthyResourceResponse({
        raftDurability: pairsByAddress[address][phase],
      });
    }
    return buildAnsweredTelemetryEnvelope(nodeId, address === NODE_1_ADDRESS ? 2 : 0);
  };

  const alignedPre = await captureWindowAlignedPreMeasurementCursor(
    [NODE_1_ADDRESS, NODE_2_ADDRESS, NODE_3_ADDRESS],
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  assert.equal(servicesFetchCount, 3, 'pre-window capture must poll /services once per node');
  for (const preNode of alignedPre.preMeasurementNodes) {
    assert.equal(preNode.preWindowRaftDurabilitySnapshot.status, 'measured');
  }

  phase = 'post';
  const alignedWindow = await captureWindowAlignedPostMeasurementDiagnostics(
    alignedPre,
    {fetchTelemetryHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  assert.equal(servicesFetchCount, 6, 'post-window capture must poll /services once per node');

  const deployment = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'},
      {role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'node-2'},
      {role: 'lagrange-node', address: NODE_3_ADDRESS, nodeId: 'node-3'},
    ],
  };
  const {collectTransactionTelemetryWindow} = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchTelemetryHttpJson,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const collected = await collectTransactionTelemetryWindow({
    deployment,
    windowAlignedTelemetry: alignedWindow,
  });
  assert.equal(servicesFetchCount, 6, 'collection must reuse aligned /services snapshots');

  const baseRecord = buildFixtureRun();
  assert.doesNotThrow(() => validateRunRecord({
    ...baseRecord,
    observations: {
      ...baseRecord.observations,
      transactionTelemetry: collected,
    },
  }));

  const [n1, n2, n3] = collected.nodes;
  assert.equal(n1.raftDurability.status, 'measured');
  assert.equal(n1.raftDurability.readyCount, 4);
  assert.equal(n1.raftDurability.syncedReadyCount, 3);
  assert.equal(n1.raftDurability.emptyReadyCount, 1);
  assert.equal(n1.raftDurability.entriesPersisted, 6);
  assert.equal(n1.raftDurability.multiEntryReadyCount, 3);
  assert.equal(n1.raftDurability.commitDurablyCalls, 3);
  assert.equal(n1.raftDurability.syncMs, 7.5);
  assert.equal(n1.raftDurability.meanSyncMs, 2.5);
  assert.equal(n1.raftDurability.meanEntriesPerSyncedReady, 2);
  assert.equal(n1.raftDurability.proposalTurns, 1);
  assert.equal(n1.raftDurability.proposalsSubmitted, 4);
  assert.equal(n1.raftDurability.extraBatchedProposals, 3);
  assert.equal(n1.raftDurability.inboundDrainTurns, 1);
  assert.equal(n1.raftDurability.inboundQueuedDepthSum, 2);
  assert.equal(n1.raftDurability.applySliceTxCount, 1);
  assert.equal(n1.raftDurability.applySliceEntryCount, 6);
  assert.equal(n1.raftDurability.applySliceMs, 1.5);
  assert.equal(n1.raftDurability.commitIndexWrites, 1);
  assert.deepEqual(n1.raftDurability.walCheckpoints, {
    count: 1, totalMs: 3, busyPages: 1, logPages: 12, checkpointedPages: 11,
  });
  assert.equal(n1.raftDurability.byRole.leader.readySyncedCommitCount, 3);
  assert.ok(n1.raftDurability.histograms.syncDuration.count === 3);
  assert.equal(n2.raftDurability.byRole.follower.readySyncedCommitCount, 2);
  assert.equal(n3.raftDurability.commitDurablyCalls, 2);

  const trialSummary = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: collected,
  });
  const rd = trialSummary.raftDurability;
  assert.ok(rd, 'trial summary must expose raftDurability alongside resourceDiagnostics');
  assert.equal(rd.status, 'measured');
  assert.equal(rd.measuredNodeCount, 3);
  assert.equal(rd.unavailableNodeCount, 0);
  assert.equal(rd.completeCluster, true);
  assert.equal(rd.clusterTotals.readyCount, 10);
  assert.equal(rd.clusterTotals.syncedReadyCount, 7);
  assert.equal(rd.clusterTotals.emptyReadyCount, 3);
  assert.equal(rd.clusterTotals.entriesPersisted, 18);
  assert.equal(rd.clusterTotals.commitDurablyCalls, 7);
  assert.equal(rd.clusterTotals.syncMs, 14.5);
  assert.equal(rd.clusterTotals.meanSyncMs, 2.071);
  assert.equal(rd.clusterTotals.meanEntriesPerSyncedReady, 2.571);
  assert.equal(rd.clusterTotals.inboundDrainTurns, 3);
  assert.equal(rd.clusterTotals.inboundQueuedDepthSum, 10);
  assert.equal(rd.clusterTotals.applySliceTxCount, 3);
  assert.equal(rd.clusterTotals.applySliceEntryCount, 18);
  assert.equal(rd.clusterTotals.applySliceMs, 4);
  assert.equal(rd.clusterTotals.commitIndexWrites, 3);
  assert.deepEqual(rd.clusterTotals.walCheckpoints, {
    count: 2, totalMs: 5, busyPages: 2, logPages: 24, checkpointedPages: 22,
  });
  assert.equal(rd.clusterTotals.byRole.leader.readySyncedCommitCount, 3);
  assert.equal(rd.clusterTotals.byRole.follower.readySyncedCommitCount, 4);
  assert.equal(rd.nodes.length, 3);
  assert.equal(Object.hasOwn(rd.nodes[0], 'histograms'), false,
    'trial summary keeps compact node records without raw histogram arrays');

  const strategySummary = summarizeStrategyTransactionTelemetry([
    {transactionTelemetry: trialSummary},
    {transactionTelemetry: trialSummary},
  ]);
  assert.equal(strategySummary.raftDurability.status, 'measured');
  assert.equal(strategySummary.raftDurability.measuredTrialCount, 2);
  assert.equal(strategySummary.raftDurability.unavailableTrialCount, 0);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.readyCount, 10);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.entriesPersisted, 18);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.commitDurablyCalls, 7);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.syncMs, 14.5);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.inboundDrainTurns, 3);
  assert.equal(strategySummary.raftDurability.meanClusterTotals.walCheckpoints.count, 2);
});

test('raft-durability-census: Control image without components.raftDurability, unavailable ' +
  'endpoints, missing pre-window cursor, and regressed counters emit explicit typed ' +
  'unavailable outcomes without throwing or fabricating zeros', async () => {
  // 1. Control image (e.g. 623c6ead5) answering /services with no components.raftDurability:
  const fetchControl = async ({nodeId, url}) => (
    stringIncludes(url, '/services') ?
      buildHealthyResourceResponse() :
      buildAnsweredTelemetryEnvelope(nodeId)
  );
  const controlPre = await captureWindowAlignedPreMeasurementCursor(
    [NODE_1_ADDRESS, NODE_2_ADDRESS, NODE_3_ADDRESS],
    {fetchTelemetryHttpJson: fetchControl, telemetryPort: TELEMETRY_PORT},
  );
  const controlWindow = await captureWindowAlignedPostMeasurementDiagnostics(
    controlPre,
    {fetchTelemetryHttpJson: fetchControl, telemetryPort: TELEMETRY_PORT},
  );
  const controlDeployment = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'},
      {role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'node-2'},
      {role: 'lagrange-node', address: NODE_3_ADDRESS, nodeId: 'node-3'},
    ],
  };
  const controlCollector = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchControl,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const controlCollected = await controlCollector.collectTransactionTelemetryWindow({
    deployment: controlDeployment,
    windowAlignedTelemetry: controlWindow,
  });
  for (const node of controlCollected.nodes) {
    assert.equal(node.resourceDiagnostics.status, 'measured');
    assert.deepEqual(node.raftDurability, {
      status: 'unavailable',
      state: 'ANSWERED',
      reason: RAFT_DURABILITY_REASON.CENSUS_ABSENT,
    });
  }
  const controlTrial = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: controlCollected,
  });
  assert.equal(controlTrial.raftDurability.status, 'unavailable');
  assert.equal(controlTrial.raftDurability.reason, RAFT_DURABILITY_REASON.CENSUS_ABSENT);
  assert.equal(controlTrial.raftDurability.measuredNodeCount, 0);
  assert.equal(controlTrial.raftDurability.unavailableNodeCount, 3);
  assert.equal(controlTrial.raftDurability.completeCluster, false);
  assert.equal(controlTrial.raftDurability.clusterTotals, null);

  const controlStrategy = summarizeStrategyTransactionTelemetry([
    {transactionTelemetry: controlTrial},
  ]);
  assert.equal(controlStrategy.raftDurability.status, 'unavailable');
  assert.equal(controlStrategy.raftDurability.reason, RAFT_DURABILITY_REASON.CENSUS_ABSENT);
  assert.equal(controlStrategy.raftDurability.measuredTrialCount, 0);
  assert.equal(controlStrategy.raftDurability.unavailableTrialCount, 1);
  assert.equal(controlStrategy.raftDurability.meanClusterTotals, null);

  // 2. Regressed counter (simulated mid-window restart) yields INCOMPARABLE unavailable outcome:
  const regressedPair = captureIsolatedCensusPair({
    raftState: RAFT_STATE_LEADER, syncedReadies: 2, entriesPerReady: 1, syncMsEach: 1.0,
    emptyReadies: 0, proposalBatchSize: 1, inboundDepth: 0, applyEntries: 0, applyMs: 0, walMs: 0,
  });
  let regressedPhase = 'pre';
  const fetchRegressed = async ({url}) => {
    if (!stringIncludes(url, '/services')) return buildAnsweredTelemetryEnvelope('node-1');
    // Swap post/pre so later < earlier triggers COUNTER_REGRESSED:
    const snap = regressedPhase === 'pre' ? regressedPair.post : regressedPair.pre;
    return buildHealthyResourceResponse({raftDurability: snap});
  };
  const regressedCollector = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchRegressed,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const singleDeployment = {
    roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}],
  };
  const preCursor = await regressedCollector.captureTransactionTelemetryCursor({
    deployment: singleDeployment,
  });
  regressedPhase = 'post';
  const regressedCollected = await regressedCollector.collectTransactionTelemetryWindow({
    deployment: singleDeployment,
    preWindowCursor: preCursor,
  });
  assert.deepEqual(regressedCollected.nodes[0].raftDurability, {
    status: 'unavailable',
    state: 'ANSWERED',
    reason: RAFT_DURABILITY_REASON.DIFF_INCOMPARABLE,
    incomparableReason: 'COUNTER_REGRESSED',
  });

  // 3. Post-window snapshot without pre-window baseline emits PRE_WINDOW_UNAVAILABLE:
  const noPreCollected = await regressedCollector.collectTransactionTelemetryWindow({
    deployment: singleDeployment,
  });
  assert.deepEqual(noPreCollected.nodes[0].raftDurability, {
    status: 'unavailable',
    state: 'ANSWERED',
    reason: RAFT_DURABILITY_REASON.PRE_WINDOW_UNAVAILABLE,
  });

  // 4. Partial cluster unavailability (node-1 unreachable, node-2 503, node-3 measured):
  let partialPhase = 'pre';
  const fetchPartial = async ({address, nodeId, url}) => {
    if (!stringIncludes(url, '/services')) return buildAnsweredTelemetryEnvelope(nodeId);
    if (address === NODE_1_ADDRESS) throw new Error('ECONNREFUSED');
    if (address === NODE_2_ADDRESS) return {status: 503, json: {reason: 'draining'}};
    return buildHealthyResourceResponse({
      raftDurability: partialPhase === 'pre' ? regressedPair.pre : regressedPair.post,
    });
  };
  const partialCollector = createTransactionTelemetryCollectors({
    fetchHttpJson: fetchPartial,
    port: TELEMETRY_PORT,
    collectServiceDiagnostics: true,
  });
  const partialPre = await partialCollector.captureTransactionTelemetryCursor({
    deployment: controlDeployment,
  });
  partialPhase = 'post';
  const partialCollected = await partialCollector.collectTransactionTelemetryWindow({
    deployment: controlDeployment,
    preWindowCursor: partialPre,
  });
  assert.equal(
    partialCollected.nodes[0].raftDurability.reason,
    RAFT_DURABILITY_REASON.SERVICE_UNREACHABLE,
  );
  assert.equal(
    partialCollected.nodes[1].raftDurability.reason,
    RAFT_DURABILITY_REASON.SERVICE_HTTP_REFUSED,
  );
  assert.equal(partialCollected.nodes[1].raftDurability.httpStatus, 503);
  assert.equal(partialCollected.nodes[2].raftDurability.status, 'measured');

  const partialSummary = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: partialCollected,
  });
  assert.equal(partialSummary.raftDurability.status, 'measured');
  assert.equal(partialSummary.raftDurability.measuredNodeCount, 1);
  assert.equal(partialSummary.raftDurability.unavailableNodeCount, 2);
  assert.equal(partialSummary.raftDurability.completeCluster, false);
  assert.equal(partialSummary.raftDurability.clusterTotals.commitDurablyCalls, 2);
});

test('raft-durability-census: run-record validation accepts typed node raftDurability ' +
  'and rejects untyped, reason-less, or negative entries', () => {
  function runWithNodeRaftDurability(raftDurability) {
    const base = buildFixtureRun();
    return {
      ...base,
      observations: {
        ...base.observations,
        transactionTelemetry: {
          status: 'measured',
          collectionElapsedMs: 4,
          nodes: [{nodeId: 'node-1', state: 'ANSWERED', raftDurability}],
          samples: [],
          withoutSample: [],
        },
      },
    };
  }
  assert.doesNotThrow(() => validateRunRecord(runWithNodeRaftDurability({
    status: 'unavailable',
    state: 'ANSWERED',
    reason: RAFT_DURABILITY_REASON.CENSUS_ABSENT,
  })));
  assert.doesNotThrow(() => validateRunRecord(runWithNodeRaftDurability({
    status: 'measured',
    state: 'ANSWERED',
    readyCount: 4,
    syncedReadyCount: 3,
    entriesPersisted: 6,
    commitDurablyCalls: 3,
    inboundDrainTurns: 1,
    syncMs: 5.5,
    walCheckpoints: {count: 1, totalMs: 2.0, busyPages: 0, logPages: 4, checkpointedPages: 4},
  })));
  assert.throws(() => validateRunRecord(runWithNodeRaftDurability(null)));
  assert.throws(() => validateRunRecord(runWithNodeRaftDurability({
    status: 'unavailable', state: 'ANSWERED',
  })), /reason/u);
  assert.throws(() => validateRunRecord(runWithNodeRaftDurability({
    status: 'measured', state: 'ANSWERED', readyCount: -1,
    syncedReadyCount: 0, entriesPersisted: 0, commitDurablyCalls: 0,
    inboundDrainTurns: 0, syncMs: 0,
  })));
  assert.throws(() => validateRunRecord(runWithNodeRaftDurability({
    status: 'bogus', state: 'ANSWERED',
  })));
});

test('metadata-purposes-retired-statement-outcome: retired statementOutcome purpose is ' +
  'excluded from trial and strategy metadata summaries', () => {
  const sample = {
    completionSequence: 1,
    identity: {sessionId: 'sess-1', transactionId: 'tx-1', transactionEpoch: 1},
    startedAtMonotonicMs: 100,
    outcome: COMMITTED_SERVER_OUTCOME,
    operations: [],
    metadata: {
      submissionCountByPurpose: {
        registration: 1,
        participantAdmission: 2,
        statementOutcome: 99,
        manifestFreeze: 1,
        preparing: 1,
        decisionAndCommitting: 1,
        settlement: 1,
      },
      persistMsByPurpose: {
        registration: 1.0,
        participantAdmission: 2.0,
        statementOutcome: 500.0,
        manifestFreeze: 1.0,
        preparing: 1.0,
        decisionAndCommitting: 1.0,
        settlement: 1.0,
      },
    },
  };
  const trial = summarizeTrialTransactionTelemetry({
    requests: [],
    transactionTelemetry: {
      status: 'measured',
      collectionElapsedMs: 2,
      nodes: [{nodeId: 'node-1', state: 'ANSWERED', sampleCount: 1}],
      samples: [sample],
      withoutSample: [],
    },
  });
  const expectedPurposes = Object.values(TRANSACTION_METADATA_PERSIST_PURPOSE);
  assert.deepEqual(
    Object.keys(trial.metadataSubmissionsPerCommittedTx.byPurposeMean),
    expectedPurposes,
  );
  assert.deepEqual(
    Object.keys(trial.metadataPersistMsPerCommittedTx.byPurposeMeanMs),
    expectedPurposes,
  );
  assert.equal(
    Object.hasOwn(trial.metadataSubmissionsPerCommittedTx.byPurposeMean, 'statementOutcome'),
    false,
  );
  assert.equal(trial.metadataSubmissionsPerCommittedTx.mean, 7);
  assert.equal(trial.metadataPersistMsPerCommittedTx.meanTotalMs, 7);

  const strategy = summarizeStrategyTransactionTelemetry([{transactionTelemetry: trial}]);
  assert.deepEqual(
    Object.keys(strategy.metadataSubmissionsPerCommittedTx.byPurposeMean),
    expectedPurposes,
  );
  assert.equal(
    Object.hasOwn(strategy.metadataSubmissionsPerCommittedTx.byPurposeMean, 'statementOutcome'),
    false,
  );
  assert.equal(strategy.metadataSubmissionsPerCommittedTx.mean, 7);
  assert.equal(strategy.metadataPersistMsPerCommittedTx.meanTotalMs, 7);
});

// The placement window of the services answer, built by the product's own diagnostics builder
// (src/rebalancer/replica-placement-owner-capacity.js) and carried as the admin route carries it.
function buildProductPlacementDecision() {
  const diagnostics = createPlacementDecisionDiagnostics({sequence: 7, tenureTerm: 3}, 123456);
  const window = (limit, previousLimit, action, reason) => ({limit, previousLimit, action, reason,
    hardAdmissionAllowed: true, observationState: 'fresh'});
  const sample = {eventLoopDelayMs: 41.5, eventLoopUtilizationPercent: 93.25, sampleId: 5,
    mainThreadCpuPercent: 99, bootIncarnation: 'boot-1'};
  diagnostics.recordWindow('node-1', 'source', sample,
    {occupancy: 1, waitingDemandCount: 12, nowMs: 123456},
    window(1, 2, 'DECREASE', 'event_loop_delay'));
  diagnostics.recordWindow('node-1', 'target', null,
    {occupancy: 0, waitingDemandCount: 0, nowMs: 123456}, window(3, 3, 'HOLD', 'idle'));
  diagnostics.recordAdmissionLimits({sourceBudgetOf: () => 1, targetBudgetOf: () => 3});
  // Non-default values for the four scalar fields, so a read under a wrong name cannot pass.
  Object.assign(diagnostics.snapshot, {stopReason: 'CAPACITY_WAIT', orderedCount: 18,
    admissionExamined: 6});
  for (const partitionId of ['p-1', 'p-2']) {
    diagnostics.recordActiveCopy({partitionId, operationId: `op-${partitionId}`,
      copySourceNodeId: 'node-1', targetNodeId: 'node-2', step: 'COPYING'});
  }
  return JSON.parse(JSON.stringify({...diagnostics.snapshot,
    passesByTrigger: {SERVICES_CHANGED: 4, LEADERSHIP_START: 1},
    serviceWakes: {serviceOnlyPasses: 2, repeatOnlyPasses: 0}}));
}

function servicesAnswer(diagnostics) {
  return {status: 200, json: {diagnostics}};
}

const PLACEMENT_FETCH_OPTIONS = {port: 8081, timeoutMs: 1000};

test('placement-window: a real-shaped services answer keeps the window fields', async () => {
  const answer = servicesAnswer({
    ...buildHealthyResourceResponse().json.diagnostics,
    lastPlacementDecision: buildProductPlacementDecision(),
  });
  const result = await fetchNodeServiceDiagnostics(NODE_1_ADDRESS, 'node-1',
    {...PLACEMENT_FETCH_OPTIONS, fetchHttpJson: async () => answer});
  const {placementWindow} = result;
  assert.equal(placementWindow.state, 'DECIDED');
  assert.equal(placementWindow.passSequence, 7);
  assert.equal(placementWindow.evaluatedAtMs, 123456);
  assert.equal(placementWindow.stopReason, 'CAPACITY_WAIT');
  assert.equal(placementWindow.orderedCount, 18);
  assert.equal(placementWindow.admissionExamined, 6);
  assert.equal(placementWindow.activeCopyCount, 2);
  assert.deepEqual(placementWindow.passesByTrigger, {SERVICES_CHANGED: 4, LEADERSHIP_START: 1});
  assert.deepEqual(placementWindow.serviceWakes, {serviceOnlyPasses: 2, repeatOnlyPasses: 0});
  assert.deepEqual(placementWindow.windows['node-1'].source, {
    limit: 1, previousLimit: 2, admissionLimit: 1, action: 'DECREASE', reason: 'event_loop_delay',
    observationState: 'fresh', hardAdmissionAllowed: true, occupancy: 1, waitingDemandCount: 12,
    eventLoopDelayMs: 41.5, eventLoopUtilizationPercent: 93.25,
  });
  assert.equal(placementWindow.windowNodeCount, 1);
  assert.deepEqual(placementWindow.windows['node-1'].target, {limit: 3, previousLimit: 3,
    admissionLimit: 3, action: 'HOLD', reason: 'idle'});
  assert.equal(result.resourceDiagnostics.status, 'measured',
    'the resource classification of the same answer is unchanged');
});

test('placement-window: an answer without a decision is the typed state, not zeros', async () => {
  for (const diagnostics of [
    {...buildHealthyResourceResponse().json.diagnostics, lastPlacementDecision: null},
    buildHealthyResourceResponse().json.diagnostics,
  ]) {
    const {placementWindow} = await fetchNodeServiceDiagnostics(NODE_2_ADDRESS, 'node-2',
      {...PLACEMENT_FETCH_OPTIONS, fetchHttpJson: async () => servicesAnswer(diagnostics)});
    assert.deepEqual(placementWindow, {state: 'NO_DECISION'});
  }
});

test('placement-window: refused, missing, timed-out, malformed and thrown requests are typed', async () => {
  const cases = [
    [{status: 503, json: {reason: 'overloaded'}}, {state: 'HTTP_REFUSED', httpStatus: 503,
      reason: 'overloaded'}],
    [{status: 404, json: null}, {state: 'UNAVAILABLE', httpStatus: 404}],
    [{status: null, timedOut: true}, {state: 'TIMED_OUT'}],
    [{status: 200, json: null}, {state: 'MALFORMED', httpStatus: 200}],
    [{status: 200, json: {diagnostics: null}}, {state: 'MALFORMED', httpStatus: 200}],
  ];
  for (const [response, expected] of cases) {
    const {placementWindow} = await fetchNodeServiceDiagnostics(NODE_1_ADDRESS, 'node-1',
      {...PLACEMENT_FETCH_OPTIONS, fetchHttpJson: async () => response});
    assert.equal(placementWindow.state, expected.state);
    for (const [key, value] of Object.entries(expected)) assert.equal(placementWindow[key], value);
    assert.equal(Object.hasOwn(placementWindow, 'windows'), false, 'a failed sample has no window');
  }
  const thrown = await fetchNodeServiceDiagnostics(NODE_1_ADDRESS, 'node-1', {
    ...PLACEMENT_FETCH_OPTIONS, fetchHttpJson: async () => {
      throw new Error('ECONNRESET');
    }});
  assert.deepEqual(thrown.placementWindow, {state: 'UNREACHABLE', error: 'ECONNRESET'});
});

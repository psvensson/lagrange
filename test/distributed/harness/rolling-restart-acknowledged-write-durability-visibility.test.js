import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ConfigurationManager} from '../../../src/config/configuration-manager.js';
import {LoggingService} from '../../../src/logging/logging-service.js';
import {PartitionService} from '../../../src/partition/partition-service.js';
import {QueryExecutor} from '../../../src/query/query-executor.js';
import {decodeTypedRowSet} from '../../../src/query/sql-value-codec.js';
import {materializeAndPresentRowObjects} from
  '../../../src/query/sql-value-presentation.js';
import {SQLParser} from '../../../src/query/sql-parser.js';
import {DistributedWriteCoordinator} from
  '../../../src/query/distributed/distributed-write-coordinator.js';
import {createAdminQueryResultMessageEnvelope} from
  '../../../src/admin/admin-query-result-message-envelope.js';
import {buildAdminWriteReceipt} from '../../../src/admin/admin-write-receipt.js';
import {buildDurableCommitWitness} from
  '../../../src/partition/partition-write-kernel.js';
import {buildDeliveryEnvelope} from
  '../../../src/transport/transport-semantic-outcome.js';
import {createMockSystemCache} from
  '../../query/query-executor-test-support.js';
import {createVirtualNetwork} from './virtual-network.js';
import {applyCommandThroughApplicationOwner} from
  '../../partition/partition-service-test-support.js';
import {connectRaftRsNetwork} from '../../test-helpers/raft-rs-network-host.js';
import {LoadGenerator} from './load-generator.js';
import {
  assertAcknowledgedWritesVisibleOnReachableNodes,
} from './acknowledged-write-visibility.js';
import {withFoundingStamp} from '../../partition/partition-founding-stamp.js';
import {resumeFixtureParticipantAdmission} from
  '../../test-helpers/participant-transaction-fixture.js';

import {createCommittedServeEligibilityOwner} from '../../control-plane/serve-eligibility-test-support.js';
const FAILED_RUN_IDS = Object.freeze([
  'bench-9fc36d55-8126-4f3d-ad77-c3fd1c151d5d-412',
  'bench-9fc36d55-8126-4f3d-ad77-c3fd1c151d5d-414',
  'bench-9fc36d55-8126-4f3d-ad77-c3fd1c151d5d-416',
  'bench-9fc36d55-8126-4f3d-ad77-c3fd1c151d5d-418',
  'bench-9fc36d55-8126-4f3d-ad77-c3fd1c151d5d-420',
]);
const ACCEPTING_NODE_ID = '9c847442-605f-44c9-86dd-34d7d40484b3';
const RESTARTING_NODE_ID = '2623e7e1-d6e3-4ab6-8d9c-7ed95cd83b03';
const FAILED_READ_NODE_ID = 'b01ff99f-167b-4c1b-b879-2bb0af6fee56';
const OTHER_NODE_IDS = Object.freeze([
  ACCEPTING_NODE_ID,
  RESTARTING_NODE_ID,
  '8b6ebd73-ff2c-4b98-a1d2-7a8d8beff77f',
  'c60a00c6-88ec-4e7d-b7ff-e39a201f61bf',
]);
const FAST = Object.freeze({
  visibilityTimeoutMs: 20,
  visibilityPollIntervalMs: 1,
});
const RUN13_PARTITION_ID = 'benchmark_events-p1';
const RUN13_NODE_IDS = Object.freeze([FAILED_READ_NODE_ID, ...OTHER_NODE_IDS]);
const RUN13_RECOVERY_SEED = 13;
// One election window no replica reaches: the accepting node's port campaigns
// explicitly, so leadership is deterministic.
const RUN13_ELECTION_WINDOW_MS = 100000;
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayFind = Function.call.bind(Array.prototype.find);
const arrayMap = Function.call.bind(Array.prototype.map);
const stringIncludes = Function.call.bind(String.prototype.includes);

function createEndToEndPartition() {
  return new PartitionService(withFoundingStamp({
    partitionId: 'user_load_logs-p1',
    tableId: 'user_load_logs',
    tableName: 'user_load_logs',
    replicaId: 'user_load_logs-p1-r9c847',
    replicaIds: ['user_load_logs-p1-r9c847'],
    nodeId: ACCEPTING_NODE_ID,
    systemTableCache: {
      getAll: () => [],
      get: () => null,
      filter: () => [],
    },
    schema: {
      columns: [
        {name: 'log_id', type: 'TEXT', primaryKey: true},
        {name: 'timestamp', type: 'INTEGER'},
        {name: 'level', type: 'TEXT'},
        {name: 'node_id', type: 'TEXT'},
        {name: 'message', type: 'TEXT'},
        {name: 'created_at', type: 'INTEGER'},
      ],
    },
    dbPath: ':memory:',
  }));
}

function createEndToEndCoordinator(partition) {
  const partitionId = partition.partitionId;
  const queryExecutor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: createMockSystemCache([partitionId]),
    messageRouter: {
      deliver: async (_address, request) =>
        buildDeliveryEnvelope(
          {acknowledged: true},
          await partition.handleRemoteQuery(request),
        ),
    },
  });
  return new DistributedWriteCoordinator({
    partitionResolver: {
      resolvePartitionForKey: () => partitionId,
    },
    queryExecutor,
    getTablePartitions: () => [{
      partition_id: partitionId,
      partition_key_start: null,
      partition_key_end: null,
    }],
    getTableInfo: () => ({
      primaryKey: partition.tableName === 'user_load_logs' ?
        'log_id' :
        'event_id',
    }),
    maxRetries: 0,
  });
}

function createRun13Partition(nodeId, dbPath) {
  return new PartitionService(withFoundingStamp({
    partitionId: RUN13_PARTITION_ID,
    tableId: 'benchmark_events',
    tableName: 'benchmark_events',
    replicaId: `benchmark_events-p1-${nodeId}`,
    replicaIds: [`benchmark_events-p1-${nodeId}`],
    nodeId,
    schema: {
      columns: [
        {name: 'event_id', type: 'TEXT', primaryKey: true},
        {name: 'payload', type: 'TEXT'},
      ],
    },
    dbPath,
  }));
}

function buildRun13Command(id, index) {
  const operationId = `run13-accepted-${index}`;
  return {
    type: 'INSERT',
    entryId: `run13-entry-${index}`,
    operationId,
    idempotencyKey: operationId,
    sql: 'INSERT INTO benchmark_events (event_id, payload) VALUES (?, ?)',
    params: [id, `payload-${index}`],
  };
}

function createLocalPartitionReadNode(partition) {
  return {
    id: partition.nodeId,
    isReachable: async () => true,
    query: async (sql) => {
      const result = await partition.handleRemoteQuery({sql, params: []});
      if (result.success !== true) {
        throw new Error(result.error || 'local partition read failed');
      }
      const decoded = decodeTypedRowSet(result.rowSet);
      return {
        rows: materializeAndPresentRowObjects(decoded.columns, decoded.rows),
        readAuthorityWitnesses: [result.readAuthorityWitness],
      };
    },
  };
}

function createRun13Receipt(id, command, entry, acknowledgedAtMs) {
  const durableCommitWitness = buildDurableCommitWitness({
    partitionId: RUN13_PARTITION_ID,
    leaderNodeId: ACCEPTING_NODE_ID,
    leaderReplicaId: ACCEPTING_NODE_ID,
    logEntry: {...entry, data: command},
  });
  const writeReceipt = buildAdminWriteReceipt({
    operationId: command.operationId,
    idempotencyKey: command.idempotencyKey,
    participantResults: [{
      success: true,
      partitionId: RUN13_PARTITION_ID,
      acceptingNodeId: ACCEPTING_NODE_ID,
      acknowledgedAtMs,
      durableCommitWitness,
    }],
  });
  return {
    id,
    gatewayNodeId: ACCEPTING_NODE_ID,
    receivedAtMs: acknowledgedAtMs,
    ...writeReceipt,
    acceptingNodeId: ACCEPTING_NODE_ID,
    acknowledgedAtMs,
  };
}

async function initializeRun13Partitions(tempDir) {
  const partitions = new Map();
  for (const nodeId of RUN13_NODE_IDS) {
    const partition = createRun13Partition(
      nodeId,
      path.join(tempDir, `${nodeId}.db`),
    );
    await partition.initialize();
    partitions.set(nodeId, partition);
  }
  return partitions;
}

// The simulated quorum's committed entries reach each partition through the
// production application-transaction owner, under a group of their own so
// they never touch the applied state of the partition's own consensus group.
const RUN13_SIMULATED_GROUP_ID = 'run13-simulated-quorum';

// The leader's own empty entry for its term carries no write.
function isRun13Write(command) {
  return typeof command?.entryId === 'string';
}

function wireRun13CommitApplication(host, partitions, dropAppliedNodeId) {
  for (const nodeId of RUN13_NODE_IDS) {
    let appliedIndex = 0;
    host.onCommitted(nodeId, ({term, command}) => {
      const partition = partitions.get(nodeId);
      if (partition && nodeId !== dropAppliedNodeId && isRun13Write(command)) {
        appliedIndex += 1;
        applyCommandThroughApplicationOwner({
          database: partition.db,
          groupId: RUN13_SIMULATED_GROUP_ID,
          index: appliedIndex,
          term,
          command,
          applyCommittedEntry: (committed) =>
            partition.applyCommittedEntry(committed),
        });
      }
    });
  }
}

// Every replica's commit index reaches the last accepted entry, and its
// application committed every accepted entry at the leader's index.
function assertRun13RecoveryBarrier(host, acceptedEntries) {
  const expectedIndex = acceptedEntries[acceptedEntries.length - 1].index;
  for (const nodeId of RUN13_NODE_IDS) {
    assert.equal(
      host.commitIndex(nodeId),
      expectedIndex,
      `${nodeId} crossed the committed-log recovery barrier`,
    );
    const committed = new Map(arrayMap(host.committedEntries(nodeId),
      (entry) => [entry.index, entry]));
    for (const accepted of acceptedEntries) {
      assert.equal(
        committed.get(accepted.index)?.command?.entryId,
        accepted.command.entryId,
        `${nodeId} has durable committed entry ${accepted.index}`,
      );
    }
  }
}

async function acceptRun13Writes(host, net) {
  const commands = arrayMap(FAILED_RUN_IDS, buildRun13Command);
  for (const command of commands) host.propose(ACCEPTING_NODE_ID, command);
  await host.runUntil(net.now() + 300);
  const leaderCommitted = host.committedEntries(ACCEPTING_NODE_ID);
  const receipts = [];
  const acceptedEntries = [];
  for (let index = 0; index < commands.length; index++) {
    const entry = arrayFind(leaderCommitted, (committed) =>
      committed.command?.entryId === commands[index].entryId);
    assert.ok(entry, `accepted entry ${index + 1} committed`);
    acceptedEntries.push(entry);
    receipts.push(createRun13Receipt(
      FAILED_RUN_IDS[index],
      commands[index],
      entry,
      net.now() + index,
    ));
  }
  return {receipts, acceptedEntries};
}

async function cleanupRun13Resources(partitions, host, tempDir) {
  for (const partition of partitions.values()) await partition.shutdown();
  host.dispose();
  fs.rmSync(tempDir, {recursive: true, force: true});
}

async function runRealRaftRun13({dropAppliedNodeId = null} = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-run13-'));
  const net = createVirtualNetwork({seed: RUN13_RECOVERY_SEED});
  const host = connectRaftRsNetwork(net, RUN13_NODE_IDS, {
    partitionId: RUN13_PARTITION_ID,
    electionMinMs: RUN13_ELECTION_WINDOW_MS,
  });
  const partitions = await initializeRun13Partitions(tempDir);
  wireRun13CommitApplication(host, partitions, dropAppliedNodeId);
  try {
    host.start();
    host.campaign(ACCEPTING_NODE_ID);
    await host.runUntil(200);
    assert.equal(host.isLeader(ACCEPTING_NODE_ID), true);

    await partitions.get(RESTARTING_NODE_ID).shutdown();
    partitions.delete(RESTARTING_NODE_ID);
    host.stop(RESTARTING_NODE_ID);
    const {receipts, acceptedEntries} = await acceptRun13Writes(host, net);

    const restartedPartition = createRun13Partition(
      RESTARTING_NODE_ID,
      path.join(tempDir, `${RESTARTING_NODE_ID}.db`),
    );
    await restartedPartition.initialize();
    partitions.set(RESTARTING_NODE_ID, restartedPartition);
    host.restart(RESTARTING_NODE_ID);
    await host.runUntil(net.now() + 500);
    assertRun13RecoveryBarrier(host, acceptedEntries);

    return {
      acknowledgedWrites: {
        tableName: 'benchmark_events',
        idColumn: 'event_id',
        ids: [...FAILED_RUN_IDS],
        receipts,
      },
      nodes: arrayMap(RUN13_NODE_IDS, (nodeId) =>
        createLocalPartitionReadNode(partitions.get(nodeId))),
      cleanup: () => cleanupRun13Resources(partitions, host, tempDir),
    };
  } catch (error) {
    await cleanupRun13Resources(partitions, host, tempDir);
    throw error;
  }
}

function buildAcknowledgedWrites({witnessed = true} = {}) {
  return {
    tableName: 'benchmark_events',
    idColumn: 'event_id',
    ids: [...FAILED_RUN_IDS],
    receipts: arrayMap(FAILED_RUN_IDS, (id, index) => {
      const operationId = `write-${index}`;
      const acknowledgedAtMs = 1785630280000 + index;
      const durableCommitWitness = witnessed ? {
        partitionId: 'benchmark_events-p1',
        leaderNodeId: ACCEPTING_NODE_ID,
        leaderReplicaId: 'benchmark_events-p1-r2',
        term: 8,
        logIndex: 412 + index,
        entryId: `entry-${index}`,
        operationId,
        idempotencyKey: operationId,
      } : null;
      return {
        id,
        gatewayNodeId: ACCEPTING_NODE_ID,
        receivedAtMs: acknowledgedAtMs,
        acceptingNodeId: ACCEPTING_NODE_ID,
        acknowledgedAtMs,
        operationId,
        idempotencyKey: operationId,
        successfulParticipantCount: 1,
        witnessedParticipantCount: witnessed ? 1 : 0,
        commitWitnessComplete: witnessed,
        missingCommitWitnessPartitions:
          witnessed ? [] : ['benchmark_events-p1'],
        durableCommitWitnesses:
          durableCommitWitness ? [durableCommitWitness] : [],
        participantReceipts: [{
          partitionId: 'benchmark_events-p1',
          acceptingNodeId: ACCEPTING_NODE_ID,
          acknowledgedAtMs,
          durableCommitWitness,
          complete: witnessed,
        }],
      };
    }),
  };
}

function createNode(nodeId, visibleIds, calls, {throws = false} = {}) {
  return {
    id: nodeId,
    isReachable: async () => true,
    query: async () => {
      calls.push(nodeId);
      if (throws) {
        throw new Error(`read authority unavailable on ${nodeId}`);
      }
      return {
        rows: arrayMap(visibleIds, (id) => ({ack_id: id})),
        readAuthorityWitnesses: [{
          state: 'observed',
          partitionId: 'benchmark_events-p1',
          servingNodeId: nodeId,
          servingReplicaId: `benchmark_events-p1-${nodeId}`,
          term: 8,
          role: 'leader',
          observedAtMs: Date.now(),
        }],
      };
    },
  };
}

async function captureVisibilityFailure(acknowledgedWrites, nodes) {
  try {
    await assertAcknowledgedWritesVisibleOnReachableNodes(
      acknowledgedWrites,
      nodes,
      FAST,
    );
  } catch (error) {
    return error;
  }
  assert.fail('expected acknowledged-write visibility verification to fail');
}

describe('rolling-restart acknowledged-write durability and visibility', () => {
  it('binds a real INSERT identity through partition, coordinator, admin, ' +
    'and acknowledged-write ledger', async () => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({
      node: {id: ACCEPTING_NODE_ID},
    });
    LoggingService.getInstance().initialize({level: 'error'});
    const partition = createEndToEndPartition();
    await partition.initialize();
    partition.role = 'leader';
    partition.isLeader = true;
    await resumeFixtureParticipantAdmission(partition);
    const coordinator = createEndToEndCoordinator(partition);
    const gateway = {
      id: ACCEPTING_NODE_ID,
      query: async (sql) => {
        const ast = new SQLParser(sql).parse();
        const plan = coordinator.createWritePlan(ast);
        const result = await coordinator.executePlan(plan);
        return createAdminQueryResultMessageEnvelope('query-1', result);
      },
    };
    const run = new LoadGenerator([gateway], {
      opsPerSec: 20,
      duration: 80,
      operations: ['INSERT'],
      trackAcknowledgedWrites: true,
    }).start();
    try {
      await run.waitComplete();
      const acknowledgedWrites = run.getAcknowledgedWrites();
      assert.ok(acknowledgedWrites.receipts.length > 0);
      for (const receipt of acknowledgedWrites.receipts) {
        assert.equal(receipt.commitWitnessComplete, true);
        assert.equal(receipt.successfulParticipantCount, 1);
        const participant = receipt.participantReceipts[0];
        assert.equal(participant.acceptingNodeId, ACCEPTING_NODE_ID);
        assert.equal(
          participant.durableCommitWitness.operationId,
          receipt.operationId,
        );
        assert.equal(
          participant.durableCommitWitness.idempotencyKey,
          receipt.idempotencyKey,
        );
        assert.ok(participant.durableCommitWitness.entryId.length > 0);
      }
    } finally {
      run.cancel();
      await partition.shutdown();
      ConfigurationManager.resetInstance();
      LoggingService.resetInstance();
    }
  });

  it('replays run13 through real Raft quorum and guarded restart catch-up',
    async () => {
      const scenario = await runRealRaftRun13();
      try {
        const visibility = await assertAcknowledgedWritesVisibleOnReachableNodes(
          scenario.acknowledgedWrites,
          scenario.nodes,
          FAST,
        );
        assert.equal(visibility.classification, 'visible_everywhere');
        assert.equal(visibility.verified, true);
        assert.equal(visibility.nodeObservations.length, RUN13_NODE_IDS.length);
        assert.equal(
          arrayFind(visibility.nodeObservations,
            (observation) => observation.nodeId === RESTARTING_NODE_ID,
          ).state,
          'visible',
        );
        assert.equal(
          visibility.receipts[0].durableCommitWitnesses[0].leaderNodeId,
          ACCEPTING_NODE_ID,
        );
      } finally {
        await scenario.cleanup();
      }
    });

  it('fails red when a committed replica stops applying the accepted entries',
    async () => {
      const scenario = await runRealRaftRun13({
        dropAppliedNodeId: FAILED_READ_NODE_ID,
      });
      try {
        const error = await captureVisibilityFailure(
          scenario.acknowledgedWrites,
          scenario.nodes,
        );
        const visibility = error.acknowledgedWriteVisibility;
        assert.equal(
          visibility.classification,
          'durable_replica_catchup_failure',
        );
        assert.deepEqual(
          arrayFind(visibility.nodeObservations,
            (observation) => observation.nodeId === FAILED_READ_NODE_ID,
          ).missingIds,
          FAILED_RUN_IDS,
        );
        assert.equal(
          arrayFind(visibility.nodeObservations,
            (observation) => observation.nodeId === RESTARTING_NODE_ID,
          ).state,
          'visible',
        );
      } finally {
        await scenario.cleanup();
      }
    });

  it('reproduces run13 and inspects every node after b01ff reports all five ' +
    'writes missing', async () => {
    const calls = [];
    const nodes = [
      createNode(FAILED_READ_NODE_ID, [], calls),
      ...arrayMap(OTHER_NODE_IDS, (nodeId) =>
        createNode(nodeId, FAILED_RUN_IDS, calls)),
    ];

    const error = await captureVisibilityFailure(
      buildAcknowledgedWrites(),
      nodes,
    );
    const visibility = error.acknowledgedWriteVisibility;

    assert.deepEqual(
      new Set(calls),
      new Set([FAILED_READ_NODE_ID, ...OTHER_NODE_IDS]),
      'the first missing-node observation must not short-circuit later nodes',
    );
    assert.equal(
      visibility.classification,
      'durable_replica_catchup_failure',
    );
    assert.equal(visibility.lossDetected, true);
    assert.equal(visibility.verified, false);
    assert.equal(
      visibility.receipts[0].acceptingNodeId,
      ACCEPTING_NODE_ID,
    );
    assert.deepEqual(
      arrayFind(visibility.nodeObservations,
        (observation) => observation.nodeId === FAILED_READ_NODE_ID,
      ).missingIds,
      FAILED_RUN_IDS,
    );
    assert.equal(
      arrayFilter(visibility.nodeObservations,
        (observation) => observation.state === 'visible',
      ).length,
      OTHER_NODE_IDS.length,
    );
  });

  it('classifies absent-everywhere writes without a witness as an ' +
    'acknowledgment-before-durability breach', async () => {
    const calls = [];
    const nodes = arrayMap(OTHER_NODE_IDS, (nodeId) =>
      createNode(nodeId, [], calls));
    const error = await captureVisibilityFailure(
      buildAcknowledgedWrites({witnessed: false}),
      nodes,
    );

    assert.equal(
      error.acknowledgedWriteVisibility.classification,
      'acknowledged_before_durable_commit',
    );
    assert.deepEqual(
      error.acknowledgedWriteVisibility.unwitnessedIds,
      FAILED_RUN_IDS,
    );
  });

  it('rejects a receipt when any successful participant lacks evidence',
    async () => {
      const acknowledgedWrites = buildAcknowledgedWrites();
      const receipt = acknowledgedWrites.receipts[0];
      receipt.successfulParticipantCount = 2;
      receipt.commitWitnessComplete = false;
      receipt.missingCommitWitnessPartitions = ['benchmark_events-p2'];
      receipt.participantReceipts.push({
        partitionId: 'benchmark_events-p2',
        acceptingNodeId: 'node-p2',
        acknowledgedAtMs: receipt.acknowledgedAtMs,
        durableCommitWitness: null,
        complete: false,
      });
      const calls = [];
      const error = await captureVisibilityFailure(
        acknowledgedWrites,
        [createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls)],
      );

      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'durable_commit_witness_missing',
      );
      assert.deepEqual(
        error.acknowledgedWriteVisibility.unwitnessedIds,
        [FAILED_RUN_IDS[0]],
      );
    });

  it('prioritizes missing durability evidence over a blind read authority',
    async () => {
      const blindNode = {
        id: ACCEPTING_NODE_ID,
        isReachable: async () => true,
        query: async () => ({
          rows: arrayMap(FAILED_RUN_IDS, (id) => ({ack_id: id})),
          readAuthorityWitnesses: [],
        }),
      };
      const error = await captureVisibilityFailure(
        buildAcknowledgedWrites({witnessed: false}),
        [blindNode],
      );

      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'durable_commit_witness_missing',
      );
    });

  it('rejects a non-empty acknowledged ledger without durable receipts',
    async () => {
      const calls = [];
      const error = await captureVisibilityFailure({
        tableName: 'benchmark_events',
        idColumn: 'event_id',
        ids: [...FAILED_RUN_IDS],
      }, [createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls)]);

      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'durable_commit_witness_missing',
      );
      assert.deepEqual(
        error.acknowledgedWriteVisibility.unwitnessedIds,
        FAILED_RUN_IDS,
      );
    });

  it('rejects a forged complete receipt when the acceptor is not its leader',
    async () => {
      const acknowledgedWrites = buildAcknowledgedWrites();
      acknowledgedWrites.receipts[0].participantReceipts[0].acceptingNodeId =
        FAILED_READ_NODE_ID;
      const calls = [];
      const error = await captureVisibilityFailure(
        acknowledgedWrites,
        [createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls)],
      );

      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'durable_commit_witness_missing',
      );
      assert.deepEqual(
        error.acknowledgedWriteVisibility.unwitnessedIds,
        [FAILED_RUN_IDS[0]],
      );
    });

  it('rejects forged complete receipts with invalid Raft positions',
    async () => {
      const acknowledgedWrites = buildAcknowledgedWrites();
      acknowledgedWrites.receipts[0]
        .participantReceipts[0].durableCommitWitness.term = -1;
      acknowledgedWrites.receipts[1]
        .participantReceipts[0].durableCommitWitness.logIndex = 0;
      const calls = [];
      const error = await captureVisibilityFailure(
        acknowledgedWrites,
        [createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls)],
      );

      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'durable_commit_witness_missing',
      );
      assert.deepEqual(
        error.acknowledgedWriteVisibility.unwitnessedIds,
        FAILED_RUN_IDS.slice(0, 2),
      );
    });

  it('rejects forged receipts with blank identities or negative acceptance time',
    async () => {
      const blankIdentityWrites = buildAcknowledgedWrites();
      const blankParticipant = blankIdentityWrites.receipts[0]
        .participantReceipts[0];
      blankParticipant.partitionId = ' ';
      blankParticipant.acceptingNodeId = ' ';
      blankParticipant.durableCommitWitness.partitionId = ' ';
      blankParticipant.durableCommitWitness.leaderNodeId = ' ';
      blankParticipant.durableCommitWitness.leaderReplicaId = ' ';
      blankParticipant.durableCommitWitness.entryId = ' ';
      const negativeTimestampWrites = buildAcknowledgedWrites();
      negativeTimestampWrites.receipts[1]
        .participantReceipts[0].acknowledgedAtMs = -1;
      const calls = [];

      for (const [acknowledgedWrites, expectedId] of [
        [blankIdentityWrites, FAILED_RUN_IDS[0]],
        [negativeTimestampWrites, FAILED_RUN_IDS[1]],
      ]) {
        const error = await captureVisibilityFailure(
          acknowledgedWrites,
          [createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls)],
        );
        assert.equal(
          error.acknowledgedWriteVisibility.classification,
          'durable_commit_witness_missing',
        );
        assert.deepEqual(
          error.acknowledgedWriteVisibility.unwitnessedIds,
          [expectedId],
        );
      }
    });

  it('stays oracle blind when visible rows have malformed read authority',
    async () => {
      const malformedAuthorityNode = {
        id: ACCEPTING_NODE_ID,
        isReachable: async () => true,
        query: async () => ({
          rows: arrayMap(FAILED_RUN_IDS, (id) => ({ack_id: id})),
          readAuthorityWitnesses: [{
            state: 'observed',
            partitionId: '',
            servingNodeId: '',
            servingReplicaId: '',
            term: -1,
            observedAtMs: -1,
          }],
        }),
      };
      const error = await captureVisibilityFailure(
        buildAcknowledgedWrites(),
        [malformedAuthorityNode],
      );

      assert.equal(error.acknowledgedWriteVisibility.oracleBlind, true);
      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'read_authority_witness_missing',
      );
    });

  it('stays oracle blind for whitespace-only read authority identities',
    async () => {
      const blankAuthorityNode = {
        id: ACCEPTING_NODE_ID,
        isReachable: async () => true,
        query: async () => ({
          rows: arrayMap(FAILED_RUN_IDS, (id) => ({ack_id: id})),
          readAuthorityWitnesses: [{
            state: 'observed',
            partitionId: ' ',
            servingNodeId: ' ',
            servingReplicaId: ' ',
            term: 1,
            observedAtMs: 1,
          }],
        }),
      };
      const error = await captureVisibilityFailure(
        buildAcknowledgedWrites(),
        [blankAuthorityNode],
      );

      assert.equal(error.acknowledgedWriteVisibility.oracleBlind, true);
      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'read_authority_witness_missing',
      );
    });

  it('rejects read authority from a partition unrelated to the durable commit',
    async () => {
      const unrelatedAuthorityNode = {
        id: ACCEPTING_NODE_ID,
        isReachable: async () => true,
        query: async () => ({
          rows: arrayMap(FAILED_RUN_IDS, (id) => ({ack_id: id})),
          readAuthorityWitnesses: [{
            state: 'observed',
            partitionId: 'unrelated-p2',
            servingNodeId: ACCEPTING_NODE_ID,
            servingReplicaId: 'unrelated-p2-replica',
            term: 1,
            observedAtMs: 1,
          }],
        }),
      };
      const error = await captureVisibilityFailure(
        buildAcknowledgedWrites(),
        [unrelatedAuthorityNode],
      );

      assert.equal(error.acknowledgedWriteVisibility.oracleBlind, true);
      assert.deepEqual(
        error.acknowledgedWriteVisibility.requiredReadAuthorityPartitionIds,
        [RUN13_PARTITION_ID],
      );
      assert.equal(
        error.acknowledgedWriteVisibility.classification,
        'read_authority_witness_missing',
      );
    });

  it('distinguishes a durable but unreadable node from clean partial ' +
    'visibility', async () => {
    const calls = [];
    const nodes = [
      createNode(FAILED_READ_NODE_ID, [], calls, {throws: true}),
      createNode(ACCEPTING_NODE_ID, FAILED_RUN_IDS, calls),
    ];
    const error = await captureVisibilityFailure(
      buildAcknowledgedWrites(),
      nodes,
    );

    assert.equal(
      error.acknowledgedWriteVisibility.classification,
      'durable_read_authority_unavailable',
    );
    assert.equal(error.acknowledgedWriteVisibility.oracleBlind, true);
    assert.equal(
      arrayFind(error.acknowledgedWriteVisibility.nodeObservations,
        (observation) => observation.nodeId === FAILED_READ_NODE_ID,
      ).state,
      'unreadable',
    );
  });

  it('retains retry errors after a clean missing read and stays oracle blind',
    async () => {
      let queryCount = 0;
      const unstableNode = {
        id: FAILED_READ_NODE_ID,
        isReachable: async () => true,
        query: async () => {
          queryCount++;
          if (queryCount > 1) {
            throw new Error('route authority retryable');
          }
          return {
            rows: [],
            readAuthorityWitnesses: [{
              state: 'observed',
              partitionId: 'benchmark_events-p1',
              servingNodeId: FAILED_READ_NODE_ID,
              servingReplicaId: 'benchmark_events-p1-b01ff',
              term: 8,
              role: 'follower',
              observedAtMs: Date.now(),
            }],
          };
        },
      };
      const error = await captureVisibilityFailure(
        buildAcknowledgedWrites(),
        [unstableNode],
      );
      const observation = error.acknowledgedWriteVisibility.nodeObservations[0];

      assert.equal(observation.state, 'unreadable');
      assert.match(observation.queryError, /route authority retryable/);
      assert.equal(observation.missingIds.length, FAILED_RUN_IDS.length);
      assert.equal(observation.attempts[0].state, 'missing');
      assert.equal(observation.attempts.at(-1).state, 'unreadable');
      assert.equal(error.acknowledgedWriteVisibility.oracleBlind, true);
    });

  it('accepts full contiguous split-child read-authority witnesses when a write-time ' +
    'parent partition has retired, and fails closed on every incomplete/unsplit/gapped ' +
    'negative control with an accurate diagnostic message', async () => {
    const tableName = 'tbl_split_verify';
    const parentId = 'tbl-split-p1';
    const leftId = 'tbl-split-p1_left';
    const rightId = 'tbl-split-p1_right';
    const ackIds = ['ack-pre-split-1', 'ack-post-split-2'];
    const makeReceipt = (id, partitionId, index) => ({
      id,
      operationId: `op-${id}`,
      idempotencyKey: `idem-${id}`,
      commitWitnessComplete: true,
      successfulParticipantCount: 1,
      witnessedParticipantCount: 1,
      missingCommitWitnessPartitions: [],
      durableCommitWitnesses: [{
        partitionId,
        leaderNodeId: ACCEPTING_NODE_ID,
        leaderReplicaId: `${partitionId}-r1`,
        term: 5,
        logIndex: 10 + index,
        entryId: `entry-${id}`,
        operationId: `op-${id}`,
        idempotencyKey: `idem-${id}`,
      }],
      participantReceipts: [{
        partitionId,
        acceptingNodeId: ACCEPTING_NODE_ID,
        acknowledgedAtMs: Date.now(),
        complete: true,
        durableCommitWitness: {
          partitionId,
          leaderNodeId: ACCEPTING_NODE_ID,
          leaderReplicaId: `${partitionId}-r1`,
          term: 5,
          logIndex: 10 + index,
          entryId: `entry-${id}`,
          operationId: `op-${id}`,
          idempotencyKey: `idem-${id}`,
        },
      }],
    });
    const acknowledgedWrites = {
      tableName,
      idColumn: 'id',
      ids: ackIds,
      receipts: [
        makeReceipt(ackIds[0], parentId, 0),
        makeReceipt(ackIds[1], rightId, 1),
      ],
    };
    const witnessFor = (nodeId, partitionId) => ({
      state: 'observed',
      partitionId,
      servingNodeId: nodeId,
      servingReplicaId: `${partitionId}-${nodeId}`,
      term: 8,
      role: 'leader',
      currentTermApplied: true,
      observedAtMs: Date.now(),
    });
    const makeSplitNode = (nodeId, {witnessPartitions, partitionRows, topologyThrows = false}) => ({
      id: nodeId,
      isReachable: async () => true,
      query: async (sql) => {
        if (stringIncludes(sql, 'FROM partitions')) {
          if (topologyThrows) throw new Error('partitions table unavailable');
          return {rows: partitionRows};
        }
        if (stringIncludes(sql, 'FROM tables')) {
          return {rows: [{table_id: 'tbl-split', table_name: tableName}]};
        }
        return {
          rows: arrayMap(ackIds, (id) => ({ack_id: id})),
          readAuthorityWitnesses: arrayMap(witnessPartitions, (pId) => witnessFor(nodeId, pId)),
        };
      },
    });
    const contiguousChildren = [
      {
        partition_id: leftId,
        table_id: 'tbl-split',
        table_name: tableName,
        partition_key_start: null,
        partition_key_end: '-390',
        state: 'NORMAL',
      },
      {
        partition_id: rightId,
        table_id: 'tbl-split',
        table_name: tableName,
        partition_key_start: '-390',
        partition_key_end: null,
        state: 'NORMAL',
      },
    ];

    // Positive control: retired parent replaced by contiguous _left + _right, both witnessed
    const positiveNodes = [
      makeSplitNode('node-a', {
        witnessPartitions: [leftId, rightId],
        partitionRows: contiguousChildren,
      }),
      makeSplitNode('node-b', {
        witnessPartitions: [leftId, rightId],
        partitionRows: contiguousChildren,
      }),
    ];
    const verified = await assertAcknowledgedWritesVisibleOnReachableNodes(
      acknowledgedWrites,
      positiveNodes,
      FAST,
    );
    assert.equal(verified.verified, true);
    assert.equal(verified.classification, 'visible_everywhere');
    assert.deepEqual(
      new Set(verified.requiredReadAuthorityPartitionIds),
      new Set([leftId, rightId]),
    );

    // Negative control 1: split complete, but node only witnesses _left (missing _right)
    const missingChildErr = await captureVisibilityFailure(acknowledgedWrites, [
      makeSplitNode('node-a', {
        witnessPartitions: [leftId],
        partitionRows: contiguousChildren,
      }),
    ]);
    assert.equal(
      missingChildErr.acknowledgedWriteVisibility.classification,
      'read_authority_witness_missing',
    );
    assert.match(missingChildErr.message, /read-authority witness/i);
    assert.doesNotMatch(missingChildErr.message, /missing durable commit witness/i);

    // Negative control 2: parent is STILL active (NORMAL), missing from witnesses -> fail closed
    const stillActiveParentErr = await captureVisibilityFailure(acknowledgedWrites, [
      makeSplitNode('node-a', {
        witnessPartitions: [leftId, rightId],
        partitionRows: [
          {
            partition_id: parentId,
            table_id: 'tbl-split',
            table_name: tableName,
            partition_key_start: null,
            partition_key_end: null,
            state: 'NORMAL',
          },
          ...contiguousChildren,
        ],
      }),
    ]);
    assert.equal(
      stillActiveParentErr.acknowledgedWriteVisibility.classification,
      'read_authority_witness_missing',
    );

    // Negative control 3: active split ranges have a gap ([null, -390) and [-200, null))
    const gappedRangeErr = await captureVisibilityFailure(acknowledgedWrites, [
      makeSplitNode('node-a', {
        witnessPartitions: [leftId, rightId],
        partitionRows: [
          contiguousChildren[0],
          {...contiguousChildren[1], partition_key_start: '-200'},
        ],
      }),
    ]);
    assert.equal(
      gappedRangeErr.acknowledgedWriteVisibility.classification,
      'read_authority_witness_missing',
    );

    // Negative control 4: topology query throws / empty -> fail closed
    const unreadableTopoErr = await captureVisibilityFailure(acknowledgedWrites, [
      makeSplitNode('node-a', {
        witnessPartitions: [leftId, rightId],
        partitionRows: [],
        topologyThrows: true,
      }),
    ]);
    assert.equal(
      unreadableTopoErr.acknowledgedWriteVisibility.classification,
      'read_authority_witness_missing',
    );
  });
});

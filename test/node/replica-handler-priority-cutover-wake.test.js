import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {TABLES} from '../../src/constants/tables.js';
import {
  INITIAL_PARTITION_IDS,
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_SQL as SQL,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
  ensureMembershipRecoveryTables,
} from '../../src/partition/partition-membership-recovery-store.js';
import {
  participantCutoverPauseOf,
  raiseParticipantCutoverPause,
  resumeParticipantCutoverAdmission,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_REASON,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {createInProcessMockTransport} from '../test-helpers/replica-handler-identity-fixture.js';
import {
  currentResumeRequest,
  recoveryService,
  settleOwnerTurns,
} from '../test-helpers/participant-release-recovery-harness.js';
import {
  resetFixtureSingletons,
  settle,
  shutdownAll,
  startLeader,
} from '../test-helpers/participant-transaction-fixture.js';

function insertDurableUnpublishedRecovery(db, partitionId) {
  ensureMembershipRecoveryTables(db);
  db.prepare(SQL.INSERT_RECOVERY).run(
    'dec-durable-1',
    'entry-durable-1',
    partitionId,
    'cfg-1',
    2,
    '101',
    `${partitionId}-r9`,
    1000,
    'dead-node-9',
    1,
    '102',
    `${partitionId}-r10`,
    2000,
    'live-node-2',
    1,
    10,
    1,
  );
}

async function openHostedLeader(handler, service) {
  handler.localServices.set(service.replicaId, service);
  const request = await currentResumeRequest(handler, service);
  const outcome = await resumeParticipantCutoverAdmission(handler, service, request);
  assert.equal(outcome, OUTCOME.RESUMED, `${service.partitionId} must start genuinely OPEN`);
  assert.equal(participantCutoverPauseOf(service), null,
    `${service.partitionId} cutover pause must be cleared before measurement`);
}

async function drivePriorityCutoverAndMeasure(t, setupHosted, afterInitialDrain) {
  resetFixtureSingletons();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'priority-cutover-wake-'));
  t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
  const clock = new VirtualTimeSource({startMs: 1000});
  const transport = createInProcessMockTransport();
  const servicesP1Id = INITIAL_PARTITION_IDS[TABLES.SERVICES];
  const txP1Id = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];

  const {leader: servicesLeader} = await startLeader({
    tableName: TABLES.SERVICES,
    schema: getSchemaByTableName(TABLES.SERVICES),
    replicaId: 'services-p1-r1',
    timeSource: clock,
  }, servicesP1Id);
  const {leader: txLeader} = await startLeader({
    tableName: TABLES.SQL_TRANSACTIONS,
    schema: getSchemaByTableName(TABLES.SQL_TRANSACTIONS),
    replicaId: 'sql_transactions-p1-r1',
    nodeId: servicesLeader.nodeId,
    timeSource: clock,
  }, txP1Id);
  const handler = new ReplicaHandler({
    nodeId: servicesLeader.nodeId,
    ownerIncarnation: 1,
    systemTableCache: servicesLeader.systemTableCache,
    cdcIntegrationService: {},
    createPartitionService: () => servicesLeader,
    messageRouter: transport,
    dataDir: directory,
    timeSource: clock,
  });
  handler.registerWithRouter(transport);
  handler.localServices.set(txLeader.replicaId, txLeader);
  handler.localServices.set(servicesLeader.replicaId, servicesLeader);

  const startedLeaders = [servicesLeader, txLeader];
  const restorers = [];
  const readStatusCounts = new Map();
  const recoveryCalls = new Map();
  const origRecover = handler.tryAutonomousPermanentMemberLossRecovery.bind(handler);
  handler.tryAutonomousPermanentMemberLossRecovery = async (leader, ...rest) => {
    const pid = leader?.partitionId;
    if (pid) recoveryCalls.set(pid, (recoveryCalls.get(pid) ?? 0) + 1);
    return origRecover(leader, ...rest);
  };
  try {
    const startOpenPriorityLeader = async (tableName, partitionId, replicaId) => {
      const {leader} = await startLeader({
        tableName,
        schema: getSchemaByTableName(tableName),
        replicaId,
        nodeId: servicesLeader.nodeId,
        timeSource: clock,
      }, partitionId);
      startedLeaders.push(leader);
      await openHostedLeader(handler, leader);
      readStatusCounts.set(partitionId, 0);
      recoveryCalls.set(partitionId, 0);
      const originalRaft = leader.raft;
      leader.raft = Object.create(originalRaft, {
        readStatus: {
          value: (...args) => {
            readStatusCounts.set(partitionId, readStatusCounts.get(partitionId) + 1);
            return originalRaft.readStatus(...args);
          },
        },
      });
      restorers.push(() => {
        leader.raft = originalRaft;
      });
      return leader;
    };
    const registerPausedPriorityService = (partitionId, replicaId) => {
      readStatusCounts.set(partitionId, 0);
      recoveryCalls.set(partitionId, 0);
      const svc = recoveryService({
        partitionId,
        replicaId,
        timeSource: clock,
        readStatus() {
          readStatusCounts.set(partitionId, readStatusCounts.get(partitionId) + 1);
          return null;
        },
      });
      raiseParticipantCutoverPause(svc, PARTICIPANT_RELEASE_REASON.HOST_RESTART);
      handler.localServices.set(svc.replicaId, svc);
      return svc;
    };

    const hosted = await setupHosted({startOpenPriorityLeader, registerPausedPriorityService});
    for (let wave = 0; wave < 4; wave += 1) {
      clock.advance(0);
      await settleOwnerTurns();
      await settle();
    }
    if (afterInitialDrain) afterInitialDrain(hosted);

    for (const key of readStatusCounts.keys()) readStatusCounts.set(key, 0);
    for (const key of recoveryCalls.keys()) recoveryCalls.set(key, 0);
    raiseParticipantCutoverPause(servicesLeader, PARTICIPANT_RELEASE_REASON.HOST_RESTART);
    handler.participantReleaseRecovery.wake(servicesP1Id, 0);
    const deadline = Date.now() + 5000;
    while (participantCutoverPauseOf(servicesLeader) !== null && Date.now() < deadline) {
      clock.advance(10);
      await settleOwnerTurns();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(participantCutoverPauseOf(servicesLeader), null,
      'services-p1 leader must complete CUT_OVER');
    for (let wave = 0; wave < 4; wave += 1) {
      clock.advance(0);
      await settleOwnerTurns();
      await settle();
    }
  } finally {
    for (const restore of restorers) restore();
    await handler.shutdown();
    await shutdownAll(...startedLeaders);
  }
  return {readStatusCounts, recoveryCalls};
}

test('priority cutover wakes paused and durable unpublished open priority partitions while skipping idle open ones', async (t) => {
  const nodesP1Id = INITIAL_PARTITION_IDS[TABLES.NODES];
  const tablesP1Id = INITIAL_PARTITION_IDS[TABLES.TABLES];
  const opsP1Id = INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS];

  const {readStatusCounts, recoveryCalls} = await drivePriorityCutoverAndMeasure(
    t,
    async ({startOpenPriorityLeader, registerPausedPriorityService}) => {
      registerPausedPriorityService(nodesP1Id, 'nodes-p1-r1');
      const durableUnpublishedP1 = await startOpenPriorityLeader(
        TABLES.TABLES, tablesP1Id, 'tables-p1-r1',
      );
      await startOpenPriorityLeader(
        TABLES.REPLICA_OPERATIONS, opsP1Id, 'replica_operations-p1-r1',
      );
      return {durableUnpublishedP1};
    },
    ({durableUnpublishedP1}) => {
      // Seed durable unpublished SQLite recovery debt without in-memory flag (restart shape).
      insertDurableUnpublishedRecovery(durableUnpublishedP1.db, tablesP1Id);
    },
  );

  assert.ok(readStatusCounts.get(nodesP1Id) >= 1,
    'paused priority partition MUST be woken on priority cutover progress');
  assert.ok(recoveryCalls.get(tablesP1Id) >= 1,
    'already-open priority partition with durable unpublished SQLite recovery MUST be woken');
  assert.equal(recoveryCalls.get(opsP1Id), 0,
    'idle already-open priority partition MUST NOT run recovery');
  assert.equal(readStatusCounts.get(opsP1Id), 1,
    'idle already-open priority partition must only be predicate-checked once, never reconciled');
});

test('priority cutover wakes already-open priority partition with unpersisted in-memory completed recovery', async (t) => {
  const partitionsP1Id = INITIAL_PARTITION_IDS[TABLES.PARTITIONS];
  const opsP1Id = INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS];

  const {recoveryCalls} = await drivePriorityCutoverAndMeasure(
    t,
    async ({startOpenPriorityLeader}) => {
      const unpersistedP1 = await startOpenPriorityLeader(
        TABLES.PARTITIONS, partitionsP1Id, 'partitions-p1-r1',
      );
      await startOpenPriorityLeader(
        TABLES.REPLICA_OPERATIONS, opsP1Id, 'replica_operations-p1-r1',
      );
      return {unpersistedP1};
    },
    ({unpersistedP1}) => {
      unpersistedP1.lastCompletedMembershipRecovery = {decisionId: 'dec-mem-1'};
      unpersistedP1.lastCompletedMembershipRecoveryPersisted = false;
    },
  );

  assert.ok(recoveryCalls.get(partitionsP1Id) >= 1,
    'already-open priority partition with unpersisted in-memory recovery MUST be woken');
});

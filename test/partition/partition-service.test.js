/**
 * Unit tests for PartitionService.
 * Tests SQLite-backed Raft group for data storage.
 * Requirements: 3.2, 3.3, 3.4, 3.5, 4.4
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {
  PartitionService,
  PartitionState,
  RaftRole,
  CDCOperation,
} from '../../src/partition/partition-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  PARTITION_SERVICE_INIT_STAGE,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {
  SYSTEM_TABLE_NAME,
  INITIAL_PARTITION_IDS,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  ControllableConsensusPort,
  createControllablePartitionService,
} from './partition-service-test-support.js';
import {
} from '../../src/raft/constants.js';
import {
  COLUMN,
  PARTICIPANT_COMMIT_OUTCOME,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
} from '../../src/partition/partition-constants.js';
import {
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
} from '../../src/control-plane/pressure-governor.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {
  CDC_TABLE,
  commitMessage,
  identityOf,
  prepareMessage,
  resumeFixtureParticipantAdmission,
  send,
  txMessage,
  beginMessage,
} from '../test-helpers/participant-transaction-fixture.js';
import {acknowledgingCdcSubscriber, settlePendingCdcDeliveries} from
  '../test-helpers/acknowledging-cdc-subscriber.js';
import {PARTITION_CDC_OBLIGATION_REASON} from
  '../../src/partition/partition-cdc-obligation-constants.js';
import {countCdcObligations} from '../../src/partition/partition-cdc-obligation-ledger.js';
import {buildPartitionWriteEntry} from '../../src/partition/partition-write-kernel.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';

const TEST_PARTITION_ID = 'partition-1';
const TEST_OWNER_NODE_ID = 'node-owner';
const TEST_OWNER_REPLICA_ID = 'replica-owner-row';
const TEST_LIVE_LEADER_REPLICA_ID = 'replica-live-leader';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({node: {id: 'test-node'}});
  const logger = LoggingService.getInstance();
  logger.initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});


test('PartitionService requests managed split evaluation from the local ' +
  'leader after user-table writes', async (t) => {
  const requests = [];
  const service = Object.create(PartitionService.prototype);
  Object.assign(service, {
    isLeader: true,
    partitionId: 'tbl-users-p1',
    tableName: 'users',
    // A replica carries its own clock; the debounce window is measured on it
    // rather than read from the host directly.
    timeSource: {now: () => Date.now()},
    managedSplitWriteActivityDebounceMs: 5000,
    lastManagedSplitWriteActivityAtMs: 0,
    sqlQueryEngine: {
      partitionSplitMergeManager: {
        requestEvaluation(context) {
          requests.push(context);
        },
      },
    },
  });

  service.requestManagedSplitEvaluationAfterWrite({
    type: PARTITION_SERVICE_OPERATION.QUERY,
    sql: 'INSERT INTO users (id) VALUES (?)',
  });
  service.requestManagedSplitEvaluationAfterWrite({
    type: PARTITION_SERVICE_OPERATION.INSERT,
  });

  t.same(
    requests,
    [{
      reasonCode: 'write_activity',
      tableName: 'users',
      partitionId: 'tbl-users-p1',
      partitionIds: ['tbl-users-p1'],
    }],
    'leader-local split trigger should be emitted once per debounce window',
  );
});

test('PartitionService takes its leader from its live raft status only: ' +
  'owner metadata and leader-role rows never seed it', async (t) => {
  const service = Object.create(PartitionService.prototype);
  service.partitionId = TEST_PARTITION_ID;
  service.replicaId = 'replica-local';
  service.systemTableCache = {
    filter(tableName, predicate) {
      if (tableName === TABLES.SERVICES) {
        return [{
          [COLUMN.PARTITION_ID]: TEST_PARTITION_ID,
          [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
          [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
          [COLUMN.NODE_ID]: TEST_OWNER_NODE_ID,
          [COLUMN.REPLICA_ID]: TEST_OWNER_REPLICA_ID,
          [COLUMN.RAFT_ROLE]: RaftRole.LEADER,
        }].filter(predicate);
      }
      if (tableName === TABLES.PARTITIONS) {
        return [{
          [COLUMN.PARTITION_ID]: TEST_PARTITION_ID,
          [COLUMN.LEADER_NODE_ID]: TEST_OWNER_NODE_ID,
        }].filter(predicate);
      }
      return [];
    },
  };
  const status = {outcome: 'CORE_OK', groupId: TEST_PARTITION_ID,
    replicaIdentity: 'replica-local', leaderId: null};
  service.raft = {readStatus: () => status};
  t.equal(service.readLiveRaftLeaderId(), null,
    'no live leader: the owner row and leader-role row name none');
  status.leaderId = TEST_LIVE_LEADER_REPLICA_ID;
  t.equal(service.readLiveRaftLeaderId(), TEST_LIVE_LEADER_REPLICA_ID,
    'the live raft leader is the leader');
});

test('PartitionService does not request managed split evaluation for ' +
  'system-table writes or non-leaders', async (t) => {
  const requests = [];
  const nonLeaderService = Object.create(PartitionService.prototype);
  Object.assign(nonLeaderService, {
    isLeader: false,
    partitionId: 'tbl-users-p1',
    tableName: 'users',
    managedSplitWriteActivityDebounceMs: 0,
    lastManagedSplitWriteActivityAtMs: 0,
    sqlQueryEngine: {
      partitionSplitMergeManager: {
        requestEvaluation(context) {
          requests.push(context);
        },
      },
    },
  });

  nonLeaderService.requestManagedSplitEvaluationAfterWrite({
    type: PARTITION_SERVICE_OPERATION.INSERT,
  });

  const systemService = Object.create(PartitionService.prototype);
  Object.assign(systemService, {
    isLeader: true,
    partitionId: INITIAL_PARTITION_IDS.SERVICES,
    tableName: SYSTEM_TABLE_NAME.SERVICES,
    managedSplitWriteActivityDebounceMs: 0,
    lastManagedSplitWriteActivityAtMs: 0,
    sqlQueryEngine: {
      partitionSplitMergeManager: {
        requestEvaluation(context) {
          requests.push(context);
        },
      },
    },
  });

  systemService.requestManagedSplitEvaluationAfterWrite({
    type: PARTITION_SERVICE_OPERATION.INSERT,
  });

  t.same(
    requests,
    [],
    'only user-table leaders may emit split evaluation triggers',
  );
});

test('PartitionService - constructor requires partitionId', async (t) => {
  t.throws(() => {
    new PartitionService(withFoundingStamp({tableId: 'test-table', replicaId: 'r1'}));
  }, /requires partitionId/);
});

test('PartitionService - constructor requires tableId', async (t) => {
  t.throws(() => {
    new PartitionService(withFoundingStamp({partitionId: 'p1', replicaId: 'r1'}));
  }, /requires tableId/);
});

test('PartitionService - constructor requires replicaId', async (t) => {
  t.throws(() => {
    new PartitionService(withFoundingStamp({partitionId: 'p1', tableId: 'test-table'}));
  }, /requires replicaId/);
});

test('PartitionService - initializes with in-memory database', async (t) => {
  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-1',
    tableId: 'test-table',
    replicaId: 'replica-1',
    nodeId: 'node-1',
    dbPath: ':memory:',
  }));

  await partition.initialize();

  t.equal(partition.initialized, true);
  t.equal(partition.partitionId, 'test-partition-1');
  t.equal(partition.tableId, 'test-table');
  t.equal(partition.replicaId, 'replica-1');
  // Single replica becomes leader immediately
  t.equal(partition.getRole(), RaftRole.LEADER);
  t.equal(partition.getState(), PartitionState.NORMAL);

  await partition.shutdown();
});

test('PartitionService - does not mutate legacy sql_transactions schemas in place during initialization',
  async (t) => {
    const LEGACY_SQL_TRANSACTIONS_SCHEMA = {
      tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      columns: [
        {name: 'transaction_id', type: 'TEXT', primaryKey: true},
        {name: 'session_id', type: 'TEXT', notNull: true},
        {name: 'status', type: 'TEXT', notNull: true},
        {name: 'created_at', type: 'INTEGER', notNull: true},
        {name: 'updated_at', type: 'INTEGER', notNull: true},
      ],
    };
    const CANONICAL_SQL_TRANSACTIONS_SCHEMA = {
      tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      columns: [
        {name: 'transaction_id', type: 'TEXT', primaryKey: true},
        {name: 'session_id', type: 'TEXT', notNull: true},
        {name: 'status', type: 'TEXT', notNull: true},
        {name: 'transaction_epoch', type: 'INTEGER'},
        {name: 'timeout_deadline', type: 'INTEGER'},
        {name: 'transaction_mode', type: 'TEXT', notNull: true},
        {name: 'participant_set_state', type: 'TEXT', notNull: true},
        {name: 'commit_mode', type: 'TEXT', notNull: true},
        {name: 'frozen_participant_count', type: 'INTEGER', notNull: true},
        {name: 'created_at', type: 'INTEGER', notNull: true},
        {name: 'updated_at', type: 'INTEGER', notNull: true},
      ],
    };
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'partition-service-sql-tx-'));
    const dbPath = path.join(tempDir, 'sql-transactions.db');

    const legacyPartition = new PartitionService(withFoundingStamp({
      partitionId: 'sql_transactions-p1',
      tableId: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      schema: LEGACY_SQL_TRANSACTIONS_SCHEMA,
      replicaId: 'sql_transactions-p1-r1',
      nodeId: 'node-1',
      dbPath,
    }));

    await legacyPartition.initialize();
    await legacyPartition.shutdown();

    const repairedPartition = new PartitionService(withFoundingStamp({
      partitionId: 'sql_transactions-p1',
      tableId: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
      schema: CANONICAL_SQL_TRANSACTIONS_SCHEMA,
      replicaId: 'sql_transactions-p1-r1',
      nodeId: 'node-1',
      dbPath,
    }));

    try {
      await repairedPartition.initialize();
      const columns = repairedPartition.db
        .prepare(`PRAGMA table_info(${SYSTEM_TABLE_NAME.SQL_TRANSACTIONS})`)
        .all()
        .map((column) => column.name);

      t.same(
        columns,
        ['transaction_id', 'session_id', 'status', 'created_at', 'updated_at'],
        'initialization must not perform in-place legacy column migrations on sql_transactions',
      );
    } finally {
      await repairedPartition.shutdown();
      fs.rmSync(tempDir, {recursive: true, force: true});
    }
  });

// Superseded by TX1 design revision 10, section 9.2: a COMMIT requires a
// PREPARED row (no one-phase COMMIT without PREPARE), absence answers
// UNKNOWN (never NOT_COMMITTED), and outcomes are keyed by (transactionId,
// participantId), not by session and epoch.
test('PartitionService - persists a participant commit outcome across restart, keyed by ' +
  'its identity; COMMIT requires PREPARED and absence is UNKNOWN', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'partition-outcome-'));
  const dbPath = path.join(tempDir, 'outcome.db');
  const buildPartition = () => new PartitionService(withFoundingStamp({
    partitionId: 'outcome-p1',
    tableId: 'outcome_rows',
    tableName: 'outcome_rows',
    schema: {
      tableName: 'outcome_rows',
      columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
    },
    replicaId: 'outcome-p1-r1',
    nodeId: 'node-1',
    systemTableCache: new SystemTableCache(),
    dbPath,
  }));
  const transaction = (transactionId, transactionEpoch) => identityOf(transactionId,
    {partitionId: 'outcome-p1', sessionId: 'committed-session', transactionEpoch});
  const outcomeOf = async (partition, identity) => {
    const answer = await send(partition,
      txMessage(PARTITION_SERVICE_OPERATION.TRANSACTION_OUTCOME, identity));
    return {outcome: answer.outcome, state: answer.state};
  };
  const committed = transaction('outcome-committed', 7);
  const first = buildPartition();
  await first.initialize();
  await resumeFixtureParticipantAdmission(first);
  await send(first, beginMessage(committed));
  const unprepared = await send(first, commitMessage(committed, 'f'.repeat(64)));
  const prepared = await send(first, prepareMessage(committed));
  const decided = await send(first, commitMessage(committed, prepared.preparedDigest));
  await first.shutdown();

  const restarted = buildPartition();
  try {
    await restarted.initialize();
    // A restart is a new admission lifetime; release recovery resumes it on
    // the durable origin the first lifetime enabled.
    await resumeFixtureParticipantAdmission(restarted);
    t.strictSame({unprepared: unprepared.failureCode, prepared: prepared.state,
      decided: decided.state}, {unprepared: 'participant_transaction_not_prepared',
      prepared: 'PREPARED', decided: 'COMMITTED'}, 'a COMMIT applies only to PREPARED');
    t.strictSame(await outcomeOf(restarted, committed),
      {outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED, state: 'COMMITTED'});
    t.strictSame(await outcomeOf(restarted, transaction('never-delivered', 7)),
      {outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN, state: 'ABSENT'},
      'absence is never NOT_COMMITTED');
    const next = transaction('outcome-next', 8);
    await send(restarted, beginMessage(next));
    t.strictSame(await outcomeOf(restarted, next),
      {outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN, state: 'ACTIVE'},
      'a committed transaction of the same session must not satisfy a new one');
    t.strictSame(await outcomeOf(restarted, committed),
      {outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED, state: 'COMMITTED'},
      'the prior transaction remains independently queryable by its identity');
    await send(restarted, txMessage(PARTITION_SERVICE_OPERATION.ROLLBACK, next));
  } finally {
    await restarted.shutdown();
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('PartitionService - suppresses lifecycle logs and emits stage callbacks', async (t) => {
  const stageEvents = [];
  const infoMessages = [];
  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'stage-partition-1',
    tableId: 'stage_table',
    tableName: 'stage_table',
    replicaId: 'stage-partition-1-r1',
    replicaIds: ['stage-partition-1-r1', 'stage-partition-1-r2', 'stage-partition-1-r3'],
    peerAddresses: [
      'node-1/partition/stage-partition-1-r1',
      'node-1/partition/stage-partition-1-r2',
      'node-1/partition/stage-partition-1-r3',
    ],
    nodeId: 'node-1',
    dbPath: ':memory:',
    suppressLifecycleLogs: true,
    onInitializationStage: (event) => stageEvents.push(event),
  }));
  partition.logger = {
    info: (message) => infoMessages.push(message),
    debug: () => {},
    warn: () => {},
    error: () => {},
  };

  await partition.initialize();

  const stageNames = stageEvents.map((event) => event.stage);
  t.equal(stageNames[0], PARTITION_SERVICE_INIT_STAGE.STARTING);
  t.ok(stageNames.includes(PARTITION_SERVICE_INIT_STAGE.OPENING_DB));
  t.ok(stageNames.includes(PARTITION_SERVICE_INIT_STAGE.JOINING_PEERS));
  t.ok(stageNames.includes(PARTITION_SERVICE_INIT_STAGE.JOINED_PEER));
  t.equal(
    stageNames[stageNames.length - 1],
    PARTITION_SERVICE_INIT_STAGE.READY,
  );
  t.equal(
    stageEvents.filter((event) =>
      event.stage === PARTITION_SERVICE_INIT_STAGE.JOINED_PEER,
    ).length,
    2,
    'should emit one JOINED_PEER event per peer',
  );

  t.notOk(infoMessages.includes(PARTITION_SERVICE_LOG_MSG.INITIALIZING));
  t.notOk(infoMessages.includes(PARTITION_SERVICE_LOG_MSG.JOINING_PEER_ADDRESS));
  t.notOk(infoMessages.includes(PARTITION_SERVICE_LOG_MSG.INITIALIZED));

  await partition.shutdown();
});

test(
  'PartitionService - leader change demotes local leader even without follower event',
  async (t) => {
    const systemTableCache = new SystemTableCache();
    const consensusPort = new ControllableConsensusPort();
    const partition = createControllablePartitionService({
      partitionId: 'leader-change-partition-1',
      tableId: 'leader_change_table',
      tableName: 'leader_change_table',
      replicaId: 'leader-change-partition-1-r1',
      replicaIds: [
        'leader-change-partition-1-r1',
        'leader-change-partition-1-r2',
        'leader-change-partition-1-r3',
      ],
      peerAddresses: [
        'node-1/partition/leader-change-partition-1-r1',
        'node-2/partition/leader-change-partition-1-r2',
        'node-3/partition/leader-change-partition-1-r3',
      ],
      nodeId: 'node-1',
      dbPath: ':memory:',
      suppressLifecycleLogs: true,
      deferElection: true,
      systemTableCache,
      cdcIntegrationService: {
        executeAuthoritativeSystemTableRead: async () => ({
          success: true,
          rows: [{}],
        }),
        updateSystemTableRow: async () => ({changes: 1}),
      },
    }, consensusPort);

    partition.isServicesLeaderAvailable = () => true;

    await partition.initialize();

    partition.role = RaftRole.LEADER;
    partition.isLeader = true;
    partition.leaderId = partition.replicaId;
    partition.persistedRole = RaftRole.LEADER;
    partition.pendingLeaderNodeUpdate = partition.nodeId;
    partition.persistedLeaderNodeId = partition.nodeId;
    const retryTimer = setTimeout(() => {}, 10000);
    partition.leaderNodeMutationHelper.retryTimer = retryTimer;

    consensusPort.emitLeaderChange(
      'node-2/partition/leader-change-partition-1-r2',
    );
    await partition.flushRoleUpdate();
    await Promise.resolve();

    t.equal(partition.role, RaftRole.FOLLOWER);
    t.equal(partition.isLeader, false);
    t.equal(
      partition.leaderId,
      'leader-change-partition-1-r2',
      'leader-change should normalize unified leader addresses to replica ids',
    );
    t.equal(partition.pendingRoleUpdate, null);
    t.equal(partition.persistedRole, RaftRole.FOLLOWER);
    t.equal(partition.pendingLeaderNodeUpdate, null);
    t.equal(partition.persistedLeaderNodeId, null);
    t.equal(partition.leaderNodeUpdateRetryTimer, null);

    await partition.shutdown();
  },
);

test(
  'PartitionService - routed writes go to the live raft leader whatever SERVICES says',
  async (t) => {
    const partitionId = 'live-leader-routing-partition-1';
    const localReplicaId = `${partitionId}-r1`;
    const newLeaderReplicaId = `${partitionId}-r4`;
    const liveLeaderAddress =
      `node-4/partition/${newLeaderReplicaId}`;
    const canonicalLeaderAddress =
      `node-4-relocated/partition/${newLeaderReplicaId}`;
    const systemTableCache = new SystemTableCache();
    const consensusPort = new ControllableConsensusPort();
    const partition = createControllablePartitionService({
      partitionId,
      tableId: 'live_leader_routing_table',
      tableName: 'live_leader_routing_table',
      replicaId: localReplicaId,
      replicaIds: [
        localReplicaId,
        `${partitionId}-r2`,
        `${partitionId}-r3`,
      ],
      peerAddresses: [
        `node-2/partition/${partitionId}-r2`,
        `node-3/partition/${partitionId}-r3`,
        `node-stale/partition/${newLeaderReplicaId}`,
      ],
      nodeId: 'node-1',
      dbPath: ':memory:',
      suppressLifecycleLogs: true,
      deferElection: true,
      systemTableCache,
    }, consensusPort);

    await partition.initialize();

    consensusPort.emitLeaderChange(liveLeaderAddress, liveLeaderAddress);
    await Promise.resolve();

    t.equal(
      partition.leaderId,
      newLeaderReplicaId,
      'leader transition should retain the normalized replica identity',
    );
    t.match(
      await partition.handleRemoteQuery({
        sql: 'INSERT INTO live_leader_routing_table (id) VALUES (?)',
        params: [1],
      }),
      {
        success: false,
        redirect: 'LEADER_REDIRECT',
        leaderAddress: liveLeaderAddress,
        partitionId,
      },
      'a routed write should use the matching unified live Raft leader while SERVICES lags',
    );

    systemTableCache.applySystemTableChange(
      TABLES.SERVICES,
      CDCOperation.UPSERT,
      {
        service_id: newLeaderReplicaId,
        service_type: SERVICE_TYPE.PARTITION,
        node_id: 'node-4-relocated',
        partition_id: partitionId,
        replica_id: newLeaderReplicaId,
        status: ReplicaStatus.ACTIVE,
        address: canonicalLeaderAddress,
        updated_at: Date.now(),
      },
    );

    t.equal(
      partition.resolveLeaderAddress(),
      liveLeaderAddress,
      'a SERVICES relocation row never moves the leader address: the live ' +
      'raft leader at its committed address answers',
    );

    systemTableCache.applySystemTableChange(
      TABLES.SERVICES,
      CDCOperation.DELETE,
      {
        service_id: newLeaderReplicaId,
        updated_at: Date.now() + 1,
      },
    );
    consensusPort.setLeaderObservation(
      `${partitionId}-r5`,
      `node-5/partition/${partitionId}-r5`,
    );

    t.equal(
      partition.resolveLeaderAddress(),
      `node-5/partition/${partitionId}-r5`,
      'the live status leader is the answer, whatever the cached leader id',
    );
    consensusPort.setLeaderObservation(null, null);
    t.throws(
      () => partition.resolveLeaderAddress(),
      /leader_address_no_leader/,
      'no live leader refuses typed NO_LEADER',
    );

    await partition.shutdown();
  },
);

test('PartitionService - leader mutation helper guards owner writes with observed row state',
  async (t) => {
    const systemTableCache = new SystemTableCache();
    systemTableCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, {
      [COLUMN.PARTITION_ID]: 'guarded-partition-1',
      [COLUMN.TABLE_ID]: 'guarded_table',
      [COLUMN.LEADER_NODE_ID]: 'node-1',
      [COLUMN.UPDATED_AT]: 77,
    });

    let capturedWhereClause = null;
    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'guarded-partition-1',
      tableId: 'guarded_table',
      tableName: 'guarded_table',
      replicaId: 'guarded-partition-1-r1',
      replicaIds: ['guarded-partition-1-r1'],
      nodeId: 'node-1',
      dbPath: ':memory:',
      suppressLifecycleLogs: true,
      systemTableCache,
      cdcIntegrationService: {
        executeAuthoritativeSystemTableRead: async () => ({
          success: true,
          rows: [{
            [COLUMN.PARTITION_ID]: 'guarded-partition-1',
            [COLUMN.TABLE_ID]: 'guarded_table',
            [COLUMN.LEADER_NODE_ID]: 'node-1',
            [COLUMN.UPDATED_AT]: 77,
          }],
        }),
        updateSystemTableRow: async (_tableName, whereClause) => {
          capturedWhereClause = whereClause;
          return {success: true};
        },
      },
    }));

    partition.isLeader = true;
    partition.isPartitionsLeaderAvailable = () => true;
    partition.leaderNodeMutationHelper.pendingValue = 'node-2';

    await partition.leaderNodeMutationHelper.flush();

    t.same(capturedWhereClause, {
      [COLUMN.PARTITION_ID]: 'guarded-partition-1',
      [COLUMN.LEADER_NODE_ID]: 'node-1',
      [COLUMN.UPDATED_AT]: 77,
    }, 'leader owner writes should include the observed owner-row guard fields');

    await partition.shutdown();
  });

test('PartitionService - flushes services role update when local services leader exists',
  async (t) => {
    const updates = [];
    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'services-p1',
      tableId: 'services',
      tableName: 'services',
      replicaId: 'services-p1-r1',
      replicaIds: ['services-p1-r1'],
      nodeId: 'node-1',
      dbPath: ':memory:',
      suppressLifecycleLogs: true,
      systemTableCache: new SystemTableCache(),
      cdcIntegrationService: {
        canWriteSystemTableLocally: (tableName) => tableName === SYSTEM_TABLE_NAME.SERVICES,
        executeAuthoritativeSystemTableRead: async () => ({
          success: true,
          rows: [{}],
        }),
        updateSystemTableRow: async (tableName, whereClause, data) => {
          updates.push({tableName, whereClause, data});
          return {success: true};
        },
      },
    }));

    partition.pendingRoleUpdate = RaftRole.LEADER;
    partition.persistedRole = null;

    const result = await partition.flushRoleUpdate();

    t.equal(result.reason, 'applied', 'should persist when the local services leader owns the write');
    t.equal(updates.length, 1, 'should issue one services-table write');
    t.equal(updates[0].tableName, SYSTEM_TABLE_NAME.SERVICES, 'should target services');
    t.same(updates[0].whereClause, {
      service_id: 'services-p1-r1',
      service_type: 'partition',
      partition_id: 'services-p1',
      replica_id: 'services-p1-r1',
      node_id: 'node-1',
    }, 'should fence the role write to the full replica identity');
    t.equal(
      updates[0].data?.raft_role,
      RaftRole.FOLLOWER,
      'canonical leader ownership should publish follower metadata only',
    );
    t.equal(partition.pendingRoleUpdate, null, 'should clear pending role after success');
    t.equal(partition.persistedRole, RaftRole.FOLLOWER, 'should track the published metadata role');

    await partition.shutdown();
  });

test('PartitionService - flushes partition leader update when local partitions leader exists',
  async (t) => {
    const updates = [];
    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'partitions-p1',
      tableId: 'partitions',
      tableName: 'partitions',
      replicaId: 'partitions-p1-r1',
      replicaIds: ['partitions-p1-r1'],
      nodeId: 'node-1',
      dbPath: ':memory:',
      suppressLifecycleLogs: true,
      systemTableCache: new SystemTableCache(),
      cdcIntegrationService: {
        canWriteSystemTableLocally: (tableName) =>
          tableName === SYSTEM_TABLE_NAME.PARTITIONS,
        executeAuthoritativeSystemTableRead: async () => ({
          success: true,
          rows: [{}],
        }),
        updateSystemTableRow: async (tableName, whereClause, data) => {
          updates.push({tableName, whereClause, data});
          return {success: true};
        },
      },
    }));

    partition.isLeader = true;
    partition.pendingLeaderNodeUpdate = 'node-1';
    partition.persistedLeaderNodeId = null;

    const result = await partition.flushLeaderNodeUpdate();

    t.equal(
      result.reason,
      'applied',
      'should persist when the local partitions leader owns the write',
    );
    t.equal(updates.length, 1, 'should issue one partitions-table write');
    t.equal(
      updates[0].tableName,
      SYSTEM_TABLE_NAME.PARTITIONS,
      'should target partitions',
    );
    t.same(updates[0].whereClause, {
      [COLUMN.PARTITION_ID]: 'partitions-p1',
    }, 'should update the local partitions owner row');
    t.equal(
      updates[0].data?.[COLUMN.LEADER_NODE_ID],
      'node-1',
      'should publish the elected leader node id',
    );
    t.equal(
      partition.pendingLeaderNodeUpdate,
      null,
      'pending leader update should clear after success',
    );
    t.equal(
      partition.persistedLeaderNodeId,
      'node-1',
      'persisted leader update should track the published owner metadata',
    );

    await partition.shutdown();
  });


test('PartitionService - creates table from schema', async (t) => {
  const schema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT', notNull: true},
      {name: 'value', type: 'INTEGER', defaultValue: 0},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-2',
    tableId: 'users',
    tableName: 'users',
    replicaId: 'replica-1',
    replicaIds: ['replica-1'], // Single replica becomes leader
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);

  // Single replica becomes leader immediately
  await Promise.resolve();

  // Verify table was created by inserting data
  const result = await partition.insertData('users', {
    id: 'user-1',
    name: 'Test User',
    value: 42,
  });

  t.equal(result.success, true);
  t.equal(result.changes, 1);

  await partition.shutdown();
});

test('PartitionService - executeQuery for SELECT', async (t) => {
  const schema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-3',
    tableId: 'items',
    tableName: 'items',
    replicaId: 'replica-1',
    replicaIds: ['replica-1'], // Single replica becomes leader
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);

  // Single replica becomes leader immediately
  await Promise.resolve();

  // Insert some data first
  await partition.insertData('items', {id: 'item-1', name: 'Item One'});
  await partition.insertData('items', {id: 'item-2', name: 'Item Two'});

  // Query the data
  const result = await partition.executeQuery('SELECT * FROM items');

  t.equal(result.success, true);
  t.equal(result.count, 2);
  t.equal(result.rows.length, 2);
  t.equal(result.partitionId, 'test-partition-3');

  await partition.shutdown();
});

test('PartitionService - repeated local reads reuse one database statement',
  async (t) => {
    const preparedSql = [];
    const executedParams = [];
    const db = {
      open: true,
      prepare(sql) {
        preparedSql.push(sql);
        return {
          all(...params) {
            executedParams.push(params);
            return [{node_id: params[0] || 'all'}];
          },
        };
      },
    };
    const partition = Object.create(PartitionService.prototype);
    Object.assign(partition, {
      initialized: true,
      partitionId: 'nodes-p1',
      db,
      logger: {debug() {}, error() {}},
    });

    const byNodeSql = 'SELECT * FROM nodes WHERE node_id = ?';
    const allNodesSql = 'SELECT * FROM nodes';
    await partition.executeLocalQuery(byNodeSql, ['node-a']);
    await partition.executeLocalQuery(byNodeSql, ['node-b']);
    await partition.executeLocalQuery(allNodesSql);
    await partition.executeLocalQuery(byNodeSql, ['node-c']);

    t.same(
      preparedSql,
      [byNodeSql, allNodesSql],
      'the database reuses its bounded prepared local read statements across queries',
    );
    t.same(
      executedParams,
      [['node-a'], ['node-b'], [], ['node-c']],
      'every execution rebinds the caller parameters',
    );
  });

test('PartitionService - updateData modifies records', async (t) => {
  const schema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'status', type: 'TEXT'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-4',
    tableId: 'tasks',
    tableName: 'tasks',
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  // Single replica becomes leader immediately
  await Promise.resolve();

  await partition.insertData('tasks', {id: 'task-1', status: 'pending'});

  const updateResult = await partition.updateData(
    'tasks',
    {id: 'task-1'},
    {status: 'completed'},
  );

  t.equal(updateResult.success, true);
  t.equal(updateResult.changes, 1);

  const selectResult = await partition.executeQuery(
    'SELECT status FROM tasks WHERE id = ?',
    ['task-1'],
  );

  t.equal(selectResult.rows[0].status, 'completed');

  await partition.shutdown();
});

test('PartitionService - deleteData removes records', async (t) => {
  const schema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'data', type: 'TEXT'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-5',
    tableId: 'records',
    tableName: 'records',
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  // Single replica becomes leader immediately
  await Promise.resolve();

  await partition.insertData('records', {id: 'rec-1', data: 'test'});
  await partition.insertData('records', {id: 'rec-2', data: 'test2'});

  const deleteResult = await partition.deleteData('records', {id: 'rec-1'});

  t.equal(deleteResult.success, true);
  t.equal(deleteResult.changes, 1);

  const selectResult = await partition.executeQuery('SELECT * FROM records');
  t.equal(selectResult.count, 1);
  t.equal(selectResult.rows[0].id, 'rec-2');

  await partition.shutdown();
});

test('PartitionService - generates CDC events on insert', async (t) => {
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-6',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  // Single replica becomes leader immediately
  await Promise.resolve();

  // A durable CDC event is delivered only on the owner's committed receipt.
  const subscriber = acknowledgingCdcSubscriber();
  const cdcEvents = subscriber.events;
  await partition.subscribeToCDCWithHandshake(subscriber);
  await settlePendingCdcDeliveries(partition);

  await partition.insertData(CDC_TABLE, {group_id: 'cdc-1', updated_at: 100});
  await settlePendingCdcDeliveries(partition);

  t.equal(cdcEvents.length, 1);
  t.equal(cdcEvents[0].operation, CDCOperation.INSERT);
  t.equal(cdcEvents[0].tableName, CDC_TABLE);
  t.equal(cdcEvents[0].sourcePartition, 'test-partition-6');
  // The delivery was accepted, not refused and held for redelivery: its
  // acknowledgement commits as CDC_DELIVERED and the ledger owes nothing.
  await partition.cdcDelivery.flushCdcAcknowledgements(
    PARTITION_CDC_OBLIGATION_REASON.DELIVERY_RETRY);
  await settlePendingCdcDeliveries(partition);
  t.same(countCdcObligations(partition.db), {owed: 0, delivered: 1},
    'the accepted insert event is committed delivered in the obligation ledger');

  await partition.shutdown();
});

// The durable recording rule (owner decision D2): a committed write owes a CDC
// obligation only on an internally propagated table. A user table owes none,
// even when its cached table policy asks for external CDC (a per-node cache is
// not replicated input), and neither does a non-propagated control table.
// Five committed writes to a partition's own table, then its ledger counts.
async function ledgerAfterFiveWrites(options, rowOf) {
  const partition = new PartitionService(withFoundingStamp({replicaIds: [options.replicaId],
    dbPath: ':memory:', systemTableCache: new SystemTableCache(), ...options}));
  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  for (let index = 0; index < 5; index += 1) {
    await partition.insertData(options.tableName, rowOf(index));
  }
  await settlePendingCdcDeliveries(partition);
  const facts = {rows: partition.db.prepare(
    `SELECT COUNT(*) AS c FROM ${options.tableName}`).get().c,
  ...countCdcObligations(partition.db)};
  await partition.shutdown();
  return facts;
}

test('PartitionService - a user table write records no CDC obligation, whatever its ' +
  'cached table policy asks', async (t) => {
  const facts = await ledgerAfterFiveWrites({partitionId: 'test-partition-cdc-user',
    tableId: 'tbl-benchmark', tableName: 'benchmark_events', replicaId: 'replica-1',
    schema: {columns: [{name: 'event_id', type: 'TEXT', primaryKey: true},
      {name: 'payload', type: 'INTEGER'}]},
    systemTableCache: {getAll: () => [], filter: () => [],
      get: (tableName, key) => (tableName === TABLES.TABLES && key === 'tbl-benchmark' ?
        {table_id: 'tbl-benchmark', table_name: 'benchmark_events',
          table_policies: JSON.stringify({externalCdcAllowed: true})} : null)}},
  (index) => ({event_id: `evt-${index}`, payload: index}));
  t.same(facts, {rows: 5, owed: 0, delivered: 0},
    'five committed user-table writes leave the ledger empty');
});

test('PartitionService - a non-propagated control table write records no CDC obligation',
  async (t) => {
    const facts = await ledgerAfterFiveWrites({partitionId: 'sql-write-operations-p1',
      tableId: TABLES.SQL_WRITE_OPERATIONS, tableName: TABLES.SQL_WRITE_OPERATIONS,
      replicaId: 'sql-write-operations-p1-r1',
      schema: {columns: [{name: 'operation_id', type: 'TEXT', primaryKey: true},
        {name: 'sql_text', type: 'TEXT'}]}},
    (index) => ({operation_id: `op-${index}`, sql_text: 'INSERT INTO b VALUES (...)'}));
    t.same(facts, {rows: 5, owed: 0, delivered: 0},
      'five committed sql_write_operations writes leave the ledger empty');
  });

test('PartitionService - generates CDC events on update', async (t) => {
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-7',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  // Single replica becomes leader immediately
  await Promise.resolve();

  await partition.insertData(CDC_TABLE, {group_id: 'cdc-1', updated_at: 100});

  // A durable CDC event is delivered only on the owner's committed receipt;
  // the setup write's owed event reaches the new subscriber first.
  const subscriber = acknowledgingCdcSubscriber();
  const cdcEvents = subscriber.events;
  await partition.subscribeToCDCWithHandshake(subscriber);
  await settlePendingCdcDeliveries(partition);
  cdcEvents.length = 0;

  await partition.updateData(CDC_TABLE, {group_id: 'cdc-1'}, {updated_at: 200});
  await settlePendingCdcDeliveries(partition);

  t.equal(cdcEvents.length, 1);
  t.equal(cdcEvents[0].operation, CDCOperation.UPDATE);

  await partition.shutdown();
});

test('PartitionService - suppresses CDC for no-op updates', async (t) => {
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-7-noop',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  await Promise.resolve();

  const cdcEvents = [];
  await partition.subscribeToCDCWithHandshake((events) => {
    cdcEvents.push(...events);
  });

  const updateResult = await partition.updateData(
    CDC_TABLE,
    {group_id: 'missing-row'},
    {updated_at: 999},
  );

  t.equal(updateResult.success, true);
  t.equal(updateResult.changes, 0, 'update should affect zero rows');
  t.equal(cdcEvents.length, 0, 'no-op update must not emit CDC');

  await partition.shutdown();
});

test('PartitionService - generates CDC events on delete', async (t) => {
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-8',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  // Single replica becomes leader immediately
  await Promise.resolve();

  await partition.insertData(CDC_TABLE, {group_id: 'cdc-1', updated_at: 100});

  // A durable CDC event is delivered only on the owner's committed receipt;
  // the setup write's owed event reaches the new subscriber first.
  const subscriber = acknowledgingCdcSubscriber();
  const cdcEvents = subscriber.events;
  await partition.subscribeToCDCWithHandshake(subscriber);
  await settlePendingCdcDeliveries(partition);
  cdcEvents.length = 0;

  await partition.deleteData(CDC_TABLE, {group_id: 'cdc-1'});
  await settlePendingCdcDeliveries(partition);

  t.equal(cdcEvents.length, 1);
  t.equal(cdcEvents[0].operation, CDCOperation.DELETE);
  // Verify DELETE CDC event contains the primary key from whereClause
  t.equal(cdcEvents[0].data.group_id, 'cdc-1', 'DELETE CDC event should contain primary key');

  await partition.shutdown();
});

test('PartitionService - generates CDC UPSERT events on upsert', async (t) => {
  // Bug: generateCDCEvent mapped UPSERT to CDCOperation.INSERT,
  // causing "INSERT on existing key" warnings in the system cache.
  // UPSERT operations must produce CDCOperation.UPSERT events so the
  // cache uses its UPSERT handler (insert-or-merge) without warnings.
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-upsert-cdc',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  await Promise.resolve();

  // Insert initial row
  await partition.upsertData(CDC_TABLE, {group_id: 'u1', updated_at: 10});

  // A durable CDC event is delivered only on the owner's committed receipt;
  // the setup write's owed event reaches the new subscriber first.
  const subscriber = acknowledgingCdcSubscriber();
  const cdcEvents = subscriber.events;
  await partition.subscribeToCDCWithHandshake(subscriber);
  await settlePendingCdcDeliveries(partition);
  cdcEvents.length = 0;

  // Upsert same key — should produce UPSERT, not INSERT
  await partition.upsertData(CDC_TABLE, {group_id: 'u1', updated_at: 20});
  await settlePendingCdcDeliveries(partition);

  t.equal(cdcEvents.length, 1);
  t.equal(
    cdcEvents[0].operation,
    CDCOperation.UPSERT,
    'UPSERT operation must produce CDCOperation.UPSERT, not INSERT',
  );
  t.equal(cdcEvents[0].data.group_id, 'u1');
  t.equal(cdcEvents[0].data.updated_at, 20, 'the event is the measured upsert, not the setup write');

  await partition.shutdown();
});

test('PartitionService - raw SQL INSERT OR REPLACE generates CDC UPSERT', async (t) => {
  // Bug: When INSERT OR REPLACE SQL arrives via the QUERY path,
  // the SQL parser detects it as INSERT (startsWith('INSERT')),
  // producing CDCOperation.INSERT instead of UPSERT.
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-partition-sql-upsert',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    systemTableCache: new SystemTableCache(),
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await resumeFixtureParticipantAdmission(partition);
  await Promise.resolve();

  // Insert initial row via raw SQL
  await partition.executeQuery(
    `INSERT OR REPLACE INTO ${CDC_TABLE} (group_id, updated_at) VALUES (?, ?)`,
    ['s1', 10],
  );

  // A durable CDC event is delivered only on the owner's committed receipt;
  // the setup write's owed event reaches the new subscriber first.
  const subscriber = acknowledgingCdcSubscriber();
  const cdcEvents = subscriber.events;
  await partition.subscribeToCDCWithHandshake(subscriber);
  await settlePendingCdcDeliveries(partition);
  cdcEvents.length = 0;

  // Upsert same key via raw SQL — should produce UPSERT, not INSERT
  await partition.executeQuery(
    `INSERT OR REPLACE INTO ${CDC_TABLE} (group_id, updated_at) VALUES (?, ?)`,
    ['s1', 20],
  );
  await settlePendingCdcDeliveries(partition);

  t.equal(cdcEvents.length, 1);
  t.equal(
    cdcEvents[0].operation,
    CDCOperation.UPSERT,
    'INSERT OR REPLACE SQL must produce CDCOperation.UPSERT',
  );
  t.equal(cdcEvents[0].data.updated_at, 20, 'the event is the measured upsert, not the setup write');

  await partition.shutdown();
});

test('PartitionService - raw SQL nested parenthesized DELETE preserves composite CDC key',
  async (t) => {
    const schema = {
      columns: [
        {name: 'service_id', type: 'TEXT'},
        {name: 'service_type', type: 'TEXT'},
        {name: 'node_id', type: 'TEXT'},
        {name: 'status', type: 'TEXT'},
      ],
    };

    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'test-partition-sql-delete-composite',
      tableId: 'services',
      tableName: 'services',
      replicaId: 'replica-1',
      replicaIds: ['replica-1'],
      schema,
      systemTableCache: new SystemTableCache(),
      dbPath: ':memory:',
    }));

    await partition.initialize();
    await resumeFixtureParticipantAdmission(partition);
    await Promise.resolve();

    await partition.executeQuery(
      'INSERT INTO services (service_id, service_type, node_id, status) ' +
        'VALUES (?, ?, ?, ?)',
      ['svc-1', 'partition', 'node-1', 'active'],
    );

    // A durable CDC event is delivered only on the owner's committed receipt;
    // the setup write's owed event reaches the new subscriber first.
    const subscriber = acknowledgingCdcSubscriber();
    const cdcEvents = subscriber.events;
    await partition.subscribeToCDCWithHandshake(subscriber);
    await settlePendingCdcDeliveries(partition);
    cdcEvents.length = 0;

    await partition.executeQuery(
      'DELETE FROM services WHERE (((service_id = ?) AND ' +
        '(service_type = ?)) AND (node_id = ?))',
      ['svc-1', 'partition', 'node-1'],
    );
    await settlePendingCdcDeliveries(partition);

    t.equal(cdcEvents.length, 1);
    t.equal(cdcEvents[0].operation, CDCOperation.DELETE);
    t.match(cdcEvents[0].data, {
      service_id: 'svc-1',
      service_type: 'partition',
      node_id: 'node-1',
    });
    // The DELETE CDC data also carries the origin write HLC so the downstream
    // tombstone fence is keyed on a globally-comparable, origin-stable version.
    t.type(cdcEvents[0].data.updated_at_hlc, 'string');
    t.ok(cdcEvents[0].data.updated_at_hlc.length > 0);

    await partition.shutdown();
  });

test('PartitionService - follower applyCommittedEntry must not emit CDC', async (t) => {
  // Bug: applyCommittedEntry generates CDC events on ALL replicas
  // (leader + followers). Only the leader should emit CDC events;
  // the leader already does so in applyWrite. Follower CDC events
  // cause duplicate cache updates and "INSERT on existing key" warnings.
  const schema = {
    columns: [
      {name: 'group_id', type: 'TEXT', primaryKey: true},
      {name: 'updated_at', type: 'INTEGER'},
    ],
  };

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'test-follower-cdc',
    tableId: CDC_TABLE,
    tableName: CDC_TABLE,
    replicaId: 'replica-1',
    replicaIds: ['replica-1'],
    schema,
    dbPath: ':memory:',
  }));

  await partition.initialize();
  await Promise.resolve();

  // Force to follower state to simulate a non-leader replica
  partition.role = 'follower';
  partition.isLeader = false;

  const cdcEvents = [];
  partition.subscribeToCDC((events) => {
    cdcEvents.push(...events);
  });

  // The committed entry reaches the application through the port; the
  // application decides CDC on this replica's own leadership state. The
  // entry is built by the write-entry owner, as every proposer builds it.
  const proposed = await turnChainValue(partition.raft.propose(buildPartitionWriteEntry({
    type: PARTITION_SERVICE_OPERATION.INSERT,
    sql: `INSERT INTO ${CDC_TABLE} (group_id, updated_at) VALUES (?, ?)`,
    params: ['f1', 42],
  }, {timestamp: Date.now(), proposedBy: 'other-replica'})));

  // Allow any async CDC generation to complete
  await Promise.resolve();

  t.equal(proposed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK,
    'the committed entry is applied on this replica');
  t.same(partition.db.prepare(`SELECT group_id, updated_at FROM ${CDC_TABLE}`).all(),
    [{group_id: 'f1', updated_at: 42}], 'its statement ran');
  t.equal(
    cdcEvents.length,
    0,
    'Follower must not emit CDC events from applyCommittedEntry',
  );

  await partition.shutdown();
});

test('PartitionService - transient CDC subscriber receives full multi-row affectedRows vector with monotonic sequenceNumbers',
  async (t) => {
    const schema = {
      columns: [
        {name: 'id', type: 'TEXT', primaryKey: true},
        {name: 'value', type: 'INTEGER'},
      ],
    };

    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'test-transient-multirow-cdc',
      tableId: 'tbl-items',
      tableName: 'items',
      replicaId: 'replica-1',
      replicaIds: ['replica-1'],
      schema,
      systemTableCache: new SystemTableCache(),
      dbPath: ':memory:',
    }));

    await partition.initialize();
    await resumeFixtureParticipantAdmission(partition);
    await Promise.resolve();

    await partition.insertData('items', {id: 'item-1', value: 10});
    await partition.insertData('items', {id: 'item-2', value: 20});

    const deliveredVectors = [];
    partition.subscribeToCDC((events) => deliveredVectors.push(events));

    await partition.executeQuery('UPDATE items SET value = value + 100 WHERE value >= ?', [10]);
    await settlePendingCdcDeliveries(partition);

    t.equal(deliveredVectors.length, 1, 'multi-row mutation delivers one complete vector');
    t.equal(deliveredVectors[0].length, 2, 'vector contains both affected rows');
    t.same(
      deliveredVectors[0].map((event) => ({id: event.data.id, value: event.data.value})),
      [{id: 'item-1', value: 110}, {id: 'item-2', value: 120}],
    );
    t.ok(
      Number.isSafeInteger(deliveredVectors[0][0].sequenceNumber) &&
      deliveredVectors[0][1].sequenceNumber === deliveredVectors[0][0].sequenceNumber + 1,
      'each event in the transient vector carries a strictly monotonic sequenceNumber',
    );

    await partition.shutdown();
  });

/**
 * Measured RED -> GREEN witness for permanent 2/4 Raft quorum-loss & voter
 * data-loss during autonomous membership recovery:
 *
 * Bug 1: Premature self-fence on recovery-intent apply while source is still in
 *        confState.voters, plus fail-closed missing/empty confState guard and
 *        prompt fencing once RemoveNode commits (or fence notice arrives).
 * Bug 2: Promoted recovery target SERVICES publication while source is still in
 *        confState.voters, durable-rejoin restoration & admission when SERVICES
 *        publication raced with crash, and startup cleanup-sweep protection for
 *        non-excluded committed Raft voters on disk.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  COLUMN,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {STORAGE_DEFAULT} from '../../src/storage/storage-constants.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {
  RaftRsPeerIdentityRegistry,
  deriveRaftRsPeerId,
} from '../../src/raft/raft-rs-peer-identity.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_FENCE_NOTICE_TYPE,
  PARTITION_MEMBERSHIP_RECOVERY_SQL as SQL,
  PARTITION_MEMBERSHIP_RECOVERY_TYPE,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
  createCommittedStatementOutcomeTable,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  applyPartitionMembershipRecoveryCommand,
  deriveCanonicalPeerIdString,
  ensureMembershipRecoveryTables,
  handleMembershipRecoveryFenceNotice,
  isLocalReplicaExcludedFenced,
  markLocalReplicaExcludedFence,
  reconcileLocalExcludedFenceAfterMembershipChange,
  recordPartitionMemberBinding,
} from '../../src/partition/partition-membership-recovery.js';
import {
  reconcileCompletedMembershipRecoveryPublications,
} from '../../src/node/replica-handler-membership-recovery-publication.js';
import {
  sweepRemovedReplicaCleanupDebt,
} from '../../src/node/replica-handler-removed-cleanup-sweep.js';
import {REPLICA_HANDLER_LOG_MSG} from '../../src/node/replica-handler-constants.js';
import {
  REPLICA_CLEANUP_ACQUIRE_OUTCOME,
} from '../../src/node/replica-cleanup-tombstone-owner.js';
import {
  REPLICA_CLEANUP_AUTHORITY_KIND,
} from '../../src/node/replica-cleanup-constants.js';
import {
  buildDurableRejoinPartitionRestorePlans,
} from '../../src/bootstrap/shared/durable-rejoin-partition-restore-planner.js';
import {
  DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE,
  assertDurableRejoinStorageAdmission,
} from '../../src/bootstrap/durable-rejoin-storage-admission.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  learnerRetirementToken,
} from '../../src/node/replica-learner-retirement-lifecycle.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {RAFT_OPERATION} from '../../src/raft/raft-operation-port-constants.js';

const PARTITION_ID = 'replica_operations-p1';
const REPLICA_A = 'replica_operations-p1-r1';
const REPLICA_B = 'replica_operations-p1-r2';
const REPLICA_C = 'replica_operations-p1-r3';
const REPLICA_D = 'replace-replica-da32a2e5';
const NODE_A = 'node-a';
const NODE_B = 'node-b';
const NODE_C = 'node-c';
const NODE_D = 'node-d';
const PEER_A = String(deriveRaftRsPeerId(REPLICA_A));
const PEER_B = String(deriveRaftRsPeerId(REPLICA_B));
const PEER_C = String(deriveRaftRsPeerId(REPLICA_C));
const PEER_D = String(deriveRaftRsPeerId(REPLICA_D));

function insertRecoveryFixtureRow(db, partitionId, rec) {
  db.prepare(SQL.INSERT_RECOVERY).run(
    rec.decisionId,
    rec.entryId,
    rec.partitionId ?? partitionId,
    rec.configurationKey ?? 'cfg-1',
    rec.membershipGenerationIndex ?? 10,
    String(rec.sourcePeerId),
    rec.sourceReplicaId,
    rec.sourceReplicaCreatedAt ?? 1000,
    rec.sourceNodeId,
    rec.sourceNodeBootIncarnation ?? 1,
    String(rec.targetPeerId),
    rec.targetReplicaId,
    rec.targetReplicaCreatedAt ?? 2000,
    rec.targetNodeId,
    rec.targetNodeBootIncarnation ?? 1,
    rec.committedLogIndex ?? 11,
    rec.committedTerm ?? 3,
  );
}

function createDurablePartitionDb(dbPath, {
  partitionId = PARTITION_ID,
  voters = [PEER_A, PEER_B, PEER_C],
  votersOutgoing = [],
  learners = [],
  recoveries = [],
  localFences = [],
} = {}) {
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  const db = new Database(dbPath);
  const store = new RaftRsDurableStore(db);
  store.putBootstrapAppliedState(partitionId, {
    voters: voters.map(String),
    votersOutgoing: votersOutgoing.map(String),
    learners: learners.map(String),
    learnersNext: [],
  }, {
    bootstrapIndex: '0',
    admissionIndex: '0',
    membershipGenerationIndex: '10',
  });
  const registry = new RaftRsPeerIdentityRegistry(db);
  for (const [replicaId, nodeId] of [
    [REPLICA_A, NODE_A],
    [REPLICA_B, NODE_B],
    [REPLICA_C, NODE_C],
  ]) {
    registry.registerReplica(replicaId);
    registry.recordCommittedNodeId(replicaId, nodeId);
  }
  createCommittedStatementOutcomeTable(db, partitionId);
  ensureMembershipRecoveryTables(db);
  for (const rec of recoveries) {
    insertRecoveryFixtureRow(db, partitionId, rec);
  }
  for (const fence of localFences) {
    markLocalReplicaExcludedFence({db, partitionId, replicaId: fence.sourceReplicaId}, fence);
  }
  return {db, store};
}

function makeFakeCache(tables) {
  const byTable = new Map(Object.entries(tables));
  return {
    getAll(tableName) {
      return [...(byTable.get(tableName) || [])];
    },
    get(tableName, key) {
      const rows = byTable.get(tableName) || [];
      return rows.find((row) =>
        row.service_id === key ||
        row.partition_id === key ||
        row.table_id === key ||
        row.node_id === key) ?? null;
    },
    filter(tableName, predicate) {
      return (byTable.get(tableName) || []).filter(predicate);
    },
    setRow(tableName, row) {
      const rows = byTable.get(tableName) || [];
      const idx = rows.findIndex((r) => r.service_id === row.service_id);
      if (idx >= 0) rows[idx] = row;
      else rows.push(row);
      byTable.set(tableName, rows);
    },
  };
}

test('Bug 1: applying recovery intent while source is still in confState.voters must NOT ' +
  'self-fence or tear down source; fencing activates only after RemoveNode commits or ' +
  'authoritative fence notice arrives', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-bug1-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));

  const dbPath = path.join(tmpDir, 'a.db');
  const {db, store} = createDurablePartitionDb(dbPath, {
    voters: [PEER_A, PEER_B, PEER_C],
  });
  t.after(() => {
    if (db.open) db.close();
  });

  // Bind source voter A in local metadata so validation passes on apply.
  recordPartitionMemberBinding(db, {
    replicaId: REPLICA_A,
    peerId: PEER_A,
    nodeId: NODE_A,
    nodeBootIncarnation: 1,
    replicaCreatedAt: 1000,
  });

  const durableBefore = RaftRsDurableStore.readDurableMetadataIn(db, PARTITION_ID);
  const configKey = raftRsConfStateKey(durableBefore.confState);
  const teardownCalls = [];
  const serviceA = {
    db,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_A,
    nodeId: NODE_A,
    isShutdown: false,
    excludedMemberGenerationFenced: false,
    getCommittedEntryKey: (cmd) => cmd.entryId,
    resolveCommittedWrite: () => {},
    rejectCommittedWrite: () => {},
    emit: () => {},
    onExcludedMemberFenced: async (svc, rec) => {
      teardownCalls.push({replicaId: svc.replicaId, decisionId: rec.decisionId});
    },
  };

  const cmd = {
    type: PARTITION_MEMBERSHIP_RECOVERY_TYPE,
    entryId: 'entry-rec-1',
    decisionId: 'dec-rec-1',
    partitionId: PARTITION_ID,
    configurationKey: configKey,
    membershipGenerationIndex: 10,
    sourcePeerId: PEER_A,
    sourceReplicaId: REPLICA_A,
    sourceReplicaCreatedAt: 1000,
    sourceNodeId: NODE_A,
    sourceNodeBootIncarnation: 1,
    targetPeerId: PEER_D,
    targetReplicaId: REPLICA_D,
    targetReplicaCreatedAt: 2000,
    targetNodeId: NODE_D,
    targetNodeBootIncarnation: 1,
    timestamp: '0000000001000-0000-node',
    proposedBy: REPLICA_B,
    proposedAt: 1000,
  };

  const afterCommit = [];
  applyPartitionMembershipRecoveryCommand(serviceA, {
    command: cmd,
    index: 11,
    term: 3,
    afterCommit: (cb) => afterCommit.push(cb),
    afterRollback: () => assert.fail('unexpected rollback'),
  });
  for (const cb of afterCommit) cb();
  await new Promise((resolve) => setTimeout(resolve, 20));

  // 1a. Source A is STILL in confState.voters -> MUST NOT self-fence or shut down!
  assert.equal(teardownCalls.length, 0,
    'source voter must NOT self-tear-down on recovery intent apply while still in voters');
  assert.equal(
    db.prepare(SQL.SELECT_LOCAL_FENCE).get(REPLICA_A),
    undefined,
    'no _partition_local_excluded_fences row may be written while source is still a voter',
  );
  assert.equal(isLocalReplicaExcludedFenced(serviceA), false,
    'isLocalReplicaExcludedFenced must be false while source is still in confState.voters');
  // Reopen check (simulating durable rejoin before RemoveNode commits).
  assert.equal(
    isLocalReplicaExcludedFenced({db, partitionId: PARTITION_ID, replicaId: REPLICA_A}),
    false,
    'reopened source voter must NOT be fenced on rejoin while still in confState.voters',
  );

  // 1b. Partitioned-source control: authoritative fence notice from leader (after leader
  //     committed RemoveNode) MUST STILL unconditionally fence even when local confState
  //     still lists the source!
  const dbPathB = path.join(tmpDir, 'b.db');
  const {db: dbB} = createDurablePartitionDb(dbPathB, {
    voters: [PEER_A, PEER_B, PEER_C],
  });
  t.after(() => {
    if (dbB.open) dbB.close();
  });
  const noticeCalls = [];
  const serviceB = {
    db: dbB,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_B,
    nodeId: NODE_B,
    isShutdown: false,
    onExcludedMemberFenced: async (svc, rec) => {
      noticeCalls.push({replicaId: svc.replicaId, decisionId: rec.decisionId});
    },
  };
  const noticeAns = await handleMembershipRecoveryFenceNotice(serviceB, {
    recovery: {
      decisionId: 'dec-rec-b',
      partitionId: PARTITION_ID,
      sourceReplicaId: REPLICA_B,
      sourcePeerId: PEER_B,
      sourceNodeId: NODE_B,
      sourceNodeBootIncarnation: 1,
      sourceReplicaCreatedAt: 1000,
      configurationKey: configKey,
      membershipGenerationIndex: 10,
    },
  });
  assert.equal(noticeAns.fenced, true);
  assert.equal(noticeCalls.length, 1);
  assert.equal(isLocalReplicaExcludedFenced(serviceB), true,
    'explicit fence notice must unconditionally fence partitioned source');

  // 1c. Once RemoveNode(A) commits locally (removing PEER_A from confState.voters),
  //     reconcileLocalExcludedFenceAfterMembershipChange persists the local fence,
  //     triggers onExcludedMemberFenced teardown, and isLocalReplicaExcludedFenced becomes true!
  const postRemoveConfState = {
    voters: [PEER_B, PEER_C, PEER_D],
    votersOutgoing: [],
    learners: [],
    learnersNext: [],
  };
  store.putBootstrapAppliedState(PARTITION_ID, postRemoveConfState, {
    bootstrapIndex: '0',
    admissionIndex: '0',
    membershipGenerationIndex: '12',
  });
  const fencedNow = reconcileLocalExcludedFenceAfterMembershipChange(
    serviceA, postRemoveConfState);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fencedNow, true,
    'RemoveNode membership change must trigger local fence reconciliation');
  assert.equal(teardownCalls.length, 1,
    'onExcludedMemberFenced must run once RemoveNode commits');
  assert.ok(db.prepare(SQL.SELECT_LOCAL_FENCE).get(REPLICA_A),
    'local fence row must be persisted once RemoveNode commits');
  assert.equal(
    isLocalReplicaExcludedFenced({db, partitionId: PARTITION_ID, replicaId: REPLICA_A}),
    true,
    'once RemoveNode removes source from confState.voters, source is fenced',
  );

  // 1d. Empty/missing confState control: must fail closed (false), never treat empty
  //     confState as proof that source was removed from voters.
  const dbPathEmpty = path.join(tmpDir, 'empty.db');
  const {db: dbEmpty} = createDurablePartitionDb(dbPathEmpty, {
    voters: [],
    recoveries: [{
      decisionId: 'dec-empty',
      entryId: 'entry-empty',
      sourcePeerId: PEER_A,
      sourceReplicaId: REPLICA_A,
      sourceNodeId: NODE_A,
      targetPeerId: PEER_D,
      targetReplicaId: REPLICA_D,
      targetNodeId: NODE_D,
    }],
  });
  t.after(() => {
    if (dbEmpty.open) dbEmpty.close();
  });
  assert.equal(
    isLocalReplicaExcludedFenced({db: dbEmpty, partitionId: PARTITION_ID, replicaId: REPLICA_A}),
    false,
    'empty confState must fail closed (not treat source as removed from voters)',
  );
});

test('Bug 2a: reconcileCompletedMembershipRecoveryPublications publishes promoted target ' +
  'SERVICES row while source is still in confState.voters without deleting source or ' +
  'sending fence notice', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-bug2a-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));

  const dbPath = path.join(tmpDir, 'leader.db');
  const {db} = createDurablePartitionDb(dbPath, {
    voters: [PEER_A, PEER_B, PEER_C, PEER_D],
    recoveries: [{
      decisionId: 'dec-pub-1',
      entryId: 'entry-pub-1',
      sourcePeerId: PEER_A,
      sourceReplicaId: REPLICA_A,
      sourceNodeId: NODE_A,
      sourceReplicaCreatedAt: 1000,
      targetPeerId: PEER_D,
      targetReplicaId: REPLICA_D,
      targetNodeId: NODE_D,
      targetReplicaCreatedAt: 2000,
    }],
  });
  t.after(() => {
    if (db.open) db.close();
  });

  const cache = makeFakeCache({
    [TABLES.SERVICES]: [
      {
        service_id: REPLICA_A,
        replica_id: REPLICA_A,
        partition_id: PARTITION_ID,
        node_id: NODE_A,
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
        raft_role: RAFT_ROLE.FOLLOWER,
        created_at: 1000,
      },
    ],
  });

  const mutations = [];
  const deletes = [];
  const fenceDeliveries = [];
  const gateway = {
    async submitMutation(sql, params) {
      mutations.push({sql, params});
      // Mirror upsert of target row into cache.
      cache.setRow(TABLES.SERVICES, {
        [COLUMN.SERVICE_ID]: REPLICA_D,
        replica_id: REPLICA_D,
        [COLUMN.PARTITION_ID]: PARTITION_ID,
        [COLUMN.NODE_ID]: NODE_D,
        [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
        [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
        [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER,
        [COLUMN.CREATED_AT]: 2000,
      });
      return {success: true, affectedRows: 1};
    },
    async deleteSystemTableRow(table, where) {
      deletes.push({table, where});
      return {success: true, affectedRows: 1};
    },
  };

  const fourVoterMembership = {
    kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
    voters: [PEER_A, PEER_B, PEER_C, PEER_D],
    learners: [],
    votersOutgoing: [],
    learnersNext: [],
    identities: {
      [PEER_A]: REPLICA_A,
      [PEER_B]: REPLICA_B,
      [PEER_C]: REPLICA_C,
      [PEER_D]: REPLICA_D,
    },
    term: 3,
    commitIndex: 12,
    appliedIndex: 12,
  };

  const leaderService = {
    db,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_B,
    nodeId: NODE_B,
    isShutdown: false,
    isLeader: true,
    lastCompletedMembershipRecovery: null,
    lastCompletedMembershipRecoveryPersisted: null,
    raft: {
      [RAFT_OPERATION.READ_COMMITTED_MEMBERSHIP]: async () => fourVoterMembership,
      readStatus: () => ({role: RAFT_ROLE.LEADER}),
    },
  };

  const handler = {
    nodeId: NODE_B,
    shuttingDown: false,
    systemTableCache: cache,
    controlPlaneSystemTableGateway: gateway,
    messageRouter: {
      deliver: async (address, payload) => {
        if (payload?.type === PARTITION_MEMBERSHIP_RECOVERY_FENCE_NOTICE_TYPE) {
          fenceDeliveries.push({address, payload});
        }
        return {transport: {deliveryState: 'delivered'}, answer: {success: true, fenced: true}};
      },
    },
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  };

  await reconcileCompletedMembershipRecoveryPublications(handler, leaderService);

  assert.equal(mutations.length, 1,
    'promoted target SERVICES row must be published even while source is still a voter');
  assert.equal(deletes.length, 0,
    'source SERVICES row must NOT be deleted while source is still in confState.voters');
  assert.equal(fenceDeliveries.length, 0,
    'notifyExcludedSourceFence must NOT be sent while source is still in confState.voters');
  assert.equal(leaderService.lastCompletedMembershipRecovery, null,
    'in-progress recovery must NOT overwrite lastCompletedMembershipRecovery');

  // Calling again after target row is ACTIVE in cache must NOT spin re-publishing.
  await reconcileCompletedMembershipRecoveryPublications(handler, leaderService);
  assert.equal(mutations.length, 1,
    'already-ACTIVE promoted target must not re-publish on subsequent ticks');
});

test('Bug 2b: unpublished promoted recovery target voter on disk is restored on rejoin, ' +
  'admitted when SERVICES row is null, and protected from startup cleanup sweep', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quorum-bug2b-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));

  const partDir = path.join(tmpDir, STORAGE_DEFAULT.PARTITIONS_DIRNAME, PARTITION_ID);
  const targetDbPath = path.join(partDir, `${REPLICA_D}.db`);
  const {db: targetDb} = createDurablePartitionDb(targetDbPath, {
    voters: [PEER_A, PEER_B, PEER_C, PEER_D],
    recoveries: [{
      decisionId: 'dec-rejoin-1',
      entryId: 'entry-rejoin-1',
      sourcePeerId: PEER_A,
      sourceReplicaId: REPLICA_A,
      sourceNodeId: NODE_A,
      sourceReplicaCreatedAt: 1000,
      targetPeerId: PEER_D,
      targetReplicaId: REPLICA_D,
      targetNodeId: NODE_D,
      targetReplicaCreatedAt: 2000,
    }],
  });
  targetDb.close();

  // Negative-control DBs in the same partition directory:
  // (1) Locally excluded-fenced voter -> must NOT be restored and MUST be sweepable.
  const fencedReplica = 'replace-replica-fenced01';
  const fencedPeer = deriveCanonicalPeerIdString(fencedReplica);
  const fencedDbPath = path.join(partDir, `${fencedReplica}.db`);
  const {db: fencedDb} = createDurablePartitionDb(fencedDbPath, {
    voters: [PEER_B, PEER_C, fencedPeer],
    localFences: [{
      decisionId: 'dec-fenced',
      partitionId: PARTITION_ID,
      sourceReplicaId: fencedReplica,
      sourcePeerId: fencedPeer,
      sourceNodeId: NODE_D,
    }],
  });
  fencedDb.close();

  // (2) Non-voter learner DB -> must NOT be restored and MUST be sweepable.
  const learnerReplica = 'replace-replica-learner01';
  const learnerPeer = deriveCanonicalPeerIdString(learnerReplica);
  const learnerDbPath = path.join(partDir, `${learnerReplica}.db`);
  const {db: learnerDb} = createDurablePartitionDb(learnerDbPath, {
    voters: [PEER_A, PEER_B, PEER_C],
    learners: [learnerPeer],
  });
  learnerDb.close();

  // (3) Voter DB with persisted startup removal tombstone -> MUST be sweepable.
  const tombstonedReplica = 'replace-replica-tomb01';
  const tombstonedPeer = deriveCanonicalPeerIdString(tombstonedReplica);
  const tombstonedDbPath = path.join(partDir, `${tombstonedReplica}.db`);
  const {db: tombDb} = createDurablePartitionDb(tombstonedDbPath, {
    voters: [PEER_B, PEER_C, tombstonedPeer],
  });
  tombDb.close();

  // (i) Durable rejoin planner: SERVICES has NO row for REPLICA_D, yet planner discovers
  //     and restores REPLICA_D with unpublishedRecoveryTargetVoter: true!
  const cache = makeFakeCache({
    [TABLES.PARTITIONS]: [{
      partition_id: PARTITION_ID,
      table_id: 'replica_operations',
      table_name: 'replica_operations',
      replication_factor: 3,
      leader_node_id: NODE_B,
      partition_key_start: null,
      partition_key_end: null,
    }],
    [TABLES.TABLES]: [{
      table_id: 'replica_operations',
      table_name: 'replica_operations',
      schema_definition: JSON.stringify({columns: [{name: 'operation_id', type: 'TEXT'}]}),
    }],
    [TABLES.SERVICES]: [
      {
        service_id: REPLICA_B,
        replica_id: REPLICA_B,
        partition_id: PARTITION_ID,
        node_id: NODE_B,
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
        raft_role: RAFT_ROLE.LEADER,
        created_at: 1000,
      },
    ],
  });

  const plans = buildDurableRejoinPartitionRestorePlans({
    systemTableCache: cache,
    nodeId: NODE_D,
    dataDir: tmpDir,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  });
  assert.equal(plans.length, 1,
    'rejoin planner must discover ONLY the unpublished promoted recovery target voter');
  assert.equal(plans[0].replicaId, REPLICA_D);
  assert.equal(plans[0].unpublishedRecoveryTargetVoter, true);
  assert.equal(plans[0].isJoiningExistingGroup, false);

  // (ii) Storage admission for unpublishedRecoveryTargetVoter:
  const makeStateMachine = (observation) => {
    const gateway = {
      readAuthoritativeRows: async () => (observation.available ?
        {success: true, rows: observation.row ? [observation.row] : []} :
        {success: false, error: 'unavailable'}),
    };
    return {
      controlPlaneSystemTableGateway: gateway,
      getControlPlaneSystemTableGateway: () => gateway,
    };
  };
  const planOptions = {
    ...plans[0],
    maxAuthorityObservationAttempts: 1,
    authorityObservationPollIntervalMs: 0,
  };
  // Admits when SERVICES row is null (leader not yet published).
  await assertDurableRejoinStorageAdmission(
    makeStateMachine({available: true, row: null}),
    planOptions,
  );
  // Admits when leader has published ACTIVE row in the meantime.
  await assertDurableRejoinStorageAdmission(
    makeStateMachine({
      available: true,
      row: {
        service_id: REPLICA_D,
        partition_id: PARTITION_ID,
        node_id: NODE_D,
        service_type: SERVICE_TYPE.PARTITION,
        status: SERVICE_STATUS.ACTIVE,
        raft_role: RAFT_ROLE.FOLLOWER,
        created_at: 2000,
      },
    }),
    planOptions,
  );
  // Refuses when authoritative row is REMOVED or FAILED.
  await assert.rejects(
    assertDurableRejoinStorageAdmission(
      makeStateMachine({
        available: true,
        row: {
          service_id: REPLICA_D,
          partition_id: PARTITION_ID,
          node_id: NODE_D,
          service_type: SERVICE_TYPE.PARTITION,
          status: ReplicaStatus.REMOVED,
          created_at: 2000,
        },
      }),
      planOptions,
    ),
    (err) => err?.code === 'DURABLE_REJOIN_REPLICA_AUTHORITATIVELY_GONE',
  );
  // Refuses when authoritative row has a learner retirement cleanup_token.
  await assert.rejects(
    assertDurableRejoinStorageAdmission(
      makeStateMachine({
        available: true,
        row: {
          service_id: REPLICA_D,
          partition_id: PARTITION_ID,
          node_id: NODE_D,
          service_type: SERVICE_TYPE.PARTITION,
          status: SERVICE_STATUS.ACTIVE,
          created_at: 2000,
          cleanup_token: learnerRetirementToken('op-1'),
        },
      }),
      planOptions,
    ),
    (err) => err?.code === 'DURABLE_REJOIN_PLACEMENT_RETIREMENT_OWNS_DISK',
  );
  // Refuses when services-p1 authority is unavailable.
  await assert.rejects(
    assertDurableRejoinStorageAdmission(
      makeStateMachine({available: false, row: null}),
      planOptions,
    ),
    (err) => err?.code === DURABLE_REJOIN_LIFECYCLE_AUTHORITY_UNAVAILABLE,
  );

  // (iii) Startup cleanup sweep: protects REPLICA_D (non-excluded committed voter, no
  //       tombstone) while still sweeping fenced, non-voter, and tombstoned DBs!
  const cleanedReplicas = [];
  const startupAuthorities = new Map([
    [tombstonedReplica, {
      kind: REPLICA_CLEANUP_AUTHORITY_KIND.CLEANUP,
      replicaId: tombstonedReplica,
      partitionId: PARTITION_ID,
      nodeId: NODE_D,
      ownerToken: 'tok-tomb',
    }],
  ]);
  const ownerStub = {
    resumePersistedAtStartup: async (authorities, {replicaId}) =>
      authorities.get(replicaId) ?? null,
    acquire: async ({replicaId, partitionId}) => ({
      outcome: REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED,
      authority: {
        kind: REPLICA_CLEANUP_AUTHORITY_KIND.CLEANUP,
        replicaId,
        partitionId,
        nodeId: NODE_D,
        ownerToken: `tok-${replicaId}`,
      },
    }),
    requireCurrent: async () => true,
    release: async () => true,
  };
  // (4) Live tracked service in handler.localServices (non-voter dummy DB, no SERVICES row)
  //     -> MUST be protected by buildAssignedReplicaFileKeys!
  const liveTrackedReplica = 'replace-replica-tracked01';
  const liveTrackedDbPath = path.join(partDir, `${liveTrackedReplica}.db`);
  fs.writeFileSync(liveTrackedDbPath, 'not-even-sqlite');

  const sweepHandler = {
    nodeId: NODE_D,
    dataDir: tmpDir,
    shuttingDown: false,
    systemTableCache: cache,
    localServices: new Map([
      [liveTrackedReplica, {
        replicaId: liveTrackedReplica,
        partitionId: PARTITION_ID,
        isShutdown: false,
      }],
    ]),
    getTrackedService: (id) => (id === liveTrackedReplica ?
      {replicaId: liveTrackedReplica, partitionId: PARTITION_ID, isShutdown: false} : null),
    throwIfShuttingDown: () => {},
    getReplicaCleanupTombstoneOwner: () => ownerStub,
    cleanupReplicaResources: async (partitionId, replicaId) => {
      cleanedReplicas.push(replicaId);
      const file = path.join(partDir, `${replicaId}.db`);
      if (fs.existsSync(file)) fs.rmSync(file, {force: true});
    },
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  };

  await sweepRemovedReplicaCleanupDebt(
    sweepHandler,
    {fs, path, REPLICA_HANDLER_LOG_MSG, STORAGE_DEFAULT, SYSTEM_TABLE_NAME},
    startupAuthorities,
  );

  assert.equal(fs.existsSync(targetDbPath), true,
    'startup cleanup sweep MUST NOT delete non-excluded committed Raft voter on disk');
  assert.equal(cleanedReplicas.includes(REPLICA_D), false);
  assert.equal(fs.existsSync(liveTrackedDbPath), true,
    'startup cleanup sweep MUST NOT delete live tracked partition service DB');
  assert.equal(cleanedReplicas.includes(liveTrackedReplica), false);
  assert.equal(fs.existsSync(fencedDbPath), false,
    'locally excluded-fenced replica DB must still be cleaned up');
  assert.equal(fs.existsSync(learnerDbPath), false,
    'non-voter learner orphan DB must still be cleaned up');
  assert.equal(fs.existsSync(tombstonedDbPath), false,
    'tombstoned replica DB must still be cleaned up');
});

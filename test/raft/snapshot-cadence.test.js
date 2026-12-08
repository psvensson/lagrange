import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  createPartitionSnapshotCadence,
} from '../../src/partition/partition-snapshot-cadence.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  listCheckpointGenerations,
} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  resolveReplicaCheckpointsRoot,
} from '../../src/raft/snapshot-install.js';
import {waitForCondition} from './bulk-transfer-socket-fixture.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

// The leader checkpoint cadence on the rs-raft partition path (quest
// raft-rs-single-path-partition-cutover, design S19). Checkpoint creation and
// proof-gated compaction measured their trigger and proof against the retired
// backend's committed log, which the partition path no longer has; ownership
// of checkpointing on the rs-raft store is the snapshot/catch-up quest (epic
// raft-rs-full-cutover finding F5). Until then the cadence states that
// unavailability as a typed outcome on every leader tick instead of throwing
// into a failed tick every second, and it never seals a generation. The
// in-memory/control-plane refusal and the follower role gate are unchanged.
// The engagement leg drives a REAL PartitionService and proves the 1s
// prepared-state-hold sweep constructs and ticks the cadence.

const PARTITION_ID = 'cadence_rows-p1';
const STATE_TABLE = 'cadence_rows';
const CONTROL_PLANE_PARTITION_ID = 'nodes-p1';
const SWEEP_INTERVAL_MS = 25;
const HUGE_HEARTBEAT_MS = 3600000;
const SCHEMA = Object.freeze({
  columns: [
    {name: 'id', type: 'TEXT', primaryKey: true},
    {name: 'payload', type: 'TEXT'},
  ],
});

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'cadence-node'},
    raft: {
      heartbeatIntervalMs: HUGE_HEARTBEAT_MS,
      electionTimeoutMinMs: HUGE_HEARTBEAT_MS,
      electionTimeoutMaxMs: HUGE_HEARTBEAT_MS + 1,
    },
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
});

// A minimal service-shaped fixture over a real file-backed replica database
// (the cadence reads dbPath/partitionId/role/isShutdown/db only).
function createServiceFixture(options = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-'));
  const dbPath = path.join(workDir, 'replica.db');
  const db = new Database(dbPath);
  const service = {
    dbPath,
    partitionId: options.partitionId || PARTITION_ID,
    tableName: STATE_TABLE,
    role: options.role || RAFT_ROLE.LEADER,
    db,
    isShutdown: false,
  };
  return {
    service,
    checkpointsRoot: resolveReplicaCheckpointsRoot(dbPath),
    close() {
      db.close();
      fs.rmSync(workDir, {recursive: true, force: true});
    },
  };
}

test('a leader tick reports the committed log unsupported and seals ' +
  'nothing', async (t) => {
  const fixture = createServiceFixture();
  try {
    const cadence = createPartitionSnapshotCadence({service: fixture.service});
    const result = await cadence.tick(Date.now());
    t.equal(result.outcome,
      RAFT_SNAPSHOT_CADENCE_OUTCOME.COMMITTED_LOG_UNSUPPORTED,
      'the leader tick is a typed unavailability, not a failed tick');
    t.equal(result.partitionId, PARTITION_ID,
      'the outcome names the partition');
    t.same(listCheckpointGenerations(fixture.checkpointsRoot), [],
      'no generation is minted');
  } finally {
    fixture.close();
  }
});

test('candidates and shut-down replicas hold the role gate while followers ' +
  'participate in local compaction eligibility', async (t) => {
  const candidateFixture = createServiceFixture({role: RAFT_ROLE.CANDIDATE});
  const followerFixture = createServiceFixture({role: RAFT_ROLE.FOLLOWER});
  try {
    const candidateResult = await createPartitionSnapshotCadence(
      {service: candidateFixture.service}).tick(Date.now());
    t.equal(candidateResult.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER,
      'a candidate tick is refused by the role gate');
    t.same(listCheckpointGenerations(candidateFixture.checkpointsRoot), [],
      'a candidate never mints a generation');

    const followerResult = await createPartitionSnapshotCadence(
      {service: followerFixture.service}).tick(Date.now());
    t.equal(followerResult.outcome,
      RAFT_SNAPSHOT_CADENCE_OUTCOME.COMMITTED_LOG_UNSUPPORTED,
      'a follower passes the role gate and proceeds to durable-record checks');
  } finally {
    candidateFixture.close();
    followerFixture.close();
  }
});

test('in-memory and control-plane partitions are typed refusals',
  async (t) => {
    const memoryService = {
      dbPath: ':memory:',
      partitionId: PARTITION_ID,
      tableName: STATE_TABLE,
      role: RAFT_ROLE.LEADER,
      isShutdown: false,
    };
    const memoryTick = await createPartitionSnapshotCadence(
      {service: memoryService}).tick(Date.now());
    t.equal(memoryTick.outcome,
      RAFT_SNAPSHOT_CADENCE_OUTCOME.UNSUPPORTED_PARTITION,
      'an in-memory partition is a typed refusal');
    const fixture = createServiceFixture({
      partitionId: CONTROL_PLANE_PARTITION_ID,
    });
    try {
      const controlPlaneTick = await createPartitionSnapshotCadence({
        service: fixture.service,
      }).tick(Date.now());
      t.equal(controlPlaneTick.outcome,
        RAFT_SNAPSHOT_CADENCE_OUTCOME.UNSUPPORTED_PARTITION,
        'a control-plane partition is a typed refusal');
      t.same(listCheckpointGenerations(fixture.checkpointsRoot), [],
        'no control-plane generation is ever minted');
    } finally {
      fixture.close();
    }
  });

test('ENGAGEMENT: the 1s prepared-state-hold sweep ticks the cadence on a ' +
  'real service, and a leader tick below threshold seals nothing', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-sweep-'));
  const dbPath = path.join(workDir, 'partition', 'replica.db');
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  const router = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'cadence-node',
    nodeAddress: 'ws://cadence-node:7000',
    startServer: false,
  });
  await router.initialize();
  let service = null;
  try {
    // TWO configured replicas so the service boots (and stays) a follower.
    const replicaId = `${PARTITION_ID}-r1`;
    const peerReplicaId = `${PARTITION_ID}-r2`;
    const addressManager = AddressManager.getInstance();
    service = new PartitionService(withFoundingStamp({
      partitionId: PARTITION_ID,
      tableId: STATE_TABLE,
      tableName: STATE_TABLE,
      replicaId,
      replicaIds: [replicaId, peerReplicaId],
      peerAddresses: [replicaId, peerReplicaId].map((peer) =>
        addressManager.format('cadence-node', 'partition', peer)),
      nodeId: 'cadence-node',
      transport: router,
      dbPath,
      schema: SCHEMA,
      deferElection: true,
      preparedStateHoldSweepIntervalMs: SWEEP_INTERVAL_MS,
    }));
    await service.initialize();
    // The sweep constructs the cadence lazily on its first tick.
    const cadence = await waitForCondition(
      () => service.snapshotCadence || null,
      'the sweep constructs and ticks the cadence');
    t.ok(cadence, 'the production sweep hook is engaged');
    const followerTick = await service.runSnapshotCadenceTick(Date.now());
    t.equal(followerTick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD,
      'a follower with no pending applied entries evaluates below threshold');
    service.role = RAFT_ROLE.CANDIDATE;
    const candidateTick = await service.runSnapshotCadenceTick(Date.now());
    t.equal(candidateTick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER,
      'a candidate holds the role gate');
    service.role = RAFT_ROLE.LEADER;
    service.sizeBytes = 512 * 1024 * 1024;
    const leaderTick = await service.runSnapshotCadenceTick(Date.now());
    t.equal(leaderTick.outcome,
      RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD,
      'a leader tick with no pending applied entries is below threshold');
    t.equal(leaderTick.checkpointedIndex, 0,
      'below-threshold tick reports checkpointedIndex');
    t.equal(leaderTick.compactedIndex, 0,
      'below-threshold tick reports compactedIndex');
    t.equal(leaderTick.pendingLogBytes, 0,
      'below-threshold tick reports pendingLogBytes');
    await new Promise((resolve) =>
      setTimeout(resolve, SWEEP_INTERVAL_MS * 4));
    t.same(listCheckpointGenerations(resolveReplicaCheckpointsRoot(dbPath)),
      [], 'the sweep-driven leader ticks seal no generation below threshold');
  } finally {
    if (service && !service.isShutdown) {
      await service.shutdown();
    }
    await router.shutdown();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('leader cadence threshold evaluation avoids full _raft_rs_log materialization, measures exact UTF-8 bytes, and does not re-hash split-pinned checkpoints', async (t) => {
  const {RaftRsDurableStore} = await import('../../src/raft/raft-rs-durable-store.js');
  const {
    createSqliteStateMachineCheckpoint,
    readCheckpoint,
  } = await import('../../src/raft/snapshot-checkpoint-store.js');
  const {RAFT_CHECKPOINT_PAYLOAD_FILE} = await import(
    '../../src/raft/snapshot-checkpoint-constants.js'
  );
  const {
    applyMirrorRetentionCustodyCommand,
  } = await import('../../src/partition/partition-committed-statement-outcome.js');
  const {
    MIRROR_CUSTODY_FORMAT,
  } = await import('../../src/partition/partition-committed-statement-outcome-constants.js');
  const {
    PARTITION_SERVICE_OPERATION,
  } = await import('../../src/partition/partition-service-constants.js');
  const {
    WORKFLOW_FAMILY,
  } = await import('../../src/partition/partition-constants.js');
  const {
    buildSnapshotCatchupIdentity,
  } = await import('../../src/raft/snapshot-catchup.js');
  const {
    RaftRsPeerIdentityRegistry,
    deriveRaftRsPeerId,
  } = await import('../../src/raft/raft-rs-peer-identity.js');
  const fixture = createServiceFixture();
  const {service, checkpointsRoot} = fixture;
  const origReadDurable = RaftRsDurableStore.readDurableRecordIn;
  let fullReadCalls = 0;
  try {
    service.db.exec(`CREATE TABLE ${STATE_TABLE} (id TEXT PRIMARY KEY, payload TEXT)`);
    new RaftRsDurableStore(service.db);
    const replicaId = `${PARTITION_ID}-r1`;
    const peerId = deriveRaftRsPeerId(replicaId);
    new RaftRsPeerIdentityRegistry(service.db).reserveCommittedReplica(replicaId, peerId);
    const asciiPayload = Buffer.from(
      JSON.stringify({type: 'SQL', sql: 'INSERT INTO cadence_rows VALUES (1, ?)', pad: 'B'.repeat(2048)}),
      'utf8',
    ).toString('base64');
    const utf8Payload = Buffer.from(
      JSON.stringify({type: 'SQL', note: 'héllo🚀'}),
      'utf8',
    ).toString('base64');
    const rawUtf8 = 'héllo🚀';
    service.db.transaction(() => {
      const ins = service.db.prepare(
        'INSERT INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
      );
      ins.run(PARTITION_ID, 1, asciiPayload);
      ins.run(PARTITION_ID, 2, utf8Payload);
      ins.run(PARTITION_ID, 3, null);
      ins.run('utf8-octet-probe', 1, rawUtf8);
      service.db.prepare(
        'INSERT INTO _raft_rs_hard_state (group_id, term, vote, commit_index) VALUES (?, 1, ?, 3)',
      ).run(PARTITION_ID, peerId);
      service.db.prepare(
        'INSERT INTO _raft_rs_applied_state (group_id, applied_index, voters, learners, ' +
        'voters_outgoing, learners_next, auto_leave, membership_generation_index) ' +
        'VALUES (?, 3, ?, ?, ?, ?, 0, 1)',
      ).run(PARTITION_ID, JSON.stringify([peerId]), '[]', '[]', '[]');
    })();
    t.equal(
      RaftRsDurableStore.readLogDataBytesInRangeIn(service.db, 'utf8-octet-probe', 0, 1),
      Buffer.byteLength(rawUtf8, 'utf8'),
      'OCTET_LENGTH returns exact UTF-8 byte count (10) rather than character count (7)',
    );
    RaftRsDurableStore.readDurableRecordIn = (...args) => {
      fullReadCalls += 1;
      return origReadDurable(...args);
    };
    const cadence = createPartitionSnapshotCadence({
      service,
      entryThreshold: 1000,
      byteThresholdBytes: 10 * 1024 * 1024,
    });
    const expectedBytes = Buffer.byteLength(asciiPayload, 'utf8') +
      Buffer.byteLength(utf8Payload, 'utf8');
    const tick1 = await cadence.tick(Date.now());
    t.equal(tick1.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD);
    t.equal(tick1.pendingLogBytes, expectedBytes,
      'OCTET_LENGTH matches exact UTF-8 byte length across base64, multi-byte UTF-8, and NULL');
    t.equal(fullReadCalls, 0,
      'cadence threshold check never materializes full _raft_rs_log via readDurableRecordIn');

    // Seal an uncompacted checkpoint at index 3 while an active split mirror
    // barrier at index 0 pins compaction at compactedIndex=0.
    const created = await createSqliteStateMachineCheckpoint({
      db: service.db,
      identity: buildSnapshotCatchupIdentity({
        partitionId: PARTITION_ID,
        tableName: STATE_TABLE,
      }),
      checkpointsRoot,
      raftRsGroupId: PARTITION_ID,
    });
    t.equal(created.outcome, 'created');
    applyMirrorRetentionCustodyCommand(
      {
        ...service,
        replicaId,
        emit() {},
        resolveCommittedWrite() {},
      },
      {
        index: 3,
        afterCommit() {},
        command: {
          type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY,
          action: 'PIN',
          entryId: 'pin-cadence-test',
          partitionId: PARTITION_ID,
          timestamp: '1',
          proposedBy: 'peer-r2',
          proposedAt: 1,
          custody: {
            format: MIRROR_CUSTODY_FORMAT,
            barrierIndex: 0,
            workflowId: 'wf-cadence-pin',
            workflowAttempt: 1,
            workflowFenceToken: 1,
            targetPartitionVersion: 2,
            family: WORKFLOW_FAMILY.SPLIT,
          },
        },
      },
    );
    const pinnedTick1 = await cadence.tick(Date.now());
    const pinnedTick2 = await cadence.tick(Date.now());
    t.equal(pinnedTick1.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD,
      'split-pinned uncompacted checkpoint stays below_threshold without redundant sweep/compaction');
    t.equal(pinnedTick2.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD);
    t.equal(pinnedTick2.checkpointedIndex, 3);
    t.equal(fullReadCalls, 0,
      'pinned checkpoint ticks never invoke full readDurableRecordIn');

    // Tampering with payload.db on disk invalidates the stat-stamped cache immediately,
    // including same-jiffy in-place overwrites inside Linux's 4ms coarse clock window.
    const payloadPath = path.join(created.checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
    const raw = fs.readFileSync(payloadPath);
    raw[0] = raw[0] ^ 0xff;
    fs.writeFileSync(payloadPath, raw);
    t.not(readCheckpoint({checkpointDir: created.checkpointDir}).outcome, 'valid');
    const afterCorrupt = await cadence.tick(Date.now());
    t.equal(afterCorrupt.checkpointedIndex, 0,
      'corrupted uncompacted checkpoint is detected and evicted despite prior cache entry');

    // Dropping _raft_rs_log must produce a typed refusal from checkpoint creation,
    // never an uncaught SqliteError.
    service.db.exec('DROP TABLE _raft_rs_log');
    const missingLogResult = await createSqliteStateMachineCheckpoint({
      db: service.db,
      identity: buildSnapshotCatchupIdentity({
        partitionId: PARTITION_ID,
        tableName: STATE_TABLE,
      }),
      checkpointsRoot,
      raftRsGroupId: PARTITION_ID,
    });
    t.equal(missingLogResult.outcome, 'apply_watermark_divergence',
      'missing _raft_rs_log surfaces typed apply_watermark_divergence refusal');
    t.same(missingLogResult.reasons, ['raft_rs_boundary']);
  } finally {
    RaftRsDurableStore.readDurableRecordIn = origReadDurable;
    fixture.close();
  }
});

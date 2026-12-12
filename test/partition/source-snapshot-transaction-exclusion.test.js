import assert from 'node:assert/strict';
import {rmSync} from 'node:fs';
import {afterEach, beforeEach, test} from 'node:test';
import {MIRROR_RETENTION_CUSTODY_ACTION as ACTION} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {buildLockingReadCommand} from '../../src/partition/partition-locking-read-command.js';
import {LOCKING_READ_PARTITION_OP as LOCK_OP} from '../../src/partition/partition-locking-read-command-constants.js';
import {hasSourceLockingReadReservations} from '../../src/partition/partition-locking-read-store.js';
import {readDurableMirrorRetentionCustodyIn, replicateSourceMirrorRetentionCustody, releaseSourceMirrorRetentionCustody} from '../../src/partition/partition-mirror-effect-retention.js';
import {readParticipantTransactionRow} from '../../src/partition/partition-participant-transaction-store.js';
import {readSourceTransactionExclusion} from '../../src/partition/partition-source-transaction-exclusion.js';
import {mayReopenSourceOnRelease} from '../../src/partition/managed-workflow-mirror-custody-grants.js';
import {buildMergeSourceParticipantKey} from '../../src/partition/merge-ack-constants.js';
import {participantCutoverPauseOf, raiseParticipantCutoverPause} from
  '../../src/partition/partition-participant-transaction-pause.js';
import {pinnedCustodyCommand, withPartition} from './committed-statement-outcome-fixture.js';
import {
  applyCommitted, clearFixtureSingletons, commitDecision, generationOf, identityOf, operationOf,
  PARTITION_ID, prepareCommandOf, REPLICAS, resetFixtureSingletons, ROW, rowCount, startReplica,
  resumeFixtureParticipantAdmission, startLeader, temporaryDbPath,
} from '../test-helpers/participant-transaction-fixture.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

function mirrorCommand(action, attempt, fence, id) {
  const command = pinnedCustodyCommand(PARTITION_ID, id, fence);
  return {...command, action, custody: {...command.custody, workflowAttempt: attempt}};
}

function apply(replica, command) {
  assert.equal(applyCommitted(replica, command), null);
}

async function reopenableReplica(run) {
  const {directory, dbPath} = temporaryDbPath();
  let replica = await startReplica(REPLICAS[1], {dbPath});
  try {
    await run(replica, async () => {
      await replica.shutdown();
      replica = await startReplica(REPLICAS[1], {dbPath});
      return replica;
    });
  } finally {
    await replica.shutdown();
    rmSync(directory, {force: true, recursive: true});
  }
}

test('source PIN and new PREPARE are ordered on apply and preserve the original successful coordinate', async () => {
  await reopenableReplica(async (replica, restart) => {
    const tx = identityOf('before-pin');
    const prepare = prepareCommandOf(tx, [operationOf(ROW)], generationOf(replica));
    apply(replica, prepare);
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 1, 'held'));
    assert.equal(readSourceTransactionExclusion(replica), null);
    assert.equal(readDurableMirrorRetentionCustodyIn(replica.db), null);
    apply(replica, commitDecision(tx, prepare));
    assert.equal(rowCount(replica), 1);
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 1, 'granted'));
    const first = readSourceTransactionExclusion(replica);
    assert.ok(first.pinIndex > readParticipantTransactionRow(replica.db, tx).decisionIndex);
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 2, 'new-fence'));
    assert.deepEqual(readSourceTransactionExclusion(replica), {...first,
      custody: {...first.custody, workflowFenceToken: 2}});
    apply(replica, mirrorCommand(ACTION.RELEASE, 1, 2, 'promoted'));
    replica = await restart();
    assert.equal(readDurableMirrorRetentionCustodyIn(replica.db), null);
    assert.equal(readSourceTransactionExclusion(replica).pinIndex, first.pinIndex);
    const late = identityOf('late-prepare');
    apply(replica, prepareCommandOf(late, [operationOf(ROW)], generationOf(replica)));
    assert.equal(readParticipantTransactionRow(replica.db, late), null);
    apply(replica, commitDecision(tx, prepare));
    assert.equal(rowCount(replica), 1);
  });
});

test('held lock prevents PIN, certified PIN prevents late ACQUIRE, and only the authorized abort reopens', async () => {
  await reopenableReplica(async (replica, restart) => {
    const acquire = (id) => buildLockingReadCommand(replica, {op: LOCK_OP.ACQUIRE,
      transactionId: id, tableName: replica.tableName, pkValues: [1]});
    apply(replica, acquire('live-lock'));
    assert.equal(hasSourceLockingReadReservations(replica.db, PARTITION_ID), true);
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 1, 'held-by-lock'));
    assert.equal(readSourceTransactionExclusion(replica), null);
    apply(replica, buildLockingReadCommand(replica, {op: LOCK_OP.RELEASE_TRANSACTION, transactionId: 'live-lock'}));
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 2, 'granted'));
    assert.ok(readSourceTransactionExclusion(replica));
    apply(replica, mirrorCommand(ACTION.ABORT_RELEASE, 1, 1, 'stale-abort'));
    apply(replica, acquire('late-lock'));
    assert.equal(hasSourceLockingReadReservations(replica.db, PARTITION_ID), false);
    apply(replica, mirrorCommand(ACTION.ABORT_RELEASE, 1, 2, 'ended-abort'));
    replica = await restart();
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 2, 'late-pin'));
    assert.equal(readSourceTransactionExclusion(replica), null);
    apply(replica, acquire('after-abort'));
    assert.equal(hasSourceLockingReadReservations(replica.db, PARTITION_ID), true);
  });
});

test('historical PIN cannot certify a recovered snapshot', async () => {
  await reopenableReplica(async (replica, restart) => {
    apply(replica, mirrorCommand(ACTION.PIN, 1, 1, 'old-format'));
    replica = await restart();
    apply(replica, mirrorCommand(ACTION.CERTIFY, 1, 2, 'later-takeover'));
    assert.ok(readDurableMirrorRetentionCustodyIn(replica.db));
    assert.equal(readSourceTransactionExclusion(replica), null);
  });
});

test('pre-start cancellation requires every merge source to be positively unstarted at the retained epoch', () => {
  const sources = ['left', 'right'];
  const participants = Object.fromEntries(sources.map((id) => {
    const key = buildMergeSourceParticipantKey(id);
    return [key, {workflowId: 'merge', participantKey: key, partitionId: id, status: null}];
  }));
  const metadata = {workflowId: 'merge', sourcePartitionIds: sources, participants, targetPartitionVersion: 2,
    mirrorExecutionEnded: true, mirrorCustodyGrants: [{partitionId: 'left', acquired: false, fence: 1}]};
  const row = {active_partition_version: 1, pending_partition_version: 2};
  const permits = (base, fields) => mayReopenSourceOnRelease(base, {...metadata, ...fields}, 'merge', 'deferred');
  assert.equal(permits(row, {}), true);
  assert.equal(permits({...row, active_partition_version: 2}, {}), false);
  assert.equal(permits(row, {mirrorExecutionEnded: false}), false);
  const rightKey = buildMergeSourceParticipantKey('right');
  const leftKey = buildMergeSourceParticipantKey('left');
  assert.equal(permits(row, {participants: {[leftKey]: participants[leftKey]}}), false);
  assert.equal(permits(row, {participants: {...participants, [rightKey]: {...participants[rightKey], status: 'snapshot_started'}}}), false);
});

test('closed participant build admission cannot propose either versioned source action', async () => {
  await withPartition('snapshot-build-grant', async ({open}) => {
    const source = await open();
    const metadata = {workflowId: 'snapshot-build', workflowAttempt: 1, workflowFenceToken: 1, targetPartitionVersion: 2};
    const options = {family: 'split', barrierIndex: 1};
    raiseParticipantCutoverPause(source);
    await assert.rejects(replicateSourceMirrorRetentionCustody(source, metadata, options),
      {sourcePinRefusal: 'source_snapshot_build_grant_unavailable'});
    await assert.rejects(releaseSourceMirrorRetentionCustody(source, metadata,
      {...options, reopenSource: true}),
    {sourcePinRefusal: 'source_snapshot_build_grant_unavailable'});
    assert.equal(readSourceTransactionExclusion(source), null);
  });
});

test('ordinary participant release with an uncensused learner refuses a versioned source PIN', async () => {
  const {leader, proposed} = await startLeader({releaseAdmission: false});
  try {
    await resumeFixtureParticipantAdmission(leader, {learnerReplicaIds: [REPLICAS[1]]});
    assert.equal(participantCutoverPauseOf(leader), null, 'the voter census opened ordinary admission');
    const metadata = {workflowId: 'snapshot-build', workflowAttempt: 1,
      workflowFenceToken: 1, targetPartitionVersion: 2};
    await assert.rejects(replicateSourceMirrorRetentionCustody(leader, metadata,
      {family: 'split', barrierIndex: leader.controllablePort.committedIndex}),
    {sourcePinRefusal: 'source_snapshot_build_grant_unavailable'});
    assert.equal(proposed.length, 0, 'no versioned entry is proposed to a partly censused cohort');
    assert.equal(readSourceTransactionExclusion(leader), null);
  } finally {
    await leader.shutdown();
  }
});

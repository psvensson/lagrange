/**
 * P0 witnesses for Quest organic-partition-adaptation-liveness-and-efficiency:
 * closing the 7d36d025_left lost durable obligation where a group-retirement
 * REMOVE answered COMPLETED before takeoverRemovingRowForCleanupOrThrow
 * committed durable partition_cleanup ownership.
 *
 * C1 Online transient owner_fact_not_leader inside takeoverRemoving:
 *    a concurrent REMOVE_REPLICA re-drive answers IN_PROGRESS (never
 *    COMPLETED) while services still holds service_type='partition',
 *    status='removing'; the retry completes takeover, writes the tombstone,
 *    deletes the .db file and services row, and only then answers COMPLETED.
 * C2 Crash-restart between retireReplica and takeoverRemoving (!replica):
 *    the restarted handler with empty localReplicas/replicaStateMachine
 *    refuses premature COMPLETED while services holds partition/removing,
 *    drives takeover + cleanup (answering IN_PROGRESS), deletes the .db file
 *    and services row, and answers COMPLETED only once cleanup ownership
 *    commits; authoritative custody unavailability also fails closed.
 * C3 Workflow ownership transfer mid-dissolution:
 *    owner A hits transient takeover failure on one member and dies; owner B
 *    claims the next fence, re-drives the incomplete member, completes the
 *    split terminal, and leaves zero leaked .db files or services rows.
 * C4 I4 preservation:
 *    once partition_cleanup ownership has committed (even if local cleanup
 *    release is deferred) OR once the services row and .db are deleted,
 *    REMOVE_REPLICA still answers COMPLETED immediately.
 */
import fs from 'node:fs';
import path from 'node:path';
import {test} from '../../src/test-helpers/tap.js';
import {SERVICE_TYPE} from '../../src/constants/index.js';
import {ReplicaOperationResponseStatus} from
  '../../src/rebalancer/replica-operation-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  readGroupRetiredTombstone,
} from '../../src/node/group-retired-tombstone-store.js';
import {PARTITION_TRANSITION_STATE} from
  '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  TABLE_ID,
  createWorkflowOwner,
  driveUntilRemoved,
  openGroupWorld,
} from './group-retirement-as-a-unit-fixture.js';
import {nextTurns} from './replica-removal-consensus-exit-fixture.js';
import {
  FENCE,
  WORKFLOW_ID,
  deleteDatabase,
  groupRemove,
  restart,
  retiringRecord,
} from './group-retired-tombstone-world.js';

const SOURCE_KEY = SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION;

function seedReplicaDbArtifact(handler, partitionId, replicaId) {
  const dbPath = handler.getPartitionDbPath(partitionId, replicaId);
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  fs.writeFileSync(dbPath, `replica-data:${partitionId}:${replicaId}`);
  return dbPath;
}

function fullRestart(world, replicaId) {
  const handler = restart(world, replicaId);
  handler.inProgressOperations.clear();
  handler.replicaStateMachine.replicas.delete(replicaId);
  return handler;
}

async function waitForCondition(predicate, rounds = 120) {
  for (let round = 0; round < rounds; round += 1) {
    if (predicate()) return true;
    await nextTurns(2);
  }
  return predicate();
}

test('C1 online transient owner_fact_not_leader in takeoverRemoving gates ' +
  'COMPLETED on partition_cleanup ownership and retries cleanly with zero ' +
  'leaked .db files', async (t) => {
  const world = openGroupWorld(t, {partitionId: 'custody-c1', voters: 3});
  const [first] = world.members;
  const source = world.sources.get(first);
  const {handler, lifecycleStore} = source;
  world.setTablesRow(retiringRecord(world.partitionId));
  const dbPath = seedReplicaDbArtifact(handler, world.partitionId, first);
  t.equal(fs.existsSync(dbPath), true, 'setup: replica .db exists on disk');

  const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
  const realTakeover = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
  let takeoverEnteredResolve = null;
  const takeoverEntered = new Promise((resolve) => {
    takeoverEnteredResolve = resolve;
  });
  let releaseFirstTakeover = null;
  const firstTakeoverGate = new Promise((resolve) => {
    releaseFirstTakeover = resolve;
  });
  let takeoverCalls = 0;
  cleanupOwner.takeoverRemoving = async (...args) => {
    takeoverCalls += 1;
    if (takeoverCalls === 1) {
      takeoverEnteredResolve();
      await firstTakeoverGate;
      // Simulate transient owner_fact_not_leader on services-p1.
      return null;
    }
    return realTakeover(...args);
  };

  const firstAnswer = await handler.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(firstAnswer.status, ReplicaOperationResponseStatus.INITIATED,
    'initial REMOVE_REPLICA starts async removal');

  await takeoverEntered;
  t.equal(handler.isReplicaDurablyGroupRetired(world.partitionId, first), true,
    'retireReplica already recorded group-retired in local SQLite');
  t.equal(
    readGroupRetiredTombstone(handler.dataDir, world.partitionId, first),
    null,
    'group-retired tombstone is NOT written before takeover commits',
  );
  const rowDuringTakeover = lifecycleStore.durable.services.get(first);
  t.equal(rowDuringTakeover?.service_type, SERVICE_TYPE.PARTITION,
    'services row is still service_type=partition during takeover');
  t.equal(rowDuringTakeover?.status, ReplicaStatus.REMOVING,
    'services row is still status=removing during takeover');

  // Exact 7d36d025_left race: concurrent re-drive arrives after retireReplica
  // and before takeoverRemoving commits.
  const concurrentRedrive = await handler.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(concurrentRedrive.status, ReplicaOperationResponseStatus.IN_PROGRESS,
    'concurrent REMOVE_REPLICA answers IN_PROGRESS (never premature COMPLETED)');

  // Let takeover fail transiently with owner_fact_not_leader.
  releaseFirstTakeover();
  t.equal(
    await waitForCondition(() => !handler.hasInProgressReplicaRemoval(first)),
    true,
    'failed removal attempt finishes and clears active removal lock',
  );
  t.equal(fs.existsSync(dbPath), true,
    '.db file still exists after transient takeover failure');
  t.equal(lifecycleStore.durable.services.get(first)?.status,
    ReplicaStatus.REMOVING,
    'services row remains partition/removing after transient takeover failure');
  t.equal(
    readGroupRetiredTombstone(handler.dataDir, world.partitionId, first),
    null,
    'still no premature tombstone after transient takeover failure',
  );

  // Next REMOVE_REPLICA re-drive retries takeover + cleanup cleanly.
  const retryAnswer = await handler.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(retryAnswer.status, ReplicaOperationResponseStatus.IN_PROGRESS,
    'retry answers IN_PROGRESS and launches takeover recovery');
  t.equal(
    await waitForCondition(() =>
      !lifecycleStore.durable.services.has(first) && !fs.existsSync(dbPath)),
    true,
    'retry completes takeover, deletes .db artifact, and removes services row',
  );
  t.equal(takeoverCalls, 2, 'takeoverRemoving ran once transiently and succeeded on retry');
  t.equal(fs.existsSync(dbPath), false, 'zero leaked .db files');
  t.equal(lifecycleStore.durable.services.get(first), undefined,
    'services row deleted');
  t.ok(readGroupRetiredTombstone(handler.dataDir, world.partitionId, first),
    'durable group-retired tombstone written after takeover committed');

  const finalAnswer = await handler.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(finalAnswer.status, ReplicaOperationResponseStatus.COMPLETED,
    'subsequent REMOVE_REPLICA answers COMPLETED once cleanup completed');
});

test('C2 crash-restart between retireReplica and takeoverRemoving drives ' +
  'takeover + cleanup from the !replica branch before answering COMPLETED',
async (t) => {
  const world = openGroupWorld(t, {partitionId: 'custody-c2', voters: 3});
  const [first] = world.members;
  const source = world.sources.get(first);
  const {handler, lifecycleStore} = source;
  world.setTablesRow(retiringRecord(world.partitionId));
  const dbPath = seedReplicaDbArtifact(handler, world.partitionId, first);

  const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
  const realTakeover = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
  let failTakeover = true;
  cleanupOwner.takeoverRemoving = async (...args) => {
    if (failTakeover) return null;
    return realTakeover(...args);
  };

  await handler.handleRemoveReplica(groupRemove(world, first));
  t.equal(
    await waitForCondition(() =>
      handler.isReplicaDurablyGroupRetired(world.partitionId, first) &&
      !handler.hasInProgressReplicaRemoval(first)),
    true,
    'setup: retireReplica committed group-retired and takeover failed transiently',
  );

  // Simulate full process crash-restart before takeover could commit.
  const restarted = fullRestart(world, first);
  t.equal(restarted.localReplicas.has(first), false,
    'setup: restarted handler has no tracked localReplica (!replica branch)');
  t.equal(restarted.replicaStateMachine.replicas.has(first), false,
    'setup: restarted replicaStateMachine has no in-memory state');
  t.equal(fs.existsSync(dbPath), true,
    'setup: replica .db survived crash on disk');
  t.equal(lifecycleStore.durable.services.get(first)?.status,
    ReplicaStatus.REMOVING,
    'setup: services still holds partition/removing');

  // Fail-closed check: unavailable cleanup custody observation must NOT answer COMPLETED.
  const realObserve = cleanupOwner.observeAuthority.bind(cleanupOwner);
  cleanupOwner.observeAuthority = async () => ({available: false, row: null});
  const unavailableAnswer = await restarted.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(unavailableAnswer.status, ReplicaOperationResponseStatus.IN_PROGRESS,
    'unavailable authoritative services read fails closed as IN_PROGRESS');
  cleanupOwner.observeAuthority = realObserve;

  // Restore healthy takeover and deliver REMOVE_REPLICA to the !replica branch.
  failTakeover = false;
  const restartAnswer = await restarted.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(restartAnswer.status, ReplicaOperationResponseStatus.IN_PROGRESS,
    '!replica branch refuses premature COMPLETED and drives takeover/cleanup');
  t.equal(
    await waitForCondition(() =>
      !lifecycleStore.durable.services.has(first) && !fs.existsSync(dbPath)),
    true,
    '!replica takeover recovery deleted .db file and removed services row',
  );
  t.equal(fs.existsSync(dbPath), false, 'zero leaked .db files after crash-restart');
  t.equal(lifecycleStore.durable.services.get(first), undefined,
    'zero leaked services rows after crash-restart');
  t.ok(readGroupRetiredTombstone(restarted.dataDir, world.partitionId, first),
    'durable tombstone persisted after crash-restart takeover');

  const completedAnswer = await restarted.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(completedAnswer.status, ReplicaOperationResponseStatus.COMPLETED,
    're-ask after crash-restart takeover + cleanup answers COMPLETED');
});

test('C3 workflow ownership transfer mid-dissolution completes retirement ' +
  'of transiently blocked member with zero leaked files', async (t) => {
  const world = openGroupWorld(t, {partitionId: 'custody-c3', voters: 3});
  const [first, second, third] = world.members;
  const dbPaths = new Map(world.members.map((id) => [
    id,
    seedReplicaDbArtifact(world.sources.get(id).handler, world.partitionId, id),
  ]));
  const record = retiringRecord(world.partitionId, FENCE);
  world.setTablesRow(record);

  // Inject transient takeover failure on `first` while owner A drives dissolution.
  const firstSource = world.sources.get(first);
  const cleanupOwner = firstSource.handler.getReplicaCleanupTombstoneOwner();
  const realTakeover = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
  let blockFirstTakeover = true;
  cleanupOwner.takeoverRemoving = async (...args) => {
    if (blockFirstTakeover) return null;
    return realTakeover(...args);
  };

  const ownerA = await createWorkflowOwner(world, {
    family: 'split',
    workflow: {
      workflowId: WORKFLOW_ID,
      fenceToken: FENCE,
      tableId: TABLE_ID,
      partitionId: world.partitionId,
      status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
      metadata: JSON.parse(record.partition_transition_metadata),
      participants: [{
        participantKey: SOURCE_KEY,
        status: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
      }],
    },
  });

  await ownerA.finalizeSplitDissolutionIfReady(WORKFLOW_ID);
  t.equal(await driveUntilRemoved(world, [second, third]), true,
    'healthy members second and third completed retirement');
  t.equal(
    await waitForCondition(() =>
      firstSource.handler.isReplicaDurablyGroupRetired(world.partitionId, first) &&
      !firstSource.handler.hasInProgressReplicaRemoval(first)),
    true,
    'first retired locally while its takeover failed transiently',
  );
  // Owner A dies mid-dissolution; split must NOT have completed prematurely.
  ownerA.kill();
  t.same(world.terminals, [],
    'split did not reach terminal while first lacked partition_cleanup ownership');
  t.equal(fs.existsSync(dbPaths.get(first)), true,
    'first .db still present before ownership transfer');
  t.equal(firstSource.lifecycleStore.durable.services.get(first)?.status,
    ReplicaStatus.REMOVING,
    'first services row still partition/removing before ownership transfer');

  // Transfer ownership to owner B (previous lease expired) and restore services leader.
  const currentRow = world.tablesRows.get(TABLE_ID);
  world.setTablesRow({
    ...currentRow,
    partition_transition_metadata: JSON.stringify({
      ...JSON.parse(currentRow.partition_transition_metadata),
      workflowLeaseExpiresAt: 0,
    }),
  });
  blockFirstTakeover = false;

  const ownerB = await createWorkflowOwner(world, {
    family: 'split',
    recover: true,
    resume: true,
  });
  t.equal(
    await waitForCondition(() =>
      JSON.parse(world.tablesRows.get(TABLE_ID)?.partition_transition_metadata || '{}')
        .workflowFenceToken > FENCE || world.terminals.includes(WORKFLOW_ID)),
    true,
    'owner B claimed the workflow record on a higher fence',
  );
  t.equal(await driveUntilRemoved(world, world.members), true,
    'owner B completed retirement of every member including first');
  t.equal(
    await waitForCondition(() => world.terminals.includes(WORKFLOW_ID)),
    true,
    'split reached terminal under owner B',
  );
  for (const id of world.members) {
    t.equal(fs.existsSync(dbPaths.get(id)), false,
      `zero leaked .db file for ${id}`);
    t.equal(world.sources.get(id).lifecycleStore.durable.services.get(id),
      undefined, `zero leaked services row for ${id}`);
  }
  ownerB.kill();
});

test('C4 I4 preservation: COMPLETED answers immediately once ' +
  'partition_cleanup ownership commits or after .db and row deletion',
async (t) => {
  const world = openGroupWorld(t, {partitionId: 'custody-c4', voters: 3});
  const [first, second] = world.members;
  world.setTablesRow(retiringRecord(world.partitionId));

  // Case 4A: partition_cleanup commits, then cleanup release fails transiently
  // (debt is durably owned by enqueueOnlineRemovedReplicaCleanupDebt / sweep).
  const firstSource = world.sources.get(first);
  const firstHandler = firstSource.handler;
  const firstDbPath = seedReplicaDbArtifact(firstHandler, world.partitionId, first);
  const firstCleanupOwner = firstHandler.getReplicaCleanupTombstoneOwner();
  const realRelease = firstCleanupOwner.release.bind(firstCleanupOwner);
  firstCleanupOwner.release = async () => false;

  await firstHandler.handleRemoveReplica(groupRemove(world, first));
  t.equal(
    await waitForCondition(() =>
      firstSource.lifecycleStore.durable.services.get(first)?.service_type ===
        SERVICE_TYPE.PARTITION_CLEANUP &&
      !firstHandler.hasInProgressReplicaRemoval(first)),
    true,
    'setup: partition_cleanup ownership committed and cleanup deferred to debt',
  );
  t.ok(readGroupRetiredTombstone(firstHandler.dataDir, world.partitionId, first),
    'tombstone persisted once partition_cleanup committed');
  const ownedTrackedAnswer = await firstHandler.handleRemoveReplica(
    groupRemove(world, first),
  );
  t.equal(ownedTrackedAnswer.status, ReplicaOperationResponseStatus.COMPLETED,
    'tracked re-ask answers COMPLETED immediately once partition_cleanup is owned');
  const ownedRestartedAnswer = await fullRestart(world, first)
    .handleRemoveReplica(groupRemove(world, first));
  t.equal(ownedRestartedAnswer.status, ReplicaOperationResponseStatus.COMPLETED,
    'restarted re-ask answers COMPLETED immediately once partition_cleanup is owned');
  t.equal(fs.existsSync(firstDbPath), false,
    'local artifact cleanup ran under cleanup ownership before release deferral');
  firstCleanupOwner.release = realRelease;

  // Case 4B: full retirement + .db deletion + restart (I4 tombstone path).
  const secondSource = world.sources.get(second);
  const secondHandler = secondSource.handler;
  const secondDbPath = seedReplicaDbArtifact(secondHandler, world.partitionId, second);
  await secondHandler.handleRemoveReplica(groupRemove(world, second));
  t.equal(
    await waitForCondition(() =>
      !secondSource.lifecycleStore.durable.services.has(second) &&
      !fs.existsSync(secondDbPath)),
    true,
    'setup: second retired, deleted .db, and released services row',
  );
  deleteDatabase(world, second);
  const i4Answer = await fullRestart(world, second)
    .handleRemoveReplica(groupRemove(world, second));
  t.equal(i4Answer.status, ReplicaOperationResponseStatus.COMPLETED,
    'I4 tombstone re-ask answers COMPLETED immediately after row & .db deletion');
  t.equal(i4Answer.durablyRetired, true, 'answered from durable tombstone proof');
});

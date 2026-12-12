import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {attachSnapshotCatchupDispatcher} from
  '../../src/bootstrap/shared/snapshot-catchup-wiring.js';
import {
  proposePartitionReplacePromote,
  readPartitionCommittedMembership,
} from '../../src/partition/partition-service-raft-membership-administration.js';
import {
  createPartitionSnapshotCadence,
  RAFT_SNAPSHOT_CADENCE_OUTCOME as CADENCE,
} from '../../src/partition/partition-snapshot-cadence.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME,
} from '../../src/raft/snapshot-catchup-constants.js';
import {
  buildSnapshotCatchupIdentityFromCache,
  orchestrateSnapshotCatchupInstall,
} from '../../src/raft/snapshot-catchup.js';
import {listCheckpointGenerations, readCheckpoint} from
  '../../src/raft/snapshot-checkpoint-store.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {createBulkTransferChannelRegistry} from '../../src/transport/bulk-transfer-channel.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {
  admitRecoveryJoiner,
  createThreeVoterGroup,
  disposeGroup,
  initSingletons,
  resetSingletons,
  seedItems,
} from '../node/lost-joiner-group-fixture.js';

function rows(service) {
  return service.db.prepare('SELECT id, payload FROM items ORDER BY id').all();
}

function identityOf(service) {
  return buildSnapshotCatchupIdentityFromCache({
    partitionId: service.partitionId,
    tableName: service.tableName,
    systemTableCache: service.systemTableCache,
  });
}

function holdFreshDescriptor(t, root, previousIndex) {
  const release = Promise.withResolvers();
  const rename = fs.promises.rename;
  const cut = {publication: null, resume: release.resolve};
  t.mock.method(fs.promises, 'rename', async (from, to) => {
    const directory = path.dirname(to);
    if (!cut.publication && path.dirname(directory) === root &&
        path.basename(to) === 'checkpoint.json' &&
        Number(path.basename(directory)) > previousIndex &&
        path.basename(path.dirname(from)).startsWith('.staging-')) {
      cut.publication = {from, to, directory, index: Number(path.basename(directory))};
      await release.promise;
    }
    return rename(from, to);
  });
  return cut;
}

function receiveLearnerImage(ctx, joiner, socket) {
  const previous = joiner.service;
  return orchestrateSnapshotCatchupInstall({
    service: previous,
    receiveOptions: {
      socket,
      expectedIdentity: () => identityOf(previous),
      checkpointsRoot: resolveReplicaCheckpointsRoot(previous.dbPath),
    },
    createPartitionService: async (options) => {
      const replacement = await joiner.handler.createPartitionService({
        ...options,
        transport: previous.transport,
        systemTableCache: previous.systemTableCache,
      });
      await replacement.initialize();
      return replacement;
    },
    registerReplacementService: (service) => {
      joiner.handler.replaceLocalReplicaService(service.replicaId, service);
      ctx.owners.host(service);
      joiner.service = service;
    },
  });
}

function assertMemberRole(membership, replicaId, expected, other) {
  const ids = (role) => membership[role].map((peerId) => membership.identities[peerId]);
  assert.ok(ids(expected).includes(replicaId), JSON.stringify(membership));
  assert.ok(!ids(other).includes(replicaId), JSON.stringify(membership));
}

async function learnerPublication(t, inspectBeforeSeal) {
  initSingletons();
  t.after(resetSingletons);
  const ctx = await createThreeVoterGroup();
  const {leader, group} = ctx;
  const root = resolveReplicaCheckpointsRoot(leader.dbPath);
  let cut;
  let dispatch;
  let receive;
  const pair = createInProcWebSocketPair();
  const bulk = createBulkTransferChannelRegistry({nodeId: leader.nodeId});
  try {
    leader.stopPreparedStateHoldTimeoutSweep();
    await leader.snapshotCadence?.whenIdle();
    await seedItems(leader);
    const before = rows(leader);
    assert.equal(before.length, 3);
    const initial = await createPartitionSnapshotCadence({service: leader, entryThreshold: 1})
      .tick(Date.now());
    assert.equal(initial.outcome, CADENCE.COMPACTED, JSON.stringify(initial));
    const [previousIndex] = listCheckpointGenerations(root);
    assert.ok(previousIndex > 0);
    const previous = path.join(root, String(previousIndex));
    const sealed = readCheckpoint({
      checkpointDir: previous, expectedIdentity: identityOf(leader),
    });
    assert.equal(sealed.outcome, 'valid');
    cut = holdFreshDescriptor(t, root, previousIndex);

    attachSnapshotCatchupDispatcher({
      service: leader, systemTableCache: leader.systemTableCache,
      messageRouter: {bulkChannelRegistry: bulk},
    });
    const serve = leader.onSnapshotCatchupNeeded;
    let firstDecision;
    leader.onSnapshotCatchupNeeded = (decision) => {
      const pending = serve(decision);
      if (!dispatch) {
        firstDecision = decision;
        dispatch = pending;
      }
      return pending;
    };
    const joiner = await admitRecoveryJoiner(ctx);
    assert.ok(await group.waitFor(() => cut.publication), 'fresh checkpoint publication started');
    assert.equal(firstDecision.followerAddress, group.addressOf(joiner.member));
    assert.equal(firstDecision.leaderBoundary, previousIndex);
    const {directory, from, to, index} = cut.publication;
    const payload = path.join(directory, 'payload.db');
    assert.ok(fs.existsSync(from) && fs.existsSync(payload) && !fs.existsSync(to));
    assert.ok(leader.raft.readStatus().appliedIndex >= index);
    assertMemberRole(await readPartitionCommittedMembership(leader), joiner.member[0],
      'learners', 'voters');

    const transfer = () => {
      bulk.adoptIncomingSocket({nodeId: joiner.member[1], ws: pair.a});
      receive = receiveLearnerImage(ctx, joiner, pair.b);
      cut.resume();
      return Promise.all([dispatch, receive]);
    };
    let completed;
    if (!inspectBeforeSeal) completed = await transfer();

    // The service's ordinary hold-timeout sweep calls its production checkpoint inspector.
    let inspection;
    const tick = leader.runSnapshotCadenceTick.bind(leader);
    t.mock.method(leader, 'runSnapshotCadenceTick', (now) => {
      leader.stopPreparedStateHoldTimeoutSweep();
      inspection = tick(now);
      return inspection;
    });
    leader.startPreparedStateHoldTimeoutSweep();
    assert.ok(await group.waitFor(() => inspection !== undefined), 'automatic inspect fired');
    const inspected = await inspection;
    assert.equal(inspected.outcome, inspectBeforeSeal ? CADENCE.BELOW_THRESHOLD : CADENCE.COMPACTED,
      JSON.stringify(inspected));
    assert.ok(fs.existsSync(payload), 'inspection removed the in-flight learner image payload');
    assert.equal(readCheckpoint({checkpointDir: previous}).outcome, 'valid');

    const [served, installed] = completed ?? await transfer();
    assert.equal(served.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      JSON.stringify(served));
    assert.equal(installed.outcome, RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME.INSTALLED_AND_RECREATED,
      installed.detail ?? installed.install?.reason ?? installed.outcome);
    assert.equal(served.generationIndex, index);
    const source = readCheckpoint({
      checkpointDir: directory, expectedIdentity: identityOf(leader),
    });
    assert.equal(source.outcome, 'valid');
    assert.deepEqual(installed.transfer.descriptor, source.descriptor);
    const image = source.descriptor.raftRs;
    const peer = image.peerReservations.find((row) => row.replicaIdentity === joiner.member[0]);
    assert.ok(peer && image.confState.learners.includes(peer.peerId),
      'the sealed image admits the exact receiver as a learner');
    assert.equal(source.descriptor.lastIncludedIndex, index);
    assert.equal(joiner.handler.getTrackedService(joiner.member[0]), joiner.service);
    assert.deepEqual(rows(joiner.service), before);
    assert.deepEqual(rows(leader), before);

    await ctx.owners.release(leader.partitionId);
    const added = await leader.executeQuery('INSERT INTO items (id, payload) VALUES (?, ?)',
      [4, 'after-install'], {entryId: 'after-image'});
    assert.equal(added.success, true, JSON.stringify(added));
    const expected = [...before, {id: 4, payload: 'after-install'}];
    assert.ok(await group.waitFor(() => rows(joiner.service).length === expected.length));
    assert.deepEqual(rows(joiner.service), expected);
    const promoted = await turnChainValue(proposePartitionReplacePromote(leader, {
      operationId: 'promote-checkpoint-learner',
      targetReplicaIdentity: joiner.member[0], sourceReplicaIdentity: ctx.members[2][0],
      targetVoterCount: 3,
    }));
    assert.equal(promoted.outcome, RAFT_OPERATION_OUTCOME.CORE_OK, JSON.stringify(promoted));
    assert.ok(await group.waitFor(async () => {
      const membership = await readPartitionCommittedMembership(joiner.service);
      return membership.voters.some((peerId) =>
        membership.identities[peerId] === joiner.member[0]);
    }), 'the installed replica applied its own promotion');
    assertMemberRole(await readPartitionCommittedMembership(leader), joiner.member[0],
      'voters', 'learners');
    assert.deepEqual(rows(joiner.service), expected);
    assert.deepEqual(rows(leader), expected);
  } finally {
    cut?.resume();
    bulk.closeAll();
    pair.b.close();
    await Promise.allSettled([dispatch, receive]);
    await disposeGroup(ctx);
  }
}

test('a learner installs a checkpoint inspected before its descriptor commits and becomes a voter',
  {timeout: 60000}, (t) => learnerPublication(t, true));

test('a learner installs and promotes when the same inspection runs after descriptor publication',
  {timeout: 60000}, (t) => learnerPublication(t, false));

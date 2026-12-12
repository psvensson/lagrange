import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import Database from 'better-sqlite3';

import {
  RAFT_CHECKPOINT_CREATION_OUTCOME as CREATION,
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME as VALIDATION,
  RAFT_RS_CHECKPOINT_REASON as REASON,
} from '../../src/raft/snapshot-checkpoint-constants.js';
import {
  createSqliteStateMachineCheckpoint,
  readCheckpoint,
} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  gatherRetentionPins, listCheckpointGenerations, sweepCheckpointGenerations,
} from '../../src/raft/snapshot-retention.js';
import {
  removeReplicaCheckpointArtifactsForGeneration, resolveReplicaCheckpointsRoot,
} from '../../src/raft/snapshot-install.js';
import {createSealedSourceGeneration} from './snapshot-catchup-fixture.js';

const identity = {
  clusterId: 'checkpoint-publication-custody',
  raftGroupId: 'items-p1',
  entity: {kind: 'partition', id: 'items'},
  membershipEpoch: 1,
};
const crashChild = fileURLToPath(
  new URL('./checkpoint-publication-crash-child.js', import.meta.url));

function tempDirectory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-publication-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}

function source(workDir, checkpointsRoot, entryCount, payloadBytes) {
  fs.mkdirSync(workDir);
  return createSealedSourceGeneration({
    workDir, checkpointsRoot, identity, partitionId: identity.raftGroupId,
    stateTable: identity.entity.id, term: 3, entryCount, payloadBytes,
  });
}

function read(root, index) {
  return readCheckpoint({
    checkpointDir: path.join(root, String(index)), expectedIdentity: identity,
  });
}

for (const [phase, payloadPresent, descriptorPresent] of [
  ['before-payload', false, false],
  ['between-files', true, false],
  ['after-descriptor', true, true],
]) {
  test('checkpoint recovery after process exit ' + phase, (t) => checkInterruption(t, {
    phase, payloadPresent, descriptorPresent,
  }));
}

async function checkInterruption(t, {phase, payloadPresent, descriptorPresent}) {
  const dir = tempDirectory(t);
  const root = path.join(dir, 'checkpoints');
  const previous = await source(path.join(dir, 'previous'), root, 1);
  assert.equal(previous.created.outcome, CREATION.CREATED);
  const childDir = path.join(dir, 'child');
  fs.mkdirSync(childDir);
  const child = spawnSync(process.execPath, [crashChild, phase, childDir, root,
    JSON.stringify(identity)], {encoding: 'utf8', timeout: 30000});
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const seen = JSON.parse(fs.readFileSync(path.join(childDir, 'interruption.json'), 'utf8'));
  assert.equal(seen.payloadPresent, payloadPresent);
  assert.equal(seen.descriptorPresent, descriptorPresent);
  assert.deepEqual(read(root, 1).descriptor, previous.created.descriptor);
  assert.equal(read(root, 2).outcome, descriptorPresent ? VALIDATION.VALID : VALIDATION.PARTIAL);
  assert.ok(seen.pins.includes(2), 'the writer owned the generation at interruption');
  await sweepCheckpointGenerations({checkpointsRoot: root});
  assert.equal(fs.existsSync(seen.stagingDirectory), false, 'orphan publication staging reclaimed');
  assert.deepEqual(listCheckpointGenerations(root), descriptorPresent ? [1, 2] : [1]);
  assert.equal(read(root, 1).outcome, VALIDATION.VALID);
  const next = await source(path.join(dir, 'next'), root, 3);
  assert.equal(next.created.outcome, CREATION.CREATED);
  assert.equal(read(root, 3).outcome, VALIDATION.VALID);
  assert.deepEqual(listCheckpointGenerations(root), descriptorPresent ? [2, 3] : [1, 3]);
  assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
}

test('two publishers cannot replace a different valid image at the same coordinate', async (t) => {
  const dir = tempDirectory(t);
  const root = path.join(dir, 'checkpoints');
  const a = await source(path.join(dir, 'a'), path.join(dir, 'reference-a'), 2, 128);
  const b = await source(path.join(dir, 'b'), path.join(dir, 'reference-b'), 2, 1024);
  assert.notDeepEqual(a.created.descriptor, b.created.descriptor);
  const release = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const originalRename = fs.promises.rename;
  const destination = path.join(root, '2', RAFT_CHECKPOINT_DESCRIPTOR_FILE);
  let holding = true;
  fs.promises.rename = async function(from, to) {
    if (to === destination && holding) {
      holding = false;
      entered.resolve();
      await release.promise;
    }
    return originalRename.call(this, from, to);
  };
  const handles = [a, b].map((s) => new Database(s.sourceDbPath));
  const publish = (db) => createSqliteStateMachineCheckpoint({
    db, identity, checkpointsRoot: root, raftRsGroupId: identity.raftGroupId,
  });
  const first = publish(handles[0]);
  let second;
  try {
    await Promise.race([entered.promise, first.then(() => {
      throw new Error('first publisher exited before descriptor publication');
    })]);
    second = publish(handles[1]);
    const contender = await second;
    release.resolve();
    const winner = await first;
    assert.equal(winner.outcome, CREATION.CREATED);
    assert.equal(contender.outcome, CREATION.GENERATION_UNAVAILABLE, 'the coordinate was busy');
    assert.deepEqual(contender.reasons, [REASON.GENERATION_BUSY]);
    const conflict = await publish(handles[1]);
    assert.equal(conflict.outcome, CREATION.GENERATION_UNAVAILABLE);
    assert.deepEqual(conflict.reasons, [REASON.GENERATION_CONFLICT]);
    assert.equal(read(root, 2).outcome, VALIDATION.VALID);
    assert.deepEqual(read(root, 2).descriptor, winner.descriptor);
    const payloadPath = path.join(root, '2', RAFT_CHECKPOINT_PAYLOAD_FILE);
    const inode = fs.statSync(payloadPath).ino;
    const duplicate = await publish(handles[0]);
    assert.deepEqual(duplicate.descriptor, winner.descriptor);
    assert.equal(fs.statSync(payloadPath).ino, inode, 'exact duplicate retained the sealed file');
    const payload = new Database(path.join(root, '2', RAFT_CHECKPOINT_PAYLOAD_FILE),
      {readonly: true});
    try {
      assert.deepEqual(payload.prepare('SELECT length(payload) AS n FROM items ORDER BY id').all(),
        [{n: 128}, {n: 128}]);
    } finally {
      payload.close();
    }
    assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    fs.promises.rename = originalRename;
    for (const handle of handles) handle.close();
  }
});

test('retirement waits for a publisher and its failed write releases all protection', async (t) => {
  const dir = tempDirectory(t);
  const root = path.join(dir, 'checkpoints');
  const previous = await source(path.join(dir, 'previous'), root, 1);
  const image = await source(path.join(dir, 'reference'), path.join(dir, 'elsewhere'), 2);
  const writer = new Database(image.sourceDbPath);
  const originalRename = fs.promises.rename;
  const mkdir = fs.promises.mkdir;
  let protectedBeforeVisibility = false;
  t.mock.method(fs.promises, 'mkdir', function(target, options) {
    if (target === path.join(root, '2') && !fs.existsSync(target)) {
      protectedBeforeVisibility = gatherRetentionPins({checkpointsRoot: root}).includes(2);
    }
    return mkdir.call(this, target, options);
  });
  const fault = Object.assign(new Error('checkpoint storage write failed'), {code: 'EIO'});
  let retirement;
  fs.promises.rename = async function(from, to) {
    if (to === path.join(root, '2', RAFT_CHECKPOINT_DESCRIPTOR_FILE)) {
      retirement = await removeReplicaCheckpointArtifactsForGeneration({checkpointsRoot: root});
      throw fault;
    }
    return originalRename.call(this, from, to);
  };
  try {
    await assert.rejects(createSqliteStateMachineCheckpoint({
      db: writer, identity, checkpointsRoot: root, raftRsGroupId: identity.raftGroupId,
    }), (error) => error === fault);
  } finally {
    fs.promises.rename = originalRename;
    writer.close();
  }
  assert.equal(retirement.allAbsent, false);
  assert.equal(protectedBeforeVisibility, true);
  assert.deepEqual(read(root, 1).descriptor, previous.created.descriptor);
  assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
  await sweepCheckpointGenerations({checkpointsRoot: root});
  assert.deepEqual(fs.readdirSync(root), ['1']);
  const next = await source(path.join(dir, 'succeeding'), root, 2);
  assert.equal(next.created.outcome, CREATION.CREATED);
  assert.equal(read(root, 2).outcome, VALIDATION.VALID);
  const removed = await removeReplicaCheckpointArtifactsForGeneration({checkpointsRoot: root});
  assert.equal(removed.allAbsent, true);
  assert.equal(fs.existsSync(root), false);
});

test('retention keeps the recovery floor until the new directory entry is durable', async (t) => {
  const dir = tempDirectory(t);
  const root = path.join(dir, 'checkpoints');
  const previous = await source(path.join(dir, 'previous'), root, 1);
  const image = await source(path.join(dir, 'reference'), path.join(dir, 'other'), 2);
  const writer = new Database(image.sourceDbPath);
  t.after(() => writer.close());
  const fault = Object.assign(new Error('checkpoint parent sync failed'), {code: 'EIO'});
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async function(name, ...args) {
    const handle = await open.call(this, name, ...args);
    if (name === root && fs.existsSync(path.join(root, '2', RAFT_CHECKPOINT_DESCRIPTOR_FILE))) {
      t.mock.method(handle, 'sync', async () => {
        const sweep = await sweepCheckpointGenerations({checkpointsRoot: root,
          retainedGenerationCount: 0});
        assert.equal(sweep.soleSourceKept, 1);
        assert.deepEqual(read(root, 1).descriptor, previous.created.descriptor);
        throw fault;
      });
    }
    return handle;
  });
  await assert.rejects(createSqliteStateMachineCheckpoint({
    db: writer, identity, checkpointsRoot: root, raftRsGroupId: identity.raftGroupId,
  }), (error) => error === fault);
  assert.deepEqual(listCheckpointGenerations(root), [1]);
  assert.deepEqual(read(root, 1).descriptor, previous.created.descriptor);
  assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
});

test('a failed read of the previous image cannot authorize its replacement', async (t) => {
  const dir = tempDirectory(t);
  const root = path.join(dir, 'checkpoints');
  const previous = await source(path.join(dir, 'old'), root, 2, 128);
  const contender = await source(path.join(dir, 'other'), path.join(dir, 'reference'), 2, 1024);
  const before = previous.created.descriptor;
  assert.notEqual(before.payloadDigest, contender.created.descriptor.payloadDigest);
  const token = path.join(root, '2', RAFT_CHECKPOINT_DESCRIPTOR_FILE);
  const payload = path.join(root, '2', RAFT_CHECKPOINT_PAYLOAD_FILE);
  const files = [token, payload];
  const inodes = files.map((file) => fs.statSync(file).ino);
  const beforeToken = fs.readFileSync(token);
  const observed = path.join(dir, 'observed');
  const output = path.join(dir, 'outcome');
  const helper = new URL('./checkpoint-publication-read-fault.js', import.meta.url);
  const child = spawnSync(process.execPath, ['--import', helper.href, fileURLToPath(helper),
    contender.sourceDbPath, JSON.stringify(identity), output], {
    encoding: 'utf8', timeout: 30000, env: {...process.env,
      LAGRANGE_TEST_CHECKPOINT_DESCRIPTOR: token, LAGRANGE_TEST_CHECKPOINT_READ_ERROR: observed},
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.readFileSync(observed, 'utf8'), 'EIO');
  const result = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.equal(result.code, 'EIO', JSON.stringify(result));
  assert.deepEqual(files.map((file) => fs.statSync(file).ino), inodes);
  assert.deepEqual(fs.readFileSync(token), beforeToken);
  assert.deepEqual(read(root, 2).descriptor, before);
});

test('first publication and exact retry sync the directory holding the checkpoints tree',
  async (t) => {
    const dir = tempDirectory(t);
    const image = await source(path.join(dir, 'replica'), path.join(dir, 'reference'), 2);
    const root = resolveReplicaCheckpointsRoot(image.sourceDbPath);
    const dbDirectory = path.dirname(image.sourceDbPath);
    const writer = new Database(image.sourceDbPath);
    t.after(() => writer.close());
    const publish = () => createSqliteStateMachineCheckpoint({
      db: writer, identity, checkpointsRoot: root, raftRsGroupId: identity.raftGroupId,
    });
    let refuse = true;
    let syncs = 0;
    const fault = Object.assign(new Error('replica directory sync failed'), {code: 'EIO'});
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', async function(name, ...args) {
      const handle = await open.call(this, name, ...args);
      if (name === dbDirectory) {
        const sync = handle.sync.bind(handle);
        t.mock.method(handle, 'sync', async () => {
          syncs++;
          if (refuse) throw fault;
          await sync();
        });
      }
      return handle;
    });
    assert.equal(fs.existsSync(path.dirname(root)), false);
    await assert.rejects(publish(), (e) => e === fault);
    assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
    refuse = false;
    const durable = await publish();
    assert.equal(durable.outcome, CREATION.CREATED);
    assert.ok(syncs >= 2, 'the retry synced the existing replica directory');
    const payload = path.join(root, '2', RAFT_CHECKPOINT_PAYLOAD_FILE);
    const inode = fs.statSync(payload).ino;
    refuse = true;
    await assert.rejects(publish(), (e) => e === fault);
    assert.deepEqual(read(root, 2).descriptor, durable.descriptor);
    assert.equal(fs.statSync(payload).ino, inode);
    assert.deepEqual(gatherRetentionPins({checkpointsRoot: root}), []);
    refuse = false;
    const repeated = await publish();
    assert.deepEqual(repeated.descriptor, durable.descriptor);
    assert.equal(fs.statSync(payload).ino, inode);
  });

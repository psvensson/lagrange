import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {readParticipantTransactionRow} from '../../src/partition/partition-participant-transaction-store.js';
import {splitTableOnce, startSeamRuntime, useSingleNodeReplicaShape} from './helpers/public-binding-seam-harness.js';

const TABLE = 'source_snapshot_rows';
const READ = `SELECT id, n FROM ${TABLE} ORDER BY id`;
const EXPECTED = [
  {id: -5, n: 1}, {id: 1, n: 1}, {id: 73, n: 777}, {id: 500, n: 1}, {id: 900, n: 1},
];

// Deliver the real COMMIT once. On the predecessor it reaches the original
// at cutover just before REMOVE. A fenced source releases the same delivery
// as soon as its first PIN has positively refused the retained PREPARED row.
test('one acknowledged public transaction remains visible after a managed split retires its original source', {timeout: 35000}, async (t) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'lagrange-public-snapshot-tx-'));
  const resources = {runtime: null};
  t.after(async () => {
    try {
      await resources.runtime?.handle.stop();
    } finally {
      resources.runtime?.restoreEnvironment();
      await rm(dataDir, {recursive: true, force: true});
    }
  });
  const {restApiPort} = createPortAllocator(import.meta.url).getListenerPorts();
  const runtime = await startSeamRuntime({credentials: {database: 'snapshot_tx', user: 'snapshot_app', password: 'snapshot-password'},
    nodeId: 'snapshot-tx-node', dataDir, restPort: restApiPort});
  resources.runtime = runtime;
  const engine = runtime.engine;
  useSingleNodeReplicaShape(engine);
  const db = runtime.handle.openApplicationDatabase({applicationId: 'snapshot-tx'});
  await db.query(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, n INTEGER)`);
  await db.query(`INSERT INTO ${TABLE} (id, n) VALUES (?, ?), (?, ?), (?, ?), (?, ?)`, [-5, 1, 1, 1, 500, 1, 900, 1]);
  const leaders = () => [...runtime.partitionServices.values()]
    .filter((s) => s.tableName === TABLE && s.isLeader);
  const [original] = leaders();
  const arrived = Promise.withResolvers();
  const delivery = Promise.withResolvers();
  const coordinator = engine.transactionCoordinator;
  const commit = coordinator.commitParticipant;
  let originalRows; let calls = 0;
  coordinator.commitParticipant = async function(session, partition, request) {
    if (partition !== original.partitionId) return commit.call(this, session, partition, request);
    assert.equal(readParticipantTransactionRow(original.db, request).state, 'PREPARED');
    arrived.resolve();
    await delivery.promise;
    const answer = await commit.call(this, session, partition, request);
    assert.equal(readParticipantTransactionRow(original.db, request).state, 'COMMITTED');
    originalRows = original.db.prepare(READ).all();
    return answer;
  };
  const response = original.resolveCommittedWrite;
  let preparedRefused = false;
  original.resolveCommittedWrite = function(entryId, answer) {
    if (answer?.reason === 'source_snapshot_participant_prepared') {
      preparedRefused = true;
      delivery.resolve();
    }
    return response.call(this, entryId, answer);
  };
  const transaction = db.transaction(async (tx) => {
    calls += 1;
    await tx.query(`INSERT INTO ${TABLE} (id, n) VALUES (?, ?)`, [73, 777]);
    return 'committed';
  });
  const workflow = engine.managedSplitWorkflow;
  const remove = workflow.dispatchSplitReplicaRemovals;
  workflow.dispatchSplitReplicaRemovals = async function(record, partition, ...args) {
    if (partition === original.partitionId) {
      delivery.resolve();
      await transaction;
    }
    return remove.call(this, record, partition, ...args);
  };
  const deadlineMs = Date.now() + 24000;
  try {
    await Promise.race([arrived.promise, transaction.then(() => assert.fail('COMMIT gate skipped'))]);
    await splitTableOnce(engine, TABLE, {deadlineMs, pause: () => delay(60)});
  } finally {
    delivery.resolve();
  }
  assert.equal(await transaction, 'committed');
  const originalHosted = () => [...runtime.partitionServices.values()]
    .some((service) => service.partitionId === original.partitionId);
  while (originalHosted() && Date.now() < deadlineMs) await delay(50);
  assert.equal(originalHosted(), false);
  assert.equal(calls, 1);
  assert.deepEqual(originalRows, EXPECTED);
  const replacements = leaders();
  assert.equal(replacements.length, 2);
  assert.ok(replacements.every((s) => s.partitionId !== original.partitionId));
  assert.deepEqual((await db.query(READ)).rows, EXPECTED);
  const replacementRows = replacements.flatMap((s) => s.db.prepare(READ).all())
    .sort((a, b) => a.id - b.id);
  assert.deepEqual(replacementRows, EXPECTED);
  assert.equal(preparedRefused, true);
});

// A transfer receiver that cannot complete for a reason that is not evidence
// about the payload (its own I/O, its own SQLite, a defect) answers the typed
// receiver_failed abort: the sender's serve ends, the leader's per-follower
// slot is freed for the next catch-up, staging is discarded as a
// publication_invalid completion discards it, and the receiver's caller gets
// a typed result. Before receiver_failed such a failure rejected the receive
// with no abort frame and the serve waited for a frame that never came (the
// wedge). A cancellation is unchanged: transfer_cancelled, staging kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Worker} from 'node:worker_threads';
import Database from 'better-sqlite3';

import {sha256Digest} from '../../src/runtime/oci-host-agent-durable-files.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME as DISPATCH,
  buildSnapshotCatchupDecision,
} from '../../src/raft/snapshot-catchup-constants.js';
import {dispatchSnapshotCatchup} from '../../src/raft/snapshot-catchup.js';
import {
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
} from '../../src/raft/snapshot-checkpoint-constants.js';
import {createSqliteStateMachineCheckpoint} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  RAFT_SNAPSHOT_TRANSFER_ABORT_REASON as ABORT,
  RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES,
  RAFT_SNAPSHOT_TRANSFER_DIRNAME,
  RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND as KIND,
  RAFT_SNAPSHOT_TRANSFER_OUTCOME as OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION,
  RAFT_SNAPSHOT_TRANSFER_STAGING_FILE,
} from '../../src/raft/snapshot-transfer-constants.js';
import {snapshotTransferChunkCount} from '../../src/raft/snapshot-transfer-receiver.js';
import {receiveSnapshotTransfer, serveSnapshotTransfer} from '../../src/raft/snapshot-transfer.js';
import {THROWN_VALUE_STACK_STATE} from '../../src/raft/thrown-value-description.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {createSealedSourceGeneration} from './snapshot-catchup-fixture.js';
import {
  PINNED_EFFECTS_TABLE, rewriteStoredDefinition, seedPinnedMirrorEffect, storedDefinition,
  unknownCollationEffectsDefinition, unknownModuleEffectsDefinition,
} from './pinned-mirror-payload-fixture.js';

const PARTITION_ID = 'sql_transactions-p1';
const STATE_TABLE = 'sql_transactions';
const ENTRY_COUNT = 3;
const SMALL_CHUNK_BYTES = 4096;
const TRANSFER_ID = 'receiver-failure-transfer';
const FOLLOWER_ADDRESS = 'node-f/partition/sql_transactions-p1-r2';
const IDENTITY = Object.freeze({
  clusterId: 'cluster-incarnation-1234',
  raftGroupId: PARTITION_ID,
  entity: Object.freeze({kind: 'partition', id: STATE_TABLE}),
  membershipEpoch: 1,
});
const PARTICIPANT_TABLE = '_participant_transactions';
// How long a transfer side may take to answer before it counts as wedged.
const ANSWER_BOUND_MS = 5000;

// A sealed generation pinning one applied mirror effect, made by the
// production creator (its scrub validates the pinned replay), and an empty
// receiver root.
async function pinnedGenerationFixture(t) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-failure-'));
  t.after(() => fs.rmSync(workDir, {recursive: true, force: true}));
  const {sourceDbPath, boundaryIndex} = await createSealedSourceGeneration({workDir,
    checkpointsRoot: path.join(workDir, 'unpinned-checkpoints'), partitionId: PARTITION_ID,
    stateTable: STATE_TABLE, term: 4, identity: IDENTITY, entryCount: ENTRY_COUNT});
  const senderRoot = path.join(workDir, 'sender-checkpoints');
  const sourceDb = new Database(sourceDbPath);
  try {
    seedPinnedMirrorEffect(sourceDb);
    const created = await createSqliteStateMachineCheckpoint({db: sourceDb, identity: IDENTITY,
      checkpointsRoot: senderRoot, raftRsGroupId: PARTITION_ID});
    assert.equal(created.descriptor?.lastIncludedIndex, boundaryIndex, 'setup: pinned generation');
  } finally {
    sourceDb.close();
  }
  const generationDir = path.join(senderRoot, String(boundaryIndex));
  return {workDir, senderRoot, generationDir, boundaryIndex,
    receiverRoot: path.join(workDir, 'receiver-checkpoints'),
    transferDir: path.join(workDir, 'receiver-checkpoints', RAFT_SNAPSHOT_TRANSFER_DIRNAME,
      String(boundaryIndex))};
}

async function answeredWithin(promise, side) {
  let timer;
  const unanswered = new Promise((resolve) => {
    timer = setTimeout(() => resolve({unanswered: side}), ANSWER_BOUND_MS);
  });
  try {
    return await Promise.race([promise, unanswered]);
  } finally {
    clearTimeout(timer);
  }
}

// The receive's answer, or the exception it rejected with (never expected).
function receiveAnswer(options) {
  return receiveSnapshotTransfer(options).then((answer) => answer,
    (error) => ({rejectedWith: error}));
}

function assertAnswered(received, served) {
  assert.equal(received.rejectedWith, undefined, 'the receive answers typed, never rejects');
  assert.equal(served.unanswered, undefined, 'the sender is answered, never left waiting');
}

async function catchUp(fixture, inflightByFollower) {
  const {a, b} = createInProcWebSocketPair();
  const dispatched = dispatchSnapshotCatchup({
    decision: buildSnapshotCatchupDecision({
      outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
      followerAddress: FOLLOWER_ADDRESS, startIndex: 1,
      failedIndex: fixture.boundaryIndex, leaderBoundary: fixture.boundaryIndex}),
    checkpointsRoot: fixture.senderRoot, identity: IDENTITY, db: null, inflightByFollower,
    socketProvider: () => a,
  });
  const received = await receiveAnswer({socket: b, checkpointsRoot: fixture.receiverRoot,
    expectedIdentity: IDENTITY});
  return {received, dispatched: await answeredWithin(dispatched, 'leader serve')};
}

async function transfer(fixture, options = {}, serveOptions = {}) {
  const {a, b} = createInProcWebSocketPair();
  const served = serveSnapshotTransfer({socket: a, checkpointsRoot: fixture.senderRoot,
    generationIndex: fixture.boundaryIndex, transferId: TRANSFER_ID,
    chunkSizeBytes: SMALL_CHUNK_BYTES, ...serveOptions});
  const received = await receiveAnswer({socket: b, checkpointsRoot: fixture.receiverRoot,
    expectedIdentity: IDENTITY, chunkSizeBytes: SMALL_CHUNK_BYTES, ...options});
  return {received, served: await answeredWithin(served, 'serve')};
}

test('validation that throws an I/O error aborts receiver_failed: the serve settles and the ' +
  'next catch-up runs', async (t) => {
  // Before the pinned-replay narrowing the I/O error was read as a corrupt
  // payload (publication_invalid); after it, without receiver_failed, the
  // receive rejected and the leader's serve and follower slot stayed held.
  const fixture = await pinnedGenerationFixture(t);
  const originalPostMessage = Worker.prototype.postMessage;
  let injected = false;
  const failing = t.mock.method(Worker.prototype, 'postMessage', function(message, ...rest) {
    if (!injected && message?.task === 'read-checkpoint' &&
        String(message.payload?.checkpointDir || '').startsWith(fixture.receiverRoot)) {
      injected = true;
      setImmediate(() => {
        this.emit('message', {
          id: message.id,
          ok: false,
          error: {name: 'SqliteError', message: 'disk I/O error', code: 'SQLITE_IOERR_READ'},
        });
      });
      return undefined;
    }
    return Reflect.apply(originalPostMessage, this, [message, ...rest]);
  });
  const inflightByFollower = new Map();
  const first = await catchUp(fixture, inflightByFollower);
  assertAnswered(first.received, first.dispatched);
  assert.equal(first.received.reason, ABORT.RECEIVER_FAILED);
  assert.equal(first.received.error.code, 'SQLITE_IOERR_READ');
  assert.equal(first.dispatched.outcome, DISPATCH.TRANSFER_ABORTED);
  assert.equal(first.dispatched.transfer.reason, ABORT.RECEIVER_FAILED);
  assert.equal(inflightByFollower.size, 0, 'the follower slot is free');
  assert.equal(fs.existsSync(fixture.transferDir), false, 'staging is discarded');
  failing.mock.restore();
  const second = await catchUp(fixture, inflightByFollower);
  assert.equal(second.dispatched.outcome, DISPATCH.SERVED, 'the next catch-up is served');
  assert.equal(second.received.outcome, OUTCOME.COMPLETED);
});

test('a staged chunk write that throws aborts receiver_failed on both sides', async (t) => {
  // Before receiver_failed the receive rejected and the serve waited for a frame.
  const fixture = await pinnedGenerationFixture(t);
  let failedOnce = false;
  const openAsync = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await Reflect.apply(openAsync, fs.promises, [file, ...rest]);
    if (!failedOnce && String(file).endsWith(RAFT_SNAPSHOT_TRANSFER_STAGING_FILE)) {
      const originalWrite = handle.write.bind(handle);
      handle.write = async (...args) => {
        if (!failedOnce) {
          failedOnce = true;
          throw Object.assign(new Error('EIO: i/o error, write'), {code: 'EIO'});
        }
        return originalWrite(...args);
      };
    }
    return handle;
  });
  const {received, served} = await transfer(fixture);
  assertAnswered(received, served);
  assert.equal(received.reason, ABORT.RECEIVER_FAILED);
  assert.equal(received.error.code, 'EIO');
  assert.equal(served.reason, ABORT.RECEIVER_FAILED);
  assert.equal(fs.existsSync(fixture.transferDir), false, 'staging is discarded');
  assert.equal(fs.existsSync(path.join(fixture.receiverRoot, String(fixture.boundaryIndex))),
    false, 'nothing is published');
});

test('a thrown Error subclass with a throwing name getter still sends receiver_failed first: ' +
  'the serve settles, the slot frees, and the second catch-up is served', async (t) => {
  const fixture = await pinnedGenerationFixture(t);
  class HostileNameError extends Error {
    get name() {
      throw new Error('name getter ran');
    }
  }
  let failedOnce = false;
  const openAsync = fs.promises.open;
  const openMock = t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await Reflect.apply(openAsync, fs.promises, [file, ...rest]);
    if (!failedOnce && String(file).endsWith(RAFT_SNAPSHOT_TRANSFER_STAGING_FILE)) {
      const originalWrite = handle.write.bind(handle);
      handle.write = async (...args) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new HostileNameError('EIO');
        }
        return originalWrite(...args);
      };
    }
    return handle;
  });
  const inflightByFollower = new Map();
  const first = await catchUp(fixture, inflightByFollower);
  assertAnswered(first.received, first.dispatched);
  assert.equal(first.received.reason, ABORT.RECEIVER_FAILED);
  assert.equal(first.received.error.message, 'EIO');
  assert.equal(first.received.error.stackState, THROWN_VALUE_STACK_STATE.FORMATTER_THREW);
  assert.equal(first.dispatched.outcome, DISPATCH.TRANSFER_ABORTED);
  assert.equal(first.dispatched.transfer.reason, ABORT.RECEIVER_FAILED);
  assert.equal(inflightByFollower.size, 0, 'the follower slot is free');
  assert.equal(fs.existsSync(fixture.transferDir), false, 'staging is discarded');
  openMock.mock.restore();
  const second = await catchUp(fixture, inflightByFollower);
  assertAnswered(second.received, second.dispatched);
  assert.equal(second.dispatched.outcome, DISPATCH.SERVED, 'the next catch-up is served');
  assert.equal(second.received.outcome, OUTCOME.COMPLETED);
});

test('a cancellation still answers transfer_cancelled and keeps its resumable staging',
  async (t) => {
    const fixture = await pinnedGenerationFixture(t);
    const cancel = new AbortController();
    const {received, served} = await transfer(fixture, {signal: cancel.signal,
      onChunkVerified: () => cancel.abort()});
    assertAnswered(received, served);
    assert.equal(received.reason, ABORT.TRANSFER_CANCELLED);
    assert.equal(received.verifiedChunkCount, 1);
    assert.equal(served.reason, ABORT.TRANSFER_CANCELLED);
    assert.ok(fs.existsSync(path.join(fixture.transferDir, RAFT_SNAPSHOT_TRANSFER_STAGING_FILE)),
      'the staged payload is kept');
    assert.ok(fs.existsSync(path.join(fixture.transferDir,
      RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE)), 'the verified boundary is kept');
  });

test('a CANCELLED frame while awaiting an outstanding chunk request stays transfer_cancelled',
  async (t) => {
    const fixture = await pinnedGenerationFixture(t);
    const cancel = new AbortController();
    let chunkAcquires = 0;
    const tokenBucket = {
      async acquire() {
        chunkAcquires += 1;
        if (chunkAcquires === 2) {
          cancel.abort();
        }
      },
    };
    const {received, served} = await transfer(
      fixture, {signal: cancel.signal}, {tokenBucket});
    assertAnswered(received, served);
    assert.equal(received.reason, ABORT.TRANSFER_CANCELLED);
    assert.equal(received.verifiedChunkCount, 1);
    assert.equal(served.reason, ABORT.TRANSFER_CANCELLED);
    assert.ok(fs.existsSync(path.join(fixture.transferDir, RAFT_SNAPSHOT_TRANSFER_STAGING_FILE)),
      'the staged payload is kept when cancelled while awaiting a chunk');
    assert.ok(fs.existsSync(path.join(fixture.transferDir,
      RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE)), 'the verified boundary is kept');
  });

// A producer that offers a generation's bytes without validating them: the
// offer carries the descriptor rebound to the bytes, as a hostile or faulty
// leader would send it.
function serveUnvalidated(socket, descriptor, payload) {
  const chunkCount = snapshotTransferChunkCount(payload.length,
    RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES);
  const answered = new Promise((resolve) => {
    socket.on('message', (data) => {
      const message = JSON.parse(data);
      if (message.kind === KIND.ABORT || message.kind === KIND.COMPLETE) resolve(message);
      if (message.kind !== KIND.CHUNK_REQUEST) return;
      const start = message.chunkIndex * RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES;
      const bytes = payload.subarray(start, start + RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES);
      const header = Buffer.from(JSON.stringify({transferId: TRANSFER_ID,
        chunkIndex: message.chunkIndex, byteLength: bytes.length,
        chunkDigest: sha256Digest(bytes)}));
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32BE(header.length);
      socket.send(Buffer.concat([prefix, header, bytes]));
    });
  });
  socket.send(JSON.stringify({kind: KIND.OFFER, protocolName: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
    protocolVersion: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION, transferId: TRANSFER_ID, descriptor,
    chunkSizeBytes: RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES, chunkCount}));
  return answered;
}

// The pinned generation's payload rewritten by a hostile producer, with its
// descriptor rebound to the rewritten bytes.
function hostileGeneration(fixture, name, rewrite) {
  const file = path.join(fixture.workDir, `${name}.payload`);
  fs.copyFileSync(path.join(fixture.generationDir, RAFT_CHECKPOINT_PAYLOAD_FILE), file);
  const db = new Database(file);
  try {
    rewrite(db);
  } finally {
    db.close();
  }
  const payload = fs.readFileSync(file);
  const sealed = JSON.parse(fs.readFileSync(
    path.join(fixture.generationDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE), 'utf8'));
  return {payload, descriptor: {...sealed, payloadByteLength: payload.length,
    payloadDigest: sha256Digest(payload)}};
}

const HOSTILE_PAYLOADS = Object.freeze([
  // The two effects-table definitions the payload validator refuses as bytes.
  {name: 'effects-unknown-collation', reason: ABORT.PUBLICATION_INVALID,
    rewrite: (db) => rewriteStoredDefinition(db, PINNED_EFFECTS_TABLE,
      unknownCollationEffectsDefinition(storedDefinition(db, PINNED_EFFECTS_TABLE)))},
  {name: 'effects-unknown-module', reason: ABORT.PUBLICATION_INVALID,
    rewrite: (db) => rewriteStoredDefinition(db, PINNED_EFFECTS_TABLE,
      unknownModuleEffectsDefinition(), {dropIndexes: true})},
  // A participant table whose read this host cannot compile: SQLite throws in
  // validation (before and after the narrowing alike), so the receiver fails.
  {name: 'participant-unknown-collation', reason: ABORT.RECEIVER_FAILED,
    rewrite: (db) => {
      db.exec(`CREATE TABLE ${PARTICIPANT_TABLE} (tx_id TEXT PRIMARY KEY, state TEXT)`);
      rewriteStoredDefinition(db, PARTICIPANT_TABLE, `CREATE TABLE ${PARTICIPANT_TABLE} ` +
        '(tx_id TEXT PRIMARY KEY, state TEXT COLLATE unknown_collation)');
    }},
]);

test('hostile payloads abort typed on both sides: no wedge, no crash', async (t) => {
  const fixture = await pinnedGenerationFixture(t);
  for (const {name, reason, rewrite} of HOSTILE_PAYLOADS) {
    const {payload, descriptor} = hostileGeneration(fixture, name, rewrite);
    const {a, b} = createInProcWebSocketPair();
    const sent = serveUnvalidated(a, descriptor, payload);
    const received = await receiveAnswer({socket: b, expectedIdentity: IDENTITY,
      checkpointsRoot: path.join(fixture.workDir, `${name}-receiver`)});
    const answer = await answeredWithin(sent, 'hostile producer');
    assertAnswered(received, answer);
    assert.equal(received.reason, reason, name);
    assert.deepEqual({kind: answer.kind, reason: answer.reason}, {kind: KIND.ABORT, reason}, name);
  }
});

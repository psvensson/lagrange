// Witnesses of quest snapshot-transfer-outcome-reported-to-raft (lead
// decisions 1 and 2 of 2026-12-06): the leader's pending snapshot entry
// (raft-rs-pending-snapshot.js) owns "this follower still needs an image";
// its one success exit is the follower's acknowledgement, a dispatch that
// answered without it is offered again after 1, 2, 4, ... (capped at 1024)
// of that follower's own heartbeat responses, and step-down, term change and
// peer removal retire it. Every offer below runs the real dispatcher on the
// leader and the real follower orchestration, receiver and install on R3, the
// lagging voter of a compacted three-voter raft-rs group. Bounds are counted
// in R3's heartbeat responses, never in wall-clock time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';

import {AddressManager} from '../../src/address/address-manager.js';
import {attachSnapshotCatchupDispatcher} from
  '../../src/bootstrap/shared/snapshot-catchup-wiring.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {ENDPOINT_STATUS, TABLES, TRANSPORT_TYPE} from '../../src/constants/index.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {buildReplacementServiceOptions} from '../../src/partition/partition-reopen-options.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {retirePartitionRaftPeer} from
  '../../src/partition/partition-service-raft-membership-administration.js';
import {createPartitionSnapshotCadence, RAFT_SNAPSHOT_CADENCE_OUTCOME} from
  '../../src/partition/partition-snapshot-cadence.js';
import {bulkConnectionTransferSocket} from '../../src/raft/bulk-connection-transfer-socket.js';
import {durableRecordBootstrap} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
} from '../../src/raft/raft-operation-port-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {RAFT_RS_RECORD_TABLES} from '../../src/raft/raft-rs-durable-store-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {
  PENDING_SNAPSHOT_OUTCOME,
  answerPendingSnapshotResponse,
  countPendingSnapshotResponse,
  notePendingSnapshotHeartbeat,
  pendingSnapshotAckMessage,
  pendingSnapshotReofferAfter,
  recordPendingSnapshot,
  settlePendingSnapshotAnswer,
} from '../../src/raft/raft-rs-pending-snapshot.js';
import {sendMessages} from '../../src/raft/raft-rs-peer-delivery.js';
import {RUNTIME_FAULT_REPORT} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {setActualCoreEntryObserver} from '../../src/raft/raft-rs-runtime-owner.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {buildSnapshotCatchupIdentityFromCache, dispatchSnapshotCatchup,
  orchestrateSnapshotCatchupInstall} from '../../src/raft/snapshot-catchup.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME,
  buildSnapshotCatchupDecision,
} from '../../src/raft/snapshot-catchup-constants.js';
import {listCheckpointGenerations} from '../../src/raft/snapshot-checkpoint-store.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {createBulkTransferChannelRegistry} from '../../src/transport/bulk-transfer-channel.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {createLoopbackTransport} from '../partition/partition-service-test-support.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const DISPATCH = RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME;
const OUTCOME = PENDING_SNAPSHOT_OUTCOME;
const NODE_ID = 'node-1';
const TABLE = 'items';
const PARTITION = 'items-p1';
const VOTERS = Object.freeze([1, 2, 3].map((n) => [`${PARTITION}-r${n}`, `node-${n}`]));
const [R1, , R3] = VOTERS;
const BUDGET_MS = 15000;
const TEST_TIMEOUT_MS = 60000;
const HEARTBEAT_MS = 20;
const CHUNK_BYTES = 4096;
// The window of a bound: R3's heartbeat responses (about 3 s at 20 ms).
const WINDOW_RESPONSES = 150;
const QUIET_RESPONSES = 30;
const SILENT_RESPONSES = 100;
const SCHEMA = Object.freeze({tableName: TABLE, columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'payload', type: 'TEXT'}]});

let faultLines = [];

function resetSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
}

beforeEach(() => {
  resetSingletons();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID},
    raft: {heartbeatIntervalMs: HEARTBEAT_MS, electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300}});
  const logging = LoggingService.getInstance();
  logging.initialize({level: 'fatal'});
  faultLines = [];
  logging.error = (message, context = {}) => {
    faultLines.push({message, context});
  };
});
afterEach(resetSingletons);

// The leader's typed observation of each dispatch answered without the
// acknowledgement (the runtime fault report).
const unacknowledged = (peerId = null) => faultLines
  .filter(({context}) => context.report === RUNTIME_FAULT_REPORT.SNAPSHOT_OFFER_UNACKNOWLEDGED &&
    (peerId === null || String(context.peerId) === peerId))
  .map(({context}) => context);

// The decision's stated bound over W of the follower's responses.
const statedBound = (responses) =>
  Math.floor(Math.log2(responses)) + 1 + Math.floor(responses / 1024);

const appliedOf = (file) => {
  const db = new Database(file, {readonly: true});
  try {
    return Number(RaftRsDurableStore.readAppliedIndexIn(db, PARTITION));
  } finally {
    db.close();
  }
};
const commitOf = (leader) => Number(leader.raft.readStatus().commitIndex);
const matchedOf = (leader, member) => leader.raft.readStatus().followerProgress?.[member[0]];
const generationsOf = (service) =>
  listCheckpointGenerations(resolveReplicaCheckpointsRoot(service.dbPath));
const identityOf = (leader) => buildSnapshotCatchupIdentityFromCache({partitionId: PARTITION,
  tableName: TABLE, systemTableCache: leader.systemTableCache});

async function write(leader, from, to, bytes = 0) {
  const pad = 'x'.repeat(bytes);
  for (let id = from; id <= to; id += 1) {
    const answer = await leader.executeQuery(`INSERT INTO ${TABLE} (id, payload) VALUES (?, ?)`,
      [id, `${pad}r${id}`], {entryId: `row-${id}`});
    assert.equal(answer.success, true, `setup: write ${id}`);
  }
}

function adopt(context, next) {
  context.group.services[2] = next;
  context.owners.host(next);
  context.r3 = next;
  context.cleanup.push(() => next.shutdown());
  return next;
}

async function reopen(context, stopped) {
  const next = new PartitionService({...buildReplacementServiceOptions(stopped),
    bootstrapMembership: durableRecordBootstrap(), transport: stopped.transport,
    systemTableCache: stopped.systemTableCache});
  await next.initialize();
  return adopt(context, next);
}

function afterRealShutdown(follower, after) {
  const real = follower.shutdown.bind(follower);
  follower.shutdown = async (...args) => {
    await real(...args);
    await after(follower);
  };
}

function deleteDurableRecord(follower) {
  const db = new Database(follower.dbPath);
  try {
    for (const table of RAFT_RS_RECORD_TABLES) db.prepare(`DELETE FROM ${table}`).run();
  } finally {
    db.close();
  }
}

// The fault each mode injects on R3 before the real orchestration runs.
const FOLLOWER_FAULTS = Object.freeze({
  'refuse-history': (context, follower) => afterRealShutdown(follower, deleteDurableRecord),
  'crash': (context, follower) => afterRealShutdown(follower, () => {
    throw new Error('witness: crash between receive and install');
  }),
  'shutdown-refuses': (context, follower) => {
    follower.shutdown = async () => {
      throw new Error('witness: shutdown refused, the service keeps running');
    };
  },
  'publish-blocked': (context, follower) => {
    const root = resolveReplicaCheckpointsRoot(follower.dbPath);
    fs.mkdirSync(root, {recursive: true});
    const target = path.join(root, String(context.compactedAt));
    if (!fs.existsSync(target)) fs.writeFileSync(target, 'witness: blocks publication');
  },
});

function cutAt(socket, frame) {
  const send = socket.send.bind(socket);
  let frames = 0;
  socket.send = (data, ...rest) => {
    frames += 1;
    if (frames === frame) socket.terminate();
    return send(data, ...rest);
  };
}

function dropComplete(socket) {
  const send = socket.send.bind(socket);
  socket.send = (data, ...rest) => {
    if (typeof data === 'string' && data.includes('"kind":"complete"')) {
      setTimeout(() => socket.terminate(), 0);
      return undefined;
    }
    return send(data, ...rest);
  };
}

function leaderDispatch(context, decision, socketProvider) {
  const {leader} = context;
  return dispatchSnapshotCatchup({decision, identity: identityOf(leader),
    checkpointsRoot: resolveReplicaCheckpointsRoot(leader.dbPath), db: leader.db,
    socketProvider, chunkSizeBytes: CHUNK_BYTES});
}

function followerInstall(context, follower, socket) {
  return orchestrateSnapshotCatchupInstall({service: follower, receiveOptions: {socket,
    expectedIdentity: identityOf(context.leader), chunkSizeBytes: CHUNK_BYTES,
    checkpointsRoot: resolveReplicaCheckpointsRoot(follower.dbPath)},
  createPartitionService: async (options) => {
    const next = new PartitionService({...options, transport: context.leader.transport,
      systemTableCache: follower.systemTableCache});
    await next.initialize();
    return next;
  },
  registerReplacementService: (next) => adopt(context, next),
  }).catch((error) => ({outcome: 'threw', detail: error.message}));
}

// One offer: the real dispatcher on the leader, the real orchestration on R3.
async function offer(context, decision, mode) {
  if (mode === 'no-socket') {
    return {dispatched: await leaderDispatch(context, decision, async () => null)};
  }
  if (mode === 'slow-no-socket') {
    return {dispatched: await leaderDispatch(context, decision, async () => {
      await context.slowRelease;
      return null;
    })};
  }
  const follower = context.r3;
  const {a, b} = createInProcWebSocketPair();
  if (mode === 'abort-mid') cutAt(a, 3);
  if (mode === 'abort-late') dropComplete(b);
  FOLLOWER_FAULTS[mode]?.(context, follower);
  const [dispatched, installed] = await Promise.all([
    leaderDispatch(context, decision, async () => a).then((d) => {
      if (d.outcome !== DISPATCH.SERVED) a.close();
      return d;
    }),
    followerInstall(context, follower, b)]);
  if (mode === 'crash') await reopen(context, follower);
  return {dispatched, installed};
}

function modeFor(context) {
  if (context.healedMode) return context.healedMode;
  return context.plan[Math.min(context.offers.length, context.plan.length - 1)];
}

// R3's heartbeat responses delivered to the leader, counted on the shared
// transport; while context.silent is set they are dropped.
function countFollowerResponses(transport, context) {
  const deliver = transport.deliver.bind(transport);
  transport.deliver = (address, payload, ...rest) => {
    const message = payload?.message;
    if (message?.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE) {
      context.anyResponses += 1;
    }
    if (address === context.leaderAddress &&
        message?.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE) {
      const from = String(message.from);
      if (from === context.r3PeerId) {
        if (context.silent) return Promise.resolve(undefined);
        context.responses += 1;
      } else if (from === context.r2PeerId) {
        context.r2Responses += 1;
      }
    }
    return deliver(address, payload, ...rest);
  };
}

function hostDispatcher(context) {
  return (decision) => {
    if (!decision.followerAddress.endsWith(`/${R3[0]}`)) return null;
    const mode = modeFor(context);
    const slot = {mode, responses: context.responses, commit: commitOf(context.leader),
      matched: matchedOf(context.leader, R3)};
    context.offers.push(slot);
    const done = offer(context, decision, mode).then((result) => {
      slot.outcome = result.dispatched.outcome;
      slot.install = result.installed?.outcome ?? null;
      slot.answeredAt = context.responses;
      return result.dispatched;
    });
    context.pending.push(done);
    return done;
  };
}

async function lagR3(context, rows, bytes) {
  const {group, leader} = context;
  await write(leader, 1, 2);
  const applied = commitOf(leader);
  assert.equal(await group.waitFor(() => appliedOf(group.dbFileOf(R3)) >= applied), true,
    'setup: R3 applies the first rows');
  const stopped = group.services[2];
  await stopped.shutdown();
  await write(leader, 3, 2 + rows, bytes);
  const tick = await createPartitionSnapshotCadence({service: leader, entryThreshold: 1})
    .tick(Date.now());
  assert.equal(tick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED, 'setup: compaction');
  context.compactedAt = tick.checkpointedIndex;
  context.generationsAtStart = generationsOf(leader);
  return stopped;
}

async function withLaggingVoter({plan, rows = 4, bytes = 0, beforeReopen = null}, body) {
  const transport = createLoopbackTransport();
  const context = {plan, offers: [], pending: [], cleanup: [], responses: 0,
    r2Responses: 0, anyResponses: 0, silent: false, healedMode: null};
  countFollowerResponses(transport, context);
  const group = await formAdmittedGroup({partitionId: PARTITION, members: [...VOTERS],
    tempPrefix: 'snapshot-pending-entry-', budgetMs: BUDGET_MS, transport,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: SCHEMA}});
  context.group = group;
  context.owners = await attachPartitionReleaseOwners(group.services, {
    directory: path.dirname(group.dbFileOf(R1)), budgetMs: BUDGET_MS});
  try {
    await context.owners.release(PARTITION);
    const leader = group.services[0];
    context.leader = leader;
    context.leaderAddress = group.addressOf(R1);
    context.r2PeerId = String(group.services[1].raft.readStatus().peerId);
    const stopped = await lagR3(context, rows, bytes);
    leader.onSnapshotCatchupNeeded = hostDispatcher(context);
    if (beforeReopen) await beforeReopen(context);
    const reopened = await reopen(context, stopped);
    context.r3PeerId = String(reopened.raft.readStatus().peerId);
    return await body(context);
  } finally {
    context.silent = false;
    await Promise.allSettled(context.pending);
    for (const step of context.cleanup.reverse()) await step().catch(() => undefined);
    await context.owners.dispose();
    await group.dispose();
  }
}

const waitFor = (context, predicate) => context.group.waitFor(predicate);

async function answered(context, count) {
  assert.equal(await waitFor(context, () => context.offers.length >= count &&
    context.offers.slice(0, count).every((slot) => slot.outcome !== undefined)), true,
  `${count} offer(s) answered (${JSON.stringify(context.offers)})`);
}

async function converged(context) {
  const {group, leader} = context;
  assert.equal(await waitFor(context, () => {
    const commit = commitOf(leader);
    return appliedOf(group.dbFileOf(R3)) >= commit && matchedOf(leader, R3) === commit;
  }), true, `R3 converges (${JSON.stringify(context.offers)})`);
}

async function responsesPass(context, count, field = 'responses') {
  const target = context[field] + count;
  assert.equal(await waitFor(context, () => context[field] >= target), true,
    `${count} more ${field} are observed`);
}

// Appends resume after the image: R3 applies new rows without another offer.
async function appendsResume(context) {
  const offers = context.offers.length;
  const top = commitOf(context.leader);
  await write(context.leader, 900, 901);
  await converged(context);
  assert.equal(commitOf(context.leader) > top, true, 'the new rows commit');
  assert.equal(context.offers.length, offers, 'no further offer: appends resume');
}

// Leader-side quiet path: with no pending entry a caught-up follower's
// heartbeat response steps without a status read (raft-rs-status-observation
// L98 and the batching predicate both read pendingSnapshotPeers.size).
async function statusReadsOver(context, responses) {
  let reads = 0;
  setActualCoreEntryObserver((entry) => {
    if (entry.groupId === PARTITION && entry.operation === 'status') reads += 1;
  });
  try {
    await responsesPass(context, responses, 'r2Responses');
  } finally {
    setActualCoreEntryObserver(null);
  }
  return reads;
}

function assertLaggingNeverMatched(context, failedSlots) {
  for (const slot of failedSlots) {
    assert.equal(slot.matched < slot.commit, true,
      `a re-offer never makes the lagging voter look matched (${JSON.stringify(slot)})`);
  }
}

const sealedSince = (context) =>
  generationsOf(context.leader).filter((g) => !context.generationsAtStart.includes(g));

test('w-no-socket-reoffered: a dispatch without a socket is offered again after one ' +
  'response and converges', {timeout: TEST_TIMEOUT_MS}, (t) =>
  withLaggingVoter({plan: ['no-socket', 'serve']}, async (context) => {
    await answered(context, 2);
    await converged(context);
    const [first, second] = context.offers;
    assert.equal(first.outcome, DISPATCH.SOCKET_UNAVAILABLE);
    assert.equal(second.outcome, DISPATCH.SERVED);
    assert.equal(second.install, 'installed_and_recreated');
    assert.equal(second.responses - first.answeredAt <= 2, true,
      `re-offered after the first response (${second.responses - first.answeredAt})`);
    assertLaggingNeverMatched(context, [first, second]);
    t.diagnostic(`MEASURED first re-offer after ${second.responses - first.answeredAt} ` +
      'R3 response(s) counted since the answer');
    const lines = unacknowledged();
    assert.deepEqual(lines.map(({outcome, failures, reofferAfterResponses}) =>
      [outcome, failures, reofferAfterResponses]),
    [[DISPATCH.SOCKET_UNAVAILABLE, 1, 1]],
    'the failed dispatch is observed typed with the failure count; the served one ' +
    'was acknowledged');
    await appendsResume(context);
  }));

test('w-aborted-transfer-reoffered: a channel closed mid-image is offered again and ' +
  'converges', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['abort-mid', 'serve'], rows: 40, bytes: 1024}, async (context) => {
    await answered(context, 2);
    await converged(context);
    assert.deepEqual(context.offers.map((slot) => slot.outcome),
      [DISPATCH.TRANSFER_ABORTED, DISPATCH.SERVED]);
    assert.equal(context.offers[0].install, 'receive_failed');
    assertLaggingNeverMatched(context, context.offers);
    await appendsResume(context);
  }));

test('w-history-refusal-bounded: a follower that refuses after the image and stays down ' +
  'is offered nothing more', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['refuse-history']}, async (context) => {
    await answered(context, 1);
    assert.equal(context.offers[0].outcome, DISPATCH.SERVED);
    assert.equal(context.offers[0].install, 'install_rejected');
    await responsesPass(context, WINDOW_RESPONSES, 'r2Responses');
    assert.equal(context.offers.length, 1, 'no further offer, no transfer loop');
    assert.equal(matchedOf(context.leader, R3) < commitOf(context.leader), true);
    assert.deepEqual(unacknowledged(), [],
      'served to a follower that stays down stays untyped (decision 1, D-D)');
    assert.deepEqual(sealedSince(context), []);
  }));

test('w-receiver-crash-reoffered: a follower that dies mid-install and reopens is offered ' +
  'again and converges', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['crash', 'serve']}, async (context) => {
    await answered(context, 2);
    await converged(context);
    assert.deepEqual(context.offers.map((slot) => [slot.outcome, slot.install]),
      [[DISPATCH.SERVED, 'shutdown_failed'], [DISPATCH.SERVED, 'installed_and_recreated']]);
    assert.deepEqual(unacknowledged().map(({outcome, failures}) => [outcome, failures]),
      [[DISPATCH.SERVED, 1]], 'the served, unacknowledged image is observed when the ' +
      'reopened follower answers below its index');
    await appendsResume(context);
  }));

test('w-success-reported-once: one served image is acknowledged once; appends resume and ' +
  'the entry is gone', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['serve']}, async (context) => {
    await answered(context, 1);
    await converged(context);
    await responsesPass(context, WINDOW_RESPONSES);
    assert.equal(context.offers.length, 1,
      `no offer after the acknowledgement (${JSON.stringify(context.offers)})`);
    assert.deepEqual(unacknowledged(), [], 'an acknowledged image is never reported');
    await appendsResume(context);
    const reads = await statusReadsOver(context, QUIET_RESPONSES);
    assert.equal(reads < QUIET_RESPONSES / 2, true,
      `the quiet heartbeat path is on again after the acknowledgement (${reads} status ` +
      `reads over ${QUIET_RESPONSES} responses)`);
  }));

test('w-late-abort-one-image: the dispatcher says aborted but the follower installed: ' +
  'exactly one image', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['abort-late', 'serve'], rows: 40, bytes: 1024}, async (context) => {
    await answered(context, 1);
    await converged(context);
    await responsesPass(context, QUIET_RESPONSES);
    assert.deepEqual(context.offers.map((slot) => [slot.outcome, slot.install]),
      [[DISPATCH.TRANSFER_ABORTED, 'installed_and_recreated']], 'exactly one image');
    await appendsResume(context);
  }));

test('w-reoffer-bound-counted: a persistently unreachable follower gets the stated bound ' +
  'of offers, no transfer, no seal; a silent one gets none', {timeout: TEST_TIMEOUT_MS}, (t) =>
  withLaggingVoter({plan: ['no-socket']}, async (context) => {
    await answered(context, 1);
    const from = context.offers[0].answeredAt;
    await responsesPass(context, WINDOW_RESPONSES);
    const window = context.responses - from;
    const offers = context.offers.length - 1;
    assert.equal(offers <= statedBound(window), true,
      `offers ${offers} within the bound ${statedBound(window)} over ${window} responses`);
    assert.equal(offers >= Math.floor(Math.log2(window + 1)) - 1, true,
      `offers ${offers} keep pace with the backoff over ${window} responses`);
    assert.equal(context.offers.every((slot) => slot.outcome === undefined ||
      slot.outcome === DISPATCH.SOCKET_UNAVAILABLE), true, 'no transfer');
    assert.deepEqual(sealedSince(context), [], 'no seal per re-offer');
    assertLaggingNeverMatched(context, context.offers);
    t.diagnostic(`MEASURED ${offers} offers after the first over ${window} R3 responses ` +
      `(bound ${statedBound(window)}), ${unacknowledged().length} unacknowledged reports`);
    context.silent = true;
    const silentFrom = context.offers.length;
    await responsesPass(context, SILENT_RESPONSES, 'r2Responses');
    assert.equal(context.offers.length, silentFrom,
      'a follower that answers no heartbeat is offered nothing (other responses never count)');
  }));

async function boundedLoopThenHeal(t, context, heal) {
  await answered(context, 1);
  const from = context.offers[0].answeredAt;
  await responsesPass(context, WINDOW_RESPONSES);
  await Promise.allSettled(context.pending);
  const window = context.responses - from;
  const transfers = context.offers.length - 1;
  assert.equal(transfers <= statedBound(window), true,
    `full transfers ${transfers} within the bound ${statedBound(window)} over ${window} ` +
    `responses (${JSON.stringify(context.offers.slice(0, 3))})`);
  assert.deepEqual(sealedSince(context), [], 'no seal per re-offer');
  t.diagnostic(`MEASURED ${transfers} full transfers after the first over ${window} R3 ` +
    `responses (bound ${statedBound(window)}); first: ${JSON.stringify(context.offers[0])}`);
  heal(context);
  context.healedMode = 'serve';
  await converged(context);
  await appendsResume(context);
  return transfers;
}

test('w-answering-refuser-bounded (a): a follower whose shutdown keeps failing gets at most ' +
  'the bound of full images and heals when the cause ends', {timeout: TEST_TIMEOUT_MS}, (t) =>
  withLaggingVoter({plan: ['shutdown-refuses']}, (context) => {
    context.cleanup.push(async () => {
      delete context.r3.shutdown;
    });
    return boundedLoopThenHeal(t, context, () => {
      delete context.r3.shutdown;
    });
  }));

test('w-answering-refuser-bounded (b): a follower that cannot publish the image gets at most ' +
  'the bound of full images and heals when the cause ends', {timeout: TEST_TIMEOUT_MS}, (t) =>
  withLaggingVoter({plan: ['publish-blocked']}, (context) =>
    boundedLoopThenHeal(t, context, () => {
      fs.rmSync(path.join(resolveReplicaCheckpointsRoot(context.r3.dbPath),
        String(context.compactedAt)), {force: true});
    })));

test('w-step-down-retires: an answer arriving after the leader stepped down is a no-op; the ' +
  'old leader offers nothing more', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['no-socket', 'slow-no-socket']}, async (context) => {
    let release;
    context.slowRelease = new Promise((resolve) => {
      release = resolve;
    });
    context.cleanup.push(async () => release());
    const {leader, group} = context;
    const oldLeaderPeer = String(leader.raft.readStatus().peerId);
    assert.equal(await waitFor(context, () => context.offers.length >= 2), true,
      'a second offer is in flight');
    const successor = group.services[1];
    await turnChainValue(leader.raft.transferLeadership({
      successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED, replicaIdentity: successor.replicaId}));
    assert.equal(await waitFor(context, () => leader.raft.readStatus().role === 'follower' &&
      successor.raft.readStatus().role === 'leader'), true, 'setup: the leader steps down');
    release();
    await answered(context, 2);
    await responsesPass(context, QUIET_RESPONSES, 'anyResponses');
    assert.deepEqual(unacknowledged(oldLeaderPeer).map(({outcome, failures}) =>
      [outcome, failures]), [[DISPATCH.SOCKET_UNAVAILABLE, 1]],
    'the answer after step-down settles nothing');
    assert.equal(context.offers.length, 2, 'the old leader offers nothing more');
  }));

test('w-removal-retires: the peer leaving the configuration retires its entry; commit stays ' +
  'on the remaining quorum', {timeout: TEST_TIMEOUT_MS}, () =>
  withLaggingVoter({plan: ['no-socket']}, async (context) => {
    const {leader} = context;
    await answered(context, 2);
    const pendingReads = await statusReadsOver(context, QUIET_RESPONSES);
    assert.equal(matchedOf(leader, R3) < commitOf(leader), true);
    await retirePartitionRaftPeer(leader, R3[0]);
    assert.equal(await waitFor(context, () => matchedOf(leader, R3) === undefined), true,
      'setup: the removal is applied on the leader');
    await context.r3.shutdown();
    const offers = context.offers.length;
    const reads = await statusReadsOver(context, QUIET_RESPONSES);
    assert.equal(reads < QUIET_RESPONSES / 2, true,
      `the quiet heartbeat path is on again after the removal (${reads} status reads, ` +
      `${pendingReads} while pending)`);
    await write(leader, 900, 900);
    assert.equal(context.offers.length, offers, 'no offer to a removed peer');
  }));

// Typed no-ops of the owner itself, on a runtime group's own fields.
function ownerGroup({raftState = 2, term = '3', peers = ['1', '7']} = {}) {
  const group = {groupId: 'g', replicaIdentity: 'r1', peerId: '1', closed: false,
    pendingSnapshotPeers: new Map(), offered: [], reported: [],
    lastStatus: {raftState, term, progress: peers.map((id) => ({id}))},
    snapshotCatchupNeeded: (decision) => {
      group.offered.push(decision);
      return null;
    },
    reportFault: (kind, fields) => group.reported.push(fields)};
  return group;
}
const heartbeatFrom = (from, commit = '5', term = '3') =>
  ({msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE, from, to: '1', term, commit});
const failedEntry = (term = '3') => ({index: '10', term, decision: {}, failures: 1,
  deferrals: 0, responses: 0, heartbeats: 1, inFlight: false,
  servedReportPending: false, outcome: DISPATCH.SOCKET_UNAVAILABLE});
const heartbeatTo = (to, term = '3') =>
  ({msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT, from: '1', to, term});

test('w-stale-reoffer-typed-noops: another term, a non-leader and a removed peer are typed ' +
  'no-ops that retire the entry', () => {
  const cases = [
    [{}, failedEntry('2'), OUTCOME.STALE_TERM],
    [{raftState: 0}, failedEntry(), OUTCOME.NOT_LEADER],
    [{peers: ['1']}, failedEntry(), OUTCOME.PEER_NOT_IN_CONFIGURATION],
  ];
  for (const [status, entry, expected] of cases) {
    const group = ownerGroup(status);
    group.pendingSnapshotPeers.set('7', entry);
    assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), expected);
    assert.deepEqual(group.offered, [], `${expected}: nothing is offered`);
    assert.equal(group.pendingSnapshotPeers.has('7'), false, `${expected}: the entry retires`);
  }
});

test('w-answer-and-gate-typed: an answered entry is no-op, in-flight and not-a-failure ' +
  'answers advance nothing, the backoff is 1, 2, 4 ... 1024', () => {
  const group = ownerGroup();
  const entry = failedEntry();
  group.pendingSnapshotPeers.set('7', entry);
  entry.inFlight = true;
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), OUTCOME.IN_FLIGHT);
  assert.equal(settlePendingSnapshotAnswer(group, '7', entry,
    {outcome: DISPATCH.ALREADY_IN_FLIGHT}), OUTCOME.ANSWER_NOT_A_FAILURE);
  assert.equal(entry.failures, 1, 'already_in_flight advances nothing');
  assert.deepEqual(group.reported, []);
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('8')), OUTCOME.NOT_PENDING,
    'another follower\'s response is not counted');
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), OUTCOME.BEFORE_ANSWER,
    'already_in_flight resets the response window until a post-answer heartbeat');
  assert.equal(notePendingSnapshotHeartbeat(group, heartbeatTo('7')), true);
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), OUTCOME.OFFERED);
  assert.deepEqual(pendingSnapshotAckMessage(group, heartbeatFrom('7', '10'))?.index, '10',
    'the acknowledgement is the success exit');
  assert.equal(settlePendingSnapshotAnswer(group, '7', entry,
    {outcome: DISPATCH.SOCKET_UNAVAILABLE}), OUTCOME.ANSWER_STALE,
  'an answer for an acknowledged entry is a no-op');
  assert.deepEqual(group.reported, []);
  recordPendingSnapshot(group, {to: '7', term: '3'}, '12', {});
  const fresh = group.pendingSnapshotPeers.get('7');
  assert.deepEqual([fresh.failures, fresh.deferrals, fresh.responses], [0, 0, 0],
    'a new entry starts at zero');
  assert.equal(settlePendingSnapshotAnswer(group, '7', fresh,
    {outcome: DISPATCH.SOCKET_UNAVAILABLE}), OUTCOME.ANSWER_FAILED);
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), OUTCOME.BEFORE_ANSWER,
    'a response to a heartbeat sent before the answer is not counted');
  assert.equal(notePendingSnapshotHeartbeat(group, heartbeatTo('7')), true);
  assert.equal(countPendingSnapshotResponse(group, heartbeatFrom('7')), OUTCOME.OFFERED,
    'its first failure is offered again after one response');
  assert.deepEqual([1, 2, 3, 4, 10, 11, 12, 40].map(pendingSnapshotReofferAfter),
    [1, 2, 4, 8, 512, 1024, 1024, 1024]);
});

// Reserve and immediately release a loopback TCP port so dialing it produces a
// real ECONNREFUSED without colliding with any listening service.
function reserveClosedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

function seedFollowerEndpointCache(nodeId, port) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
    node_id: nodeId, boot_incarnation: TEST_BOOT_INCARNATION, status: 'active',
  });
  cache.applySystemTableChange(TABLES.NODE_ENDPOINTS, CDC_OPERATION.INSERT, {
    endpoint_id: `ep-${nodeId}`, node_id: nodeId,
    boot_incarnation: TEST_BOOT_INCARNATION,
    transport_type: TRANSPORT_TYPE.WEBSOCKET,
    address: `ws://127.0.0.1:${port}`,
    status: ENDPOINT_STATUS.ACTIVE, priority: 1,
  });
  return cache;
}

function productionFollowerInstall(context, follower, socket) {
  return orchestrateSnapshotCatchupInstall({service: follower, receiveOptions: {socket,
    expectedIdentity: identityOf(context.leader),
    checkpointsRoot: resolveReplicaCheckpointsRoot(follower.dbPath)},
  createPartitionService: async (options) => {
    const next = new PartitionService({...options, transport: context.leader.transport,
      systemTableCache: follower.systemTableCache});
    await next.initialize();
    return next;
  },
  registerReplacementService: (next) => adopt(context, next),
  });
}

test('w-real-wiring-dial-refused: real attachSnapshotCatchupDispatcher ECONNREFUSED backs ' +
  'off within bound and converges once a bulk channel connects', {timeout: TEST_TIMEOUT_MS},
async (t) => {
  const closedPort = await reserveClosedPort();
  const leaderRegistry = createBulkTransferChannelRegistry({nodeId: NODE_ID});
  const peerRegistry = createBulkTransferChannelRegistry({nodeId: R3[1]});
  const systemTableCache = seedFollowerEndpointCache(R3[1], closedPort);
  const messageRouter = {nodeId: NODE_ID, nodeAddress: `ws://${NODE_ID}:7000`,
    advertisedAddress: `ws://${NODE_ID}:7000`, bootIncarnation: TEST_BOOT_INCARNATION,
    bulkChannelRegistry: leaderRegistry};
  try {
    await withLaggingVoter({
      plan: ['serve'],
      beforeReopen: (context) => {
        attachSnapshotCatchupDispatcher({service: context.leader, systemTableCache, messageRouter});
        const wired = context.leader.onSnapshotCatchupNeeded;
        context.leader.onSnapshotCatchupNeeded = (decision) => {
          if (!decision.followerAddress.endsWith(`/${R3[0]}`)) return null;
          const slot = {responses: context.responses, commit: commitOf(context.leader),
            matched: matchedOf(context.leader, R3)};
          context.offers.push(slot);
          const done = wired(decision).then((res) => {
            slot.outcome = res?.outcome ?? null;
            slot.detail = res?.detail ?? null;
            slot.answeredAt = context.responses;
            return res;
          });
          context.pending.push(done);
          return done;
        };
      },
    }, async (context) => {
      await answered(context, 1);
      assert.equal(context.offers[0].outcome, DISPATCH.SOCKET_UNAVAILABLE,
        'real ECONNREFUSED settles as typed socket_unavailable, never null');
      assert.match(String(context.offers[0].detail), /ECONNREFUSED/);
      const from = context.offers[0].answeredAt;
      await responsesPass(context, QUIET_RESPONSES);
      const window = context.responses - from;
      const reoffers = context.offers.length - 1;
      assert.equal(reoffers >= 3, true,
        `first offer is not stranded (${reoffers} re-offers over ${window} responses)`);
      assert.equal(reoffers <= statedBound(window), true,
        `dial failures stay within stated bound (${reoffers} <= ${statedBound(window)})`);
      assert.deepEqual(sealedSince(context), [], 'no seal per dial re-offer');
      assert.equal(unacknowledged().every((line) =>
        line.outcome === DISPATCH.SOCKET_UNAVAILABLE), true);
      t.diagnostic(`MEASURED real wiring ECONNREFUSED: ${reoffers} re-offers over ${window} ` +
        `R3 responses (bound ${statedBound(window)})`);
      const pair = createInProcWebSocketPair();
      leaderRegistry.adoptIncomingSocket({nodeId: R3[1], ws: pair.a});
      const peerConn = peerRegistry.adoptIncomingSocket({nodeId: NODE_ID, ws: pair.b});
      const installDone = productionFollowerInstall(
        context, context.r3, bulkConnectionTransferSocket(peerConn));
      await converged(context);
      const installed = await installDone;
      assert.equal(installed.outcome, 'installed_and_recreated');
      await appendsResume(context);
    });
  } finally {
    leaderRegistry.closeAll();
    peerRegistry.closeAll();
  }
});

test('w-dispatch-throw-and-reject-backed-off: sync throws, rejected promises, and wired ' +
  'unexpected exceptions settle as typed failures and back off', async () => {
  const syncGroup = ownerGroup();
  syncGroup.snapshotCatchupNeeded = () => {
    throw new Error('sync boom');
  };
  assert.equal(recordPendingSnapshot(syncGroup, {to: '7', term: '3'}, '10', {}), OUTCOME.OFFERED);
  const syncEntry = syncGroup.pendingSnapshotPeers.get('7');
  assert.equal(syncEntry.inFlight, false, 'sync throw never leaves inFlight stranded true');
  assert.equal(syncEntry.failures, 1);
  assert.deepEqual(syncGroup.reported.map(({outcome, failures}) => [outcome, failures]),
    [[OUTCOME.DISPATCH_THREW, 1]]);
  assert.equal(notePendingSnapshotHeartbeat(syncGroup, heartbeatTo('7')), true);
  assert.equal(countPendingSnapshotResponse(syncGroup, heartbeatFrom('7')), OUTCOME.OFFERED);
  assert.equal(syncEntry.failures, 2, 'subsequent sync throw escalates backoff');

  const asyncGroup = ownerGroup();
  asyncGroup.snapshotCatchupNeeded = () => Promise.reject(new Error('async boom'));
  recordPendingSnapshot(asyncGroup, {to: '7', term: '3'}, '10', {});
  await new Promise((resolve) => setImmediate(resolve));
  const asyncEntry = asyncGroup.pendingSnapshotPeers.get('7');
  assert.equal(asyncEntry.inFlight, false);
  assert.equal(asyncEntry.failures, 1);
  assert.deepEqual(asyncGroup.reported.map(({outcome, failures}) => [outcome, failures]),
    [[OUTCOME.DISPATCH_THREW, 1]]);
  assert.equal(notePendingSnapshotHeartbeat(asyncGroup, heartbeatTo('7')), true);
  assert.equal(countPendingSnapshotResponse(asyncGroup, heartbeatFrom('7')), OUTCOME.OFFERED);

  const brokenService = {partitionId: PARTITION, tableName: TABLE, dbPath: '/tmp/nope.db',
    db: null};
  const brokenCache = {
    getAll: () => {
      throw new Error('cache read exploded');
    },
    filter: () => {
      throw new Error('cache read exploded');
    },
  };
  attachSnapshotCatchupDispatcher({service: brokenService, systemTableCache: brokenCache,
    messageRouter: {nodeId: NODE_ID, bulkChannelRegistry: null}});
  const wiredAnswer = await brokenService.onSnapshotCatchupNeeded(buildSnapshotCatchupDecision({
    outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
    followerAddress: `${R3[1]}/partition/${R3[0]}`, startIndex: 1, failedIndex: 6,
    leaderBoundary: 6,
  }));
  assert.equal(wiredAnswer.outcome, DISPATCH.DISPATCH_FAILED);
  assert.match(wiredAnswer.detail, /cache read exploded/);
});

test('w-cross-partition-already-in-flight: fresh entry recovers after sibling partition ' +
  'releases follower; backed-off entry preserves backoff on NOT_A_FAILURE/untyped',
{timeout: TEST_TIMEOUT_MS}, async () => {
  let releaseSibling;
  const siblingGate = new Promise((resolve) => {
    releaseSibling = resolve;
  });
  let siblingDispatch = null;
  await withLaggingVoter({
    plan: ['serve'],
    beforeReopen: (context) => {
      siblingDispatch = dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: `${R3[1]}/partition/${R3[0]}`,
          startIndex: 1, failedIndex: context.compactedAt, leaderBoundary: context.compactedAt,
        }),
        checkpointsRoot: resolveReplicaCheckpointsRoot(context.leader.dbPath),
        identity: identityOf(context.leader), db: context.leader.db,
        socketProvider: async () => {
          await siblingGate;
          return null;
        },
      });
      context.cleanup.push(async () => {
        releaseSibling();
        await siblingDispatch;
      });
    },
  }, async (context) => {
    await answered(context, 1);
    assert.equal(context.offers[0].outcome, DISPATCH.ALREADY_IN_FLIGHT,
      'first offer hits real shared DEFAULT_INFLIGHT_BY_FOLLOWER');
    const from = context.offers[0].answeredAt;
    await responsesPass(context, 15);
    const window = context.responses - from;
    assert.equal(context.offers.length - 1 <= statedBound(window), true,
      'deferrals stay bounded while sibling transfer is still running');
    assert.deepEqual(unacknowledged(), [],
      'already_in_flight emits no unacknowledged fault reports');
    releaseSibling();
    await siblingDispatch;
    await converged(context);
    await appendsResume(context);
  });

  for (const answer of [
    {outcome: DISPATCH.ALREADY_IN_FLIGHT},
    {outcome: DISPATCH.NOT_INSTALL_DECISION},
    {outcome: DISPATCH.FOLLOWER_ADDRESS_INVALID},
    null,
  ]) {
    const group = ownerGroup();
    const entry = {index: '10', term: '3', decision: {}, failures: 3, deferrals: 0,
      responses: 4, heartbeats: 4, inFlight: true, servedReportPending: false,
      outcome: DISPATCH.SOCKET_UNAVAILABLE};
    group.pendingSnapshotPeers.set('7', entry);
    settlePendingSnapshotAnswer(group, '7', entry, answer);
    assert.equal(entry.failures, 3, 'failures stays 3');
    assert.deepEqual(group.reported, []);
    let offers = 0;
    for (let i = 0; i < 10; i += 1) {
      notePendingSnapshotHeartbeat(group, heartbeatTo('7'));
      if (countPendingSnapshotResponse(group, heartbeatFrom('7')) === OUTCOME.OFFERED) {
        offers += 1;
        settlePendingSnapshotAnswer(group, '7', entry, answer);
      }
    }
    assert.equal(offers <= 2, true,
      `backoff preserved at failures=3 (${offers} offers over 10 responses for ` +
      `${JSON.stringify(answer)})`);
  }
});

test('w-response-term-validated: higher-term responses retire pre-step without offering; ' +
  'lower-term and missing-term responses neither count nor delete the entry', () => {
  const highGroup = ownerGroup();
  highGroup.pendingSnapshotPeers.set('7', failedEntry('3'));
  assert.equal(pendingSnapshotAckMessage(highGroup, heartbeatFrom('7', '10', '4')), null,
    'higher-term response never emits synthetic APPEND_RESPONSE');
  assert.equal(countPendingSnapshotResponse(highGroup, heartbeatFrom('7', '5', '4')),
    OUTCOME.STALE_TERM);
  assert.equal(highGroup.pendingSnapshotPeers.has('7'), false, 'higher-term retires entry');
  assert.deepEqual(highGroup.offered, [], 'deposed leader offers nothing pre-step');

  const highAckGroup = ownerGroup();
  highAckGroup.pendingSnapshotPeers.set('7', failedEntry('3'));
  assert.equal(answerPendingSnapshotResponse(highAckGroup, heartbeatFrom('7', '10', '4')), null);
  assert.equal(highAckGroup.pendingSnapshotPeers.has('7'), false,
    'higher-term commit response retires entry without acking');
  assert.deepEqual(highAckGroup.offered, []);

  const lowGroup = ownerGroup();
  const entry = failedEntry('3');
  lowGroup.pendingSnapshotPeers.set('7', entry);
  assert.equal(notePendingSnapshotHeartbeat(lowGroup, heartbeatTo('7', '2')), false,
    'lower-term outbound heartbeat is not counted');
  assert.equal(entry.heartbeats, 1);
  assert.equal(countPendingSnapshotResponse(lowGroup, heartbeatFrom('7', '5', '2')),
    OUTCOME.STALE_MESSAGE_TERM);
  assert.equal(entry.responses, 0, 'lower-term response is not counted');
  assert.equal(lowGroup.pendingSnapshotPeers.has('7'), true, 'entry stays intact');
  assert.deepEqual(lowGroup.offered, []);
  assert.equal(answerPendingSnapshotResponse(lowGroup, heartbeatFrom('7', '10', '2')), null,
    'lower-term commit response never deletes entry or emits dropped APPEND_RESPONSE');
  assert.equal(lowGroup.pendingSnapshotPeers.has('7'), true, 'entry still intact');
  assert.equal(countPendingSnapshotResponse(lowGroup,
    {msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE, from: '7', to: '1', commit: '5'}),
  OUTCOME.STALE_MESSAGE_TERM);
  assert.equal(lowGroup.pendingSnapshotPeers.has('7'), true);
});

test('w-d1-post-compaction-commit-advance: lagging voter converges when leader commits past compacted snapshot before MsgSnapshot',
  {timeout: TEST_TIMEOUT_MS}, () =>
    withLaggingVoter({
      plan: ['serve'],
      beforeReopen: async (context) => {
        // Advance leader commit strictly past compactedAt BEFORE R3 reopens so
        // persist_ready sees a higher rd.hs().commit prior to advance_append.
        await write(context.leader, 500, 505);
        assert.ok(
          commitOf(context.leader) > context.compactedAt,
          'leader commit advanced past compacted snapshot boundary',
        );
      },
    }, async (context) => {
      await answered(context, 1);
      await converged(context);
      assert.equal(context.offers.length, 1,
        'single snapshot offer acknowledged at compactedAt without livelock');
      assert.equal(context.offers[0].outcome, DISPATCH.SERVED);
      assert.equal(context.offers[0].install, 'installed_and_recreated');
      assert.deepEqual(unacknowledged(), []);
      await appendsResume(context);
    }));

test('w-d1-canonical-boundary: sendMessages derives pending.index and leaderBoundary from one canonical boundary', () => {
  const group = ownerGroup();
  group.compactedSnapshotIndex = 42n;
  group.resolvePeerAddress = () => 'node-2/partition/g-r2';
  sendMessages(group, [{
    msgType: RAFT_RS_MESSAGE_TYPE.SNAPSHOT,
    from: '1',
    to: '7',
    term: '3',
    snapshot: {metadata: {index: '99', term: '3'}},
  }]);
  const pending = group.pendingSnapshotPeers.get('7');
  assert.ok(pending);
  assert.equal(pending.index, '42', 'pending.index anchored to canonical compactedSnapshotIndex');
  assert.equal(group.offered.length, 1);
  assert.equal(group.offered[0].leaderBoundary, 42,
    'decision.leaderBoundary matches pending.index identically');
  assert.equal(
    pendingSnapshotAckMessage(group, heartbeatFrom('7', '42'))?.index,
    '42',
    'follower commit at leaderBoundary acknowledges pending snapshot immediately',
  );
});

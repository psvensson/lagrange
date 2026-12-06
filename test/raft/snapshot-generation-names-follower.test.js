// Witnesses of quest snapshot-generation-names-follower. The leader's snapshot
// dispatcher serves a follower only a checkpoint generation whose raft
// configuration record names it under the receiver's follower-catchup
// predicate, and seals one when no retained generation at or above the leader
// boundary does. Everything runs through the real dispatcher
// (dispatchSnapshotCatchup), the real follower-side orchestration, receiver and
// install, and a real compacted raft-rs leader of an in-process group of three
// voters. Joiners are materialized and admitted as recovery learners are in
// production; their install_snapshot decisions are the leader's own.
// Oracle: the joiner's committed state (its applied index reaches the leader's
// commit; columns, rows and statement outcomes equal the leader's) and the
// leader's checkpoint generations before and after every dispatch.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';

import Database from 'better-sqlite3';

import {AddressManager} from '../../src/address/address-manager.js';
import {seedPartitionRow, seedTableRow} from '../../src/bootstrap/seed-foundation-rows.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {TABLES} from '../../src/constants/index.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {handleMaterializeRecoveryLearner, recoveryMaterializePayload} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {migrationAlterStepEntryId} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {buildReplacementServiceOptions} from '../../src/partition/partition-reopen-options.js';
import {admitPartitionRaftLearner, retirePartitionRaftPeer} from
  '../../src/partition/partition-service-raft-membership-administration.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {createPartitionSnapshotCadence, RAFT_SNAPSHOT_CADENCE_OUTCOME} from
  '../../src/partition/partition-snapshot-cadence.js';
import {committedStampOfAnswer, durableRecordBootstrap} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {buildSnapshotCatchupIdentityFromCache, dispatchSnapshotCatchup,
  orchestrateSnapshotCatchupInstall} from '../../src/raft/snapshot-catchup.js';
import {RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME, RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME} from
  '../../src/raft/snapshot-catchup-constants.js';
import {RAFT_CHECKPOINT_DESCRIPTOR_FILE} from '../../src/raft/snapshot-checkpoint-constants.js';
import {listCheckpointGenerations} from '../../src/raft/snapshot-checkpoint-store.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {ReplicaOperationResponseStatus} from '../../src/rebalancer/replica-operation-constants.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';

const DISPATCH = RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME;
const NODE_ID = '550e8400-e29b-41d4-a716-446655440f13';
const TABLE = 'items';
const PARTITION = 'items-p1';
const MIGRATION_ID = 'mig-names-follower';
const VOTERS = Object.freeze([1, 2, 3].map((n) => [`${PARTITION}-r${n}`, `node-${n}`]));
const [R1, , R3] = VOTERS;
const R4 = [`${PARTITION}-r4`, 'node-4'];
const R5 = [`${PARTITION}-r5`, 'node-5'];
const BUDGET_MS = 10000;
const TEST_TIMEOUT_MS = 60000;
const SCHEMA = Object.freeze({tableName: TABLE, columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'payload', type: 'TEXT'}]});
// One schema change of each kind the leader can apply before the compaction.
const ALTERS = Object.freeze({
  'none': null,
  'add-default': {sql: `ALTER TABLE ${TABLE} ADD COLUMN status TEXT DEFAULT 'new'`,
    after: [[`INSERT INTO ${TABLE} (id, payload, status) VALUES (?, ?, ?)`, [3, 'r3', 'set']]]},
  'rename': {sql: `ALTER TABLE ${TABLE} RENAME COLUMN payload TO body`,
    after: [[`INSERT INTO ${TABLE} (id, body) VALUES (?, ?)`, [3, 'r3']]]},
  'drop': {sql: `ALTER TABLE ${TABLE} DROP COLUMN payload`,
    after: [[`INSERT INTO ${TABLE} (id) VALUES (?)`, [3]]]},
});

function resetSingletons() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
}

beforeEach(() => {
  resetSingletons();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300}});
  LoggingService.getInstance().initialize({level: 'fatal'});
});
afterEach(resetSingletons);

function catalogCache() {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATION.INSERT,
    {...seedTableRow(SCHEMA, 1), schema_definition: JSON.stringify(SCHEMA)});
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    {...seedPartitionRow(SCHEMA, NODE_ID, 1), partition_id: PARTITION});
  return cache;
}

function readReplica(file) {
  const db = new Database(file, {readonly: true});
  try {
    const columns = db.prepare(`PRAGMA table_info(${TABLE})`).all()
      .map((column) => `${column.name}=${column.dflt_value}`);
    const rows = columns.length > 0 ?
      db.prepare(`SELECT * FROM ${TABLE} ORDER BY id`).all() : null;
    const outcomes = db.prepare('SELECT log_index, entry_key, outcome FROM ' +
      '_partition_statement_outcomes ORDER BY log_index').all();
    return {columns, rows, outcomes,
      appliedIndex: Number(RaftRsDurableStore.readAppliedIndexIn(db, PARTITION))};
  } finally {
    db.close();
  }
}

const generationsOf = (service) =>
  listCheckpointGenerations(resolveReplicaCheckpointsRoot(service.dbPath));
const commitOf = (leader) => Number(leader.raft.readStatus().commitIndex);

// Every seal publishes a fresh descriptor file into its generation directory,
// also when it lands on an index that already exists. A seal is therefore a
// generation that is new or whose descriptor file changed identity.
function sealStamps(service) {
  const root = resolveReplicaCheckpointsRoot(service.dbPath);
  return new Map(generationsOf(service).map((index) => [index, fs.statSync(
    path.join(root, String(index), RAFT_CHECKPOINT_DESCRIPTOR_FILE),
    {throwIfNoEntry: false})?.ino]));
}
const decisionFor = (decisions, member) =>
  decisions.find((decision) => decision.followerAddress.endsWith(`/${member[0]}`));

async function write(leader, from, to) {
  for (let id = from; id <= to; id += 1) {
    const answer = await leader.executeQuery(`INSERT INTO ${TABLE} (id, payload) VALUES (?, ?)`,
      [id, `r${id}`], {entryId: `row-${id}`});
    assert.equal(answer.success, true, `setup: write ${id}`);
  }
}

async function compact(leader) {
  const tick = await createPartitionSnapshotCadence({service: leader, entryThreshold: 1})
    .tick(Date.now());
  assert.equal(tick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED, 'setup: compaction');
  return tick.checkpointedIndex;
}

async function withGroup(body) {
  const group = await formAdmittedGroup({partitionId: PARTITION, members: [...VOTERS],
    tempPrefix: 'names-follower-', budgetMs: BUDGET_MS,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: SCHEMA}});
  const directory = path.dirname(group.dbFileOf(R1));
  const owners = await attachPartitionReleaseOwners(group.services, {directory,
    budgetMs: BUDGET_MS});
  const cleanup = [];
  try {
    await owners.release(PARTITION);
    const leader = group.services[0];
    const decisions = [];
    leader.onSnapshotCatchupNeeded = (decision) => decisions.push(decision);
    return await body({group, directory, owners, leader, decisions, cleanup});
  } finally {
    for (const step of cleanup.reverse()) await step().catch(() => undefined);
    await owners.dispose();
    await group.dispose();
  }
}

// Materialize one recovery learner as production does, admit it, and wait for
// the leader's own install_snapshot decision for it.
async function joinLearner(context, member) {
  const {group, directory, leader, decisions, cleanup} = context;
  const handler = new ReplicaHandler({nodeId: member[1], ownerIncarnation: 1,
    systemTableCache: catalogCache(), cdcIntegrationService: {},
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: leader.transport, dataDir: directory});
  handler.registerWithRouter(leader.transport);
  handler.getPartitionDbPath = () => group.dbFileOf(member);
  cleanup.push(async () => handler.unregisterFromRouter(leader.transport));
  const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
    purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP}));
  const payload = recoveryMaterializePayload(leader, {targetReplicaId: member[0],
    targetNodeId: member[1], targetNodeBootIncarnation: 1, targetReplicaCreatedAt: 1,
    decisionId: `join-${member[0]}`}, null);
  const materialized = await handleMaterializeRecoveryLearner(handler,
    {...payload, bootstrapMembership: stamp});
  assert.equal(materialized.status, ReplicaOperationResponseStatus.COMPLETED,
    'setup: the learner materializes');
  const service = handler.getTrackedService(member[0]);
  cleanup.push(() => service.shutdown());
  await admitPartitionRaftLearner(leader, {replicaIdentity: member[0], nodeId: member[1],
    operationId: `join-${member[0]}`}).settled;
  assert.equal(await group.waitFor(() => Boolean(decisionFor(decisions, member))), true,
    'setup: the compacted leader decides to install a snapshot on the joiner');
  return {service, decision: decisionFor(decisions, member)};
}

function dispatchFor(leader, decision, options) {
  return dispatchSnapshotCatchup({decision,
    checkpointsRoot: resolveReplicaCheckpointsRoot(leader.dbPath),
    identity: buildSnapshotCatchupIdentityFromCache({partitionId: PARTITION,
      tableName: TABLE, systemTableCache: leader.systemTableCache}),
    db: leader.db, ...options});
}

function installOn(context, follower, socket) {
  const {leader, cleanup} = context;
  return orchestrateSnapshotCatchupInstall({service: follower, receiveOptions: {socket,
    expectedIdentity: buildSnapshotCatchupIdentityFromCache({partitionId: PARTITION,
      tableName: TABLE, systemTableCache: leader.systemTableCache}),
    checkpointsRoot: resolveReplicaCheckpointsRoot(follower.dbPath)},
  createPartitionService: async (options) => {
    const next = new PartitionService({...options, transport: leader.transport,
      systemTableCache: follower.systemTableCache});
    await next.initialize();
    return next;
  },
  registerReplacementService: (next) => {
    context.replacement = next;
    cleanup.push(() => next.shutdown());
  }});
}

// Dispatches share the production single-flight registry (no injected map), so
// the partition's own cadence sweeps see the same in-flight pins.
// A dispatch that serves nothing closes the leader's end of the channel, so
// the follower's receive ends instead of waiting for an offer never made.
function closingUnserved(dispatching, socket) {
  return dispatching.then((dispatched) => {
    if (dispatched.outcome !== DISPATCH.SERVED) socket.close();
    return dispatched;
  });
}

// One served image: the real dispatcher on the leader, the real install on the
// follower, over one in-process socket pair. Reports the generations sealed.
async function serve(context, follower, decision) {
  const before = sealStamps(context.leader);
  const {a, b} = createInProcWebSocketPair();
  const [dispatched, installed] = await Promise.all([
    closingUnserved(dispatchFor(context.leader, decision, {socketProvider: async () => a}), a),
    installOn(context, follower, b)]);
  return {dispatched, installed, sealed: sealedSince(context.leader, before)};
}

// A dispatch that selects (or seals) and is then refused a socket.
async function selectOnly(context, decision) {
  const before = sealStamps(context.leader);
  const dispatched = await dispatchFor(context.leader, decision,
    {socketProvider: async () => null});
  return {dispatched, sealed: sealedSince(context.leader, before)};
}

function sealedSince(leader, before) {
  return [...sealStamps(leader)].filter(([index, stamp]) => before.get(index) !== stamp)
    .map(([index]) => index);
}

async function assertConverged(context, member, label) {
  const {group, leader} = context;
  assert.equal(await group.waitFor(() =>
    readReplica(group.dbFileOf(member)).appliedIndex >= commitOf(leader)), true,
  `${label}: the follower's applied index reaches the leader's commit`);
  const led = readReplica(group.dbFileOf(R1));
  const follower = readReplica(group.dbFileOf(member));
  assert.deepEqual(follower.columns, led.columns, `${label}: same columns`);
  assert.deepEqual(follower.rows, led.rows, `${label}: same rows`);
  assert.deepEqual(follower.outcomes, led.outcomes, `${label}: same statement outcomes`);
}

function assertInstalled(served, label) {
  assert.equal(served.dispatched.outcome, DISPATCH.SERVED, `${label}: served`);
  assert.equal(served.installed.outcome,
    RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME.INSTALLED_AND_RECREATED,
    `${label}: installed (${served.installed.install?.consensus?.reason ?? 'no reason'})`);
}

for (const [alter, change] of Object.entries(ALTERS)) {
  test('w-compacted-joiner-red-then-converges: a replica admitted after the ' +
    `newest generation is served one sealed after its admission (ALTER ${alter})`,
  {timeout: TEST_TIMEOUT_MS}, () => withGroup(async (context) => {
    const {leader} = context;
    await write(leader, 1, 2);
    if (change) {
      assert.equal((await leader.executeMigrationAlterQuery(change.sql, [], {
        entryId: migrationAlterStepEntryId(MIGRATION_ID, PARTITION),
        migrationId: MIGRATION_ID})).success, true, 'setup: ALTER');
      for (const [index, [sql, params]] of change.after.entries()) {
        assert.equal((await leader.executeQuery(sql, params, {entryId: `after-${index}`}))
          .success, true, 'setup: write after the ALTER');
      }
    }
    await compact(leader);
    const joiner = await joinLearner(context, R4);
    const served = await serve(context, joiner.service, joiner.decision);
    assertInstalled(served, 'joiner');
    assert.deepEqual(served.sealed, [served.dispatched.generationIndex],
      'exactly one generation is sealed, and it is the one served');
    await assertConverged(context, R4, 'joiner');
  }));
}

test('w-named-follower-reuses-generation: a voter behind a compaction is served ' +
  'the existing generation, and a repeated decision seals nothing',
{timeout: TEST_TIMEOUT_MS}, () => withGroup(async (context) => {
  const {group, leader, owners, decisions} = context;
  await write(leader, 1, 2);
  const applied = commitOf(leader);
  await group.waitFor(() => readReplica(group.dbFileOf(R3)).appliedIndex >= applied);
  const stopped = group.services[2];
  await stopped.shutdown();
  await write(leader, 3, 6);
  const compactionGeneration = await compact(leader);
  const rejoined = new PartitionService({...buildReplacementServiceOptions(stopped),
    bootstrapMembership: durableRecordBootstrap(), transport: stopped.transport,
    systemTableCache: stopped.systemTableCache});
  await rejoined.initialize();
  group.services[2] = rejoined;
  owners.host(rejoined);
  assert.equal(await group.waitFor(() => Boolean(decisionFor(decisions, R3))), true,
    'setup: the leader decides to install a snapshot on the lagging voter');
  const served = await serve(context, rejoined, decisionFor(decisions, R3));
  assertInstalled(served, 'voter');
  assert.equal(served.dispatched.generationIndex, compactionGeneration,
    'the compaction generation names the voter and is served');
  assert.deepEqual(served.sealed, [], 'nothing is sealed for a follower already named');
  const repeated = await selectOnly(context, decisionFor(decisions, R3));
  assert.equal(repeated.dispatched.generationIndex, compactionGeneration, 'repeat: same generation');
  assert.deepEqual(repeated.sealed, [], 'repeat: nothing is sealed');
  await assertConverged(context, R3, 'voter');
}));

test('w-joiners-at-different-configurations: joiners admitted one after the ' +
  'other are each served a generation that names them',
{timeout: TEST_TIMEOUT_MS}, () => withGroup(async (context) => {
  await write(context.leader, 1, 3);
  await compact(context.leader);
  for (const member of [R4, R5]) {
    const joiner = await joinLearner(context, member);
    const served = await serve(context, joiner.service, joiner.decision);
    assertInstalled(served, member[0]);
    assert.deepEqual(served.sealed, [served.dispatched.generationIndex],
      `${member[0]}: one generation sealed at its configuration and served`);
    await assertConverged(context, member, member[0]);
  }
}));

test('w-joiners-at-different-configurations: joiners admitted at one ' +
  'configuration share one sealed generation',
{timeout: TEST_TIMEOUT_MS}, () => withGroup(async (context) => {
  await write(context.leader, 1, 3);
  await compact(context.leader);
  const first = await joinLearner(context, R4);
  const second = await joinLearner(context, R5);
  const servedFirst = await serve(context, first.service, first.decision);
  assertInstalled(servedFirst, R4[0]);
  assert.equal(servedFirst.sealed.length, 1, 'one generation is sealed for the configuration');
  const servedSecond = await serve(context, second.service, second.decision);
  assertInstalled(servedSecond, R5[0]);
  assert.equal(servedSecond.dispatched.generationIndex, servedFirst.dispatched.generationIndex,
    'the second joiner is served the same generation');
  assert.deepEqual(servedSecond.sealed, [], 'nothing more is sealed');
  await assertConverged(context, R4, R4[0]);
  await assertConverged(context, R5, R5[0]);
}));

test('w-removed-joiner-not-served: a joiner removed before its image is served ' +
  'is offered nothing', {timeout: TEST_TIMEOUT_MS}, () => withGroup(async (context) => {
  const {group, leader} = context;
  await write(leader, 1, 3);
  await compact(leader);
  const joiner = await joinLearner(context, R4);
  await retirePartitionRaftPeer(leader, R4[0]);
  assert.equal(await group.waitFor(() =>
    !(R4[0] in (leader.raft.readStatus().followerProgress || {}))), true,
  'setup: the removal is applied on the leader');
  const before = sealStamps(leader);
  let socketsRequested = 0;
  const dispatched = await dispatchFor(leader, joiner.decision, {socketProvider: async () => {
    socketsRequested += 1;
    return null;
  }});
  assert.equal(dispatched.outcome, DISPATCH.FOLLOWER_NOT_IN_IMAGE, 'typed refusal');
  assert.equal(socketsRequested, 0, 'no image is offered');
  assert.ok(sealedSince(leader, before).length <= 1, 'at most one generation is sealed');
}));

test('w-seal-count-bound: repeated decisions for one joiner at one ' +
  'configuration seal one generation', {timeout: TEST_TIMEOUT_MS},
() => withGroup(async (context) => {
  await write(context.leader, 1, 3);
  await compact(context.leader);
  const joiner = await joinLearner(context, R4);
  const sealed = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    sealed.push((await selectOnly(context, joiner.decision)).sealed.length);
  }
  assert.deepEqual(sealed, [1, 0, 0], 'one seal, then reuse');
  const served = await serve(context, joiner.service, joiner.decision);
  assertInstalled(served, 'joiner');
  assert.deepEqual(served.sealed, [], 'the served image is the one already sealed');
  await assertConverged(context, R4, 'joiner');
}));

test('w-seal-count-bound: a generation being served stays pinned against the ' +
  'seals for two later joiners', {timeout: TEST_TIMEOUT_MS},
() => withGroup(async (context) => {
  const {group, leader, owners, decisions} = context;
  await write(leader, 1, 2);
  const applied = commitOf(leader);
  await group.waitFor(() => readReplica(group.dbFileOf(R3)).appliedIndex >= applied);
  const stopped = group.services[2];
  await stopped.shutdown();
  await write(leader, 3, 6);
  const compactionGeneration = await compact(leader);
  const rejoined = new PartitionService({...buildReplacementServiceOptions(stopped),
    bootstrapMembership: durableRecordBootstrap(), transport: stopped.transport,
    systemTableCache: stopped.systemTableCache});
  await rejoined.initialize();
  group.services[2] = rejoined;
  owners.host(rejoined);
  assert.equal(await group.waitFor(() => Boolean(decisionFor(decisions, R3))), true,
    'setup: the leader decides to install a snapshot on the lagging voter');
  // The voter's dispatch selects its generation and records it in flight, then
  // waits for its socket while two joiners are admitted and dispatched.
  const {a, b} = createInProcWebSocketPair();
  let selected;
  let release;
  const selectedOnce = new Promise((resolve) => {
    selected = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const voterDispatch = closingUnserved(dispatchFor(leader, decisionFor(decisions, R3), {
    socketProvider: async () => {
      selected();
      await released;
      return a;
    }}), a);
  await Promise.race([selectedOnce, voterDispatch]);
  for (const member of [R4, R5]) {
    const joiner = await joinLearner(context, member);
    const joinerSelection = await selectOnly(context, joiner.decision);
    assert.equal(joinerSelection.sealed.length, 1, `${member[0]}: one generation sealed`);
  }
  // The partition's own cadence compacts the log to the newest joiner's
  // generation and sweeps with the same in-flight pins (one tick, as its timer).
  await createPartitionSnapshotCadence({service: leader}).tick(Date.now());
  assert.ok(generationsOf(leader).includes(compactionGeneration),
    'the generation in flight to the voter survives both seals and the cadence sweep');
  release();
  const [dispatched, installed] = await Promise.all([voterDispatch,
    installOn(context, rejoined, b)]);
  assertInstalled({dispatched, installed}, 'voter');
  assert.equal(dispatched.generationIndex, compactionGeneration, 'the pinned generation is served');
  // The log now starts after the newer generation, so the leader decides a
  // second install for the voter: the newer generation, which names it.
  const voterDecisions = () =>
    decisions.filter((decision) => decision.followerAddress.endsWith(`/${R3[0]}`));
  assert.equal(await group.waitFor(() => voterDecisions().length > 1), true,
    'the leader decides a second install for the voter');
  const again = await serve(context, context.replacement, voterDecisions()[1]);
  assertInstalled(again, 'voter, second image');
  assert.deepEqual(again.sealed, [], 'the second image is a generation already sealed');
  await assertConverged(context, R3, 'voter');
}));

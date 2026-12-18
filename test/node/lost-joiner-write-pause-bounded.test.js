// M19 witnesses (lost-joiner-write-pause-bounded): revised option 3.
// Every witness runs through the production participant-release owners on real
// ReplicaHandlers and a real three-member raft-rs group.
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';
import {REPLICA_OPERATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {SERVICE_STATUS, SERVICE_TYPE, TABLES} from '../../src/constants/index.js';
import {runtimeBuildProvenance} from '../../src/diagnostics/runtime-build-provenance.js';
import {askParticipantRelease} from '../../src/node/participant-release-client.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {handleMaterializeRecoveryLearner} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {
  deriveCanonicalPeerIdString,
  recordPartitionMemberBinding,
} from '../../src/partition/partition-membership-recovery.js';
import {releaseMemberIds} from
  '../../src/partition/partition-participant-release-contract.js';
import {
  PARTICIPANT_CUTOVER_BOUND as BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_ADMISSION as ADMISSION,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
  PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {
  participantCutoverPauseOf,
  participantReleaseAdmissionOf,
  pausedWriteAnswerOf,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {readParticipantTransactionRow} from
  '../../src/partition/partition-participant-transaction-store.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  PARTITION_SERVICE_MESSAGE_TYPE,
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
} from '../../src/partition/partition-service-constants.js';
import {
  proposePartitionReplacePromote,
  readPartitionCommittedMembership,
} from '../../src/partition/partition-service-raft-membership-administration.js';
import {createPartitionSnapshotCadence} from
  '../../src/partition/partition-snapshot-cadence.js';
import {isRetryableWriteFailureCode} from
  '../../src/partition/partition-write-kernel.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {committedStampOfAnswer} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {
  buildSnapshotCatchupIdentityFromCache,
  dispatchSnapshotCatchup,
  orchestrateSnapshotCatchupInstall,
} from '../../src/raft/snapshot-catchup.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  buildDeliveryEnvelope,
  deliveryAnswerOf,
  deliveryTransportOf,
} from '../../src/transport/transport-semantic-outcome.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {answerCommittedOperations, committedAddOperation} from
  '../partition/committed-operation-gateway-fixture.js';
import {coordinatorIntent, recordRollback} from
  '../partition/participant-release-tx1-decision-fixture.js';
import {
  beginMessage,
  commitMessage,
  identityOf as txIdentityOf,
  prepareMessage,
  queryMessage,
  send,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  ITEMS_TABLE,
  ITEMS_PARTITION,
  ITEMS_SCHEMA,
  memberOf,
  initSingletons,
  resetSingletons,
  buildCatalogCache,
  createThreeVoterGroup,
  disposeGroup,
  admitRecoveryJoiner,
  seedItems,
  installPromotedLeaderReleaseBarrier,
} from './lost-joiner-group-fixture.js';

const OPS_PARTITION = 'replica_operations-p1';
const OPS_INSERT_SQL =
  'INSERT INTO replica_operations (operation_id, type, partition_id, entity_type, ' +
  'entity_id, source_node_id, target_node_id, status, workflow_step, created_at, ' +
  'updated_at, steps_history) VALUES (?, \'ADD\', \'items-p1\', \'partition\', ' +
  '\'items-p1\', \'node-1\', \'node-4\', \'pending\', \'PLANNED\', 1, 1, \'[]\')';

// Revised option 3 bound: RECOVERY_RETRY_MS (1000 ms) + one release quantum + slack.
const RESUME_BOUND_MS = 4500;
const POST_RESUME_WATCH_MS = 1200;
const TEST_TIMEOUT_MS = 60000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
beforeEach(initSingletons);
afterEach(resetSingletons);


function readAppliedIndex(dbPath, partitionId) {
  const db = new Database(dbPath, {readonly: true});
  try {
    return Number(RaftRsDurableStore.readAppliedIndexIn(db, partitionId));
  } finally {
    db.close();
  }
}

function startContinuousLoad(ctx, writeSql, buildParams, readSql) {
  let stop = false;
  let seq = 100000;
  const writes = [];
  const reads = [];
  const writer = (async () => {
    while (!stop) {
      const at = Date.now();
      const id = seq;
      seq += 1;
      const answer = await ctx.leader.executeQuery(writeSql, buildParams(id),
        {entryId: `m19-w-${id}`});
      writes.push({at, ok: answer.success === true, answer});
      await sleep(5);
    }
  })();
  const reader = (async () => {
    while (!stop) {
      const at = Date.now();
      const answer = await ctx.leader.executeQuery(readSql, []);
      reads.push({at, ok: answer?.success !== false && !answer?.error, answer});
      await sleep(50);
    }
  })();
  return {
    writes,
    reads,
    async stop() {
      stop = true;
      await Promise.all([writer, reader]);
    },
  };
}

function assertBoundedPause(load, sinceMs, {partitionId, requireResumedCount = 20} = {}) {
  const during = load.writes.filter((entry) => entry.at >= sinceMs);
  const refused = during.filter((entry) => !entry.ok);
  const lastRefusedAt = refused.at(-1)?.at ?? null;
  const afterBound = during.filter((entry) => entry.at > sinceMs + RESUME_BOUND_MS);
  const refusedAfterBound = afterBound.filter((entry) => !entry.ok);
  assert.equal(refusedAfterBound.length, 0,
    `writes stayed refused past ${RESUME_BOUND_MS} ms bound ` +
    `(refused=${refused.length}/${during.length}, ` +
    `lastRefusedAt=+${lastRefusedAt === null ? 'none' : lastRefusedAt - sinceMs}ms)`);
  const resumedOk = lastRefusedAt === null ?
    during.filter((entry) => entry.ok) :
    during.filter((entry) => entry.ok && entry.at > lastRefusedAt);
  assert.ok(resumedOk.length >= requireResumedCount,
    `expected at least ${requireResumedCount} writes after resumption, got ${resumedOk.length}`);
  for (const entry of refused) {
    assert.equal(entry.answer.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    assert.equal(entry.answer.deferRetry, true);
    assert.equal(entry.answer.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    assert.equal(entry.answer.partitionId, partitionId);
  }
  const readsDuring = load.reads.filter((entry) => entry.at >= sinceMs);
  assert.ok(readsDuring.length > 0, 'reads ran throughout the window');
  assert.equal(readsDuring.filter((entry) => !entry.ok).length, 0,
    'reads must never be paused');
}

async function waitForWritesToResume(load, sinceMs) {
  const deadline = sinceMs + RESUME_BOUND_MS + POST_RESUME_WATCH_MS;
  while (Date.now() < deadline) {
    const recent = load.writes.filter((entry) => entry.at >= sinceMs);
    const tail = recent.slice(-25);
    const elapsed = Date.now() - sinceMs;
    if (elapsed >= POST_RESUME_WATCH_MS && tail.length >= 25 && tail.every((e) => e.ok)) {
      return;
    }
    await sleep(50);
  }
}

function stubFreshCreateAuthorized(handler) {
  const original = handler.participantReleaseAuthorizationOwner;
  Object.defineProperty(handler, 'participantReleaseAuthorizationOwner', {
    value: Object.freeze({...original, decideFreshCreateRelease: async () => null}),
    configurable: true,
    writable: true,
  });
}

function freshCreateEvidence(partitionId, member, suffix = '1') {
  return {
    operationId: `m19-add-${suffix}`,
    replicaId: member[0],
    partitionId,
    targetNodeId: member[1],
    admissionToken: `m19-token-${suffix}`,
    attemptToken: `m19-attempt-${suffix}`,
    attemptSeq: 1,
    replicaCreatedAt: 1,
  };
}

test('w-joiner-service-dies: lost joiner service resumes writes within bound',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    const load = startContinuousLoad(
      ctx,
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      (id) => [id, 'w'],
      `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`,
    );
    try {
      await sleep(150);
      const tJoin = Date.now();
      const joiner = await admitRecoveryJoiner(ctx);
      await joiner.service.shutdown();
      await waitForWritesToResume(load, tJoin);
      await load.stop();
      assertBoundedPause(load, tJoin, {partitionId: ITEMS_PARTITION});
    } finally {
      await load.stop().catch(() => undefined);
      await disposeGroup(ctx);
    }
  });

test('w-joiner-node-lost: vanished joiner node resumes writes within bound',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    const load = startContinuousLoad(
      ctx,
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      (id) => [id, 'w'],
      `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`,
    );
    try {
      await sleep(150);
      const tJoin = Date.now();
      const joiner = await admitRecoveryJoiner(ctx);
      await joiner.service.shutdown();
      ctx.owners.handlers.get(joiner.member[1])?.unregisterFromRouter(ctx.leader.transport);
      joiner.handler.unregisterFromRouter(ctx.leader.transport);
      await waitForWritesToResume(load, tJoin);
      await load.stop();
      assertBoundedPause(load, tJoin, {partitionId: ITEMS_PARTITION});
    } finally {
      await load.stop().catch(() => undefined);
      await disposeGroup(ctx);
    }
  });

test('w-joiner-transfer-fails: failed snapshot transfer on live learner resumes writes',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    try {
      await seedItems(ctx.leader);
      const compaction = await createPartitionSnapshotCadence({
        service: ctx.leader, entryThreshold: 1,
      }).tick(Date.now());
      assert.equal(compaction.outcome, 'compacted', JSON.stringify(compaction));
      const load = startContinuousLoad(
        ctx,
        `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
        (id) => [id, 'w'],
        `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`,
      );
      try {
        await sleep(150);
        const tJoin = Date.now();
        const joiner = await admitRecoveryJoiner(ctx);
        const hasDecision = await ctx.group.waitFor(() =>
          (ctx.decisions.get(ctx.leader) || []).some((d) =>
            d.followerAddress.endsWith(joiner.member[0])));
        assert.equal(hasDecision, true, 'setup: compacted leader emits snapshot decision');
        const decision = ctx.decisions.get(ctx.leader).find((d) =>
          d.followerAddress.endsWith(joiner.member[0]));
        const identity = buildSnapshotCatchupIdentityFromCache({
          partitionId: ITEMS_PARTITION,
          tableName: ITEMS_TABLE,
          systemTableCache: ctx.leader.systemTableCache,
        });
        const {a, b} = createInProcWebSocketPair();
        const origSend = a.send.bind(a);
        a.send = (data, options, callback) => {
          a.terminate();
          origSend(data, options, callback);
        };
        const [dispatchAnswer, installAnswer] = await Promise.all([
          dispatchSnapshotCatchup({
            decision,
            checkpointsRoot: resolveReplicaCheckpointsRoot(ctx.leader.dbPath),
            identity,
            db: ctx.leader.db,
            socketProvider: () => a,
          }),
          orchestrateSnapshotCatchupInstall({
            service: joiner.service,
            receiveOptions: {
              socket: b,
              expectedIdentity: identity,
              checkpointsRoot: resolveReplicaCheckpointsRoot(joiner.dbPath),
            },
            createPartitionService: async (options) => {
              const s = new PartitionService({
                ...options,
                transport: ctx.leader.transport,
                systemTableCache: joiner.service.systemTableCache,
              });
              await s.initialize();
              return s;
            },
            registerReplacementService: (s) => {
              joiner.service = s;
            },
          }).catch((error) => ({outcome: `threw:${error.message}`})),
        ]);
        assert.notEqual(dispatchAnswer.outcome, 'dispatched');
        assert.notEqual(installAnswer.outcome, 'installed_and_recreated');
        assert.equal(joiner.service.isShutdown, false, 'learner remains alive and hosted');
        await waitForWritesToResume(load, tJoin);
        await load.stop();
        assertBoundedPause(load, tJoin, {partitionId: ITEMS_PARTITION});
      } finally {
        await load.stop().catch(() => undefined);
      }
    } finally {
      await disposeGroup(ctx);
    }
  });

test('w-joiner-restarts: writes resume before restart and learner catches up after restart',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    const load = startContinuousLoad(
      ctx,
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      (id) => [id, 'w'],
      `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`,
    );
    try {
      await sleep(150);
      const tJoin = Date.now();
      const joiner = await admitRecoveryJoiner(ctx);
      await joiner.service.shutdown();
      await waitForWritesToResume(load, tJoin);
      // Re-materialize the learner after writes already resumed.
      const restarted = await handleMaterializeRecoveryLearner(joiner.handler, joiner.request);
      assert.equal(restarted.status, ReplicaOperationResponseStatus.COMPLETED);
      joiner.service = joiner.handler.getTrackedService(joiner.member[0]);
      ctx.owners.host(joiner.service);
      const targetCommit = Number(ctx.leader.raft.readStatus().commitIndex);
      const caughtUp = await ctx.group.waitFor(() =>
        readAppliedIndex(joiner.dbPath, ITEMS_PARTITION) >= targetCommit);
      assert.equal(caughtUp, true, 'restarted learner catches up to leader');
      await sleep(300);
      await load.stop();
      assertBoundedPause(load, tJoin, {partitionId: ITEMS_PARTITION});
    } finally {
      await load.stop().catch(() => undefined);
      await disposeGroup(ctx);
    }
  });

test('w-control-partition: lost joiner service on replica_operations-p1 resumes within bound',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup({
      partitionId: OPS_PARTITION,
      tableName: TABLES.REPLICA_OPERATIONS,
      schema: REPLICA_OPERATIONS_SCHEMA,
    });
    const load = startContinuousLoad(
      ctx,
      OPS_INSERT_SQL,
      (id) => [`m19-op-${id}`],
      'SELECT COUNT(*) AS n FROM replica_operations',
    );
    try {
      await sleep(150);
      const tJoin = Date.now();
      const joiner = await admitRecoveryJoiner(ctx);
      await joiner.service.shutdown();
      await waitForWritesToResume(load, tJoin);
      await load.stop();
      assertBoundedPause(load, tJoin, {partitionId: OPS_PARTITION});
    } finally {
      await load.stop().catch(() => undefined);
      await disposeGroup(ctx);
    }
  });

test('w-reads-never-paused and w-paused-answer-typed: paused leader serves reads and ' +
  'returns typed retryable CUTOVER_PAUSED for writes', {timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx = await createThreeVoterGroup();
  try {
    await seedItems(ctx.leader);
    // Shut down a voter and invoke a release so leader stays paused CLOSED.
    await ctx.group.services[2].shutdown();
    const blocked = await ctx.owners.releaseOnce(ITEMS_PARTITION);
    assert.notEqual(blocked.outcome, OUTCOME.CUT_OVER);
    assert.equal(participantReleaseAdmissionOf(ctx.leader).state, ADMISSION.CLOSED);
    const writeAnswer = await ctx.leader.executeQuery(
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      [501, 'paused'],
      {entryId: 'paused-write-1'},
    );
    assert.equal(writeAnswer.success, false);
    assert.equal(writeAnswer.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    assert.equal(writeAnswer.deferRetry, true);
    assert.equal(writeAnswer.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    assert.equal(writeAnswer.partitionId, ITEMS_PARTITION);
    assert.equal(isRetryableWriteFailureCode(writeAnswer.failureCode), true);
    for (let i = 0; i < 10; i += 1) {
      const readAnswer = await ctx.leader.executeQuery(
        `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`, []);
      assert.equal(readAnswer.success, true);
      assert.equal(readAnswer.rows[0].n, 3);
    }
  } finally {
    await disposeGroup(ctx);
  }
});

test('w-slow-learner-kept: lagging hosted learner is never removed while writes stay open',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    try {
      await seedItems(ctx.leader);
      const joiner = await admitRecoveryJoiner(ctx, {gate: true});
      const released = await ctx.owners.release(ITEMS_PARTITION);
      assert.equal(released.outcome, OUTCOME.CUT_OVER);
      const tStart = Date.now();
      let written = 0;
      while (Date.now() - tStart < 1500) {
        const id = 2000 + written;
        const answer = await ctx.leader.executeQuery(
          `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
          [id, 'slow-learner'],
          {entryId: `slow-${id}`},
        );
        assert.equal(answer.success, true, `write failed while learner lagged: ${answer.error}`);
        written += 1;
        await sleep(15);
      }
      assert.ok(written >= 20, `expected >= 20 writes, got ${written}`);
      assert.ok(joiner.gateDrops > 0, 'learner was actually gated behind');
      const membership = await readPartitionCommittedMembership(ctx.leader);
      const learnerIds = membership.learners.map((peerId) => membership.identities[peerId]);
      assert.ok(learnerIds.includes(joiner.member[0]),
        'lagging learner stays configured as a committed LEARNER');
      joiner.gated = false;
      const leaderCommit = Number(ctx.leader.raft.readStatus().commitIndex);
      const caughtUp = await ctx.group.waitFor(() =>
        readAppliedIndex(joiner.dbPath, ITEMS_PARTITION) >= leaderCommit);
      assert.equal(caughtUp, true, 'ungated slow learner catches up to leader');
    } finally {
      await disposeGroup(ctx);
    }
  });

test('w-voter-still-blocks: lost voter blocks release and keeps leader CLOSED',
  {timeout: TEST_TIMEOUT_MS}, async () => {
    const ctx = await createThreeVoterGroup();
    try {
      await seedItems(ctx.leader);
      await ctx.group.services[2].shutdown();
      const membership = await readPartitionCommittedMembership(ctx.leader);
      assert.deepEqual(releaseMemberIds(membership),
        ctx.members.map(([replicaId]) => replicaId).sort(),
        'all 3 voters remain in releaseMemberIds');
      const attempt = await ctx.owners.releaseOnce(ITEMS_PARTITION);
      assert.equal(attempt.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(attempt));
      assert.equal(participantReleaseAdmissionOf(ctx.leader).state, ADMISSION.CLOSED);
      const writeAnswer = await ctx.leader.executeQuery(
        `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
        [3001, 'blocked'],
        {entryId: 'voter-blocked-write'},
      );
      assert.equal(writeAnswer.success, false);
      assert.equal(writeAnswer.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    } finally {
      await disposeGroup(ctx);
    }
  });

async function stagePreparedTx(ctx, suffix, rowId) {
  const identity = txIdentityOf(suffix.padStart(32, '0'), {
    partitionId: ITEMS_PARTITION,
    sessionId: `session-${suffix}`,
  });
  const began = await send(ctx.leader, beginMessage(identity));
  assert.equal(began.success, true, JSON.stringify(began));
  const queried = await send(ctx.leader, queryMessage(
    identity,
    `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
    [rowId, `tx-${suffix}`],
  ));
  assert.equal(queried.success, true, JSON.stringify(queried));
  const intent = await coordinatorIntent(ctx.owners.control, identity, ITEMS_PARTITION);
  const prepared = await send(ctx.leader, prepareMessage(identity));
  assert.equal(prepared.state, 'PREPARED', JSON.stringify(prepared));
  return {identity, intent, prepared, rowId};
}

function preparedCountOf(service) {
  return service.db.prepare(
    'SELECT COUNT(*) AS n FROM _participant_transactions WHERE state = \'PREPARED\'',
  ).get().n;
}

test('w-prepared-learner-exactly-once: gated learner holding PREPARED stays out of ' +
  'voters-only release and later applies ROLLBACK and COMMIT exactly once',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx = await createThreeVoterGroup();
  try {
    await seedItems(ctx.leader);
    const t1 = await stagePreparedTx(ctx, 'a1', 5001);
    const joiner = await admitRecoveryJoiner(ctx, {gate: true});
    joiner.gated = false;
    const learnerAppliedPrepare = await ctx.group.waitFor(() =>
      preparedCountOf(joiner.service) === 1);
    assert.equal(learnerAppliedPrepare, true, 'setup: learner applied T1 PREPARE');
    joiner.gated = true;
    const rollback = await recordRollback(
      ctx.owners.control, t1.intent, t1.identity, t1.prepared.preparedDigest);
    assert.equal((await send(ctx.leader, rollback.message)).success, true);
    const votersDrained = await ctx.group.waitFor(() =>
      ctx.group.services.every((s) => preparedCountOf(s) === 0));
    assert.equal(votersDrained, true);
    assert.equal(preparedCountOf(joiner.service), 1, 'learner still holds PREPARED T1');
    const released = await ctx.owners.releaseOnce(ITEMS_PARTITION);
    assert.equal(released.outcome, OUTCOME.CUT_OVER, JSON.stringify(released));
    assert.deepEqual(
      released.census.map((f) => f.generation.replicaId).sort(),
      ctx.members.map(([id]) => id).sort(),
      'voters-only census excludes lagging learner',
    );
    const t2 = await stagePreparedTx(ctx, 'b2', 5002);
    const commitMsg = commitMessage(t2.identity, t2.prepared.preparedDigest);
    assert.equal((await send(ctx.leader, commitMsg)).success, true);
    for (let id = 7001; id <= 7010; id += 1) {
      const w = await ctx.leader.executeQuery(
        `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
        [id, 'after-cutover'],
        {entryId: `m19-tx-${id}`},
      );
      assert.equal(w.success, true);
    }
    joiner.gated = false;
    const targetCommit = Number(ctx.leader.raft.readStatus().commitIndex);
    const caughtUp = await ctx.group.waitFor(() =>
      readAppliedIndex(joiner.dbPath, ITEMS_PARTITION) >= targetCommit);
    assert.equal(caughtUp, true, 'learner catches up after ungate');
    for (const tx of [t1, t2]) {
      const leaderRow = readParticipantTransactionRow(ctx.leader.db, tx.identity);
      const joinerRow = readParticipantTransactionRow(joiner.service.db, tx.identity);
      assert.equal(joinerRow.state, leaderRow.state);
      assert.equal(joinerRow.decisionIndex, leaderRow.decisionIndex);
    }
    const leaderRows = ctx.leader.db.prepare(
      `SELECT id, payload FROM ${ITEMS_TABLE} ORDER BY id`).all();
    const joinerRows = joiner.service.db.prepare(
      `SELECT id, payload FROM ${ITEMS_TABLE} ORDER BY id`).all();
    assert.deepEqual(joinerRows, leaderRows);
  } finally {
    await disposeGroup(ctx);
  }
});

async function assertAdmissionProofFencesField(ctx, field, mutatedValue) {
  await ctx.owners.release(ITEMS_PARTITION);
  assert.equal(participantReleaseAdmissionOf(ctx.leader).state, ADMISSION.OPEN);
  const origRaft = ctx.leader.raft;
  const wrapped = Object.create(origRaft);
  Object.defineProperty(wrapped, 'readStatus', {
    value: () => ({...origRaft.readStatus(), [field]: mutatedValue}),
    configurable: true,
  });
  try {
    ctx.leader.raft = wrapped;
    assert.notEqual(participantCutoverPauseOf(ctx.leader), null,
      `changing ${field} alone must immediately close admission`);
    assert.equal(pausedWriteAnswerOf(ctx.leader)?.failureCode,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
  } finally {
    ctx.leader.raft = origRaft;
  }
}

test('w-promotion-fenced: behind promotion refused, post-promotion census counts new ' +
  'voter, admission proof fences configurationKey and membershipGenerationIndex, ' +
  'promoted leader starts CLOSED', {timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx = await createThreeVoterGroup();
  try {
    await seedItems(ctx.leader);
    const joiner = await admitRecoveryJoiner(ctx, {gate: true});
    await ctx.owners.release(ITEMS_PARTITION);
    for (let id = 8001; id <= 8010; id += 1) {
      const w = await ctx.leader.executeQuery(
        `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
        [id, 'ahead'],
        {entryId: `ahead-${id}`},
      );
      assert.equal(w.success, true);
    }
    const promote = () => turnChainValue(proposePartitionReplacePromote(ctx.leader, {
      operationId: `m19-promote-${joiner.member[0]}`,
      targetReplicaIdentity: joiner.member[0],
      sourceReplicaIdentity: ctx.members[2][0],
      targetVoterCount: 3,
    }));
    const early = await promote();
    assert.equal(early.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED, JSON.stringify(early));
    const keyBefore = ctx.leader.raft.readStatus().configurationKey;
    let stopWrites = false;
    const writeRecords = [];
    const writer = (async () => {
      let id = 9001;
      while (!stopWrites) {
        const pre = participantReleaseAdmissionOf(ctx.leader);
        const preStatus = ctx.leader.raft.readStatus();
        const a = await ctx.leader.executeQuery(
          `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
          [id, 'across-promote'],
          {entryId: `across-${id}`},
        );
        writeRecords.push({
          ok: a.success === true,
          preState: pre.state,
          preKey: pre.proof?.configurationKey ?? null,
          preGen: pre.proof?.membershipGenerationIndex ?? null,
          statusKey: preStatus.configurationKey,
          statusGen: preStatus.membershipGenerationIndex,
        });
        id += 1;
        await sleep(10);
      }
    })();
    joiner.gated = false;
    let late = early;
    const deadline = Date.now() + 15000;
    while (late.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK && Date.now() < deadline) {
      await sleep(80);
      late = await promote();
    }
    assert.equal(late.outcome, RAFT_OPERATION_OUTCOME.CORE_OK, JSON.stringify(late));
    const changed = await ctx.group.waitFor(() =>
      ctx.leader.raft.readStatus().configurationKey !== keyBefore);
    assert.equal(changed, true, 'promotion changed configurationKey');
    await sleep(600);
    stopWrites = true;
    await writer;
    const staleAccepted = writeRecords.filter((w) => w.ok &&
      (w.preState !== ADMISSION.OPEN || w.preKey !== w.statusKey || w.preGen !== w.statusGen));
    assert.equal(staleAccepted.length, 0,
      '0 writes admitted under an older configurationKey or membershipGenerationIndex');
    const postPromote = await ctx.owners.release(ITEMS_PARTITION);
    const expectedVoters = [...ctx.members.map(([id]) => id), joiner.member[0]].sort();
    assert.deepEqual(
      postPromote.census.map((f) => f.generation.replicaId).sort(),
      expectedVoters,
      'first census after promotion includes the newly promoted voter',
    );
    // Kill both halves of M4 independently (configurationKey and membershipGenerationIndex).
    await assertAdmissionProofFencesField(ctx, 'configurationKey', 'm19-forged-config-key');
    await assertAdmissionProofFencesField(ctx, 'membershipGenerationIndex',
      Number(ctx.leader.raft.readStatus().membershipGenerationIndex) + 99);
    // Hold the promoted leader's fresh RESUME transition in this Core-owned
    // fixture so a fast valid term-(T+1) release cannot race the pre-release
    // observation, and capture the prior term's RESUME as stale evidence.
    const releaseBarrier = installPromotedLeaderReleaseBarrier(ctx, {
      targetReplicaId: joiner.member[0],
    });
    await ctx.owners.release(ITEMS_PARTITION);
    const termBeforeTransfer = ctx.leader.raft.readStatus().term;
    const staleResumeProof = releaseBarrier.getCapturedStaleResume();
    assert.ok(staleResumeProof, 'setup: captured prior-term RESUME proof for promoted voter');
    assert.equal(staleResumeProof.attempt.term, termBeforeTransfer);
    assert.equal(staleResumeProof.attempt.leaderReplicaId, ctx.leader.replicaId);
    releaseBarrier.armHoldAfterTerm(termBeforeTransfer);

    const transfer = await turnChainValue(ctx.leader.requestLeadershipTransfer({
      successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
      replicaIdentity: joiner.member[0],
    }));
    assert.equal(transfer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    const promotedLeads = await ctx.group.waitFor(() =>
      joiner.service.raft.readStatus().role === RAFT_ROLE.LEADER);
    assert.equal(promotedLeads, true, 'promoted voter became leader');
    const heldFreshResume = await ctx.group.waitFor(() => releaseBarrier.getHeldCount() > 0);
    assert.equal(heldFreshResume, true,
      'promoted leader fresh term-(T+1) RESUME reached and was held at the fixture barrier');
    const promotedStatus = joiner.service.raft.readStatus();
    assert.ok(promotedStatus.term > termBeforeTransfer,
      'promoted leader advances to a new election term');
    assert.equal(promotedStatus.leaderId, joiner.member[0]);
    assert.notEqual(participantCutoverPauseOf(joiner.service), null,
      'promoted leader cutover pause stays active before fresh release');
    const pausedAdmission = participantReleaseAdmissionOf(joiner.service);
    assert.equal(pausedAdmission.state, ADMISSION.CLOSED,
      'promoted leader starts CLOSED until its own release');

    // Attempt a real write before fresh release and independently verify absence.
    const writeOnPromoted = await joiner.service.executeQuery(
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      [9901, 'closed-leader'],
      {entryId: 'closed-leader-write'},
    );
    assert.equal(writeOnPromoted.success, false);
    assert.equal(writeOnPromoted.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    const allVoters = [...ctx.group.services, joiner.service];
    for (const voter of allVoters) {
      const absentCount = voter.db.prepare(
        `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE} WHERE id = ?`,
      ).get(9901).n;
      assert.equal(absentCount, 0,
        `refused pre-release write must be absent on ${voter.replicaId}`);
    }

    // Present stale-generation RESUME evidence from the prior term (both the exact
    // captured prior-term message and a variant carrying the current paused
    // admissionGeneration so term/leader fencing is exercised independently).
    const staleAddress = releaseBarrier.getCapturedStaleAddress();
    assert.ok(staleAddress, 'setup: captured exact RESUME route for promoted voter');
    const freshDeadlineAtMs = Date.now() + 12000;
    const staleWithLiveDeadline = {
      ...staleResumeProof,
      deadlineAtMs: freshDeadlineAtMs,
    };
    const staleReply = deliveryAnswerOf(await releaseBarrier.deliverRaw(
      staleAddress,
      staleWithLiveDeadline,
    ))?.releaseResult;
    assert.equal(staleReply?.outcome, OUTCOME.STALE,
      `stale-term RESUME proof must be rejected as STALE, got ${JSON.stringify(staleReply)}`);
    const staleTermCurrentGen = {
      ...staleWithLiveDeadline,
      target: {
        ...staleWithLiveDeadline.target,
        admissionGeneration: pausedAdmission.generation,
      },
    };
    const staleTermReply = deliveryAnswerOf(await releaseBarrier.deliverRaw(
      staleAddress,
      staleTermCurrentGen,
    ))?.releaseResult;
    assert.equal(staleTermReply?.outcome, OUTCOME.STALE,
      'stale-term RESUME with current admissionGeneration must still be rejected as STALE, ' +
      `got ${JSON.stringify(staleTermReply)}`);
    assert.notEqual(participantCutoverPauseOf(joiner.service), null,
      'stale-generation proof must never clear cutover pause');
    assert.equal(participantReleaseAdmissionOf(joiner.service).state, ADMISSION.CLOSED,
      'stale-generation proof must leave promoted leader CLOSED');
    const writeAfterStaleProof = await joiner.service.executeQuery(
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      [9902, 'after-stale-proof'],
      {entryId: 'closed-leader-write-after-stale-proof'},
    );
    assert.equal(writeAfterStaleProof.success, false);
    assert.equal(writeAfterStaleProof.failureCode,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    for (const voter of allVoters) {
      const absentAfterStale = voter.db.prepare(
        `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE} WHERE id IN (9901, 9902)`,
      ).get().n;
      assert.equal(absentAfterStale, 0,
        `refused writes must remain absent after stale proof on ${voter.replicaId}`);
    }

    // Release the fresh term-(T+1) transition and prove exactly one committed write recovers service.
    releaseBarrier.releaseHeld();
    const promotedRelease = await ctx.owners.release(ITEMS_PARTITION);
    assert.equal(promotedRelease.outcome, OUTCOME.CUT_OVER, JSON.stringify(promotedRelease));
    assert.deepEqual(
      promotedRelease.census.map((f) => f.generation.replicaId).sort(),
      expectedVoters,
      'promoted leader fresh release census covers all four voters',
    );
    assert.equal(participantCutoverPauseOf(joiner.service), null,
      'fresh release clears promoted leader cutover pause');
    const openedAdmission = participantReleaseAdmissionOf(joiner.service);
    assert.equal(openedAdmission.state, ADMISSION.OPEN);
    assert.equal(openedAdmission.proof.term, promotedStatus.term);
    assert.equal(openedAdmission.proof.leaderId, joiner.member[0]);
    assert.equal(openedAdmission.proof.configurationKey, promotedStatus.configurationKey);
    assert.equal(openedAdmission.proof.membershipGenerationIndex,
      promotedStatus.membershipGenerationIndex);

    const recoveredWrite = await joiner.service.executeQuery(
      `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
      [9903, 'fresh-release-recovered'],
      {entryId: 'fresh-release-write-1'},
    );
    assert.equal(recoveredWrite.success, true, JSON.stringify(recoveredWrite));
    const recoveredIndex = Number(joiner.service.raft.readStatus().commitIndex);
    const replicatedAll = await ctx.group.waitFor(() =>
      allVoters.every((voter) =>
        readAppliedIndex(voter.dbPath, ITEMS_PARTITION) >= recoveredIndex));
    assert.equal(replicatedAll, true, 'fresh-proof write replicated to all four voters');
    for (const voter of allVoters) {
      const recoveredRows = voter.db.prepare(
        `SELECT id, payload FROM ${ITEMS_TABLE} WHERE id >= 9901 ORDER BY id`,
      ).all();
      assert.deepEqual(recoveredRows, [{id: 9903, payload: 'fresh-release-recovered'}],
        'exactly one fresh-proof write committed and refused writes stayed absent on ' +
        `${voter.replicaId}`);
    }
  } finally {
    await disposeGroup(ctx);
  }
});

test('w-fresh-create-counts-requester: joining FRESH_CREATE census includes the requester ' +
  'and addresses inspect, pause and resume actions to it',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx = await createThreeVoterGroup();
  try {
    await seedItems(ctx.leader);
    const joiner = await admitRecoveryJoiner(ctx);
    const leaderHandler = ctx.owners.handlers.get(ctx.leader.nodeId);
    const joinerHandler = ctx.owners.handlers.get(joiner.member[1]);
    stubFreshCreateAuthorized(leaderHandler);
    const transport = ctx.leader.transport;
    const origDeliver = transport.deliver.bind(transport);
    const actionsToJoiner = {};
    transport.deliver = async (to, payload, ...rest) => {
      if (payload?.type && payload.replicaId === joiner.member[0] && payload.action) {
        actionsToJoiner[payload.action] = (actionsToJoiner[payload.action] ?? 0) + 1;
      }
      return origDeliver(to, payload, ...rest);
    };
    ctx.cleanup.push(() => {
      transport.deliver = origDeliver;
    });
    const evidence = freshCreateEvidence(ITEMS_PARTITION, joiner.member);
    const answer = await joinerHandler.participantReleaseRecovery.releaseFreshCreate(
      ITEMS_PARTITION,
      {createAdmissionEvidence: evidence, identityExisted: false, deadlineAtMs: Date.now() + 12000},
    );
    assert.equal(answer.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer));
    const expectedCohort = [...ctx.members.map(([id]) => id), joiner.member[0]].sort();
    assert.deepEqual(
      answer.census.map((f) => f.generation.replicaId).sort(),
      expectedCohort,
      'FRESH_CREATE census counts committed voters plus the requesting learner',
    );
    assert.ok((actionsToJoiner[ACTION.INSPECT] ?? 0) >= 1, 'INSPECT addressed to requester');
    assert.ok((actionsToJoiner[ACTION.PAUSE] ?? 0) >= 1, 'PAUSE addressed to requester');
    assert.ok((actionsToJoiner[ACTION.RESUME] ?? 0) >= 1, 'RESUME addressed to requester');
  } finally {
    await disposeGroup(ctx);
  }
});

test('w-joined-run-excludes-other-identity: FRESH_CREATE arriving during another run ' +
  'gets typed retryable UNAVAILABLE, never another identity CUT_OVER',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx = await createThreeVoterGroup();
  try {
    await seedItems(ctx.leader);
    const joiner = await admitRecoveryJoiner(ctx, {index: 4});
    const otherJoiner = await admitRecoveryJoiner(ctx, {index: 5});
    const leaderHandler = ctx.owners.handlers.get(ctx.leader.nodeId);
    const joinerHandler = ctx.owners.handlers.get(joiner.member[1]);
    const otherHandler = ctx.owners.handlers.get(otherJoiner.member[1]);
    stubFreshCreateAuthorized(leaderHandler);
    const build = await runtimeBuildProvenance();
    const transport = ctx.leader.transport;
    const origDeliver = transport.deliver.bind(transport);
    let holdNextInspect = false;
    let releaseInspect = null;
    let inspectReached = null;
    transport.deliver = async (to, payload, ...rest) => {
      if (holdNextInspect && payload?.action === ACTION.INSPECT &&
          payload.replicaId === ctx.members[1][0]) {
        holdNextInspect = false;
        inspectReached();
        await new Promise((resolve) => {
          releaseInspect = resolve;
        });
      }
      return origDeliver(to, payload, ...rest);
    };
    ctx.cleanup.push(() => {
      releaseInspect?.();
      transport.deliver = origDeliver;
    });

    // Case 1: EXISTING_ORIGIN/OPERATOR run in flight; FRESH_CREATE for r4 arrives.
    const reached1 = new Promise((resolve) => {
      inspectReached = resolve;
    });
    holdNextInspect = true;
    const operatorRun = ctx.owners.releaseOnce(ITEMS_PARTITION);
    await reached1;
    const evidence4 = freshCreateEvidence(ITEMS_PARTITION, joiner.member, 'r4');
    const collided1 = await askParticipantRelease(joinerHandler, ctx.leader.nodeId, {
      partitionId: ITEMS_PARTITION,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.FRESH_CREATE,
      deadlineAtMs: Date.now() + 8000,
      createAdmissionIdentity: evidence4,
      action: ACTION.RELEASE,
    });
    assert.equal(collided1.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(collided1));
    assert.equal(collided1.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(collided1.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    releaseInspect();
    const operatorAnswer = await operatorRun;
    assert.equal(operatorAnswer.outcome, OUTCOME.CUT_OVER);

    // Case 2: FRESH_CREATE for r4 in flight; FRESH_CREATE for r5 arrives.
    const reached2 = new Promise((resolve) => {
      inspectReached = resolve;
    });
    holdNextInspect = true;
    const r4Run = askParticipantRelease(joinerHandler, ctx.leader.nodeId, {
      partitionId: ITEMS_PARTITION,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.FRESH_CREATE,
      deadlineAtMs: Date.now() + 8000,
      createAdmissionIdentity: evidence4,
      action: ACTION.RELEASE,
    });
    await reached2;
    const evidence5 = freshCreateEvidence(ITEMS_PARTITION, otherJoiner.member, 'r5');
    const collided2 = await askParticipantRelease(otherHandler, ctx.leader.nodeId, {
      partitionId: ITEMS_PARTITION,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.FRESH_CREATE,
      deadlineAtMs: Date.now() + 8000,
      createAdmissionIdentity: evidence5,
      action: ACTION.RELEASE,
    });
    assert.equal(collided2.outcome, OUTCOME.UNAVAILABLE, JSON.stringify(collided2));
    assert.equal(collided2.missingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(collided2.retryAfterMs, BOUND.PAUSE_RETRY_AFTER_MS);
    releaseInspect();
    const r4Answer = await r4Run;
    assert.equal(r4Answer.outcome, OUTCOME.CUT_OVER);
    assert.ok(r4Answer.census.some((f) => f.generation.replicaId === joiner.member[0]));
  } finally {
    await disposeGroup(ctx);
  }
});

async function runFreshRequesterDies(mode) {
  const ctx = await createThreeVoterGroup();
  const load = startContinuousLoad(
    ctx,
    `INSERT INTO ${ITEMS_TABLE} (id, payload) VALUES (?, ?)`,
    (id) => [id, 'w'],
    `SELECT COUNT(*) AS n FROM ${ITEMS_TABLE}`,
  );
  try {
    await sleep(150);
    const joiner = await admitRecoveryJoiner(ctx);
    await waitForWritesToResume(load, Date.now() - RESUME_BOUND_MS);
    const leaderHandler = ctx.owners.handlers.get(ctx.leader.nodeId);
    const joinerHandler = ctx.owners.handlers.get(joiner.member[1]);
    stubFreshCreateAuthorized(leaderHandler);
    const transport = ctx.leader.transport;
    const origDeliver = transport.deliver.bind(transport);
    let actionsToJoiner = 0;
    let killed = false;
    let nodeGone = false;
    transport.deliver = async (to, payload, ...rest) => {
      if (payload?.type && payload.replicaId === joiner.member[0] && payload.action) {
        actionsToJoiner += 1;
        if (!killed) {
          killed = true;
          if (mode === 'node-dies') {
            nodeGone = true;
            joinerHandler.unregisterFromRouter(transport);
            joiner.handler.unregisterFromRouter(transport);
          }
          await joiner.service.shutdown();
          if (nodeGone) throw new Error('joiner node gone');
        }
      }
      if (nodeGone && typeof to === 'string' && to.startsWith(`${joiner.member[1]}/`)) {
        throw new Error('joiner node gone');
      }
      return origDeliver(to, payload, ...rest);
    };
    ctx.cleanup.push(() => {
      transport.deliver = origDeliver;
    });
    const evidence = freshCreateEvidence(ITEMS_PARTITION, joiner.member, mode);
    const tReq = Date.now();
    const build = await runtimeBuildProvenance();
    const freshAnswer = await askParticipantRelease(joinerHandler, ctx.leader.nodeId, {
      partitionId: ITEMS_PARTITION,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.FRESH_CREATE,
      deadlineAtMs: Date.now() + 8000,
      createAdmissionIdentity: evidence,
      action: ACTION.RELEASE,
    });
    assert.ok(actionsToJoiner >= 1, 'release addressed at least one action to requester');
    assert.notEqual(freshAnswer.outcome, OUTCOME.CUT_OVER,
      'dead requester must never receive CUT_OVER');
    await waitForWritesToResume(load, tReq);
    await load.stop();
    assertBoundedPause(load, tReq, {partitionId: ITEMS_PARTITION});
  } finally {
    await load.stop().catch(() => undefined);
    await disposeGroup(ctx);
  }
}

test('w-fresh-requester-dies: requester dying mid-run (service or node) fails its own ' +
  'release while release recovery reopens leader writes within bound',
{timeout: TEST_TIMEOUT_MS}, async () => {
  await runFreshRequesterDies('service-dies');
  await runFreshRequesterDies('node-dies');
});

async function assertAddAdmissionBuildRefusal(ctx) {
  const member = memberOf(ITEMS_PARTITION, 4);
  const stamp = committedStampOfAnswer(await ctx.leader.raft.readCommittedMembership({
    purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
  }));
  const operation = committedAddOperation(ITEMS_PARTITION, member);
  for (const s of ctx.group.services) answerCommittedOperations(s, [operation]);

  // (i) Missing buildDigest directly at leader handler -> REFUSED release_build_mismatch.
  const missingReply = await ctx.leader.handleReplicaAdmissionRequest({
    partitionId: ITEMS_PARTITION,
    replicaIdentity: member[0],
    operationId: operation.operation_id,
  });
  assert.equal(missingReply.admission.outcome, 'refused', JSON.stringify(missingReply));
  assert.equal(missingReply.admission.reason, OUTCOME.BUILD_MISMATCH);
  assert.equal(missingReply.admission.failureCode, OUTCOME.BUILD_MISMATCH);

  // (ii) Real target requestReplicaAdmission with forged buildDigest over transport.
  const visible = [...ctx.members, member];
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT,
    {partition_id: ITEMS_PARTITION, replica_count: visible.length});
  for (const [replicaId, nodeId] of visible) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
      service_id: replicaId, replica_id: replicaId, partition_id: ITEMS_PARTITION,
      service_type: SERVICE_TYPE.PARTITION, node_id: nodeId, status: SERVICE_STATUS.ACTIVE,
    });
  }
  const target = new PartitionService({
    tableId: ITEMS_TABLE,
    tableName: ITEMS_TABLE,
    schema: ITEMS_SCHEMA,
    partitionId: ITEMS_PARTITION,
    replicaId: member[0],
    replicaIds: visible.map(([id]) => id),
    peerAddresses: visible.map(([id, node]) => `${node}/partition/${id}`),
    nodeId: member[1],
    dbPath: ctx.group.dbFileOf(member),
    transport: ctx.leader.transport,
    systemTableCache: cache,
    deferElection: true,
    bootstrapMembership: stamp,
  });
  ctx.cleanup.push(() => target.shutdown());
  await target.initialize();
  const origDeliver = ctx.leader.transport.deliver.bind(ctx.leader.transport);
  let forgeDigest = true;
  let capturedDigest = null;
  ctx.leader.transport.deliver = async (to, payload, ...rest) => {
    if (payload?.type === PARTITION_SERVICE_MESSAGE_TYPE.ADMIT_REPLICA) {
      capturedDigest = payload.buildDigest ?? null;
      if (forgeDigest) {
        return origDeliver(to, {...payload, buildDigest: '0'.repeat(64)}, ...rest);
      }
    }
    return origDeliver(to, payload, ...rest);
  };
  ctx.cleanup.push(() => {
    ctx.leader.transport.deliver = origDeliver;
  });
  const measured = await runtimeBuildProvenance();
  const refusedReq = await target.requestReplicaAdmission(operation.operation_id);
  assert.equal(capturedDigest, measured.digest,
    'target ADMIT_REPLICA carries its measured buildDigest');
  assert.equal(refusedReq.lastOutcome, 'refused', JSON.stringify(refusedReq));
  assert.equal(refusedReq.state, 'refused', 'build mismatch settles target request REFUSED');
  const membershipAfterRefusal = await readPartitionCommittedMembership(ctx.leader);
  const membersAfterRefusal = [
    ...membershipAfterRefusal.voters,
    ...membershipAfterRefusal.learners,
  ].map((peerId) => membershipAfterRefusal.identities[peerId]);
  assert.equal(membersAfterRefusal.includes(member[0]), false,
    'mismatched ADD joiner is never admitted into committed membership');

  // (iii) Positive control: matching digest admits the joiner.
  forgeDigest = false;
  const acceptedReq = await target.requestReplicaAdmission(operation.operation_id);
  assert.ok(['proposed', 'in_flight', 'already_member'].includes(acceptedReq.lastOutcome),
    `matching digest admits joiner (${JSON.stringify(acceptedReq)})`);
}

async function assertRecoveryAdmissionBuildRefusal(ctx) {
  const leader = ctx.leader;
  const lostFounder = ctx.group.services[2];
  for (const replica of ctx.group.services) {
    for (const [index, member] of ctx.group.services.entries()) {
      recordPartitionMemberBinding(replica, {
        replicaId: member.replicaId,
        peerId: deriveCanonicalPeerIdString(member.replicaId),
        nodeId: member.nodeId,
        nodeBootIncarnation: 1,
        replicaCreatedAt: 1000 + index,
      });
    }
  }
  const targetMember = memberOf(ITEMS_PARTITION, 6);
  const replacementHandler = new ReplicaHandler({
    nodeId: targetMember[1],
    ownerIncarnation: 1,
    systemTableCache: buildCatalogCache(ITEMS_PARTITION, ITEMS_SCHEMA),
    cdcIntegrationService: {},
    createPartitionService: (options) => new PartitionService(options),
    messageRouter: leader.transport,
    dataDir: ctx.directory,
  });
  replacementHandler.getPartitionDbPath = () => ctx.group.dbFileOf(targetMember);
  replacementHandler.registerWithRouter(leader.transport);
  ctx.cleanup.push(() => replacementHandler.unregisterFromRouter(leader.transport));
  ctx.cleanup.push(() => replacementHandler.getTrackedService(targetMember[0])?.shutdown());

  const measured = await runtimeBuildProvenance();
  const leaderHandler = ctx.owners.handlers.get(leader.nodeId);
  const membershipBefore = await readPartitionCommittedMembership(leader);
  const origDeliver = leader.transport.deliver.bind(leader.transport);
  let replyMutation = 'forge';
  let observedReplyDigest = null;
  leader.transport.deliver = async (to, payload, ...rest) => {
    const delivery = await origDeliver(to, payload, ...rest);
    const answer = deliveryAnswerOf(delivery);
    if (payload?.type === ReplicaOperationMessageType.MATERIALIZE_RECOVERY_LEARNER &&
        answer?.status === ReplicaOperationResponseStatus.COMPLETED) {
      observedReplyDigest = answer.buildDigest ?? null;
      const mutated = {...answer};
      if (replyMutation === 'forge') mutated.buildDigest = 'f'.repeat(64);
      else delete mutated.buildDigest;
      return buildDeliveryEnvelope(deliveryTransportOf(delivery), mutated);
    }
    return delivery;
  };
  ctx.cleanup.push(() => {
    leader.transport.deliver = origDeliver;
  });

  for (const mode of ['forge', 'missing']) {
    replyMutation = mode;
    const decisionId = `m19-rec-build-${mode}`;
    const result = await leaderHandler.executePermanentMemberLossRecovery({
      decisionId,
      entryId: decisionId,
      partitionId: ITEMS_PARTITION,
      configurationKey: membershipBefore.configurationKey,
      membershipGenerationIndex: Number(membershipBefore.membershipGenerationIndex),
      sourcePeerId: deriveCanonicalPeerIdString(lostFounder.replicaId),
      sourceReplicaId: lostFounder.replicaId,
      sourceReplicaCreatedAt: 1002,
      sourceNodeId: lostFounder.nodeId,
      sourceNodeBootIncarnation: 1,
      targetPeerId: deriveCanonicalPeerIdString(targetMember[0]),
      targetReplicaId: targetMember[0],
      targetReplicaCreatedAt: 2000,
      targetNodeId: targetMember[1],
      targetNodeBootIncarnation: 1,
    });
    assert.equal(observedReplyDigest, measured.digest,
      'MATERIALIZE_RECOVERY_LEARNER COMPLETED carries measured buildDigest');
    assert.equal(result.success, false, `recovery (${mode}) must refuse: ${JSON.stringify(result)}`);
    assert.equal(result.committed, false);
    assert.equal(result.failureCode, OUTCOME.BUILD_MISMATCH, JSON.stringify(result));
    const membershipAfter = await readPartitionCommittedMembership(leader);
    const allMembers = [...membershipAfter.voters, ...membershipAfter.learners]
      .map((peerId) => membershipAfter.identities[peerId]);
    assert.equal(allMembers.includes(targetMember[0]), false,
      `recovery (${mode}) must refuse before admitPartitionRaftLearner`);
  }
}

test('w-build-refused-at-admission: build digest mismatch or absence is refused at both ' +
  'ADMIT_REPLICA and admitRecoveryLearner with no configuration change',
{timeout: TEST_TIMEOUT_MS}, async () => {
  const ctx1 = await createThreeVoterGroup();
  try {
    await assertAddAdmissionBuildRefusal(ctx1);
  } finally {
    await disposeGroup(ctx1);
  }
  const ctx2 = await createThreeVoterGroup();
  try {
    await assertRecoveryAdmissionBuildRefusal(ctx2);
  } finally {
    await disposeGroup(ctx2);
  }
});

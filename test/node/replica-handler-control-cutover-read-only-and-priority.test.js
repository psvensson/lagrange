import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {RAFT_ELECTION_TIMING} from '../../src/raft/constants.js';
import {computeReplicaElectionTimeouts} from
  '../../src/raft/replica-election-timeouts.js';
import {
  participantCutoverPauseOf,
  raiseParticipantCutoverPause,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {
  releaseCensusDefect,
  releaseIdentityOf,
} from '../../src/partition/partition-participant-release-contract.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_ROUTE_SUFFIX,
  PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {requestParticipantRelease} from
  '../../src/node/participant-release-client.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {TABLES} from '../../src/constants/tables.js';
import {
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';
import {withParticipantReleaseProtocol as fixture} from
  '../test-helpers/participant-release-protocol-fixture.js';
import {
  heldStatus,
  recoveryService,
  withRecoveryHandler,
} from '../test-helpers/participant-release-recovery-harness.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

test('OPEN sql_transactions-p1 satisfies dependent EXISTING_ORIGIN cutover read-only without pause',
  () => fixture(async ({handler, service, controlService, release, transport, build}) => {
    const initial = await release();
    assert.equal(initial.outcome, OUTCOME.CUT_OVER, JSON.stringify(initial));
    assert.equal(participantCutoverPauseOf(controlService), null);

    // Track every release action sent to sql_transactions-p1 during a
    // subsequent dependent-partition EXISTING_ORIGIN cutover while
    // sql_transactions-p1 is OPEN.
    const controlActions = [];
    const route = `${handler.nodeId}${PARTICIPANT_RELEASE_ROUTE_SUFFIX}`;
    const originalHandler = transport.getRegisteredHandler(route);
    assert.equal(typeof originalHandler, 'function', 'release route must be registered');
    transport.register(route, async (envelope) => {
      const payload = envelope?.payload;
      if (payload?.partitionId === controlService.partitionId && payload?.action) {
        controlActions.push(payload.action);
      }
      return originalHandler(envelope);
    });

    const requestExistingOrigin = () => requestParticipantRelease(handler, {
      partitionId: service.partitionId,
      nodeId: handler.nodeId,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: handler.timeSource.now() + 30000,
    });

    raiseParticipantCutoverPause(service);
    const second = await requestExistingOrigin();
    assert.equal(second.outcome, OUTCOME.CUT_OVER, JSON.stringify(second));
    assert.equal(participantCutoverPauseOf(controlService), null);
    assert.ok(
      controlActions.includes(ACTION.INSPECT),
      `expected read-only INSPECT on OPEN control partition: ${JSON.stringify(controlActions)}`,
    );
    assert.equal(
      controlActions.includes(ACTION.PAUSE),
      false,
      `OPEN sql_transactions-p1 must not be paused on EXISTING_ORIGIN check: ${JSON.stringify(controlActions)}`,
    );
    assert.equal(
      controlActions.includes(ACTION.RESUME),
      false,
      `OPEN sql_transactions-p1 must not require RESUME when read-only check succeeds: ${JSON.stringify(controlActions)}`,
    );

    // When sql_transactions-p1 IS paused, it falls through into full PAUSE/RESUME recovery.
    controlActions.length = 0;
    raiseParticipantCutoverPause(controlService);
    raiseParticipantCutoverPause(service);
    const third = await requestExistingOrigin();
    assert.equal(third.outcome, OUTCOME.CUT_OVER, JSON.stringify(third));
    assert.equal(participantCutoverPauseOf(controlService), null);
    assert.ok(
      controlActions.includes(ACTION.PAUSE) && controlActions.includes(ACTION.RESUME),
      `paused control partition must run authoritative PAUSE+RESUME: ${JSON.stringify(controlActions)}`,
    );

    // Explicit TRIGGER.OPERATOR on OPEN sql_transactions-p1 must run full PAUSE+RESUME
    // and never join an in-flight read-only EXISTING_ORIGIN probe.
    controlActions.length = 0;
    let releaseInspectGate = null;
    const inspectHeld = new Promise((resolve) => {
      releaseInspectGate = resolve;
    });
    let heldOnce = false;
    transport.register(route, async (envelope) => {
      const payload = envelope?.payload;
      if (payload?.partitionId === controlService.partitionId && payload?.action) {
        controlActions.push(payload.action);
        if (!heldOnce && payload.action === ACTION.INSPECT) {
          heldOnce = true;
          await inspectHeld;
        }
      }
      return originalHandler(envelope);
    });
    const probePromise = requestParticipantRelease(handler, {
      partitionId: controlService.partitionId,
      nodeId: handler.nodeId,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.EXISTING_ORIGIN,
      deadlineAtMs: handler.timeSource.now() + 30000,
    });
    // Wait a microtask/timer tick so the probe enters INSPECT.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const operatorPromise = requestParticipantRelease(handler, {
      partitionId: controlService.partitionId,
      nodeId: handler.nodeId,
      targetBuildDigest: build.digest,
      trigger: TRIGGER.OPERATOR,
      deadlineAtMs: handler.timeSource.now() + 30000,
    });
    releaseInspectGate();
    const [probeAnswer, operatorAnswer] = await Promise.all([probePromise, operatorPromise]);
    assert.equal(probeAnswer.outcome, OUTCOME.CUT_OVER, JSON.stringify(probeAnswer));
    assert.equal(operatorAnswer.outcome, OUTCOME.CUT_OVER, JSON.stringify(operatorAnswer));
    assert.ok(
      controlActions.includes(ACTION.PAUSE) && controlActions.includes(ACTION.RESUME),
      `concurrent OPERATOR must run PAUSE+RESUME instead of joining read-only probe: ${JSON.stringify(controlActions)}`,
    );
  }));

test('releaseCensusDefect with requirePaused=false rejects any paused voter so followers reopen',
  () => {
    const digest = 'a'.repeat(64);
    const release = releaseIdentityOf({
      partitionId: INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
      targetBuildDigest: digest,
      configurationKey: 'cfg-1',
      membershipGenerationIndex: 1,
    });
    const makeFacts = (replicaId, paused) => ({
      outcome: OUTCOME.OBSERVED,
      partitionId: release.partitionId,
      buildDigest: digest,
      paused,
      confChangePending: false,
      leaderReplicaId: 'r1',
      origin: {originIndex: 5, originTerm: 2},
      topology: null,
      rowid: {kind: 'rowid', maximum: '10'},
      queryCensus: null,
      connection: {ok: true},
      generation: {
        nodeId: `node-${replicaId}`,
        ownerIncarnation: 1,
        replicaId,
        lifecycleIncarnation: 1,
        runtimeGeneration: 1,
        connectionGeneration: 1,
        admissionGeneration: 1,
      },
      membership: {
        term: 2,
        configurationKey: 'cfg-1',
        membershipGenerationIndex: 1,
        appliedIndex: 5,
        voters: ['1', '2'],
        votersOutgoing: [],
        learners: [],
        learnersNext: [],
        identities: {'1': 'r1', '2': 'r2'},
      },
      work: {
        sqliteTransactionOpen: false,
        participantStaging: false,
        participantPrepared: 0,
        proposals: 0,
        pendingOutcomes: 0,
        appliedIndex: 5,
        commitIndex: 5,
        lastIndex: 5,
      },
    });
    const leaderOpen = makeFacts('r1', false);
    const followerOpen = makeFacts('r2', false);
    const followerPaused = makeFacts('r2', true);
    const attempt = {leaderReplicaId: 'r1', term: 2};

    assert.equal(
      releaseCensusDefect(release, [leaderOpen, followerOpen], leaderOpen, {
        attempt,
        requirePaused: false,
      }),
      null,
      'all OPEN voters pass requirePaused=false',
    );
    assert.equal(
      releaseCensusDefect(release, [leaderOpen, followerPaused], leaderOpen, {
        attempt,
        requirePaused: false,
      }),
      OUTCOME.STALE,
      'a PAUSED follower must fail requirePaused=false so cutover falls through to PAUSE->RESUME',
    );
  });

test('nodes-p1 is dispatched immediately behind sql_transactions-p1 within the 4-slot recovery cap',
  async () => withRecoveryHandler(async ({handler, timeSource}) => {
    const dispatchedOrder = [];
    const partitions = [
      INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
      INITIAL_PARTITION_IDS[TABLES.SERVICES],
      INITIAL_PARTITION_IDS[TABLES.PARTITIONS],
      INITIAL_PARTITION_IDS[TABLES.TABLES],
      INITIAL_PARTITION_IDS[TABLES.NODES],
      INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
    ];
    for (const partitionId of partitions) {
      const replicaId = `${partitionId}-r1`;
      const service = recoveryService({
        partitionId,
        replicaId,
        timeSource,
        readStatus() {
          dispatchedOrder.push(partitionId);
          return heldStatus(replicaId, partitionId, 0, () => {});
        },
      });
      handler.localServices.set(replicaId, service);
    }

    timeSource.advance(0);
    assert.equal(dispatchedOrder.length, 4, 'bounded by MAX_CONCURRENT_ATTEMPTS=4');
    assert.equal(
      dispatchedOrder[0],
      INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
      'sql_transactions-p1 dispatches at rank 0',
    );
    assert.equal(
      dispatchedOrder[1],
      INITIAL_PARTITION_IDS[TABLES.NODES],
      'nodes-p1 dispatches at rank 1 ahead of tables/partitions/services/replica_operations',
    );
  }));

test('computeReplicaElectionTimeouts uses bounded 200ms stagger even for unlisted replicas', () => {
  assert.equal(RAFT_ELECTION_TIMING.JITTER_PER_REPLICA_MS, 200);
  const members = ['r1', 'r2', 'r3'];
  const base = {
    baseElectionMinMs: 1000,
    baseElectionMaxMs: 2000,
    electionJitterPerReplicaMs: RAFT_ELECTION_TIMING.JITTER_PER_REPLICA_MS,
  };
  const r1 = computeReplicaElectionTimeouts({replicaId: 'r1', replicaIds: members, ...base});
  const r2 = computeReplicaElectionTimeouts({replicaId: 'r2', replicaIds: members, ...base});
  const r3 = computeReplicaElectionTimeouts({replicaId: 'r3', replicaIds: members, ...base});
  assert.deepEqual([r1.electionMinMs, r2.electionMinMs, r3.electionMinMs], [1000, 1200, 1400]);
  assert.deepEqual([r1.electionMaxMs, r2.electionMaxMs, r3.electionMaxMs], [2000, 2200, 2400]);

  for (const unlisted of ['unknown-a', 'unknown-b', 'unknown-c', 'nodes-p1-r99']) {
    const out = computeReplicaElectionTimeouts({replicaId: unlisted, replicaIds: [], ...base});
    assert.ok(
      out.electionMinMs >= 1000 && out.electionMinMs <= 1400,
      `unlisted ${unlisted} electionMinMs=${out.electionMinMs} must stay bounded within 3 slots`,
    );
    assert.ok(
      out.electionMaxMs >= 2000 && out.electionMaxMs <= 2400,
      `unlisted ${unlisted} electionMaxMs=${out.electionMaxMs} must stay bounded within 3 slots`,
    );
  }
});

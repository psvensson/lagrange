// Characterization of the lifecycle release recovery's per-partition reconcile:
// which owner calls it makes, in which order, and what it reports and
// re-schedules, for an open leader, a paused leader whose cutover is refused
// (with and without a missing control reply) and a paused leader whose cutover
// succeeds. Real handler, release recovery, cutover and participant leader;
// only the autonomous membership recovery is a recording stand-in.
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {raiseParticipantCutoverPause} from
  '../../src/partition/partition-participant-transaction-pause.js';
import {
  PARTICIPANT_CUTOVER_BOUND as BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_LOG,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {coreStatus, recoveryService, settleOwnerTurns, withActualHandler} from
  '../test-helpers/participant-release-recovery-harness.js';
import {clearFixtureSingletons, resetFixtureSingletons} from
  '../test-helpers/participant-transaction-fixture.js';
import {PARTITION, withParticipantReleaseProtocol as fixture} from
  '../test-helpers/participant-release-protocol-fixture.js';
import {waitForCondition} from '../partition/partition-service-test-support.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

const CONTROL = 'sql_transactions-p1';
const REMOTE_CONTROL_NODE = 'reconcile-remote-control-node';

function recordRecovery(handler, events, answers) {
  const calls = [];
  handler.tryAutonomousPermanentMemberLossRecovery = async (service, ...hints) => {
    calls.push({service, hints});
    events.push(`autonomous ${service.partitionId} ${JSON.stringify(hints)}`);
    return answers.length > 0 ? answers.shift() : null;
  };
  return calls;
}

function recordReports(handler, events) {
  const reports = [];
  const logger = handler.logger;
  handler.logger = Object.create(logger);
  handler.logger.info = (message, fields) => {
    if (message !== PARTICIPANT_RELEASE_LOG) return;
    reports.push(fields);
    events.push(`report ${fields.partitionId} ${fields.outcome} ${fields.missingFact}`);
  };
  return reports;
}

function recordReassertion(service, events) {
  for (const method of ['reassertDurableLeaderNodeId', 'reassertDurableRaftRole']) {
    const original = service[method];
    service[method] = function(...args) {
      events.push(`${method} ${service.partitionId}`);
      return typeof original === 'function' ? Reflect.apply(original, this, args) : undefined;
    };
  }
}

async function reconcileOnce(handler, timeSource, partitionId) {
  handler.participantReleaseRecovery.wake(partitionId, 0);
  timeSource.advance(0);
  for (let turn = 0; turn < 50; turn += 1) await settleOwnerTurns();
}

test('an open leader reconciles membership recovery only for an unpersisted completed one',
  async () => withActualHandler(async ({handler, leader, timeSource}) => {
    const events = [];
    const calls = recordRecovery(handler, events, [{retry: true}, {success: true}]);
    const reports = recordReports(handler, events);
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.deepEqual(events, [], 'an open leader without completed recovery is left alone');

    leader.lastCompletedMembershipRecovery = {decisionId: 'reconcile-characterization'};
    leader.lastCompletedMembershipRecoveryPersisted = false;
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.deepEqual(events, [`autonomous ${leader.partitionId} []`]);
    assert.equal(calls[0].service, leader);
    assert.equal(timeSource.pendingTimerCount(), 1, 'a retry answer re-arms its partition');
    timeSource.advance(BOUND.RECOVERY_RETRY_MS - 1);
    await settleOwnerTurns();
    assert.equal(calls.length, 1);
    timeSource.advance(1);
    for (let turn = 0; turn < 50; turn += 1) await settleOwnerTurns();
    assert.equal(calls.length, 2, 'the retry wake reconciles the same leader again');
    assert.equal(timeSource.pendingTimerCount(), 0,
      'a success answer re-enqueues only hosted priority partitions');

    leader.lastCompletedMembershipRecoveryPersisted = true;
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.equal(calls.length, 2, 'a persisted completed recovery is not reconciled again');
    assert.deepEqual(reports, []);
  }));

test('a paused leader whose cutover finds no control owner reports and retries on its cadence',
  async () => withActualHandler(async ({handler, leader, timeSource}) => {
    const events = [];
    const calls = recordRecovery(handler, events, []);
    const reports = recordReports(handler, events);
    raiseParticipantCutoverPause(leader);
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.deepEqual(events, [`report ${leader.partitionId} ${OUTCOME.UNAVAILABLE} ` +
      `${MISSING_FACT.CURRENT_CONTROL_OWNER}`]);
    assert.equal(reports[0].controlMissingFact, undefined);
    assert.equal(calls.length, 0);
    assert.equal(timeSource.pendingTimerCount(), 1);
  }));

test('a paused leader whose control reply is missing wakes the control partition and asks ' +
  'for autonomous recovery before its own retry', async () =>
  withActualHandler(async ({handler, leader, timeSource}) => {
    const events = [];
    const calls = recordRecovery(handler, events, [null, {success: true}]);
    const reports = recordReports(handler, events);
    const control = recoveryService({partitionId: CONTROL, replicaId: `${CONTROL}-r9`,
      timeSource, readStatus: () => coreStatus(RAFT_ROLE.FOLLOWER,
        {leaderAddress: `${REMOTE_CONTROL_NODE}/partition/${CONTROL}-r1`})});
    handler.localServices.set(control.replicaId, control);
    timeSource.advance(0);
    for (let turn = 0; turn < 50; turn += 1) await settleOwnerTurns();
    events.length = 0;

    raiseParticipantCutoverPause(leader);
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.deepEqual(events, [
      `report ${leader.partitionId} ${OUTCOME.UNAVAILABLE} ${MISSING_FACT.CURRENT_CONTROL_OWNER}`,
      `autonomous ${leader.partitionId} [null,null]`,
    ]);
    assert.equal(reports[0].controlMissingFact, MISSING_FACT.REPLICA_RELEASE_REPLY);
    assert.equal(calls[0].service, leader);
    assert.equal(timeSource.pendingTimerCount(), 1,
      'the control partition and the own retry are pending on the one recovery timer');

    events.length = 0;
    await reconcileOnce(handler, timeSource, leader.partitionId);
    assert.deepEqual(events, [`autonomous ${leader.partitionId} [null,null]`],
      'an identical refusal is not reported again within the drain deadline');
  }));

test('a paused leader that cuts over again reasserts its metadata, reconciles its unpersisted ' +
  'recovery and reports the cutover', () =>
  fixture(async ({handler, service, release}) => {
    const answer = await release();
    assert.equal(answer.outcome, OUTCOME.CUT_OVER, JSON.stringify(answer));
    const events = [];
    const calls = recordRecovery(handler, events, [{retry: true}]);
    const reports = recordReports(handler, events);
    recordReassertion(service, events);
    service.lastCompletedMembershipRecovery = {decisionId: 'reconcile-cutover-characterization'};
    service.lastCompletedMembershipRecoveryPersisted = false;
    raiseParticipantCutoverPause(service);
    handler.participantReleaseRecovery.wake(PARTITION, 0);
    assert.equal(await waitForCondition(() => reports.some((row) =>
      row.partitionId === PARTITION), 10000), true, JSON.stringify(events));
    const own = events.filter((event) => event.includes(PARTITION));
    assert.deepEqual(own, [
      `reassertDurableLeaderNodeId ${PARTITION}`,
      `reassertDurableRaftRole ${PARTITION}`,
      `autonomous ${PARTITION} []`,
      `report ${PARTITION} ${OUTCOME.CUT_OVER} null`,
    ]);
    assert.equal(calls.find((call) => call.service === service)?.service, service);
  }));

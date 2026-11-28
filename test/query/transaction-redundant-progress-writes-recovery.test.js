/**
 * Quest transaction-redundant-progress-writes, recovery regression net.
 * Written against the unchanged tree and green there; each must stay green
 * after the ACTIVE participant row is removed, so every assertion names only
 * durable facts both trees produce. (The live in-doubt sweep witness of
 * stage 0 belonged to the deferred PREPARED-status removal; it is kept as
 * text in evidence/deferred-prepared-status-removal.md.)
 *
 * A coordinator stops (a hold that is never released) during a statement or
 * the COMMIT of a write transaction; a new coordinator over the same durable rows
 * recovers it through the production startup path. Each case ends in
 * exactly one consistent outcome: every participant applied one decision,
 * the recorded one, and no participant session is left open.
 *
 * Recovery entry points (stage 1): the startup replay and the periodic
 * sweep's discovery both read the sql_transactions row and the participant
 * rows authoritatively and restore the participants from the manifest; an
 * ACTIVE row reads as FAILED exactly like a missing one.
 *
 * Superseded by proof obligation PO-2 (no PREPARED evidence row; recovery
 * never commits an undecided transaction; reports/po2-design.md section 8):
 * the restart before the decision was "recovery commits every participant
 * once, bound to its digest" and is now one bound ROLLBACK (cell D7); the
 * stops "with PREPARE evidence for one participant only" (a hold on the
 * second PREPARED row write, which no longer exists) are now "with one
 * participant prepared only" (a hold on the second PREPARE delivery), with
 * the same outcome, one bound ROLLBACK for every manifest member. The coordinator-table release
 * settlement checks each participant row against the manifest and settles
 * from the row's decision state. Each is run with the rows as written and
 * with the ACTIVE rows a coordinator of the unchanged tree leaves behind
 * (planted; the upgrade case), and must reach the same outcome.
 *
 * World: test/query/transaction-progress-write-witness-support.js.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  RECOVERY_ENTRY,
  isDecisionWrite,
  isManifestFreezeWrite,
  nthParticipantDelivery,
  participantDeliveryOf,
  runBeginNotDeliveredCrashScenario,
  runCrashScenario,
  runReleaseSettlementScenario,
} from './transaction-progress-write-witness-support.js';

const TWO_TABLES = Object.freeze(['users', 'orders']);
const RECOVERED_ONCE = Object.freeze({totalRecovered: 1, resumed: 1,
  failed: 0});

function settledAs(decision) {
  const participantStatus = decision === 'COMMIT' ? 'COMMITTED' :
    'ROLLED_BACK';
  return {
    replay: RECOVERED_ONCE,
    decision,
    status: participantStatus,
    participantRowStatuses: [participantStatus, participantStatus],
    participantDecisions: [[decision], [decision]],
    orphanedSessions: [],
    violations: [],
  };
}

for (const withoutParticipantRows of [false, true]) {
  test('restart after the manifest append and before PREPARE ' +
    `(${withoutParticipantRows ? 'no participant row exists' :
      'participant rows as written'}): past the deadline recovery records ` +
    'one bound ROLLBACK for every manifest member', async () => {
    const facts = await runCrashScenario({tables: TWO_TABLES,
      mutationHold: isManifestFreezeWrite, pastDeadline: true,
      withoutParticipantRows});
    assert.deepEqual({stopped: facts.stopped, writes: facts.writes,
      participantSetState: facts.atStop.participantSetState,
      decision: facts.atStop.decision,
      manifestMembers: facts.atStop.manifestMembers}, {
      stopped: true, writes: [true, true], participantSetState: 'OPEN',
      decision: null, manifestMembers: 2,
    });
    if (withoutParticipantRows) {
      assert.deepEqual(facts.atStop.participantRows, []);
    }
    assert.deepEqual(facts.recovery, settledAs('ROLLBACK'));
  });
}

test('restart after every PREPARE and before the decision (no participant ' +
  'row is durable): past the deadline recovery records one bound ROLLBACK ' +
  'for every participant', async () => {
  const facts = await runCrashScenario({tables: TWO_TABLES,
    mutationHold: isDecisionWrite, pastDeadline: true});
  assert.deepEqual({stopped: facts.stopped,
    participantSetState: facts.atStop.participantSetState,
    decision: facts.atStop.decision,
    participantRows: facts.atStop.participantRows}, {
    stopped: true, participantSetState: 'FROZEN', decision: null,
    participantRows: [],
  });
  assert.deepEqual(facts.recovery, settledAs('ROLLBACK'));
});

test('restart with one participant prepared only (the other PREPARE never ' +
  'delivered): past the deadline recovery rolls both back', async () => {
  const facts = await runCrashScenario({tables: TWO_TABLES,
    deliveryHold: nthParticipantDelivery('PREPARE', 2), pastDeadline: true});
  assert.equal(facts.stopped, true);
  assert.equal(facts.atStop.participantSetState, 'FROZEN');
  assert.deepEqual(facts.atStop.participantRows, []);
  assert.deepEqual(facts.recovery, settledAs('ROLLBACK'));
});

test('restart after the decision and before participant COMMIT: recovery ' +
  'drives the recorded COMMIT to every participant exactly once', async () => {
  const facts = await runCrashScenario({tables: TWO_TABLES,
    deliveryHold: participantDeliveryOf('COMMIT')});
  assert.deepEqual({stopped: facts.stopped,
    participantSetState: facts.atStop.participantSetState,
    decision: facts.atStop.decision}, {
    stopped: true, participantSetState: 'FROZEN', decision: 'COMMIT',
  });
  assert.deepEqual(facts.recovery, settledAs('COMMIT'));
});

test('restart after the manifest append and before the participant BEGIN ' +
  'is delivered: past the deadline the never-begun member receives one ' +
  'bound ROLLBACK (its tombstone)', async () => {
  const facts = await runBeginNotDeliveredCrashScenario({tables: TWO_TABLES});
  assert.deepEqual({stopped: facts.stopped, atStop: facts.atStop,
    begins: facts.begins}, {
    stopped: true,
    atStop: {participantSetState: 'OPEN', decision: null, manifestMembers: 1},
    begins: [0],
  });
  assert.deepEqual(facts.recovery, {
    replay: RECOVERED_ONCE,
    decision: 'ROLLBACK',
    status: 'ROLLED_BACK',
    participantRowStatuses: ['ROLLED_BACK'],
    participantDecisions: [['ROLLBACK']],
    orphanedSessions: [],
    violations: [],
  });
});

// The stops at which a participant may hold an ACTIVE row and no decision,
// with the participant-row statuses once the unchanged tree's ACTIVE rows
// are planted. Factories: the ordinal holds count. holdOf returns the
// runCrashScenario hold option.
const ACTIVE_ROW_STOPS = Object.freeze([
  Object.freeze({name: 'after the manifest append and before PREPARE',
    holdOf: () => ({mutationHold: isManifestFreezeWrite}),
    plantedStatuses: Object.freeze(['ACTIVE', 'ACTIVE'])}),
  Object.freeze({name: 'with one participant prepared only',
    holdOf: () => ({deliveryHold: nthParticipantDelivery('PREPARE', 2)}),
    plantedStatuses: Object.freeze(['ACTIVE', 'ACTIVE'])}),
]);

function rowsLabelOf(plantActiveRows) {
  return plantActiveRows ? 'with the unchanged tree\'s ACTIVE rows' :
    'rows as written';
}

for (const entry of Object.values(RECOVERY_ENTRY)) {
  for (const stop of ACTIVE_ROW_STOPS) {
    for (const plantActiveRows of [false, true]) {
      test(`${entry} recovery ${stop.name} (${rowsLabelOf(plantActiveRows)}): ` +
        'past the deadline one bound ROLLBACK for every manifest member',
      async () => {
        const facts = await runCrashScenario({tables: TWO_TABLES,
          ...stop.holdOf(), pastDeadline: true, entry, plantActiveRows});
        assert.equal(facts.stopped, true);
        if (plantActiveRows) {
          assert.deepEqual(facts.atStop.participantRows
            .map((row) => row.status).sort(), stop.plantedStatuses);
        }
        assert.deepEqual(facts.recovery, settledAs('ROLLBACK'));
      });
    }
  }
}

for (const stop of ACTIVE_ROW_STOPS) {
  for (const plantActiveRows of [false, true]) {
    test(`release settlement ${stop.name} (${rowsLabelOf(plantActiveRows)}): ` +
      'one ROLLBACK for every manifest member, no session left open',
    async () => {
      const facts = await runReleaseSettlementScenario({tables: TWO_TABLES,
        ...stop.holdOf(), plantActiveRows});
      assert.equal(facts.stopped, true);
      if (plantActiveRows) {
        assert.deepEqual([...facts.participantRowStatuses].sort(),
          stop.plantedStatuses);
      }
      assert.deepEqual({census: facts.census, settled: facts.settled,
        row: facts.row, participantDecisions: facts.participantDecisions,
        orphanedSessions: facts.orphanedSessions,
        violations: facts.violations}, {
        census: {state: 'held', recoverable: 1},
        settled: [{decision: 'ROLLBACK', participants: 2}],
        row: {status: 'ROLLED_BACK', decision: 'ROLLBACK'},
        participantDecisions: [['ROLLBACK'], ['ROLLBACK']],
        orphanedSessions: [],
        violations: [],
      });
    });
  }
}

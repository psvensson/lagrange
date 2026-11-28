/**
 * Proof obligation PO-2 of the stage-3 proof package: the participants'
 * PREPARE evidence is carried only in the decision record (no PREPARED
 * participant row is written before the decision), and recovery never
 * commits an undecided transaction. Cells D7, D8, D9 of the package, the
 * kept forward completion of a decided transaction, the participant's own
 * check of the digest the decision text names, and the reading rule for rows
 * the previous build wrote. Findings F1's witnesses are in
 * transaction-told-not-committed-recovery.test.js.
 *
 * On the latency-stack base 8eed35a5d, S, D7, O1, D8 and D9 were red (a
 * PREPARED evidence row precedes the decision; recovery records COMMIT from
 * complete evidence); B, F and the D8 control are kept behaviours, green on
 * both trees. World: transaction-decision-evidence-witness-support.js
 * (real engine, coordinator, recovery and participant).
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  FAULT_TARGET,
  STATEMENT_IDS,
  WRITE_FAULT,
  runDecidedCommitScenario,
  runPreparedThenFaultScenario,
  runStoppedAtDecisionScenario,
} from './transaction-decision-evidence-witness-support.js';

const DIGEST_MISMATCH = 'participant_transaction_decision_digest_mismatch';
const ROLLED_BACK = Object.freeze({
  final: {status: 'ROLLED_BACK', decision: 'ROLLBACK', participantSetState: 'FROZEN'},
  participant: {state: 'ROLLED_BACK', decision: 'ROLLBACK'},
  appliedRows: [],
});
const COMMITTED = Object.freeze({
  final: {status: 'COMMITTED', decision: 'COMMIT', participantSetState: 'FROZEN'},
  participant: {state: 'COMMITTED', decision: 'COMMIT'},
  appliedRows: [...STATEMENT_IDS],
});

function outcomeOf(facts) {
  return {final: facts.final, participant: facts.participant,
    appliedRows: facts.appliedRows};
}

test('S: no participant row precedes the decision, and the decision text ' +
  'names the participant\'s own PREPARE digest', async (t) => {
  const facts = await runDecidedCommitScenario();
  t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.commitAnswer.success, true);
  const decisionAt = facts.labels.indexOf('decision');
  assert.ok(decisionAt > 0);
  assert.deepEqual(facts.labels.slice(0, decisionAt).filter((label) =>
    label.startsWith('participantRow:')), [],
  'a participant row (PREPARE evidence) was written before the decision');
  assert.deepEqual(facts.decisionEntries, [facts.participantPrepare]);
  assert.deepEqual(outcomeOf(facts), COMMITTED);
});

test('D7: the coordinator stops after every PREPARE and before the decision; ' +
  'the client has no answer; past the deadline another engine rolls back',
async (t) => {
  const facts = await runStoppedAtDecisionScenario();
  t.diagnostic(JSON.stringify(facts));
  assert.deepEqual({stopped: facts.stopped, clientAnswered: facts.clientAnswered,
    row: facts.atStop.row, participantState: facts.atStop.participantState}, {
    stopped: true, clientAnswered: false,
    row: {status: 'PREPARED', decision: null, participantSetState: 'FROZEN'},
    participantState: 'PREPARED',
  });
  assert.deepEqual(facts.atStop.participantRows, [],
    'no PREPARE evidence row is durable at the stop');
  assert.equal(facts.otherEngine.resumed, 1);
  assert.deepEqual(outcomeOf(facts), ROLLED_BACK);
});

test('O1: the previous build\'s PREPARED evidence row (complete, with the ' +
  'participant\'s real digest, index and term) is not read: past the deadline ' +
  'the undecided transaction is rolled back', async (t) => {
  const facts = await runStoppedAtDecisionScenario({plantPreviousBuildRows: true});
  t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.stopped, true);
  assert.equal(facts.planted, true);
  assert.equal(facts.otherEngine.resumed, 1);
  assert.deepEqual(outcomeOf(facts), ROLLED_BACK);
});

// The transaction's outcome after these refusals is D7's (asserted there).
test('B (kept): the participant refuses a COMMIT whose decision text does ' +
  'not name its PREPARE digest, whatever the binding says; it stays PREPARED',
async (t) => {
  const facts = await runStoppedAtDecisionScenario({forgeCommits: true});
  t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.stopped, true);
  assert.deepEqual(facts.forged, {
    textNamesAnotherDigest: {success: false, failureCode: DIGEST_MISMATCH,
      participantState: 'PREPARED'},
    bindingOnlyNamesItsDigest: {success: false, failureCode: DIGEST_MISMATCH,
      participantState: 'PREPARED'},
  });
});

test('D8: the decision write is refused; the client is told the outcome is ' +
  'unknown (08007); past the deadline both the owner\'s sweep and another ' +
  'engine roll the undecided PREPARED transaction back', async (t) => {
  const fault = {target: FAULT_TARGET.DECISION, kind: WRITE_FAULT.REFUSED};
  const facts = await runPreparedThenFaultScenario({fault});
  const ownerSweepFacts = await runPreparedThenFaultScenario({
    fault, ownerSweepFirst: true});
  t.diagnostic(JSON.stringify({facts, ownerSweepFacts}));
  for (const run of [facts, ownerSweepFacts]) {
    assert.equal(run.injected, 'decision');
    assert.deepEqual(run.commitAnswer, {success: false,
      errorCode: 'TRANSACTION_DECISION_IN_DOUBT', commitPointReached: true});
    assert.equal(run.wire.sqlState, '08007');
    assert.deepEqual(run.afterCommit.row, {status: 'PREPARED', decision: null,
      participantSetState: 'FROZEN'});
    assert.deepEqual(outcomeOf(run), ROLLED_BACK);
  }
  assert.equal(facts.otherEngine.resumed, 1);
  assert.deepEqual(ownerSweepFacts.ownerSweep, [{path: 'ROLLBACK',
    success: true, statusAfter: 'ROLLED_BACK'}]);
  assert.equal(ownerSweepFacts.otherEngine.totalRecovered, 0);
});

test('D8 control: the decision write applies and its answer is lost; the ' +
  'coordinator reads the recorded COMMIT and follows it', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.DECISION, kind: WRITE_FAULT.ANSWER_LOST}});
  t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.injected, 'decision');
  assert.equal(facts.commitAnswer.success, true);
  assert.equal(facts.otherEngine.totalRecovered, 0);
  assert.deepEqual(outcomeOf(facts), COMMITTED);
});

test('D9: an expired, prepared, undecided transaction whose COMMIT was ' +
  'answered "nothing committed" gets the same decision whichever resolver ' +
  'acts first, the owner\'s sweep or another engine', async (t) => {
  const fault = {target: FAULT_TARGET.PREPARED_STATUS, kind: WRITE_FAULT.REFUSED};
  const ownerFirst = await runPreparedThenFaultScenario({fault, ownerSweepFirst: true});
  const otherFirst = await runPreparedThenFaultScenario({fault});
  t.diagnostic(JSON.stringify({ownerFirst, otherFirst}));
  assert.deepEqual(ownerFirst.ownerSweep, [{path: 'ROLLBACK', success: true,
    statusAfter: 'ROLLED_BACK'}]);
  assert.equal(otherFirst.otherEngine.resumed, 1);
  assert.equal(otherFirst.final.decision, ownerFirst.final.decision,
    'the owner\'s sweep and another engine decide the same state differently');
  assert.deepEqual(outcomeOf(otherFirst), ROLLED_BACK);
});

test('F (kept): the decision COMMIT is recorded and its fanout does not ' +
  'arrive; another engine drives the recorded COMMIT to the participant',
async (t) => {
  const facts = await runDecidedCommitScenario({failFirstFanout: true});
  t.diagnostic(JSON.stringify(facts));
  assert.deepEqual(facts.commitAnswer, {success: false, commitPointReached: true});
  assert.deepEqual({status: facts.afterCommit.status, decision: facts.afterCommit.decision},
    {status: 'COMMITTING', decision: 'COMMIT'});
  assert.deepEqual(facts.decisionEntries, [facts.participantPrepare]);
  assert.equal(facts.otherEngine.resumed, 1);
  assert.deepEqual(outcomeOf(facts), COMMITTED);
});

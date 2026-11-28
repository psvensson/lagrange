/**
 * Finding F1 of the stage-3 proof package (model invariant v): a client told
 * that nothing was committed must never see its transaction committed.
 *
 * A COMMIT whose coordinator-table write fails after the participant
 * answered PREPARE and before any decision is answered success: false with
 * commitPointReached: false, which the PG-wire session reports as a definite
 * failure, "no changes were committed" (pgwire-transaction-outcome.js). If no
 * ROLLBACK is recorded before the transaction's deadline (the coordinator is
 * lost, or cut off from the coordinator tables), every other engine's
 * recovery decides it from the durable rows. Each case below asserts that
 * such an answer is never contradicted: the recorded decision is not COMMIT
 * and the participant applied nothing.
 *
 * W1 and W3 were red on the latency-stack base 8eed35a5d (main + the
 * transaction telemetry export + the ACTIVE participant row removal): W1's
 * first write after PREPARE was the PREPARE evidence row (applied, its answer
 * lost), W3's was the status = PREPARED write (refused); in both, another
 * engine found the evidence rows complete and recorded COMMIT
 * (distributed-transaction-recovery-authority.js). W2, W4 and W5 are the
 * controls, green there too. World: transaction-decision-evidence-witness-support.js
 * (real engine, coordinator, recovery and participant).
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  FAULT_TARGET,
  STATEMENT_IDS,
  WRITE_FAULT,
  runPreparedThenFaultScenario,
} from './transaction-decision-evidence-witness-support.js';

const TOLD_NOTHING_COMMITTED = Object.freeze({success: false,
  errorCode: 'RETRYABLE_REFUSAL', commitPointReached: false});
const ROLLED_BACK = Object.freeze({
  final: {status: 'ROLLED_BACK', decision: 'ROLLBACK',
    participantSetState: 'FROZEN'},
  participant: {state: 'ROLLED_BACK', decision: 'ROLLBACK'},
  appliedRows: [],
});

// The answer the client was given, and that recovery never contradicts it.
function assertToldNothingCommittedAndKeptTrue(facts) {
  assert.deepEqual(facts.statements, [true, true]);
  assert.notEqual(facts.injected, null, 'the fault was injected');
  assert.deepEqual(facts.commitAnswer, TOLD_NOTHING_COMMITTED);
  assert.deepEqual(facts.wire, {kind: 'engine_error', sqlState: null},
    'a definite failure on the wire, not 08007');
  assert.notEqual(facts.final.decision, 'COMMIT',
    'the client was answered "not committed" (commitPointReached:false) and ' +
    `another engine then recorded COMMIT (fault on ${facts.injected})`);
  assert.deepEqual({final: facts.final, participant: facts.participant,
    appliedRows: facts.appliedRows}, ROLLED_BACK);
}

test('W0 control: a fault-free COMMIT commits both statements', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: null});
  t.diagnostic(JSON.stringify(facts));
  assert.deepEqual({commit: facts.commitAnswer, final: facts.final,
    participant: facts.participant, appliedRows: facts.appliedRows}, {
    commit: {success: true, errorCode: null, commitPointReached: null},
    final: {status: 'COMMITTED', decision: 'COMMIT', participantSetState: 'FROZEN'},
    participant: {state: 'COMMITTED', decision: 'COMMIT'},
    appliedRows: [...STATEMENT_IDS],
  });
});

test('W1 the first coordinator-table write after the PREPARE answer applies ' +
  'and its answer is lost; the coordinator is gone; past the deadline ' +
  'another engine never records COMMIT', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.FIRST_AFTER_PREPARE, kind: WRITE_FAULT.ANSWER_LOST}});
  t.diagnostic(JSON.stringify(facts));
  assertToldNothingCommittedAndKeptTrue(facts);
  assert.equal(facts.otherEngine.resumed, 1);
});

test('W2 control: the same write is refused (not applied); another engine ' +
  'rolls back', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.FIRST_AFTER_PREPARE, kind: WRITE_FAULT.REFUSED}});
  t.diagnostic(JSON.stringify(facts));
  assertToldNothingCommittedAndKeptTrue(facts);
});

test('W3 the status = PREPARED write is refused; the coordinator is gone; ' +
  'past the deadline another engine never records COMMIT', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.PREPARED_STATUS, kind: WRITE_FAULT.REFUSED}});
  t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.injected, 'status:PREPARED');
  assertToldNothingCommittedAndKeptTrue(facts);
  assert.equal(facts.otherEngine.resumed, 1);
});

test('W4 control: as W3, but the client\'s ROLLBACK reaches the coordinator ' +
  'first', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.PREPARED_STATUS, kind: WRITE_FAULT.REFUSED},
  clientRollsBack: true});
  t.diagnostic(JSON.stringify(facts));
  assert.deepEqual(facts.clientRollback, {success: true, errorCode: null});
  assertToldNothingCommittedAndKeptTrue(facts);
  assert.equal(facts.otherEngine.totalRecovered, 0);
});

test('W5 control: as W3, but the owner\'s own sweep runs before any other ' +
  'engine', async (t) => {
  const facts = await runPreparedThenFaultScenario({fault: {
    target: FAULT_TARGET.PREPARED_STATUS, kind: WRITE_FAULT.REFUSED},
  ownerSweepFirst: true});
  t.diagnostic(JSON.stringify(facts));
  assert.deepEqual(facts.ownerSweep, [{path: 'ROLLBACK', success: true,
    statusAfter: 'ROLLED_BACK'}]);
  assertToldNothingCommittedAndKeptTrue(facts);
  assert.equal(facts.otherEngine.totalRecovered, 0);
});

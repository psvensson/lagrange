/**
 * Quest transaction-redundant-progress-writes: witnesses of removing the
 * ACTIVE row the coordinator writes on sql_transaction_participants at the
 * first write to each table (R1 commit-path trace, step W4a). The manifest
 * on sql_transactions, appended before any participant request, is the
 * admitted set; the participant rows begin with the PREPARE evidence.
 *
 * "red:" tests fail on the unchanged tree because the ACTIVE row exists.
 * Their counts are on purposes, not totals: participant rows per
 * participant, admission submissions against manifest changes, and the
 * position of the first participant row, so an unrelated write being
 * batched or removed later does not move them.
 * "kept:" tests hold today and must keep holding. The begin gate (C1 of the
 * design review): a participant already begun is never begun again. With
 * the success-only participant double that is a BEGIN count; against a real
 * participant (fixture PartitionService) a lost session is not silently
 * reopened by a second BEGIN that would drop earlier staged writes.
 * The real-participant kept tests (stage 1) also cover a participant whose
 * BEGIN never arrived and a participant-leader change (its sessions
 * discarded) between enlistment and the client's COMMIT or ROLLBACK; their
 * answers were compared field by field against the unchanged tree. They
 * compare participant-row writes without the ACTIVE row, which only the
 * unchanged tree writes (the red tests own that difference).
 * The held-obligation tests pin the one answer that changes (lead ruling
 * 2026-11-28, design-note.md transition record item 9): before its
 * authoritative refresh, a transaction restored from rows lists the
 * participants it loaded from rows, so with no ACTIVE row an unprepared
 * participant is not listed; after the refresh both trees list the
 * manifest's participants and resolve identically.
 *
 * Superseded by proof obligation PO-2 (reports/po2-design.md section 8):
 * no PREPARED evidence row is written, so the participant rows were
 * "PREPARE evidence and settlement" and are now the settlement only, and
 * "every PREPARED evidence row precedes the decision" is now "every PREPARE
 * precedes the decision and no participant row precedes it"; the settlement
 * rows carry no PREPARE coordinates (the decision record carries the digest).
 *
 * World: test/query/transaction-progress-write-witness-support.js.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  BEGIN_GATE_SCENARIO,
  REAL_PARTICIPANT_SCENARIO,
  createProgressWriteWorld,
  measureBeginGate,
  measureWriteTransaction,
  runHeldObligationScenario,
  runParticipantSessionLossScenario,
  runRealParticipantScenario,
  timelinePositionsOf,
} from './transaction-progress-write-witness-support.js';

const ONE_TABLE = Object.freeze(['users']);
const TWO_TABLES = Object.freeze(['users', 'orders']);

test('red: a one-table COMMIT writes each participant row only as its ' +
  'settlement (unchanged tree: ACTIVE first; PO-2 base: PREPARED evidence ' +
  'too)', async () => {
  const facts = await measureWriteTransaction({tables: ONE_TABLE,
    finish: 'COMMIT'});
  assert.equal(facts.success, true, 'the transaction commits');
  assert.deepEqual(facts.participantRowsByPartition, {p1: ['COMMITTED']});
});

test('red: a two-table COMMIT writes each participant row only as its ' +
  'settlement, none before the first PREPARE delivery', async () => {
  const facts = await measureWriteTransaction({tables: TWO_TABLES,
    finish: 'COMMIT'});
  assert.equal(facts.success, true, 'the transaction commits');
  assert.deepEqual(facts.participantRowsByPartition, {
    p1: ['COMMITTED'], p2: ['COMMITTED']});
  const positions = timelinePositionsOf(facts.timeline);
  assert.equal(positions.prepares.length, 2, 'both participants prepare');
  assert.deepEqual(positions.participantRows.filter((index) =>
    index < Math.min(...positions.prepares)), []);
});

test('red: a one-table ROLLBACK writes the participant row only as its ' +
  'settlement', async () => {
  const facts = await measureWriteTransaction({tables: ONE_TABLE,
    finish: 'ROLLBACK'});
  assert.equal(facts.success, true, 'the transaction rolls back');
  assert.deepEqual(facts.participantRowsByPartition, {p1: ['ROLLED_BACK']});
});

// Superseded (PO-1): ordinary write participant admission happens in
// coordinator memory (0 pre-freeze participant-admission submissions) and
// the complete manifest is persisted once at manifestFreeze.
test('red: participant-admission submissions equal the manifest changes ' +
  '(under PO-1: zero pre-freeze admission writes; manifest persisted once ' +
  'at freeze)', async () => {
  for (const tables of [ONE_TABLE, TWO_TABLES]) {
    const facts = await measureWriteTransaction({tables, finish: 'COMMIT'});
    assert.equal(facts.admission.manifestChanges, 0);
    assert.equal(facts.admission.submissions, 0,
      `zero pre-freeze admission writes for ${tables.length} participant(s)`);
    assert.equal(JSON.parse(facts.row?.participant_set_text ?? '[]').length,
      tables.length);
  }
});

for (const scenario of Object.values(BEGIN_GATE_SCENARIO)) {
  test(`kept: one BEGIN per participant (${scenario})`, async () => {
    const facts = await measureBeginGate(scenario);
    assert.deepEqual(facts, {beginsByPartition: {p1: 1},
      statements: [true, true, true], committed: true});
  });
}

test('kept: a participant that lost its session is not begun again; the ' +
  'write is refused and the transaction rolls back with nothing applied ' +
  '(real participant)', async () => {
  const facts = await runParticipantSessionLossScenario();
  assert.deepEqual(facts, {
    begins: 1,
    statements: [true, true, false],
    beginsAfterLoss: 0,
    refusalAfterLoss: 'participant_transaction_not_active',
    rolledBack: true,
    appliedRows: 0,
    participantRows: [{state: 'ROLLED_BACK', decision: 'ROLLBACK'}],
    row: {status: 'ROLLED_BACK', decision: 'ROLLBACK'},
  });
});

const ROLLED_BACK_TOMBSTONE = Object.freeze([
  Object.freeze({state: 'ROLLED_BACK', decision: 'ROLLBACK'})]);
const REFUSED_PREPARES = Object.freeze([
  'PREPARE:participant_transaction_not_active',
  'PREPARE:participant_transaction_not_active',
  'PREPARE:participant_transaction_not_active',
  'PREPARE:participant_transaction_not_active',
  'ROLLBACK:ok']);

function settlementFactsOf(facts) {
  return {
    transactionRow: facts.transactionRow,
    settlementRowWrites: facts.participantRowWrites.filter((status) =>
      status !== 'ACTIVE'),
    participantRecords: facts.participantRecords,
    committedProposals: facts.committedProposals,
    appliedRows: facts.appliedRows,
  };
}

test('kept: two writes staged at a real participant are begun once and ' +
  'committed together', async () => {
  const facts = await runRealParticipantScenario(
    REAL_PARTICIPANT_SCENARIO.COMMITTED);
  assert.equal(facts.beginsDelivered, 1, 'one BEGIN for both writes');
  assert.deepEqual(facts.statements.map((answer) => answer.success),
    [true, true]);
  assert.deepEqual(facts.finished, {success: true, errorCode: null,
    stage: null});
  assert.deepEqual(settlementFactsOf(facts), {
    transactionRow: {status: 'COMMITTED', decision: 'COMMIT'},
    settlementRowWrites: ['COMMITTED'],
    participantRecords: [{state: 'COMMITTED', decision: 'COMMIT'}],
    committedProposals: ['PARTICIPANT_PREPARE', 'PARTICIPANT_DECISION'],
    appliedRows: 2,
  });
});

test('kept: a participant that never began (its BEGIN never arrived) ends ' +
  'in one ROLLBACK with a tombstone and nothing applied', async () => {
  const facts = await runRealParticipantScenario(
    REAL_PARTICIPANT_SCENARIO.NEVER_BEGAN);
  assert.equal(facts.beginsDelivered, 0, 'the participant never began');
  assert.ok(facts.beginsUndelivered > 0, 'the BEGIN was attempted');
  assert.deepEqual(facts.statements, [{success: false,
    errorCode: 'INTERNAL_ERROR', stage: null}]);
  assert.deepEqual(facts.finished, {success: false,
    errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE', stage: 'PREPARING'});
  assert.deepEqual(facts.finishAnswers, REFUSED_PREPARES,
    'PREPARE is refused, never answered by a session the COMMIT opened');
  assert.deepEqual(settlementFactsOf(facts), {
    transactionRow: {status: 'ROLLED_BACK', decision: 'ROLLBACK'},
    settlementRowWrites: ['FAILED', 'ROLLED_BACK'],
    participantRecords: ROLLED_BACK_TOMBSTONE,
    committedProposals: ['PARTICIPANT_DECISION'],
    appliedRows: 0,
  });
});

test('kept: a participant-leader change between enlistment and COMMIT is ' +
  'not reopened by a BEGIN; the COMMIT ends in one ROLLBACK with nothing ' +
  'applied', async () => {
  const facts = await runRealParticipantScenario(
    REAL_PARTICIPANT_SCENARIO.LOST_BEFORE_COMMIT);
  assert.equal(facts.beginsDelivered, 1, 'no second BEGIN after the loss');
  assert.deepEqual(facts.statements.map((answer) => answer.success),
    [true, true]);
  assert.deepEqual(facts.finished, {success: false,
    errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE', stage: 'PREPARING'});
  assert.deepEqual(facts.finishAnswers, REFUSED_PREPARES);
  assert.deepEqual(settlementFactsOf(facts), {
    transactionRow: {status: 'ROLLED_BACK', decision: 'ROLLBACK'},
    settlementRowWrites: ['FAILED', 'ROLLED_BACK'],
    participantRecords: ROLLED_BACK_TOMBSTONE,
    committedProposals: ['PARTICIPANT_DECISION'],
    appliedRows: 0,
  });
});

test('kept: a participant-leader change between enlistment and ROLLBACK ' +
  'ends in one ROLLBACK with a tombstone and nothing applied', async () => {
  const facts = await runRealParticipantScenario(
    REAL_PARTICIPANT_SCENARIO.LOST_BEFORE_ROLLBACK);
  assert.equal(facts.beginsDelivered, 1);
  assert.deepEqual(facts.finished, {success: true, errorCode: null,
    stage: null});
  assert.deepEqual(facts.finishAnswers, ['ROLLBACK:ok']);
  assert.deepEqual(settlementFactsOf(facts), {
    transactionRow: {status: 'ROLLED_BACK', decision: 'ROLLBACK'},
    settlementRowWrites: ['ROLLED_BACK'],
    participantRecords: ROLLED_BACK_TOMBSTONE,
    committedProposals: ['PARTICIPANT_DECISION'],
    appliedRows: 0,
  });
});

const MANIFEST_MEMBERS = Object.freeze(['p1', 'p2']);
const HELD_IN_DOUBT = 'TRANSACTION_DECISION_IN_DOUBT';

function heldBeforeRefresh(participants, statuses) {
  return {replayFailed: 1,
    obligation: {participants, statuses},
    clientCommit: {success: false, errorCode: HELD_IN_DOUBT,
      decisionReadState: 'unavailable', participants}};
}

// After the refresh: the manifest's members, without PREPARE evidence; the
// freeze write still fails, so the obligation stays held. Then one ROLLBACK.
const HELD_AFTER_REFRESH = Object.freeze({
  obligation: {participants: MANIFEST_MEMBERS, statuses: ['FAILED', 'FAILED']},
  clientCommit: {success: false, errorCode: HELD_IN_DOUBT,
    decisionReadState: 'absent', participants: MANIFEST_MEMBERS},
});
const HELD_RESOLUTION = Object.freeze({obligation: null, decision: 'ROLLBACK',
  status: 'ROLLED_BACK', participantDecisions: [['ROLLBACK'], ['ROLLBACK']],
  orphanedSessions: [], violations: []});

test('red: a transaction restored from rows and held before its authoritative ' +
  'refresh lists no participant (no participant row exists before the PREPARE ' +
  'evidence); after the refresh it lists the manifest\'s participants and rolls ' +
  'back as before (unchanged tree: the ACTIVE rows are listed)', async () => {
  const facts = await runHeldObligationScenario({tables: TWO_TABLES});
  assert.equal(facts.stopped, true);
  assert.deepEqual(facts.manifest, MANIFEST_MEMBERS);
  assert.deepEqual(facts.beforeRefresh, heldBeforeRefresh([], []));
  assert.deepEqual(facts.afterRefresh, HELD_AFTER_REFRESH);
  assert.deepEqual(facts.resolution, HELD_RESOLUTION);
});

test('kept: with the unchanged tree\'s ACTIVE rows planted (upgrade), ' +
  'status-only local-replica discovery lists no participant before the ' +
  'refresh; the refresh restores the manifest\'s participants and the ' +
  'transaction rolls back identically',
async () => {
  const facts = await runHeldObligationScenario({tables: TWO_TABLES,
    plantActiveRows: true});
  assert.equal(facts.stopped, true);
  assert.deepEqual(facts.beforeRefresh, heldBeforeRefresh([], []));
  assert.deepEqual(facts.afterRefresh, HELD_AFTER_REFRESH);
  assert.deepEqual(facts.resolution, HELD_RESOLUTION);
});

// Superseded (PO-1, Condition C1): the complete participant manifest is
// persisted once at manifestFreeze before any participant PREPARE delivery.
test('kept: the frozen manifest is persisted once before any participant ' +
  'PREPARE request (PO-1 Condition C1)', async () => {
  const facts = await measureWriteTransaction({tables: TWO_TABLES,
    finish: 'COMMIT'});
  const positions = timelinePositionsOf(facts.timeline);
  assert.equal(positions.manifestAppends.length, 0);
  assert.equal(positions.manifestFreezes.length, 1);
  assert.equal(positions.begins.length, 2);
  assert.equal(positions.prepares.length, 2);
  assert.ok(positions.manifestFreezes[0] < Math.min(...positions.prepares),
    'manifest freeze precedes every PREPARE delivery');
});

test('kept: every participant\'s PREPARE precedes the decision, no ' +
  'participant row precedes it, and the decision precedes every COMMIT ' +
  'delivery; the transaction settles', async () => {
  const facts = await measureWriteTransaction({tables: TWO_TABLES,
    finish: 'COMMIT'});
  const positions = timelinePositionsOf(facts.timeline);
  assert.equal(positions.prepares.length, 2);
  assert.deepEqual(positions.preparedRows, [], 'no PREPARED evidence row');
  assert.equal(positions.decisions.length, 1);
  assert.ok(Math.max(...positions.prepares) < positions.decisions[0],
    'every PREPARE is answered before the decision');
  assert.deepEqual(positions.participantRows.filter((index) =>
    index < positions.decisions[0]), [], 'no participant row precedes it');
  assert.ok(positions.decisions[0] < Math.min(...positions.commits),
    'the decision is recorded before any decision fanout');
  assert.deepEqual({
    status: facts.row?.status,
    decision: facts.row?.decision,
    participantRows: facts.participantRows.map((row) =>
      [row.status, typeof row.prepared_digest === 'string']),
    participantDecisions: facts.ledger.map((entry) =>
      entry.decisions.map((applied) => applied.decision)),
    violations: facts.violations,
  }, {
    status: 'COMMITTED',
    decision: 'COMMIT',
    participantRows: [['COMMITTED', false], ['COMMITTED', false]],
    participantDecisions: [['COMMIT'], ['COMMIT']],
    violations: [],
  });
});

test('Stage 2b + settlement batching: multi-partition COMMIT and ROLLBACK ' +
  'omit status=PREPARED (preparing=0) and batch P participant terminal rows ' +
  'into one UPSERT_BATCH submission (settlement=2 for P+1 -> 2)', async () => {
  const fourTables = ['district', 'orders', 'new_order', 'stock'];
  const threeTables = ['warehouse', 'district', 'customer'];
  for (const tables of [fourTables, threeTables]) {
    const commitFacts = await measureWriteTransaction({
      tables,
      finish: 'COMMIT',
    });
    assert.equal(commitFacts.success, true);
    assert.equal(commitFacts.labels.includes('status:PREPARED'), false);
    // Superseded by quest scenario-a-observational-bookkeeping-detachment (A2, R09):
    // transactional sql_write_operations persistence and unproduced statementOutcome
    // purpose deleted (mutations 6 -> 5).
    assert.deepEqual(commitFacts.submissionCountByPurpose, {
      registration: 1,
      participantAdmission: 0,
      manifestFreeze: 1,
      preparing: 0,
      decisionAndCommitting: 1,
      settlement: 2,
    });
    assert.equal(commitFacts.mutations.length, 5);
    const participantBatches = commitFacts.mutations.filter(
      (m) => m.tableName === 'sql_transaction_participants',
    );
    assert.equal(participantBatches.length, 1);
    assert.equal(participantBatches[0].operation, 'upsert_batch');
    assert.equal(participantBatches[0].rows.length, tables.length);
    assert.equal(commitFacts.participantRows.length, tables.length);
    assert.equal(
      commitFacts.participantRows.every((r) => r.status === 'COMMITTED'),
      true,
    );

    const rollbackFacts = await measureWriteTransaction({
      tables,
      finish: 'ROLLBACK',
    });
    assert.equal(rollbackFacts.success, true);
    assert.equal(rollbackFacts.submissionCountByPurpose.preparing, 0);
    assert.equal(rollbackFacts.submissionCountByPurpose.settlement, 2);
    const rbBatches = rollbackFacts.mutations.filter(
      (m) => m.tableName === 'sql_transaction_participants',
    );
    assert.equal(rbBatches.length, 1);
    assert.equal(rbBatches[0].operation, 'upsert_batch');
    assert.equal(rbBatches[0].rows.length, tables.length);
    assert.equal(
      rollbackFacts.participantRows.every((r) => r.status === 'ROLLED_BACK'),
      true,
    );
  }
});

test('Settlement batching partial failure: when one participant fails during ' +
  'COMMIT_FANOUT, the single UPSERT_BATCH persists both succeeded COMMITTED ' +
  'rows and the failed FAILED row with error metadata', async () => {
  const tables = ['warehouse', 'district', 'customer'];
  const world = createProgressWriteWorld({tables});
  try {
    const {engine, gateway} = world.createEngine();
    const origCommit = engine.transactionCoordinator.commitParticipant.bind(
      engine.transactionCoordinator,
    );
    engine.transactionCoordinator.commitParticipant = async (
      sessionId,
      partitionId,
      request,
    ) => {
      if (partitionId === 'p2') {
        const err = new Error('p2 commit delivery refused');
        err.participantDisposition = 'refused';
        err.failureCode = 'COMMIT_REFUSED';
        throw err;
      }
      return origCommit(sessionId, partitionId, request);
    };
    const begun = await engine.executeQuery('BEGIN', [], {sessionId: 'partial-fail'});
    for (const [idx, table] of tables.entries()) {
      await engine.executeQuery(
        `INSERT INTO ${table} (id, name) VALUES (?, ?)`,
        [`k-${idx}`, 'v'],
        {sessionId: 'partial-fail'},
      );
    }
    const commitRes = await engine.executeQuery('COMMIT', [], {
      sessionId: 'partial-fail',
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(commitRes.success, false);
    assert.equal(commitRes.deferred, true);
    const participantMutations = gateway.mutations.filter(
      (m) => m.tableName === 'sql_transaction_participants',
    );
    assert.equal(participantMutations.length, 1);
    assert.equal(participantMutations[0].operation, 'upsert_batch');
    assert.equal(participantMutations[0].rows.length, 3);
    const rows = world.participantRows(begun.transactionId);
    assert.deepEqual(
      rows.map((r) => [r.partition_id, r.status, r.last_error]),
      [
        ['p1', 'COMMITTED', null],
        ['p2', 'FAILED', 'p2 commit delivery refused'],
        ['p3', 'COMMITTED', null],
      ],
    );
  } finally {
    await world.close();
  }
});

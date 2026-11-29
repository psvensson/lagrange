/**
 * World of the witnesses for what recovery decides about a transaction whose
 * coordinator stopped after PREPARE: finding F1 of the stage-3 proof package
 * (a client told that nothing was committed whose transaction another engine
 * then commits) and the cells D7, D8 and D9 of proof obligation PO-2 (the
 * PREPARE evidence is carried only in the decision record, and recovery never
 * commits an undecided transaction).
 *
 * Real parts: the SQLQueryEngine and its coordinator and recovery, the
 * production coordinator-table SQL on one SQLite store (the gateway double of
 * test/test-helpers/transaction-persistence-gateway.js), and the production
 * participant (a PartitionService of the TX1 participant fixture whose
 * consensus port commits every proposal in order), reached through
 * onRealParticipant of transaction-progress-write-witness-support.js. A second
 * engine over the same rows and the same participant stands for any other
 * engine of the cluster (or this one restarted) that discovers the row.
 *
 * A coordinator-table write fault is injected at the gateway: REFUSED (it
 * never applied) or ANSWER_LOST (it applied and the coordinator was told it
 * failed), the two ways the transaction table's leader can be lost under a
 * write. Fidelity limit as for the gateway double: one local database, no
 * replication of the system partition.
 */
import {QUERY_OPERATION} from '../../src/query/query-constants.js';
import {AST_TYPE} from '../../src/query/parser-constants.js';
import {resolveFailedStatementOutcome} from
  '../../src/runtime/pgwire-transaction-outcome.js';
import {PG_TRANSACTION_STATE} from
  '../../src/runtime/pgwire-protocol-constants.js';
import {TABLES} from '../../src/constants/index.js';
import * as fixture from '../test-helpers/participant-transaction-fixture.js';
import {
  SESSION_LOSS_INSERT,
  SESSION_LOSS_TABLE,
  classifyCoordinatorMutation,
  commitEveryProposal,
  mutationLabelOf,
  onRealParticipant,
} from './transaction-progress-write-witness-support.js';

// Past the coordinator's 60 s transaction budget (TIMEOUT_BUDGET_DEFAULT).
const PAST_DEADLINE_MS = 120_000;
const TABLE_LEADER_LOST = 'coordinator-table leader unreachable (witness)';
const RETRYABLE_REFUSAL = 'RETRYABLE_REFUSAL';
const SESSION = 'decision-evidence';
const STATEMENT_IDS = Object.freeze(['k1', 'k2']);

const WRITE_FAULT = Object.freeze({
  REFUSED: 'refused',
  ANSWER_LOST: 'answerLost',
});

// Which coordinator-table write the fault hits.
const FAULT_TARGET = Object.freeze({
  // The manifest freeze write before PREPARE.
  MANIFEST_FREEZE: 'manifestFreeze',
  // The first coordinator-table write after the participant answered its
  // PREPARE, whatever the protocol writes there.
  FIRST_AFTER_PREPARE: 'firstAfterPrepare',
  // The sql_transactions status = PREPARED write (removed in Stage 2b).
  PREPARED_STATUS: 'preparedStatus',
  // The insert-once decision write.
  DECISION: 'decision',
});

function isTargetWrite(target, mutation, answers) {
  const {kind, status} = classifyCoordinatorMutation(mutation);
  switch (target) {
  case FAULT_TARGET.MANIFEST_FREEZE:
    return kind === 'manifestFreeze';
  case FAULT_TARGET.FIRST_AFTER_PREPARE:
    return answers.some((answer) => answer.operation === QUERY_OPERATION.PREPARE &&
      answer.success === true);
  case FAULT_TARGET.PREPARED_STATUS:
    return kind === 'status' && status === 'PREPARED';
  case FAULT_TARGET.DECISION:
    return kind === 'decision';
  default:
    return false;
  }
}

// Fault the first write the target names; null target: no fault.
function injectWriteFault(gateway, answers, fault) {
  const injected = {label: null};
  if (fault === null) return injected;
  const submit = gateway.submitMutation.bind(gateway);
  gateway.submitMutation = async (mutation, mutationOptions) => {
    if (injected.label !== null || !isTargetWrite(fault.target, mutation, answers)) {
      return submit(mutation, mutationOptions);
    }
    injected.label = mutationLabelOf(mutation);
    if (fault.kind === WRITE_FAULT.ANSWER_LOST) {
      await submit(mutation, mutationOptions);
    }
    return {success: false, error: TABLE_LEADER_LOST, errorCode: RETRYABLE_REFUSAL};
  };
  return injected;
}

async function answerOf(engine, sql, transactionId) {
  try {
    return await engine.executeQuery(sql, [], {sessionId: SESSION,
      expectedTransactionId: transactionId});
  } catch (error) {
    return {success: false, thrown: true, errorCode: error.errorCode ?? error.code,
      commitPointReached: error.commitPointReached};
  }
}

// What the PG-wire session would tell the client for a failed COMMIT.
function wireOutcomeOf(engine, answer) {
  if (answer.success !== false) return null;
  const outcome = resolveFailedStatementOutcome({
    stateBefore: PG_TRANSACTION_STATE.IN_TRANSACTION,
    statementType: AST_TYPE.COMMIT, failure: answer,
    engineHoldsTransaction: () =>
      engine.transactionCoordinator.hasActiveTransaction(SESSION)});
  return {kind: outcome.kind, sqlState: outcome.sqlState ?? null};
}

function coordinatorRowOf(gateway, transactionId) {
  const row = gateway.db.prepare(`SELECT * FROM ${TABLES.SQL_TRANSACTIONS} ` +
    'WHERE transaction_id = ?').get(transactionId) ?? {};
  return {status: row.status ?? null, decision: row.decision ?? null,
    participantSetState: row.participant_set_state ?? null};
}

function participantRowsOf(gateway, transactionId) {
  return gateway.db.prepare('SELECT status, prepared_digest FROM ' +
    `${TABLES.SQL_TRANSACTION_PARTICIPANTS} WHERE transaction_id = ?`)
    .all(transactionId).map((row) =>
      `${row.status}${typeof row.prepared_digest === 'string' ? '+digest' : ''}`);
}

function participantRecordOf(leader, transactionId) {
  const row = leader.db.prepare('SELECT state, decision FROM ' +
    '_participant_transactions WHERE participant_id = ?')
    .get(`${transactionId}:${leader.partitionId}`);
  return row ? {state: row.state, decision: row.decision ?? null} : null;
}

function appliedRowsOf(leader) {
  return leader.db.prepare(`SELECT id FROM ${SESSION_LOSS_TABLE} ORDER BY id`)
    .all().map((row) => row.id);
}

function sweepFactsOf(sweep) {
  return sweep.results.map((entry) => ({path: entry.sweepPath,
    success: entry.success, statusAfter: entry.statusAfter}));
}

function commitAnswerOf(commit) {
  return {success: commit.success === true,
    errorCode: commit.errorCode ?? null,
    commitPointReached: commit.commitPointReached ?? null};
}

function replaySummaryOf(replay) {
  return {totalRecovered: replay?.totalRecovered ?? null,
    resumed: replay?.resumed ?? null, failed: replay?.failed ?? null};
}

/**
 * One write transaction (two INSERTs) against the real participant; its
 * COMMIT meets `fault`; then, optionally, the client's ROLLBACK and the
 * owner's own sweep; past the deadline another engine recovers from the rows.
 * @param {Object} options - {fault: {target, kind}|null, clientRollsBack,
 *   ownerSweepFirst}.
 * @return {Promise<Object>} Facts.
 */
async function runPreparedThenFaultScenario(options) {
  const clock = {offsetMs: 0};
  return onRealParticipant(async ({leader, proposed, engine, gateway, answers,
    createEngine}) => {
    const pump = commitEveryProposal(leader, proposed);
    try {
      const injected = injectWriteFault(gateway, answers, options.fault ?? null);
      const begun = await engine.executeQuery('BEGIN', [], {sessionId: SESSION});
      const statements = [];
      for (const id of STATEMENT_IDS) {
        statements.push((await engine.executeQuery(SESSION_LOSS_INSERT, [id, 'v'],
          {sessionId: SESSION})).success === true);
      }
      const transactionId = begun.transactionId;
      const commit = await answerOf(engine, 'COMMIT', transactionId);
      const afterCommit = {row: coordinatorRowOf(gateway, transactionId),
        participantRows: participantRowsOf(gateway, transactionId)};
      const clientRollback = options.clientRollsBack === true ?
        (({success, errorCode}) => ({success, errorCode: errorCode ?? null}))(
          await answerOf(engine, 'ROLLBACK', transactionId)) : null;
      clock.offsetMs += PAST_DEADLINE_MS;
      const ownerSweep = options.ownerSweepFirst === true ?
        sweepFactsOf(await engine.transactionCoordinator.runRecoverySweep()) : null;
      const other = createEngine({recoverRows: true});
      const replay = await other.engine.activateDistributedTransactionRecovery();
      other.engine.transactionCoordinator.stopRecoverySweep();
      await fixture.settleTicks();
      return {
        statements,
        injected: injected.label,
        commitAnswer: commitAnswerOf(commit),
        wire: wireOutcomeOf(engine, commit),
        afterCommit,
        clientRollback,
        ownerSweep,
        otherEngine: replaySummaryOf(replay),
        final: coordinatorRowOf(gateway, transactionId),
        participant: participantRecordOf(leader, transactionId),
        appliedRows: appliedRowsOf(leader),
      };
    } finally {
      await pump.stop();
    }
  }, {nowFn: () => Date.now() + clock.offsetMs});
}

const HOLD_WAIT_MS = 5000;
// A prepared digest no PREPARE produced (64 hex characters).
const FOREIGN_DIGEST = 'f'.repeat(64);
const COMMIT_UNDELIVERED = 'participant unreachable: COMMIT not delivered';

function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  })]).finally(() => clearTimeout(timer));
}

// The participant's own PREPARED record: its identity and PREPARE evidence.
function preparedRecordOf(leader, transactionId) {
  return leader.db.prepare('SELECT participant_id, session_id, commit_mode, ' +
    'transaction_epoch, state, prepared_digest, prepare_index, prepare_term ' +
    'FROM _participant_transactions WHERE participant_id = ?')
    .get(`${transactionId}:${leader.partitionId}`) ?? null;
}

// The decision record's entries, as the participant reads them.
function decisionEntriesOf(gateway, transactionId) {
  const text = gateway.db.prepare(`SELECT decision_text FROM ${TABLES.SQL_TRANSACTIONS} ` +
    'WHERE transaction_id = ?').get(transactionId)?.decision_text;
  return typeof text === 'string' ? JSON.parse(text).participants : null;
}

// The PREPARED evidence row the previous build wrote before its decision.
function plantPreviousBuildEvidenceRow(gateway, record, transactionId, partitionId) {
  gateway.seed(TABLES.SQL_TRANSACTION_PARTICIPANTS, {
    participant_id: record.participant_id, transaction_id: transactionId,
    partition_id: partitionId, status: 'PREPARED', last_error: null,
    prepared_digest: record.prepared_digest, prepare_index: record.prepare_index,
    prepare_term: record.prepare_term, created_at: 1, updated_at: 1});
}

// COMMITs sent straight to the participant whose decision text does not name
// its PREPARE digest: once with a binding consistent with that text, once with
// a binding that names the right digest beside a text that does not.
async function forgedCommitAnswersOf(leader, record, transactionId) {
  const identity = {sessionId: record.session_id, transactionId,
    participantId: record.participant_id, commitMode: record.commit_mode,
    transactionEpoch: record.transaction_epoch};
  const send = async (message) => {
    const answer = await leader.handleApplicationMessage(structuredClone(message));
    await fixture.settleTicks();
    return {success: answer?.success === true, failureCode: answer?.failureCode ?? null,
      participantState: preparedRecordOf(leader, transactionId)?.state ?? null};
  };
  const foreignText = fixture.commitMessage(identity, FOREIGN_DIGEST);
  return {
    textNamesAnotherDigest: await send(foreignText),
    bindingOnlyNamesItsDigest: await send({...foreignText,
      preparedDigest: record.prepared_digest}),
  };
}

async function recoverOnAnotherEngine(createEngine) {
  const other = createEngine({recoverRows: true});
  const replay = await other.engine.activateDistributedTransactionRecovery();
  other.engine.transactionCoordinator.stopRecoverySweep();
  await fixture.settleTicks();
  return {totalRecovered: replay?.totalRecovered ?? null,
    resumed: replay?.resumed ?? null, failed: replay?.failed ?? null};
}

/**
 * The coordinator stops at its decision write, after every PREPARE answered
 * (the hold is never released: D7); the client has no answer. Optionally the
 * previous build's PREPARED evidence row is planted (the upgrade reading
 * rule) and forged COMMITs are sent to the participant first. Past the
 * deadline another engine recovers from the rows.
 * @param {Object} [options] - {plantPreviousBuildRows, forgeCommits}.
 * @return {Promise<Object>} Facts.
 */
async function runStoppedAtDecisionScenario(options = {}) {
  const clock = {offsetMs: 0};
  return onRealParticipant(async ({leader, proposed, engine, gateway,
    createEngine}) => {
    const pump = commitEveryProposal(leader, proposed);
    try {
      let reachDecision;
      const reached = new Promise((resolve) => {
        reachDecision = resolve;
      });
      const submit = gateway.submitMutation.bind(gateway);
      gateway.submitMutation = async (mutation, mutationOptions) => {
        if (classifyCoordinatorMutation(mutation).kind !== 'decision') {
          return submit(mutation, mutationOptions);
        }
        reachDecision(true);
        return new Promise(() => {}); // the coordinator stops here
      };
      const begun = await engine.executeQuery('BEGIN', [], {sessionId: SESSION});
      for (const id of STATEMENT_IDS) {
        await engine.executeQuery(SESSION_LOSS_INSERT, [id, 'v'], {sessionId: SESSION});
      }
      const transactionId = begun.transactionId;
      const answer = {settled: false};
      void engine.executeQuery('COMMIT', [], {sessionId: SESSION,
        expectedTransactionId: transactionId}).finally(() => {
        answer.settled = true;
      });
      const stopped = (await within(reached, HOLD_WAIT_MS)) === true;
      const record = preparedRecordOf(leader, transactionId);
      const atStop = {row: coordinatorRowOf(gateway, transactionId),
        participantRows: participantRowsOf(gateway, transactionId),
        participantState: record?.state ?? null};
      if (options.plantPreviousBuildRows === true) {
        plantPreviousBuildEvidenceRow(gateway, record, transactionId, leader.partitionId);
      }
      const forged = options.forgeCommits === true ?
        await forgedCommitAnswersOf(leader, record, transactionId) : null;
      clock.offsetMs += PAST_DEADLINE_MS;
      const otherEngine = await recoverOnAnotherEngine(createEngine);
      return {stopped, clientAnswered: answer.settled, atStop,
        planted: participantRowsOf(gateway, transactionId).length > 0, forged,
        otherEngine, final: coordinatorRowOf(gateway, transactionId),
        participant: participantRecordOf(leader, transactionId),
        appliedRows: appliedRowsOf(leader)};
    } finally {
      await pump.stop();
    }
  }, {nowFn: () => Date.now() + clock.offsetMs});
}

/**
 * The decision COMMIT is recorded and its fanout does not reach the
 * participant (every COMMIT delivery of this coordinator fails); another
 * engine then re-drives the recorded decision. Also: the coordinator-table
 * writes in order, and the decision text against the participant's digest.
 * @param {Object} [options] - {failFirstFanout}.
 * @return {Promise<Object>} Facts.
 */
async function runDecidedCommitScenario(options = {}) {
  const blocked = {commit: options.failFirstFanout === true};
  return onRealParticipant(async ({leader, proposed, engine, gateway,
    createEngine}) => {
    if (options.failFirstFanout === true) {
      engine.queryExecutor.queryTimeoutMs = 200;
    }
    const pump = commitEveryProposal(leader, proposed);
    try {
      const begun = await engine.executeQuery('BEGIN', [], {sessionId: SESSION});
      for (const id of STATEMENT_IDS) {
        await engine.executeQuery(SESSION_LOSS_INSERT, [id, 'v'], {sessionId: SESSION});
      }
      const transactionId = begun.transactionId;
      const commit = await answerOf(engine, 'COMMIT', transactionId);
      const labels = gateway.mutations.map(mutationLabelOf);
      const afterCommit = coordinatorRowOf(gateway, transactionId);
      blocked.commit = false;
      const otherEngine = options.failFirstFanout === true ?
        await recoverOnAnotherEngine(createEngine) : null;
      return {
        commitAnswer: {success: commit.success === true,
          commitPointReached: commit.commitPointReached ?? null},
        labels,
        afterCommit,
        decisionEntries: decisionEntriesOf(gateway, transactionId),
        participantPrepare: (({participant_id: id, prepared_digest: digest}) =>
          [id, digest])(preparedRecordOf(leader, transactionId)),
        otherEngine,
        final: coordinatorRowOf(gateway, transactionId),
        participant: participantRecordOf(leader, transactionId),
        appliedRows: appliedRowsOf(leader),
      };
    } finally {
      await pump.stop();
    }
  }, {failDelivery: (message) => (blocked.commit &&
    message.operation === QUERY_OPERATION.COMMIT ?
    new Error(COMMIT_UNDELIVERED) : null)});
}

export {
  FAULT_TARGET,
  STATEMENT_IDS,
  WRITE_FAULT,
  runDecidedCommitScenario,
  runPreparedThenFaultScenario,
  runStoppedAtDecisionScenario,
};

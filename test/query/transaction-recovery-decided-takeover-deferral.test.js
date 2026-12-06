/**
 * Quest recovery-decided-takeover-deferral: a periodic recovery sweep hands a
 * decided transaction to its re-drive only after the discovering node's own
 * discovery passes have seen that exact decision open for the takeover grace
 * (RECOVERY_DECIDED_TAKEOVER_GRACE_MS, whole sweep intervals rounded up),
 * counted from their first observation of it; no clock decides it. The
 * activation pass takes a decided row at once and undecided rows keep their
 * deadline rule. Safety does not depend on the grace (P1-P3 at 0, 1000 and
 * 2000 ms). The discovery-level witnesses of the first observation (its
 * entry, paging, the exact decision, the per-node count, undecided rows) are
 * in transaction-recovery-local-replica-discovery.test.js.
 *
 * Real owners: SQLQueryEngine and its DistributedTransactionCoordinator per
 * node, the production discovery (the node's own replica of sql_transactions,
 * its page cursor and eligibility predicate), the periodic sweep, the
 * authoritative re-drive, the insert-once decision write and the persistence
 * SQL (transaction-persistence-gateway.js over one shared store). Named
 * substitutions: participants are one in-memory model of the participant
 * apply rules (the first terminal decision stands, the same bound decision is
 * replayed, any other decision is a conflict, a bound ROLLBACK of an absent
 * row tombstones it, a PREPARE over a terminal row is refused:
 * partition-participant-transaction-apply.js DECISION_OVER_STATE and
 * prepareOverRow, pinned by partition-participant-transaction-apply.test.js
 * and partition-transaction-replicated-apply-v3.test.js); each other node's
 * replica is a follower double over the same store, never behind; one clock
 * counter shared by every node, moved by the test. P1-P3 inject the grace
 * through the discovery binding; every D test uses the production binding and
 * constant. A pause is a promise the test resolves; nothing sleeps.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {TABLES} from '../../src/constants/index.js';
import {
  RECOVERY_DECIDED_TAKEOVER_GRACE_MS,
  RECOVERY_SWEEP_DEFAULT_INTERVAL_MS,
} from '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {createPersistenceHold, isDecisionWrite} from
  '../test-helpers/transaction-coordinator-group-fixture.js';
import {coordinatorReplicaOf, hostedCoordinatorReplicasOf} from
  '../test-helpers/coordinator-table-replica-fixture.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';

const GRACE = RECOVERY_DECIDED_TAKEOVER_GRACE_MS;
const TICK = RECOVERY_SWEEP_DEFAULT_INTERVAL_MS;
// Periodic passes a decided row waits after its first observation.
const PASSES = Math.ceil(GRACE / TICK);
const START_MS = 5_000_000;
const PAUSE_MS = 4_500; // longer than both graces (1000, 2000) plus two ticks
const TEN_MINUTES = 600_000;
const PARTITIONS = Object.freeze(['p1', 'p2']);
const GRACES = Object.freeze([0, 1000, 2000]);
const DECISION_FIELDS = Object.freeze(['decision', 'decision_text', 'decision_digest',
  'participant_set_text', 'participant_set_state', 'transaction_epoch', 'session_id']);
const TEST_OPTIONS = Object.freeze({timeout: 30000});
const quietLogger = {debug() {}, info() {}, warn() {}, error() {}};

function decisionAnswer(op) {
  const committed = op === 'COMMIT';
  return {success: true, durable: true, state: committed ? 'COMMITTED' : 'ROLLED_BACK',
    outcome: committed ? 'COMMITTED' : 'NOT_COMMITTED'};
}

const isUnboundDecision = (request, op) =>
  typeof request?.decisionDigest !== 'string' || request.decision !== op;

function isDigestMismatch(request, row, op) {
  const prepared = request.preparedDigest ?? null;
  return prepared !== row.preparedDigest && !(op === 'ROLLBACK' && prepared === null);
}

function participantModel() {
  const rows = new Map();
  const log = [];
  const keyOf = (txId, partitionId) => `${txId}|${partitionId}`;
  const fail = (entry, code) => {
    log.push(entry);
    throw Object.assign(new Error(code), {errorCode: code, failureCode: code});
  };
  return {
    rows, log,
    prepare(node, txId, partitionId) {
      const row = rows.get(keyOf(txId, partitionId));
      if (row && row.state !== 'PREPARED') {
        fail({node, op: 'PREPARE', partitionId, outcome: 'refused-terminal'},
          'participant_transaction_terminal');
      }
      rows.set(keyOf(txId, partitionId), {state: 'PREPARED',
        preparedDigest: `prepared-${partitionId}`});
      log.push({node, op: 'PREPARE', partitionId, outcome: 'prepared'});
      return {success: true, durable: true, preparedDigest: `prepared-${partitionId}`,
        prepareIndex: 1, prepareTerm: 1};
    },
    decide(node, op, txId, partitionId, request) {
      const answer = decisionAnswer(op);
      const target = answer.state;
      const entry = {node, op, partitionId};
      if (isUnboundDecision(request, op)) {
        fail({...entry, outcome: 'unbound'}, 'participant_transaction_unbound');
      }
      const key = keyOf(txId, partitionId);
      const row = rows.get(key);
      if (!row) {
        if (op === 'COMMIT') {
          fail({...entry, outcome: 'refused-not-prepared'},
            'participant_transaction_not_prepared');
        }
        rows.set(key, {state: target, decisionDigest: request.decisionDigest});
        log.push({...entry, outcome: 'applied-tombstone'});
        return answer;
      }
      if (row.state === 'PREPARED') {
        if (isDigestMismatch(request, row, op)) {
          fail({...entry, outcome: 'refused-digest'},
            'participant_transaction_decision_digest_mismatch');
        }
        row.state = target;
        row.decisionDigest = request.decisionDigest;
        log.push({...entry, outcome: 'applied'});
        return answer;
      }
      if (row.state === target && row.decisionDigest === request.decisionDigest) {
        log.push({...entry, outcome: 'replayed'});
        return {...answer, replayed: true};
      }
      return fail({...entry, outcome: 'conflict'}, 'participant_transaction_decision_conflict');
    },
  };
}

// A gate an actor's participant decision calls wait at: its process is paused
// there (its decision already durable) until open(); never opened, it is lost.
function gateOf() {
  let reach;
  let open;
  const reached = new Promise((resolve) => {
    reach = resolve;
  });
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return {reached, open: () => open(), async wait() {
    reach();
    await opened;
  }};
}

// One node on the shared clock (shifted by `skewMs`), hosting `replica` of
// sql_transactions when given. `graceMs` (P1-P3 only) replaces the takeover
// grace of its periodic passes; the activation pass stays immediate.
function nodeOf(t, {name, clock, skewMs = 0, gateway, replica, model, graceMs}) {
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: quietLogger, controlPlaneSystemTableGateway: gateway,
    cdcIntegrationService: hostedCoordinatorReplicasOf(replica ? [replica] : []),
    autoStartDistributedTransactionRecovery: false, migrationAutoWire: false,
    nowFn: () => clock.value + skewMs});
  t.after(() => engine.shutdown());
  const coordinator = engine.transactionCoordinator;
  const gate = {current: null};
  coordinator.sleep = async () => {};
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_session, partitionId, identity) => {
    clock.value += 7;
    return model.prepare(name, identity?.transactionId, partitionId);
  };
  const decide = (op) => async (_session, partitionId, request) => {
    if (gate.current) await gate.current.wait();
    return model.decide(name, op, request?.transactionId, partitionId, request);
  };
  coordinator.commitParticipant = decide('COMMIT');
  coordinator.rollbackParticipant = decide('ROLLBACK');
  if (graceMs !== undefined) {
    coordinator.loadRecoveryStateForSweep = async (options = {}) =>
      engine.loadDistributedTransactionRecoveryState(
        {decidedPasses: options.decidedPasses > 0 ? Math.ceil(graceMs / TICK) : 0});
  }
  return {name, engine, coordinator, gateway, gate};
}

function recordingGateway(db, name, history, hold) {
  return createTransactionPersistenceGateway({db, async beforeMutation(mutation, options) {
    if (hold) await hold.beforeMutation(mutation, options);
    if (mutation.tableName === TABLES.SQL_TRANSACTIONS && mutation.data) {
      history.push(`${name}:${mutation.data.decision ?
        `DECIDE-${mutation.data.decision}` : mutation.data.status}`);
    }
  }});
}

// The coordinator node (no replica) and `othersCount` follower holders of the
// same durable store.
function clusterOf(t, {graceMs, coordinatorHold = null, otherHolds = [],
  coordinatorSkewMs = 0} = {}) {
  const clock = {value: START_MS};
  const model = participantModel();
  const history = [];
  const store = createTransactionPersistenceGateway();
  t.after(() => store.db.close());
  const coordinatorNode = nodeOf(t, {name: 'coordinator', clock, model, graceMs,
    skewMs: coordinatorSkewMs, replica: null,
    gateway: recordingGateway(store.db, 'coordinator', history, coordinatorHold)});
  const others = [1, 2].map((number) => nodeOf(t, {
    name: `other-${number}`, clock, model, graceMs,
    gateway: recordingGateway(store.db, `other-${number}`, history, otherHolds[number - 1]),
    replica: coordinatorReplicaOf(store.db,
      {leads: false, replicaId: `sql_transactions-p1-r${number + 1}`})}));
  return {clock, model, history, store, coordinatorNode, others};
}

function rowOf(cluster) {
  const rows = cluster.store.rows(TABLES.SQL_TRANSACTIONS);
  assert.equal(rows.length, 1);
  return rows[0];
}

function decisionOf(row) {
  return Object.fromEntries(DECISION_FIELDS.map((field) => [field, row[field]]));
}

async function beginAndEnlist(coordinator, session) {
  const begun = await coordinator.begin(session);
  assert.equal(begun.success, true);
  const enlisted = await coordinator.enlistParticipants(session, [...PARTITIONS]);
  assert.equal(enlisted.success, true);
  return begun.transactionId;
}

async function sweepAll(cluster) {
  const swept = [];
  for (const node of cluster.others) swept.push((await node.coordinator.runRecoverySweep()).swept);
  return swept;
}

// Per partition: who applied a decision, how often it was replayed or refused.
function effectsOf(model) {
  return Object.fromEntries(PARTITIONS.map((partitionId) => {
    const entries = model.log.filter((entry) => entry.partitionId === partitionId &&
      entry.op !== 'PREPARE');
    return [partitionId, {
      applied: entries.filter((entry) => entry.outcome.startsWith('applied'))
        .map((entry) => `${entry.op}:${entry.node}`),
      replayed: entries.filter((entry) => entry.outcome === 'replayed').length,
      refused: entries.filter((entry) => !entry.outcome.startsWith('applied') &&
        entry.outcome !== 'replayed').map((entry) => `${entry.op}:${entry.outcome}`),
    }];
  }));
}

// What the other nodes did: participant decisions they sent, rows they wrote.
function othersActivity(cluster) {
  return {
    sent: cluster.model.log.filter((entry) => entry.op !== 'PREPARE' &&
      entry.node !== 'coordinator').length,
    writes: cluster.others.reduce((sum, node) => sum + node.gateway.mutations.length, 0),
  };
}

// A coordinator that records its COMMIT decision and is then lost inside its
// first participant COMMIT (its gate never opens).
async function abandonAfterDecision(t, clusterOptions = {}) {
  const cluster = clusterOf(t, clusterOptions);
  const {coordinator, gate} = cluster.coordinatorNode;
  gate.current = gateOf();
  const transactionId = await beginAndEnlist(coordinator, 'lost');
  void coordinator.commit('lost').catch(() => {});
  await gate.current.reached;
  assert.deepEqual({status: rowOf(cluster).status, decision: rowOf(cluster).decision},
    {status: 'COMMITTING', decision: 'COMMIT'});
  return {cluster, transactionId};
}

// The periodic pass (1-based) on which the other nodes complete the abandoned
// transaction; `moveClock` sets the shared clock before each pass.
async function completingPass(cluster, {interval = TICK, moveClock} = {}) {
  const limit = Math.ceil(GRACE / interval) + 3;
  for (let pass = 1; pass <= limit; pass += 1) {
    if (moveClock) moveClock(cluster.clock, pass);
    else cluster.clock.value += interval;
    await sweepAll(cluster);
    if (rowOf(cluster).status === 'COMMITTED') return pass;
  }
  return null;
}

test('D1: a live coordinator paused after its recorded COMMIT is not raced: on every ' +
  'periodic pass of the other nodes within the grace after their first observation ' +
  'nothing is sent or written; it settles and later passes find nothing', TEST_OPTIONS,
async (t) => {
  const cluster = clusterOf(t);
  const {coordinator, gate} = cluster.coordinatorNode;
  gate.current = gateOf();
  const transactionId = await beginAndEnlist(coordinator, 'live');
  const committing = coordinator.commit('live');
  await gate.current.reached;
  const decided = rowOf(cluster);
  assert.deepEqual({status: decided.status, decision: decided.decision},
    {status: 'COMMITTING', decision: 'COMMIT'});
  const swept = [];
  for (let pass = 1; pass <= PASSES; pass += 1) {
    cluster.clock.value += TICK;
    swept.push(await sweepAll(cluster));
  }
  assert.deepEqual({swept, others: othersActivity(cluster), row: rowOf(cluster)},
    {swept: Array.from({length: PASSES}, () => [0, 0]), others: {sent: 0, writes: 0},
      row: decided},
    'within the grace: nothing handed over, nothing sent, nothing written');
  gate.current.open();
  assert.equal((await committing).success, true);
  cluster.clock.value += TICK;
  const later = await sweepAll(cluster);
  assert.deepEqual({row: rowOf(cluster).status, id: rowOf(cluster).transaction_id, later,
    effects: effectsOf(cluster.model), others: othersActivity(cluster)},
  {row: 'COMMITTED', id: transactionId, later: [0, 0],
    effects: Object.fromEntries(PARTITIONS.map((partitionId) => [partitionId,
      {applied: ['COMMIT:coordinator'], replayed: 0, refused: []}])),
    others: {sent: 0, writes: 0}},
  'COMMITTED once, by its own coordinator');
});

test('D2: a lost coordinator\'s decided transaction is completed by another node on ' +
  'the periodic pass that comes the grace after its first observation, each ' +
  'participant committed once and the row terminal', TEST_OPTIONS, async (t) => {
  const {cluster, transactionId} = await abandonAfterDecision(t);
  const pass = await completingPass(cluster);
  const effects = effectsOf(cluster.model);
  assert.deepEqual({pass, status: rowOf(cluster).status, id: rowOf(cluster).transaction_id,
    applied: PARTITIONS.map((partitionId) => effects[partitionId].applied.length),
    byOthers: PARTITIONS.every((partitionId) =>
      effects[partitionId].applied[0] !== 'COMMIT:coordinator')},
  {pass: PASSES + 1, status: 'COMMITTED', id: transactionId, applied: [1, 1],
    byOthers: true});
});

test('D3: no clock decides takeover: with the coordinator\'s clock ten minutes ahead or ' +
  'behind, and the sweepers\' clock stepping forward or ten minutes backward per pass, ' +
  'the hand-over pass is the same', TEST_OPTIONS, async (t) => {
  const cases = [
    {coordinatorSkewMs: TEN_MINUTES, moveClock: (clock) => {
      clock.value += TICK;
    }},
    {coordinatorSkewMs: -TEN_MINUTES, moveClock: (clock) => {
      clock.value -= TEN_MINUTES;
    }},
  ];
  const passes = [];
  for (const {coordinatorSkewMs, moveClock} of cases) {
    const {cluster} = await abandonAfterDecision(t, {coordinatorSkewMs});
    passes.push(await completingPass(cluster, {moveClock}));
  }
  assert.deepEqual(passes, [PASSES + 1, PASSES + 1]);
});

test('D4: the activation pass takes a decided row at once: a node that activates ' +
  'holds the obligation and completes it on its first periodic pass', TEST_OPTIONS,
async (t) => {
  const {cluster, transactionId} = await abandonAfterDecision(t);
  const [activating] = cluster.others;
  await activating.coordinator.startRecoverySweep();
  activating.coordinator.stopRecoverySweep();
  const held = activating.coordinator.getRecoveryObligation(transactionId) !== null;
  cluster.clock.value += TICK;
  await activating.coordinator.runRecoverySweep();
  assert.deepEqual({held, status: rowOf(cluster).status}, {held: true, status: 'COMMITTED'});
});

test('D5: the grace is applied in whole sweep intervals rounded up: at a 300 ms ' +
  'interval the hand-over comes ceil(grace / 300) passes after the first observation',
TEST_OPTIONS, async (t) => {
  const interval = 300;
  const {cluster} = await abandonAfterDecision(t);
  for (const node of cluster.others) node.coordinator.recoverySweepIntervalMs = interval;
  assert.equal(await completingPass(cluster, {interval}), Math.ceil(GRACE / interval) + 1);
});

test('the takeover grace is 1000 ms (owner decision 2026-12-05, sealed by the Quest; ' +
  'a change is this assertion and the constant)', () => {
  assert.equal(RECOVERY_DECIDED_TAKEOVER_GRACE_MS, 1000);
});

for (const graceMs of GRACES) {
  test(`P1 (G=${graceMs}): a coordinator paused after its recorded COMMIT for ` +
    `${PAUSE_MS} ms is completed by recovery and then resumes: each participant ` +
    'applies COMMIT once, the recorded decision is unchanged, its client is answered COMMIT',
  TEST_OPTIONS, async (t) => {
    const cluster = clusterOf(t, {graceMs});
    const {coordinator, gate} = cluster.coordinatorNode;
    gate.current = gateOf();
    const transactionId = await beginAndEnlist(coordinator, 'paused');
    const committing = coordinator.commit('paused');
    await gate.current.reached;
    const decided = decisionOf(rowOf(cluster));
    assert.equal(decided.decision, 'COMMIT');
    const pausedAt = cluster.clock.value;
    while (cluster.clock.value < pausedAt + PAUSE_MS) {
      cluster.clock.value += TICK;
      await sweepAll(cluster);
    }
    const beforeResume = {status: rowOf(cluster).status, participants: PARTITIONS.map(
      (partitionId) => cluster.model.rows.get(`${transactionId}|${partitionId}`).state)};
    gate.current.open();
    const answered = await committing;
    const after = await sweepAll(cluster);
    const effects = effectsOf(cluster.model);
    t.diagnostic(JSON.stringify({graceMs, history: cluster.history, effects}));
    assert.deepEqual({beforeResume,
      answered: {success: answered.success, operation: answered.operation},
      decisionUnchanged: JSON.stringify(decisionOf(rowOf(cluster))) === JSON.stringify(decided),
      finalStatus: rowOf(cluster).status, after,
      applied: PARTITIONS.map((partitionId) => effects[partitionId].applied.length),
      byRecovery: PARTITIONS.every((partitionId) =>
        effects[partitionId].applied[0] !== 'COMMIT:coordinator'),
      replayed: PARTITIONS.map((partitionId) => effects[partitionId].replayed),
      refused: PARTITIONS.flatMap((partitionId) => effects[partitionId].refused)}, {
      beforeResume: {status: 'COMMITTED', participants: ['COMMITTED', 'COMMITTED']},
      answered: {success: true, operation: 'COMMIT'},
      decisionUnchanged: true, finalStatus: 'COMMITTED', after: [0, 0],
      applied: [1, 1], byRecovery: true, replayed: [1, 1], refused: []});
  });
}

for (const graceMs of GRACES) {
  test(`P2 (G=${graceMs}): a coordinator paused before its COMMIT decision write until ` +
    'past the deadline is overtaken by recovery\'s ROLLBACK; resumed, its COMMIT write is ' +
    'refused by the insert-once guard, it follows ROLLBACK and no participant commits',
  TEST_OPTIONS, async (t) => {
    const hold = createPersistenceHold(isDecisionWrite);
    const cluster = clusterOf(t, {graceMs, coordinatorHold: hold});
    const {coordinator} = cluster.coordinatorNode;
    await beginAndEnlist(coordinator, 'paused-before');
    const committing = coordinator.commit('paused-before');
    assert.equal((await hold.reached).data.decision, 'COMMIT', 'the held write records COMMIT');
    const undecided = rowOf(cluster);
    assert.equal(undecided.decision, null);
    cluster.clock.value += PAUSE_MS;
    const withinDeadline = await sweepAll(cluster);
    const untouched = JSON.stringify(rowOf(cluster)) === JSON.stringify(undecided);
    cluster.clock.value = Number(undecided.timeout_deadline) + 1;
    await sweepAll(cluster);
    await sweepAll(cluster);
    const recovered = decisionOf(rowOf(cluster));
    hold.release();
    const answered = await committing;
    const effects = effectsOf(cluster.model);
    t.diagnostic(JSON.stringify({graceMs, history: cluster.history, effects,
      answered: {errorCode: answered.errorCode, error: answered.error}}));
    assert.deepEqual({withinDeadline, untouched, recoveredDecision: recovered.decision,
      answered: answered.success,
      decisionUnchanged: JSON.stringify(decisionOf(rowOf(cluster))) === JSON.stringify(recovered),
      finalStatus: rowOf(cluster).status,
      applied: PARTITIONS.map((partitionId) =>
        effects[partitionId].applied.map((entry) => entry.split(':')[0])),
      refused: PARTITIONS.flatMap((partitionId) => effects[partitionId].refused),
      commitsSent: cluster.model.log.filter((entry) => entry.op === 'COMMIT').length}, {
      withinDeadline: [0, 0], untouched: true, recoveredDecision: 'ROLLBACK', answered: false,
      decisionUnchanged: true, finalStatus: 'ROLLED_BACK',
      applied: [['ROLLBACK'], ['ROLLBACK']], refused: [], commitsSent: 0});
  });
}

for (const graceMs of GRACES) {
  test(`P3 (G=${graceMs}): two sweepers and the resumed coordinator settle at once, one ` +
    'sweeper paused between its authority read and its first write until the others have ' +
    'settled: COMMIT applied once per participant, decision unchanged, final COMMITTED',
  TEST_OPTIONS, async (t) => {
    // other-1 is held before its first sql_transactions status write (issued
    // after its authority read).
    let releaseOther1;
    const other1Released = new Promise((resolve) => {
      releaseOther1 = resolve;
    });
    let other1Reached;
    const other1AtWrite = new Promise((resolve) => {
      other1Reached = resolve;
    });
    let heldOnce = false;
    const other1Hold = {async beforeMutation(mutation) {
      if (mutation.tableName === TABLES.SQL_TRANSACTIONS && mutation.data?.status && !heldOnce) {
        heldOnce = true;
        other1Reached();
        await other1Released;
      }
    }};
    const cluster = clusterOf(t, {graceMs, otherHolds: [other1Hold]});
    const [other1, other2] = cluster.others;
    const {coordinator, gate} = cluster.coordinatorNode;
    gate.current = gateOf();
    const transactionId = await beginAndEnlist(coordinator, 'three');
    const committing = coordinator.commit('three');
    await gate.current.reached;
    const decided = decisionOf(rowOf(cluster));
    // The passes that first observe the decision at its instant.
    for (let pass = 0; pass < Math.ceil(graceMs / TICK); pass += 1) {
      assert.deepEqual(await sweepAll(cluster), [0, 0]);
    }
    cluster.clock.value += PAUSE_MS;
    const sweep1 = other1.coordinator.runRecoverySweep();
    await other1AtWrite;
    const sweep2 = other2.coordinator.runRecoverySweep();
    gate.current.open();
    const [answered, swept2] = await Promise.all([committing, sweep2]);
    releaseOther1();
    const swept1 = await sweep1;
    const after = await sweepAll(cluster);
    const effects = effectsOf(cluster.model);
    t.diagnostic(JSON.stringify({graceMs, history: cluster.history, effects}));
    assert.deepEqual({answered: {success: answered.success, operation: answered.operation},
      swept: [swept1.swept, swept2.swept], resolved: [swept1.resolved, swept2.resolved],
      decisionUnchanged: JSON.stringify(decisionOf(rowOf(cluster))) === JSON.stringify(decided),
      finalStatus: rowOf(cluster).status,
      participants: PARTITIONS.map((partitionId) =>
        cluster.model.rows.get(`${transactionId}|${partitionId}`).state),
      applied: PARTITIONS.map((partitionId) => effects[partitionId].applied.length),
      refused: PARTITIONS.flatMap((partitionId) => effects[partitionId].refused), after}, {
      answered: {success: true, operation: 'COMMIT'}, swept: [1, 1], resolved: [1, 1],
      decisionUnchanged: true, finalStatus: 'COMMITTED',
      participants: ['COMMITTED', 'COMMITTED'], applied: [1, 1], refused: [], after: [0, 0]});
  });
}

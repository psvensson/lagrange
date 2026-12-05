// Red-first witness (a5 claim 3): the reservation reconcile never releases the
// reservation of an operation that exists, even when the leader it asks has
// not applied the entry that created the operation.
//
// The property test is RED on the code at e2fd8f8bf if the leader-REQUIRED
// read the reconcile makes (rebalance-coordinator-reservation-lifecycle-
// methods.js:551-558, OWNER_RPC_REQUIRED + leaderMode REQUIRED, not an owner
// fact) answers a fresh leader's unapplied state as an empty success: the
// receiver qualifies a plain leader-REQUIRED read by "the core says it leads"
// only (control-plane-owner-fact-read-contract.js:178-184), the repository
// maps an empty success to {operation: null, deferredOutcome: null}
// (replica-operation-repository-read-methods.js:412-475), and the reconcile
// table maps that to RELEASE_ACTIVE (rebalance-coordinator-reservation-
// lifecycle-methods.js:48-87, 701-716). It turns green when that read is an
// owner fact (typed unavailable at this read point: cdc-leader-required-
// fresh-leader-absence.test.js).
//
// REAL: the fixture's three-replica raft-rs group of replica_operations-p1
// (cdc-owner-fact-group-fixture.js), its freshLeaderBehindCommit control, and
// on the reading node the real MessageRouter, QueryExecutor,
// CDCIntegrationService and ControlPlaneSystemTableGateway; the real
// ReplicaOperationRepository read and visibility decision; the real
// RebalanceCoordinator reservation methods (runReservationReconcileSweep,
// getReservationOperationVisibilityObservation,
// buildReservationOrphanReconcileSnapshot, transitionActiveReservationById).
// SUBSTITUTED, none of which takes the decision under test:
//  - the coordinator instance: Object.create(RebalanceCoordinator.prototype)
//    with only the fields these methods read (repository, gateway, clock,
//    logger, stats); its constructor and the rest of the rebalancer are not
//    composed;
//  - storage_reservations: one SQLite database with the production schema,
//    answering the coordinator's reservation reads through a gateway shim and
//    its reservation writes through executeOperationMutationWithRetry (the
//    conditional UPDATE ... AND status = ? runs as written); the
//    replica_operations reads go to the real gateway unchanged;
//  - the fixture's ledger table carries two columns (operation_id,
//    workflow_step); the repository reads it with its own SELECT *. A row
//    that is present there makes rowToOperation throw
//    INVALID_OPERATION_PERSISTENCE_OUTCOME, so the visible-operation arm is
//    not exercised here; reservation-reconcile-premature-orphan-release.test.js
//    (a double-based ledger) is its test;
//  - the repository clock (control only): a counter that advances one
//    millisecond per reading with a one-millisecond read-retry bound, so a
//    retryable failure is returned after one attempt with no timer.
import Database from 'better-sqlite3';

import {STORAGE_RESERVATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE as MODE,
  CONTROL_PLANE_READ_LEADER_MODE as LEADER,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {RebalanceCoordinator} from '../../src/rebalancer/rebalance-coordinator.js';
import {ReplicaOperationRepository} from
  '../../src/rebalancer/replica-operation-repository.js';
import {RESERVATION_STATUS} from '../../src/rebalancer/storage-capacity-constants.js';
import {test} from '../../src/test-helpers/tap.js';
import {unavailableRetainedRepairPorts} from '../test-helpers/retained-repair-ports.js';
import {TABLE, openLedgerGroupSurface} from './cdc-owner-fact-group-fixture.js';

const OPERATION = 'operation-committed-by-the-previous-leader';
const RESERVATION = 'reservation-of-that-operation';
const TEST_TIMEOUT_MS = 120000;
const NOW_MS = 5_000_000;
const PAST_TTL_MS = NOW_MS - 1;
const SELECT_OPERATION_SQL = 'SELECT * FROM replica_operations WHERE operation_id = ?';
const STRICT = Object.freeze({
  authoritativeReadMode: MODE.OWNER_RPC_REQUIRED,
  leaderMode: LEADER.REQUIRED,
});
const QUIET = Object.freeze({debug() {}, error() {}, info() {}, warn() {}});
const ABSENCE_UNCONFIRMED = 'absence_confirmation_authoritative_read_unavailable';
const LEDGER_PARTITION = 'replica_operations-p1';

function createReservationStore(expiresAt = NOW_MS * 10) {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(STORAGE_RESERVATIONS_SCHEMA));
  db.prepare('INSERT INTO storage_reservations (reservation_id, operation_id, ' +
    'entity_type, entity_id, partition_id, target_node_id, estimated_bytes, ' +
    'status, created_at, updated_at, expires_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(RESERVATION, OPERATION,
    'partition', 'user-table-p1', 'user-table-p1', 'target-node', 4096,
    RESERVATION_STATUS.ACTIVE, NOW_MS, NOW_MS, expiresAt);
  const run = (sql, params) => {
    const statement = db.prepare(sql);
    return statement.reader ?
      {rows: statement.all(...params), success: true} :
      {changes: statement.run(...params).changes, rows: [], success: true};
  };
  const statusOf = () => db.prepare(
    'SELECT status FROM storage_reservations WHERE reservation_id = ?')
    .get(RESERVATION).status;
  return {run, statusOf};
}

function steppingClock() {
  let ms = NOW_MS;
  return {now: () => (ms += 1)};
}

/**
 * The real reservation methods over the reading node's real gateway.
 * @param {Object} surface The fixture's reading surface.
 * @param {string} nodeId The reading node.
 * @param {Object} reservations The reservation store.
 * @param {Object} [clockOptions] Repository clock and retry bound.
 * @return {Object} The coordinator.
 */
function composeCoordinator(surface, nodeId, reservations, clockOptions = {}) {
  const repository = new ReplicaOperationRepository({
    ...unavailableRetainedRepairPorts(), ...clockOptions,
    cdcIntegrationService: {}, controlPlaneSystemTableGateway: surface.gateway,
    logger: QUIET, nodeId});
  const gateway = {
    readAuthoritativeRows(tableName, sql, params, options) {
      return tableName === STORAGE_RESERVATIONS_SCHEMA.tableName ?
        reservations.run(sql, params) :
        surface.gateway.readAuthoritativeRows(tableName, sql, params, options);
    },
  };
  return Object.assign(Object.create(RebalanceCoordinator.prototype), {
    controlPlaneSystemTableGateway: gateway,
    executeOperationMutationWithRetry: async (sql, params) =>
      reservations.run(sql, params),
    logger: QUIET,
    nowFn: () => NOW_MS,
    repository,
    stats: {reservationsReconciled: 0, reservationsReleased: 0},
  });
}

async function freshLeaderHoldingTheOperation(t) {
  const group = await openLedgerGroupSurface(t, import.meta.url);
  const [previous, reader, fresh] = group.services;
  await group.settleLeader(previous);
  const {committedIndex} = await group.freshLeaderBehindCommit(previous, fresh, OPERATION);
  const surface = await group.surfaceOf(reader.nodeId, {leaderNodeId: fresh.nodeId});
  return {committedIndex, fresh, group, previous, reader, surface};
}

/**
 * The same surface with every gateway read recorded as {table, ownerFact}:
 * an owner-fact read carries the receiver's ownerFactFloor, a plain
 * leader-required read does not.
 * @param {Object} surface The fixture's reading surface.
 * @param {Array} reads Receives one record per gateway read.
 * @return {Object} The surface over the recording gateway.
 */
function recordingSurface(surface, reads) {
  const gateway = new Proxy(surface.gateway, {
    get(target, property) {
      if (property === 'readAuthoritativeRows') {
        return (tableName, sql, params, options) => {
          reads.push({table: tableName, ownerFact: options?.ownerFactFloor !== undefined});
          return target.readAuthoritativeRows(tableName, sql, params, options);
        };
      }
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  return {...surface, gateway};
}

const ledgerReadsOf = (reads) => reads.filter((read) => read.table === TABLE);

async function caughtUpLeaderWithoutTheOperation(t) {
  const group = await openLedgerGroupSurface(t, import.meta.url);
  const [leader, reader] = group.services;
  await group.settleLeader(leader);
  const surface = await group.surfaceOf(reader.nodeId, {leaderNodeId: leader.nodeId});
  return {group, leader, reader, surface};
}

test('the reconcile keeps the reservation of an operation the previous leader ' +
  'committed while the fresh leader has not applied it', {timeout: TEST_TIMEOUT_MS},
async (t) => {
  const setup = await freshLeaderHoldingTheOperation(t);
  t.ok(setup.previous.db.prepare(SELECT_OPERATION_SQL).get(OPERATION),
    `precondition: the operation is committed (index ${setup.committedIndex}) ` +
    'and applied by the previous leader');
  const plain = await setup.surface.readLeaderRequired(TABLE, SELECT_OPERATION_SQL,
    [OPERATION], STRICT);
  const reservations = createReservationStore();
  const coordinator = composeCoordinator(setup.surface, setup.reader.nodeId, reservations);
  const snapshot = coordinator.buildReservationOrphanReconcileSnapshot(
    await coordinator.getReservationOperationVisibilityObservation(OPERATION), OPERATION);
  const swept = await coordinator.runReservationReconcileSweep();
  const observed = JSON.stringify({action: snapshot.action, state: snapshot.state,
    plainLeaderRequiredRead: {failureCode: plain.failureCode ?? null,
      rows: plain.rows, success: plain.success,
      witness: plain.readAuthorityWitness ?? null}, swept});
  t.comment(observed);
  t.equal(reservations.statusOf(), RESERVATION_STATUS.ACTIVE,
    `the reservation stays ACTIVE while its operation exists: ${observed}`);
});

test('control: when the fresh leader cannot be reached the reconcile keeps the ' +
  'reservation (absence unconfirmed)', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const setup = await freshLeaderHoldingTheOperation(t);
  setup.group.setReachable(setup.fresh.nodeId, false);
  const reservations = createReservationStore();
  const coordinator = composeCoordinator(setup.surface, setup.reader.nodeId,
    reservations, {replicaOperationReadRetryTimeoutMs: 1, timeSource: steppingClock()});
  const snapshot = coordinator.buildReservationOrphanReconcileSnapshot(
    await coordinator.getReservationOperationVisibilityObservation(OPERATION), OPERATION);
  const swept = await coordinator.runReservationReconcileSweep();
  t.equal(snapshot.action, 'keep_active',
    `a failed read keeps the reservation: ${JSON.stringify({snapshot, swept})}`);
  t.equal(snapshot.deferredOutcome?.reasonCode, ABSENCE_UNCONFIRMED,
    'the existing absence-unconfirmed reason');
  t.equal(reservations.statusOf(), RESERVATION_STATUS.ACTIVE, 'the reservation stays ACTIVE');
});

test('a fresh leader that has not applied an entry of its own term leaves the absence ' +
  'unconfirmed: the reconcile keeps the reservation with the absence-unconfirmed reason',
{timeout: TEST_TIMEOUT_MS}, async (t) => {
  const setup = await freshLeaderHoldingTheOperation(t);
  const reservations = createReservationStore();
  const coordinator = composeCoordinator(setup.surface, setup.reader.nodeId, reservations);
  const snapshot = coordinator.buildReservationOrphanReconcileSnapshot(
    await coordinator.getReservationOperationVisibilityObservation(OPERATION), OPERATION);
  const swept = await coordinator.runReservationReconcileSweep();
  const observed = JSON.stringify({snapshot, swept});
  t.equal(snapshot.action, 'keep_active', `the decision keeps the reservation: ${observed}`);
  t.equal(snapshot.state, 'deferred_operation_visibility', `deferred, not absent: ${observed}`);
  t.equal(snapshot.deferredOutcome?.reasonCode, ABSENCE_UNCONFIRMED,
    `the existing absence-unconfirmed reason: ${observed}`);
  t.equal(swept.orphansReleased, 0, `nothing is released: ${observed}`);
  t.equal(reservations.statusOf(), RESERVATION_STATUS.ACTIVE, 'the reservation stays ACTIVE');
});

test('an owner fact that confirms absence (a leader that has applied its own term, no ' +
  'such operation) still releases the reservation', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const setup = await caughtUpLeaderWithoutTheOperation(t);
  const reads = [];
  const reservations = createReservationStore();
  const coordinator = composeCoordinator(recordingSurface(setup.surface, reads),
    setup.reader.nodeId, reservations);
  const swept = await coordinator.runReservationReconcileSweep();
  const observed = JSON.stringify({reads, swept});
  t.same(swept, {expired: 0, orphansReleased: 1}, `the orphan is released: ${observed}`);
  t.equal(reservations.statusOf(), RESERVATION_STATUS.RELEASED, 'the reservation is RELEASED');
  t.same(ledgerReadsOf(reads), [{table: TABLE, ownerFact: true}],
    `the absence was confirmed by exactly one owner-fact read: ${observed}`);
});

test('the reconcile issues exactly one ledger read, the owner fact, and no plain ' +
  'leader-required read', {timeout: TEST_TIMEOUT_MS}, async (t) => {
  const setup = await freshLeaderHoldingTheOperation(t);
  const reads = [];
  const coordinator = composeCoordinator(recordingSurface(setup.surface, reads),
    setup.reader.nodeId, createReservationStore());
  await coordinator.runReservationReconcileSweep();
  t.same(ledgerReadsOf(reads), [{table: TABLE, ownerFact: true}],
    `one read of ${LEDGER_PARTITION}, an owner fact: ${JSON.stringify(reads)}`);
});

test('expiry arm: a reservation past its TTL is kept while the fresh leader has not applied ' +
  'an entry of its own term, and is expired once the leader confirms the operation absent',
{timeout: TEST_TIMEOUT_MS}, async (t) => {
  const fresh = await freshLeaderHoldingTheOperation(t);
  const staleReads = [];
  const stale = createReservationStore(PAST_TTL_MS);
  const staleSweep = await composeCoordinator(recordingSurface(fresh.surface, staleReads),
    fresh.reader.nodeId, stale).runReservationReconcileSweep();
  const observedStale = JSON.stringify({staleReads, staleSweep});
  t.same(staleSweep, {expired: 0, orphansReleased: 0}, `nothing closes: ${observedStale}`);
  t.equal(stale.statusOf(), RESERVATION_STATUS.ACTIVE,
    `the expired reservation stays ACTIVE: ${observedStale}`);
  t.ok(ledgerReadsOf(staleReads).length > 0 && ledgerReadsOf(staleReads).every((read) =>
    read.ownerFact), `every ledger read of both arms is an owner fact: ${observedStale}`);
  const caught = await caughtUpLeaderWithoutTheOperation(t);
  const caughtReads = [];
  const expired = createReservationStore(PAST_TTL_MS);
  const caughtSweep = await composeCoordinator(recordingSurface(caught.surface, caughtReads),
    caught.reader.nodeId, expired).runReservationReconcileSweep();
  const observedCaught = JSON.stringify({caughtReads, caughtSweep});
  t.same(caughtSweep, {expired: 1, orphansReleased: 0}, `the TTL arm closes it: ${observedCaught}`);
  t.equal(expired.statusOf(), RESERVATION_STATUS.EXPIRED, 'the reservation is EXPIRED');
  t.same(ledgerReadsOf(caughtReads), [{table: TABLE, ownerFact: true}],
    `one owner-fact read confirmed the absence: ${observedCaught}`);
});

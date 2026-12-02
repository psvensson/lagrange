/**
 * Guard tests for the call-cell per-invocation reduce coordinator.
 *
 * Drives `src/runtime/call-cell-reduce-coordinator.js` through real SQLite
 * (`better-sqlite3`) while parsing and rendering every SQL statement through
 * Lagrange's real `SQLParser` + `QueryExecutor` mutation renderers, proving:
 * - lease acquire/renew/expired-claim in a single atomic guarded UPDATE,
 * - partial publication under the leased slot without pre-SELECT on the happy
 *   path and fail-closed DELIVERY_CONFLICT on conflicting replay,
 * - batched multi-row slot seeding + interrupted-seed reconciliation + loud
 *   failure on duplicate owned invocation identity,
 * - fail-closed completeness gate (incomplete/stale/overlap/unbounded sets),
 * - exactly-once atomic final snapshot visibility and replacement takeover,
 * - exact B-R3 SQL write/read round-trip counts and coordination telemetry.
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
  CALL_CELL_REDUCE_SNAPSHOT_STATE,
  createCallCellReduceCoordinator,
} from '../../src/runtime/call-cell-reduce-coordinator.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/call-cell-routing-contract.js';
import {
  CALL_CELL_COORDINATION_OP,
  CALL_CELL_COORDINATION_PHASE,
  createCallCellTelemetryStore,
} from '../../src/diagnostics/call-cell-telemetry.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {QueryExecutor} from '../../src/query/query-executor.js';

const INVOCATION_ID = 'call-invocation-guard-1';
const COORDINATION_TABLE = 'call_cell_reduce_slots';
const RESULT_TABLE = 'call_cell_results';
const LEASE_MS = 1000;
const SLOT_COUNT = 2;
const LIMIT = 4;
const SMALL_BYTE_LIMIT = 40;
const REPLICA_ONE = 'svc-reduce-r1';
const REPLICA_TWO = 'svc-reduce-r2';
const KEY_A = 'a';
const KEY_B = 'b';
const KEY_C = 'c';
const KEY_D = 'd';
const KEY_E = 'e';
const MSG_COMBINED_OVERFLOW_REJECTS =
  'combined partials exceeding limit across slots fail closed without truncation';
const MSG_BYTE_OVERFLOW_REJECTS =
  'partials exceeding byteLimit fail closed with partial_unbounded';

function renderThroughLagrangeSqlEngine(sql) {
  const ast = new SQLParser(sql).parse();
  if (ast.type === 'INSERT') {
    return QueryExecutor.prototype.buildInsertSQL.call(QueryExecutor.prototype, ast, []);
  }
  if (ast.type === 'UPDATE') {
    return QueryExecutor.prototype.buildUpdateSQL.call(QueryExecutor.prototype, ast, []);
  }
  if (ast.type === 'DELETE') {
    return QueryExecutor.prototype.buildDeleteSQL.call(QueryExecutor.prototype, ast, []);
  }
  return QueryExecutor.prototype.buildSelectSQL.call(QueryExecutor.prototype, ast);
}

function createSqlStore(options = {}) {
  const db = new Database(':memory:');
  db.exec(
    `CREATE TABLE ${COORDINATION_TABLE} (` +
    'invocation_id TEXT NOT NULL, ' +
    'slot_id INTEGER NOT NULL, ' +
    'replica_id TEXT NOT NULL, ' +
    'lease_expires_at INTEGER NOT NULL, ' +
    'partial_json TEXT NOT NULL, ' +
    'computed_at INTEGER NOT NULL, ' +
    'PRIMARY KEY (invocation_id, slot_id))',
  );
  db.exec(
    `CREATE TABLE ${RESULT_TABLE} (` +
    'result_id TEXT PRIMARY KEY, ' +
    'result_json TEXT NOT NULL, ' +
    'computed_at INTEGER NOT NULL, ' +
    'source_snapshot_json TEXT NOT NULL)',
  );

  if (options.empty !== true) {
    const insertSlot = db.prepare(
      `INSERT INTO ${COORDINATION_TABLE} ` +
      '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertSlot.run(INVOCATION_ID, 1, '', 0, '[]', 0);
    insertSlot.run(INVOCATION_ID, 2, '', 0, '[]', 0);
    db.prepare(
      `INSERT INTO ${RESULT_TABLE} ` +
      '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
    ).run(INVOCATION_ID, '', 0, '');
  }

  const stats = {
    reads: 0,
    writes: 0,
    resultUpdateCount: 0,
    sqlLog: [],
  };
  const store = {
    db,
    stats,
    get slots() {
      return db.prepare(
        `SELECT * FROM ${COORDINATION_TABLE} ORDER BY invocation_id, slot_id`,
      ).all();
    },
    get results() {
      return db.prepare(`SELECT * FROM ${RESULT_TABLE} ORDER BY result_id`).all();
    },
    get resultUpdateCount() {
      return stats.resultUpdateCount;
    },
  };

  const executeInternal = async (sql) => {
    const rendered = renderThroughLagrangeSqlEngine(sql);
    stats.sqlLog.push(sql);
    const trimmed = sql.trim();
    if (trimmed.startsWith('SELECT ')) {
      stats.reads += 1;
      return {success: true, results: db.prepare(rendered).all()};
    }
    stats.writes += 1;
    const info = db.prepare(rendered).run();
    if (trimmed.startsWith(`UPDATE ${RESULT_TABLE}`)) {
      stats.resultUpdateCount += 1;
    }
    if (options.omitAffectedRows === true) {
      return {success: true};
    }
    return {success: true, affectedRows: info.changes};
  };

  return {store, executeInternal};
}

function createCoordinator(executeInternal, nowRef, overrides = {}) {
  return createCallCellReduceCoordinator({
    executeInternal,
    coordinationTable: COORDINATION_TABLE,
    resultTable: RESULT_TABLE,
    leaseMs: LEASE_MS,
    slotCount: SLOT_COUNT,
    nowProvider: () => nowRef.now,
    ...overrides,
  });
}

function partialJson(entries) {
  return JSON.stringify(entries);
}

async function expectReduceIncomplete(t, promise, reason, message) {
  await t.rejects(promise, new RegExp(reason), message);
  await promise.then(
    () => t.fail(`${message}: expected a rejection`),
    (error) => t.equal(
      error.code, CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
      `${message}: carries the typed error code`,
    ),
  );
}

async function leaseAndPublish(coordinator, slotId, replicaId, entries, atMs) {
  await coordinator.acquireReduceLease(INVOCATION_ID, replicaId, slotId);
  await coordinator.publishPartial(
    INVOCATION_ID, slotId, replicaId, partialJson(entries), atMs,
  );
}

test('reduce lease acquires a free slot and renews the owned slot in one write with zero SELECTs',
  async (t) => {
    const nowRef = {now: 10_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    const acquired = await coordinator.acquireReduceLease(
      INVOCATION_ID, REPLICA_ONE, 1,
    );
    t.equal(Number(acquired.slot_id), 1, 'the free slot is claimed');
    t.equal(acquired.replica_id, REPLICA_ONE, 'the claim binds the replica');
    t.equal(Number(acquired.lease_expires_at), 10_000 + LEASE_MS,
      'the lease window starts at claim time');
    t.equal(store.stats.writes, 1, 'brand-new claim uses exactly 1 Raft write');
    t.equal(store.stats.reads, 0, 'brand-new claim uses 0 SELECTs');

    nowRef.now += 100;
    const renewed = await coordinator.acquireReduceLease(
      INVOCATION_ID, REPLICA_ONE, 1,
    );
    t.equal(Number(renewed.lease_expires_at), 11_100,
      'an owned live lease renews instead of re-claiming');
    t.equal(store.slots[0].replica_id, REPLICA_ONE,
      'renewal keeps the original owner');
    t.equal(store.stats.writes, 2, 'renewal uses exactly 1 Raft write');
    t.equal(store.stats.reads, 0, 'renewal uses 0 SELECTs');
    store.db.close();
    t.end();
  });

test('reduce lease: one replica holds multiple slots of one invocation',
  async (t) => {
    const nowRef = {now: 15_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    const first = await coordinator.acquireReduceLease(
      INVOCATION_ID, REPLICA_ONE, 1);
    t.equal(Number(first.slot_id), 1, 'slot 1 acquired');
    const second = await coordinator.acquireReduceLease(
      INVOCATION_ID, REPLICA_ONE, 2);
    t.equal(Number(second.slot_id), 2,
      'the same replica acquires a second slot for the multi-shard path');
    t.equal(second.replica_id, REPLICA_ONE,
      'both slots bind the same replica');
    store.db.close();
    t.end();
  });

test('reduce lease: a replacement replica claims only an expired slot and clears partial atomically',
  async (t) => {
    const nowRef = {now: 20_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
      {groupKey: 'a', aggValue: 4},
    ], 20_010);
    await expectReduceIncomplete(
      t,
      coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_TWO, 1),
      CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
      'a live lease cannot be taken over',
    );
    t.equal(store.slots[0].partial_json, partialJson([{groupKey: 'a', aggValue: 4}]),
      'failed takeover leaves predecessor partial intact');

    nowRef.now += LEASE_MS + 1;
    const claimed = await coordinator.acquireReduceLease(
      INVOCATION_ID, REPLICA_TWO, 1,
    );
    t.equal(claimed.replica_id, REPLICA_TWO,
      'the replacement claims the expired slot');
    t.equal(store.slots[0].partial_json, '[]',
      'the claim clears the predecessor partial atomically');
    t.equal(store.slots[0].computed_at, 0,
      'the claim resets computed_at atomically');
    store.db.close();
    t.end();
  });

test('reduce lease verifies ownership via readSlotRows when settled replay omits affectedRows',
  async (t) => {
    const nowRef = {now: 25_000};
    const {store, executeInternal} = createSqlStore({omitAffectedRows: true});
    const coordinator = createCoordinator(executeInternal, nowRef);

    const acquired = await coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_ONE, 1);
    t.equal(acquired.replica_id, REPLICA_ONE);
    t.equal(store.stats.reads, 1, 'unknown affectedRows triggers durable verification read');
    await expectReduceIncomplete(
      t,
      coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_TWO, 1),
      CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
      'contended live lease still refuses takeover when affectedRows is absent',
    );
    store.db.close();
    t.end();
  });

test('publishPartial writes the shard partial only under the leased owner with zero pre-SELECT',
  async (t) => {
    const nowRef = {now: 30_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    await coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_ONE, 1);
    const payload = partialJson([{groupKey: 'a', aggValue: 3}]);
    await coordinator.publishPartial(INVOCATION_ID, 1, REPLICA_ONE, payload, 30_050);
    t.equal(store.slots[0].partial_json, payload,
      'the owner-guarded publish lands the partial');
    t.equal(store.slots[0].computed_at, 30_050,
      'the publish carries the shard computation time');
    t.equal(store.stats.reads, 0, 'happy publishPartial issues 0 SELECTs');

    // Identical replay is idempotent with 0 SELECTs.
    await coordinator.publishPartial(INVOCATION_ID, 1, REPLICA_ONE, payload, 30_055);
    t.equal(store.stats.reads, 0, 'identical idempotent replay issues 0 SELECTs');

    // Non-owner publish is a guarded no-op.
    await coordinator.publishPartial(
      INVOCATION_ID, 1, REPLICA_TWO,
      partialJson([{groupKey: 'z', aggValue: 9}]), 30_060,
    );
    t.equal(store.slots[0].partial_json, payload,
      'a non-owner publish is a guarded no-op');
    store.db.close();
    t.end();
  });

test('resolveCompletePartialSet merges a complete fresh disjoint set ' +
  'and returns a witness', async (t) => {
  const nowRef = {now: 40_000};
  const {store, executeInternal} = createSqlStore();
  const coordinator = createCoordinator(executeInternal, nowRef);

  await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
    {groupKey: 'b', aggValue: 2},
    {groupKey: 'a', aggValue: 5},
  ], 40_010);
  await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
    {groupKey: 'c', aggValue: 4},
  ], 40_020);

  const resolved = await coordinator.resolveCompletePartialSet(
    INVOCATION_ID, [1, 2], LIMIT,
  );
  t.equal(resolved.complete, true, 'the gate opens for a complete set');
  t.same(resolved.partials, [['b', 2], ['a', 5], ['c', 4]],
    'merged partials are key/value tuples ordered by (slotId, emissionOrdinal)');
  t.equal(resolved.witness.schemaVersion, 1,
    'the witness declares its schema version');
  t.same(resolved.witness.slots.map((slot) => slot.slotId), [1, 2],
    'the witness covers every expected slot');
  t.same(resolved.witness.slots.map((slot) => slot.replicaId),
    [REPLICA_ONE, REPLICA_TWO],
    'the witness binds the contributing replica generations');
  t.same(resolved.witness.slots.map((slot) => slot.candidateCount), [2, 1],
    'the witness retains the bounded candidate counts');
  store.db.close();
  t.end();
});

test('resolveCompletePartialSet fails closed when the slot set is ' +
  'incomplete', async (t) => {
  const nowRef = {now: 50_000};
  const {store, executeInternal} = createSqlStore();
  const coordinator = createCoordinator(executeInternal, nowRef);

  await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
    {groupKey: 'a', aggValue: 1},
  ], 50_010);
  await expectReduceIncomplete(
    t,
    coordinator.resolveCompletePartialSet(INVOCATION_ID, [1, 2], LIMIT),
    CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE,
    'a missing shard partial fails closed with a typed reason',
  );
  store.db.close();
  t.end();
});

test('resolveCompletePartialSet fails closed on a stale partial',
  async (t) => {
    const nowRef = {now: 60_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
      {groupKey: 'a', aggValue: 1},
    ], 60_010);
    await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
      {groupKey: 'b', aggValue: 1},
    ], 60_020);
    nowRef.now += LEASE_MS + 20;
    await coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_ONE, 1);
    await coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_TWO, 2);

    await expectReduceIncomplete(
      t,
      coordinator.resolveCompletePartialSet(INVOCATION_ID, [1, 2], LIMIT),
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_STALE,
      'a partial older than the lease window fails closed',
    );
    store.db.close();
    t.end();
  });

test('resolveCompletePartialSet preserves duplicate groupKey across shards ' +
  'and fails closed on conflicting delivery replay', async (t) => {
  const nowRef = {now: 70_000};
  const {store, executeInternal} = createSqlStore();
  const coordinator = createCoordinator(executeInternal, nowRef);

  await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
    {groupKey: 'a', aggValue: 1, deliveryId: 'deliv-1'},
  ], 70_010);
  await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
    {groupKey: 'a', aggValue: 2, deliveryId: 'deliv-2'},
  ], 70_020);

  const overlapping = await coordinator.resolveCompletePartialSet(
    INVOCATION_ID, [1, 2], LIMIT,
  );
  t.same(overlapping.partials, [['a', 1], ['a', 2]],
    'duplicate semantic groupKey across shards is preserved for reduce');

  await expectReduceIncomplete(
    t,
    leaseAndPublish(coordinator, 2, REPLICA_TWO, [
      {groupKey: 'a', aggValue: 9, deliveryId: 'deliv-1'},
    ], 70_030),
    CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
    'a conflicting delivery replay on a leased slot fails closed with DELIVERY_CONFLICT',
  );
  store.db.close();
  t.end();
});

test('resolveCompletePartialSet fails closed on an unbounded partial',
  async (t) => {
    const nowRef = {now: 80_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
      {groupKey: 'a', aggValue: 1},
    ], 80_010);
    await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
      {groupKey: 'b', aggValue: 1},
      {groupKey: 'c', aggValue: 2},
      {groupKey: 'd', aggValue: 3},
    ], 80_020);

    await expectReduceIncomplete(
      t,
      coordinator.resolveCompletePartialSet(INVOCATION_ID, [1, 2], 2),
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
      'a partial above the batch bound fails closed',
    );
    store.db.close();
    t.end();
  });

test('publishFinalSnapshot writes one atomically visible result row',
  async (t) => {
    const nowRef = {now: 90_000};
    const {store, executeInternal} = createSqlStore();
    const coordinator = createCoordinator(executeInternal, nowRef);

    await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
      {groupKey: 'a', aggValue: 5},
    ], 90_010);
    await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
      {groupKey: 'b', aggValue: 3},
    ], 90_020);
    const resolved = await coordinator.resolveCompletePartialSet(
      INVOCATION_ID, [1, 2], LIMIT,
    );
    const resultJson = JSON.stringify(resolved.partials);
    const published = await coordinator.publishFinalSnapshot(
      INVOCATION_ID, resultJson, resolved.witness,
    );

    t.equal(store.resultUpdateCount, 1,
      'exactly one result-row UPDATE is issued');
    t.equal(store.results[0].result_json, resultJson,
      'the result row carries the final reduced payload');
    t.equal(store.results[0].computed_at, published.computedAt,
      'the snapshot carries its publication time');
    const witness = coordinator.parseResultSnapshotWitness(
      store.results[0].source_snapshot_json, [1, 2], LIMIT,
    );
    t.equal(witness.state, CALL_CELL_REDUCE_SNAPSHOT_STATE.AVAILABLE,
      'the stored witness parses as available');
    t.same(witness.slots.map((slot) => slot.slotId), [1, 2],
      'the visible snapshot identifies its complete partial set');
    t.equal(coordinator.parseResultSnapshotWitness('', [1, 2], LIMIT).state,
      CALL_CELL_REDUCE_SNAPSHOT_STATE.UNAVAILABLE,
      'an empty witness is explicitly unavailable');
    t.equal(
      coordinator.parseResultSnapshotWitness('{invalid', [1, 2], LIMIT).state,
      CALL_CELL_REDUCE_SNAPSHOT_STATE.INVALID,
      'an unparseable witness is explicitly invalid',
    );
    store.db.close();
    t.end();
  });

test('replacement replica re-leases, recomputes, and the final snapshot ' +
  'stays exactly once visible', async (t) => {
  const nowRef = {now: 100_000};
  const {store, executeInternal} = createSqlStore();
  const coordinator = createCoordinator(executeInternal, nowRef);

  await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
    {groupKey: 'a', aggValue: 1},
  ], 100_010);
  await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
    {groupKey: 'b', aggValue: 2},
  ], 100_020);
  const first = await coordinator.resolveCompletePartialSet(
    INVOCATION_ID, [1, 2], LIMIT,
  );
  await coordinator.publishFinalSnapshot(
    INVOCATION_ID, JSON.stringify(first.partials), first.witness,
  );
  t.equal(store.resultUpdateCount, 1, 'the first snapshot is published');

  nowRef.now += LEASE_MS + 1;
  const replacementId = 'svc-reduce-r3';
  const reacquired = await coordinator.acquireReduceLease(
    INVOCATION_ID, replacementId, 2,
  );
  t.equal(reacquired.replica_id, replacementId,
    'the replacement claims the expired slot');
  t.equal(store.slots[1].partial_json, '[]',
    'the re-lease clears the predecessor partial without touching the result');
  t.equal(store.resultUpdateCount, 1,
    'no intermediate state is published during the takeover');
  t.equal(store.results[0].result_json, JSON.stringify(first.partials),
    'readers keep seeing exactly the first sealed snapshot');

  await coordinator.acquireReduceLease(INVOCATION_ID, REPLICA_ONE, 1);
  await coordinator.publishPartial(
    INVOCATION_ID, 1, REPLICA_ONE,
    partialJson([{groupKey: 'a', aggValue: 1}]), nowRef.now,
  );
  await coordinator.publishPartial(
    INVOCATION_ID, 2, replacementId,
    partialJson([{groupKey: 'b', aggValue: 7}]), nowRef.now,
  );
  const recomputed = await coordinator.resolveCompletePartialSet(
    INVOCATION_ID, [1, 2], LIMIT,
  );
  t.same(recomputed.witness.slots.map((slot) => slot.replicaId),
    [REPLICA_ONE, replacementId],
    'the recomputed witness names the replacement generation');
  await coordinator.publishFinalSnapshot(
    INVOCATION_ID, JSON.stringify(recomputed.partials),
    recomputed.witness,
  );
  t.equal(store.resultUpdateCount, 2,
    'the recomputed result is one further atomic snapshot, never a ' +
        'double-visible intermediate');
  t.equal(store.results[0].result_json,
    JSON.stringify(recomputed.partials),
    'the single visible row flips atomically to the recomputed result');
  store.db.close();
  t.end();
});

test('seedInvocation batches slot inserts, reconciles interrupted unowned seeds, and refuses ' +
  'already-owned duplicates loudly', async (t) => {
  const nowRef = {now: 10_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  const coordinator = createCoordinator(executeInternal, nowRef);
  const invocationId = 'call-invocation-seeded-1';

  const seeded = await coordinator.seedInvocation(invocationId, [1, 2]);
  t.same(seeded.slotIds, [1, 2], 'the seeded slot ids echo back sorted');
  t.equal(store.stats.writes, 2, 'batched multi-row slot INSERT + result INSERT = 2 writes');
  t.equal(store.stats.reads, 0, 'fresh seedInvocation issues 0 SELECTs');
  t.same(
    store.slots.map((slot) =>
      [slot.invocation_id, slot.slot_id, slot.replica_id,
        slot.lease_expires_at, slot.partial_json, slot.computed_at]),
    [
      [invocationId, 1, '', nowRef.now, '[]', 0],
      [invocationId, 2, '', nowRef.now, '[]', 0],
    ],
    'each expected slot starts unowned, immediately claimable at its ' +
      'seed time, and reclaim-protected for the retention window',
  );
  t.same(
    store.results.map((row) =>
      [row.result_id, row.result_json, row.computed_at]),
    [[invocationId, '', nowRef.now]],
    'the result row exists (seed-time stamped) for the final snapshot UPDATE to fill',
  );

  await coordinator.acquireReduceLease(invocationId, REPLICA_ONE, 1);
  await coordinator.publishPartial(
    invocationId, 1, REPLICA_ONE,
    partialJson([{groupKey: 'a', aggValue: 3}]), nowRef.now,
  );
  await coordinator.acquireReduceLease(invocationId, REPLICA_ONE, 2);
  await coordinator.publishPartial(
    invocationId, 2, REPLICA_ONE,
    partialJson([{groupKey: 'b', aggValue: 5}]), nowRef.now,
  );
  const gate = await coordinator.resolveCompletePartialSet(
    invocationId, [1, 2], LIMIT,
  );
  t.same(gate.partials, [['a', 3], ['b', 5]],
    'the seeded rows carry a full leased publish -> gate cycle');
  await coordinator.publishFinalSnapshot(
    invocationId, JSON.stringify(gate.partials), gate.witness,
  );
  t.equal(store.results[0].result_json, JSON.stringify(gate.partials),
    'the seeded result row receives the atomically visible snapshot');

  // Re-seeding an already-owned invocation identity fails loudly on unique constraint.
  await t.rejects(
    coordinator.seedInvocation(invocationId, [1, 2]),
    /UNIQUE|PRIMARY KEY/u,
    'reused owned invocation identity fails loudly via unique constraint',
  );

  // Interrupted seed (partial unowned slot 1 present, no result row) reconciles cleanly.
  const partialInv = 'call-invocation-interrupted-1';
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run(partialInv, 1, '', nowRef.now - 100, '[]', 0);
  nowRef.now += 50;
  await coordinator.seedInvocation(partialInv, [1, 2]);
  const recoveredSlots = store.slots.filter((row) => row.invocation_id === partialInv);
  t.equal(recoveredSlots.length, 2, 'reconciliation preserves slot 1 and inserts missing slot 2');
  t.equal(recoveredSlots[0].lease_expires_at, nowRef.now, 're-stamped unowned slot lease');

  await coordinator.seedInvocation('').then(
    () => t.fail('expected a typed refusal for a missing invocation id'),
    (error) => t.match(String(error.message), /fresh invocation id/u),
  );
  store.db.close();
  t.end();
});

test('B-R3 SQL round-trip proof: S=1 invocation uses 6 writes + 1 read (down from 9 writes + 7 reads) ' +
  'and S=4 seed uses 2 writes + 0 reads with exact telemetry attribution', async (t) => {
  const nowRef = {now: 500_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  const telemetry = createCallCellTelemetryStore();
  const rawMetrics = [];
  const coordinator = createCoordinator(executeInternal, nowRef, {
    slotCount: 5,
    onCoordinationMetric: (metric) => {
      rawMetrics.push(metric);
      telemetry.recordCoordinationMetric(metric);
    },
  });

  // Full S=1 invocation lifecycle (slot 1 = shard, slot 2 = reduce lease).
  const s1Id = 'inv-br3-s1';
  await coordinator.seedInvocation(s1Id, [1, 2]);
  await coordinator.acquireReduceLease(s1Id, REPLICA_ONE, 1);
  await coordinator.publishPartial(
    s1Id, 1, REPLICA_ONE, partialJson([{groupKey: 'k1', aggValue: 42}]), nowRef.now,
  );
  const resolved = await coordinator.resolveCompletePartialSet(s1Id, [1], LIMIT);
  await coordinator.acquireReduceLease(s1Id, REPLICA_ONE, 2);
  await coordinator.publishFinalSnapshot(s1Id, JSON.stringify(resolved.partials), resolved.witness);

  t.equal(store.stats.writes, 6, 'S=1 full invocation uses exactly 6 Raft writes (was 9)');
  t.equal(store.stats.reads, 1, 'S=1 full invocation uses exactly 1 SELECT (was 7)');
  const snap = telemetry.snapshot({includeRaftDurability: false});
  t.equal(snap.coordination.writes.seedWrites, 2);
  t.equal(snap.coordination.reads.seedReads, 0);
  t.equal(snap.coordination.writes.leaseWrites, 2);
  t.equal(snap.coordination.reads.leaseReads, 0);
  t.equal(snap.coordination.writes.publishPartialWrites, 1);
  t.equal(snap.coordination.reads.publishPartialReads, 0);
  t.equal(snap.coordination.reads.resolvePartialsReads, 1);
  t.equal(snap.coordination.writes.publishFinalWrites, 1);
  t.equal(snap.coordination.writes.totalWrites, 6);
  t.equal(snap.coordination.reads.totalReads, 1);
  t.equal(rawMetrics.filter((m) => m.op === CALL_CELL_COORDINATION_OP.WRITE).length, 6);
  t.equal(rawMetrics.filter((m) => m.op === CALL_CELL_COORDINATION_OP.READ).length, 1);
  t.equal(
    rawMetrics.filter((m) => m.phase === CALL_CELL_COORDINATION_PHASE.LEASE).length,
    2,
  );

  // S=4 seed (5 slots = 4 shards + 1 reduce lease): constant 2 writes + 0 reads.
  const writesBeforeS4 = store.stats.writes;
  const readsBeforeS4 = store.stats.reads;
  await coordinator.seedInvocation('inv-br3-s4', [1, 2, 3, 4, 5]);
  t.equal(store.stats.writes - writesBeforeS4, 2,
    'S=4 seed uses 2 writes (1 batched slot INSERT + 1 result INSERT) instead of 6');
  t.equal(store.stats.reads - readsBeforeS4, 0,
    'S=4 seed uses 0 SELECTs');
  store.db.close();
  t.end();
});

test('reclaimExpiredCoordination sweeps lapsed slots and abandoned ' +
  'results while published snapshots persist', async (t) => {
  const nowRef = {now: 100_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  const coordinator = createCoordinator(executeInternal, nowRef);
  const RETENTION_MS = 5_000;

  await coordinator.seedInvocation('call-invocation-old', [1]);
  await coordinator.acquireReduceLease('call-invocation-old',
    REPLICA_ONE, 1);
  nowRef.now += LEASE_MS + RETENTION_MS + 1;
  await coordinator.seedInvocation('call-invocation-live', [1]);
  await coordinator.acquireReduceLease('call-invocation-live',
    REPLICA_ONE, 1);
  await coordinator.publishPartial('call-invocation-live', 1, REPLICA_ONE,
    partialJson([{groupKey: 'a', aggValue: 1}]), nowRef.now);
  const gate = await coordinator.resolveCompletePartialSet(
    'call-invocation-live', [1], LIMIT);
  await coordinator.publishFinalSnapshot(
    'call-invocation-live', JSON.stringify(gate.partials), gate.witness);
  nowRef.now += LEASE_MS + RETENTION_MS + 1;

  await coordinator.reclaimExpiredCoordination(RETENTION_MS);
  t.same(store.slots, [],
    'every lapsed slot row is swept once past retention');
  t.same(
    store.results.map((row) => row.result_id),
    ['call-invocation-live'],
    'the abandoned result row is swept; the published snapshot persists',
  );
  await coordinator.reclaimExpiredCoordination(0).then(
    () => t.fail('expected the retention refusal'),
    (error) => t.match(String(error.message), /positive retention/u),
  );
  store.db.close();
  t.end();
});

test('a concurrent sweep can never reclaim another invocation\'s ' +
  'just-seeded, not-yet-leased rows', async (t) => {
  const nowRef = {now: 200_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  const coordinator = createCoordinator(executeInternal, nowRef);
  const RETENTION_MS = 5_000;

  await coordinator.seedInvocation('call-invocation-fresh', [1, 2]);
  // Another invocation sweeps immediately after the seed.
  await coordinator.reclaimExpiredCoordination(RETENTION_MS);
  t.equal(store.slots.length, 2,
    'the just-seeded rows survive the concurrent sweep');
  const acquired = await coordinator.acquireReduceLease(
    'call-invocation-fresh', REPLICA_ONE, 1);
  t.equal(Number(acquired.slot_id), 1,
    'the seeded row stays immediately claimable at its seed time');
  store.db.close();
  t.end();
});

test('resolveCompletePartialSet fails closed when merged partials across ' +
  'slots exceed limit or byteLimit', async (t) => {
  const nowRef = {now: 300_000};
  const {store, executeInternal} = createSqlStore();
  const coordinator = createCoordinator(executeInternal, nowRef);

  await leaseAndPublish(coordinator, 1, REPLICA_ONE, [
    {groupKey: KEY_A, aggValue: 1},
    {groupKey: KEY_B, aggValue: 2},
    {groupKey: KEY_C, aggValue: 3},
  ], 300_010);
  await leaseAndPublish(coordinator, 2, REPLICA_TWO, [
    {groupKey: KEY_D, aggValue: 4},
    {groupKey: KEY_E, aggValue: 5},
  ], 300_020);

  await expectReduceIncomplete(
    t,
    coordinator.resolveCompletePartialSet(INVOCATION_ID, [1, 2], LIMIT),
    CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    MSG_COMBINED_OVERFLOW_REJECTS,
  );

  await expectReduceIncomplete(
    t,
    coordinator.resolveCompletePartialSet(
      INVOCATION_ID, [1, 2], 10, SMALL_BYTE_LIMIT,
    ),
    CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    MSG_BYTE_OVERFLOW_REJECTS,
  );
  store.db.close();
  t.end();
});

test('seedInvocation handles real DistributedWriteCoordinator participant failure envelopes ' +
  'for interrupted recovery, owned duplicate refusal, and mixed transport failure', async (t) => {
  const nowRef = {now: 400_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  const distributedUniqueEnvelope = (detail) => ({
    success: false,
    errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
    error: 'Distributed operation failed due to participant failures',
    firstFailedParticipant: {
      failureCode: 'SQLITE_CONSTRAINT_UNIQUE',
      error: detail,
    },
    participantFailures: [
      {failureCode: 'SQLITE_CONSTRAINT_UNIQUE', error: detail},
    ],
  });
  let interceptMode = 'unique-envelope';
  let sawReconcileSelect = false;
  const wrappedExecute = async (sql, params) => {
    const trimmed = sql.trim();
    if (/^SELECT\b/iu.test(trimmed)) sawReconcileSelect = true;
    if (/^INSERT INTO call_cell_reduce_slots\b/iu.test(trimmed) && interceptMode !== 'passthrough') {
      try {
        return await executeInternal(sql, params);
      } catch (err) {
        if (interceptMode === 'mixed-envelope') {
          return {
            success: false,
            errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
            error: 'Distributed operation failed due to participant failures',
            firstFailedParticipant: {
              failureCode: 'SQLITE_CONSTRAINT_UNIQUE',
              error: err.message,
            },
            participantFailures: [
              {failureCode: 'SQLITE_CONSTRAINT_UNIQUE', error: err.message},
              {failureCode: 'TRANSPORT_TIMEOUT', error: 'peer timed out'},
            ],
          };
        }
        return distributedUniqueEnvelope(err.message);
      }
    }
    return executeInternal(sql, params);
  };
  const coordinator = createCoordinator(wrappedExecute, nowRef);

  // 1) Interrupted seed (slot 1 unowned): recovers through DistributedWriteCoordinator envelope.
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run('inv-dist-recover', 1, '', nowRef.now, '[]', 0);
  await coordinator.seedInvocation('inv-dist-recover', [1, 2]);
  t.same(
    store.slots.filter((row) => row.invocation_id === 'inv-dist-recover')
      .map((row) => Number(row.slot_id)),
    [1, 2],
    'interrupted unowned seed recovers missing slot 2 under DistributedWriteCoordinator envelope',
  );
  t.equal(
    store.results.filter((row) => row.result_id === 'inv-dist-recover').length,
    1,
    'result row is inserted after interrupted-seed recovery',
  );

  // 2) Owned duplicate slot: fails loudly under DistributedWriteCoordinator envelope.
  await coordinator.acquireReduceLease('inv-dist-recover', REPLICA_ONE, 1);
  await coordinator.seedInvocation('inv-dist-recover', [1, 2]).then(
    () => t.fail('owned duplicate seed must reject loudly'),
    (error) => {
      t.equal(error.code, 'DISTRIBUTED_PARTICIPANT_FAILURE');
      t.equal(error.firstFailedParticipant?.failureCode, 'SQLITE_CONSTRAINT_UNIQUE');
      t.equal(error.participantFailures?.length, 1);
    },
  );

  // 3) Mixed unique + transport failure must NOT be misclassified as unique-only reconciliation.
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run('inv-dist-mixed', 1, '', nowRef.now, '[]', 0);
  interceptMode = 'mixed-envelope';
  sawReconcileSelect = false;
  await coordinator.seedInvocation('inv-dist-mixed', [1, 2]).then(
    () => t.fail('mixed transport + unique failure must not be reconciled as unique-only'),
    (error) => {
      t.equal(error.code, 'DISTRIBUTED_PARTICIPANT_FAILURE');
      t.equal(error.participantFailures?.length, 2);
      t.equal(sawReconcileSelect, false,
        'mixed failure aborts immediately without running reconciliation SELECT');
    },
  );
  t.same(
    store.slots.filter((row) => row.invocation_id === 'inv-dist-mixed')
      .map((row) => Number(row.slot_id)),
    [1],
    'mixed failure never inserts missing slot 2 during aborted seed',
  );

  store.db.close();
  t.end();
});

test('seedInvocation issues slot and result inserts concurrently and recovers ' +
  'interrupted parallel seeds deterministically', async (t) => {
  const nowRef = {now: 600_000};
  const {store, executeInternal} = createSqlStore({empty: true});
  let inFlightInserts = 0;
  let maxConcurrentInserts = 0;
  let bothInsertsInFlight = false;
  let releaseBoth;
  const barrier = new Promise((resolve) => {
    releaseBoth = resolve;
  });

  const concurrentExecute = async (sql, params) => {
    const trimmed = sql.trim();
    const isSeedInsert =
      trimmed.startsWith(`INSERT INTO ${COORDINATION_TABLE}`) ||
      trimmed.startsWith(`INSERT INTO ${RESULT_TABLE}`);
    if (isSeedInsert) {
      inFlightInserts += 1;
      maxConcurrentInserts = Math.max(maxConcurrentInserts, inFlightInserts);
      if (inFlightInserts === 2) {
        bothInsertsInFlight = true;
        releaseBoth();
      }
      await barrier;
      try {
        return await executeInternal(sql, params);
      } finally {
        inFlightInserts -= 1;
      }
    }
    return executeInternal(sql, params);
  };

  const coordinator = createCoordinator(concurrentExecute, nowRef);
  const seeded = await coordinator.seedInvocation('inv-parallel-seed-1', [1, 2]);
  t.same(seeded.slotIds, [1, 2], 'parallel seed returns sorted slotIds');
  t.equal(bothInsertsInFlight, true,
    'both slot and result INSERTs overlap in-flight before either resolves');
  t.equal(maxConcurrentInserts, 2, 'peak in-flight seed INSERT concurrency is 2');
  t.equal(store.stats.writes, 2, 'parallel fresh seed uses exactly 2 Raft writes');
  t.equal(store.stats.reads, 0, 'parallel fresh seed uses 0 SELECTs');

  // Ordering 1 (slots committed, results failed): retry reconciles unowned slots and inserts result.
  const directCoordinator = createCoordinator(executeInternal, nowRef);
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run('inv-parallel-ord1', 1, '', nowRef.now - 100, '[]', 0);
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run('inv-parallel-ord1', 2, '', nowRef.now - 100, '[]', 0);
  nowRef.now += 25;
  await directCoordinator.seedInvocation('inv-parallel-ord1', [1, 2], {
    argumentsDigest: 'dig-ord1',
    name: 'op-a',
    recordedAtMs: nowRef.now,
    status: 'pending',
  });
  t.equal(
    store.slots.filter((row) => row.invocation_id === 'inv-parallel-ord1').length,
    2,
    'Ordering 1 recovers both unowned slots',
  );
  t.equal(
    store.results.filter((row) => row.result_id === 'inv-parallel-ord1').length,
    1,
    'Ordering 1 inserts missing result row cleanly',
  );

  // Ordering 2a (empty unkeyed result row landed, slots missing): retry inserts slots and reconciles result.
  store.db.prepare(
    `INSERT INTO ${RESULT_TABLE} ` +
    '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
  ).run('inv-parallel-ord2-unkeyed', '', nowRef.now - 100, '');
  nowRef.now += 25;
  await directCoordinator.seedInvocation('inv-parallel-ord2-unkeyed', [1, 2]);
  t.equal(
    store.slots.filter((row) => row.invocation_id === 'inv-parallel-ord2-unkeyed').length,
    2,
    'Ordering 2a inserts missing slots when recovering empty unkeyed result row',
  );
  t.equal(
    store.results.find((row) => row.result_id === 'inv-parallel-ord2-unkeyed').computed_at,
    nowRef.now,
    'Ordering 2a re-stamps unfinalized unkeyed result row',
  );

  // Ordering 2b (keyed result row with pending admissionMeta landed, partial slot 1 only):
  // retry inserts missing slot 2 and reconciles matching pending admissionMeta across updated timestamp.
  const baseMeta = {
    argumentsDigest: 'dig-ord2',
    name: 'op-b',
    pinnedBindingVersionId: 'bv-1',
    principal: 'p1',
    recordedAtMs: nowRef.now - 50,
    status: 'pending',
    tenantId: 't1',
  };
  store.db.prepare(
    `INSERT INTO ${COORDINATION_TABLE} ` +
    '(invocation_id, slot_id, replica_id, lease_expires_at, partial_json, computed_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?)',
  ).run('inv-parallel-ord2-keyed', 1, '', nowRef.now - 50, '[]', 0);
  store.db.prepare(
    `INSERT INTO ${RESULT_TABLE} ` +
    '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
  ).run('inv-parallel-ord2-keyed', '', nowRef.now - 50, JSON.stringify({admissionMeta: baseMeta}));
  nowRef.now += 50;
  const retryMeta = {...baseMeta, recordedAtMs: nowRef.now};
  await directCoordinator.seedInvocation('inv-parallel-ord2-keyed', [1, 2], retryMeta);
  t.equal(
    store.slots.filter((row) => row.invocation_id === 'inv-parallel-ord2-keyed').length,
    2,
    'Ordering 2b inserts missing slot 2 when recovering matching pending admissionMeta',
  );
  const reconciledKeyed = store.results.find((row) => row.result_id === 'inv-parallel-ord2-keyed');
  t.equal(reconciledKeyed.computed_at, nowRef.now, 'Ordering 2b re-stamps matching result row');
  t.equal(
    reconciledKeyed.source_snapshot_json,
    JSON.stringify({admissionMeta: retryMeta}),
    'Ordering 2b preserves verified pending admission witness',
  );

  // Duplicate complete seed (all slots + result already exist, even unowned) refuses loudly.
  await t.rejects(
    directCoordinator.seedInvocation('inv-parallel-ord2-keyed', [1, 2], retryMeta),
    /UNIQUE|PRIMARY KEY/u,
    'duplicate complete seed refuses loudly even before any slot is leased',
  );

  // Conflicting admissionMeta on an existing unfinalized result row refuses fail-closed without mutation.
  const conflictWitness = JSON.stringify({
    admissionMeta: {...baseMeta, argumentsDigest: 'dig-original'},
  });
  store.db.prepare(
    `INSERT INTO ${RESULT_TABLE} ` +
    '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
  ).run('inv-parallel-conflict-meta', '', nowRef.now, conflictWitness);
  await t.rejects(
    directCoordinator.seedInvocation('inv-parallel-conflict-meta', [1, 2], {
      ...baseMeta, argumentsDigest: 'dig-different',
    }),
    /UNIQUE|PRIMARY KEY/u,
    'mismatched admissionMeta on existing result row refuses fail-closed',
  );
  t.equal(
    store.results.find((row) => row.result_id === 'inv-parallel-conflict-meta').source_snapshot_json,
    conflictWitness,
    'mismatched admissionMeta leaves existing witness untouched',
  );

  // Non-pending terminal failure witness (status=failed, empty result_json) refuses fail-closed.
  const failedWitness = JSON.stringify({
    admissionMeta: {...baseMeta, status: 'failed'},
  });
  store.db.prepare(
    `INSERT INTO ${RESULT_TABLE} ` +
    '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
  ).run('inv-parallel-failed-meta', '', nowRef.now, failedWitness);
  await t.rejects(
    directCoordinator.seedInvocation('inv-parallel-failed-meta', [1, 2], baseMeta),
    /UNIQUE|PRIMARY KEY/u,
    'existing failed admissionMeta with empty result_json refuses fail-closed',
  );
  t.equal(
    store.results.find((row) => row.result_id === 'inv-parallel-failed-meta').source_snapshot_json,
    failedWitness,
    'existing failed witness stays intact',
  );

  // Already-finalized result row (non-empty result_json) is NEVER overwritten even if slots are absent.
  store.db.prepare(
    `INSERT INTO ${RESULT_TABLE} ` +
    '(result_id, result_json, computed_at, source_snapshot_json) VALUES (?, ?, ?, ?)',
  ).run('inv-parallel-finalized-result', '{"done":true}', nowRef.now, '{"schemaVersion":1}');
  await t.rejects(
    directCoordinator.seedInvocation('inv-parallel-finalized-result', [1, 2]),
    /UNIQUE|PRIMARY KEY/u,
    'already-finalized result row rejects duplicate seed loudly',
  );
  const finalizedRow = store.results.find(
    (row) => row.result_id === 'inv-parallel-finalized-result',
  );
  t.equal(finalizedRow.result_json, '{"done":true}', 'finalized snapshot stays intact');

  // Non-unique slot failure while concurrent result INSERT succeeds cleans up the orphaned result row.
  const slotFailureCoordinator = createCoordinator(async (sql, params) => {
    if (sql.trim().startsWith(`INSERT INTO ${COORDINATION_TABLE}`)) {
      return {success: false, errorCode: 'TRANSPORT_TIMEOUT', error: 'slot leader timed out'};
    }
    return executeInternal(sql, params);
  }, nowRef);
  await t.rejects(
    slotFailureCoordinator.seedInvocation('inv-parallel-slot-fail', [1, 2]),
    /slot leader timed out/u,
    'slot failure propagates its exact error',
  );
  t.equal(
    store.results.filter((row) => row.result_id === 'inv-parallel-slot-fail').length,
    0,
    'orphaned empty result row from concurrent insert is cleaned up when slot insert fails',
  );

  store.db.close();
  t.end();
});

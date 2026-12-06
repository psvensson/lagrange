import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
  CALL_CELL_REDUCE_SNAPSHOT_STATE,
  createCallCellReduceCoordinator,
} from '../../src/runtime/call-cell-reduce-coordinator.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/call-cell-routing-contract.js';

const COORDINATION_TABLE = 'call_cell_reduce_slots';
const RESULT_TABLE = 'call_cell_reduce_results';

function createDurableBackedCoordinator(options = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ${COORDINATION_TABLE} (
      invocation_id TEXT NOT NULL,
      slot_id INTEGER NOT NULL,
      replica_id TEXT NOT NULL,
      lease_expires_at INTEGER NOT NULL,
      partial_json TEXT NOT NULL,
      computed_at INTEGER NOT NULL,
      PRIMARY KEY (invocation_id, slot_id)
    );
    CREATE TABLE ${RESULT_TABLE} (
      result_id TEXT PRIMARY KEY,
      result_json TEXT NOT NULL,
      computed_at INTEGER NOT NULL,
      source_snapshot_json TEXT NOT NULL
    );
  `);
  let now = options.startNow ?? 10000;
  const sqlCalls = [];
  const metrics = [];
  const executeInternal = async (sql, params = []) => {
    sqlCalls.push({sql, params});
    const trimmed = sql.trim().toUpperCase();
    if (trimmed.startsWith('SELECT')) {
      return {success: true, results: db.prepare(sql).all(...params)};
    }
    const info = db.prepare(sql).run(...params);
    return {success: true, affectedRows: info.changes};
  };
  const coordinator = createCallCellReduceCoordinator({
    coordinationTable: COORDINATION_TABLE,
    executeInternal,
    leaseMs: options.leaseMs ?? 5000,
    ...(options.maxEphemeralInvocations === undefined ? {} :
      {maxEphemeralInvocations: options.maxEphemeralInvocations}),
    ...(options.maxPartialBytes === undefined ? {} :
      {maxPartialBytes: options.maxPartialBytes}),
    nowProvider: () => now,
    onCoordinationMetric: (metric) => metrics.push(metric),
    resultTable: RESULT_TABLE,
    slotCount: options.slotCount ?? 2,
  });
  return {
    advance: (deltaMs) => {
      now += deltaMs;
    },
    close: () => db.close(),
    coordinator,
    db,
    metrics,
    now: () => now,
    resetCounters: () => {
      sqlCalls.length = 0;
      metrics.length = 0;
    },
    sqlCalls,
  };
}

function buildPartialJson(entries) {
  return JSON.stringify(entries);
}

test('unkeyed nested #call- invocation completes end-to-end with zero SQL calls and zero telemetry SQL writes', async () => {
  const harness = createDurableBackedCoordinator({slotCount: 2});
  try {
    const nestedId = 'outer-req-1#call-1';
    const seed = await harness.coordinator.seedInvocation(nestedId, [1, 2, 3]);
    assert.deepEqual(seed.slotIds, [1, 2, 3]);

    const lease1 = await harness.coordinator.acquireReduceLease(nestedId, 'replica-a', 1);
    const lease2 = await harness.coordinator.acquireReduceLease(nestedId, 'replica-b', 2);
    assert.equal(lease1.replica_id, 'replica-a');
    assert.equal(lease2.replica_id, 'replica-b');

    await harness.coordinator.publishPartial(
      nestedId, 1, 'replica-a',
      buildPartialJson([{groupKey: 'acct-1', aggValue: {rows: 3}, shardId: 'p-1'}]),
      harness.now(),
    );
    await harness.coordinator.publishPartial(
      nestedId, 2, 'replica-b',
      buildPartialJson([{groupKey: 'acct-2', aggValue: {rows: 5}, shardId: 'p-2'}]),
      harness.now(),
    );

    const resolved = await harness.coordinator.resolveCompletePartialSet(nestedId, [1, 2], 16);
    assert.equal(resolved.complete, true);
    assert.deepEqual(resolved.partials, [
      ['acct-1', {rows: 3}],
      ['acct-2', {rows: 5}],
    ]);
    const parsedWitness = harness.coordinator.parseResultSnapshotWitness(
      resolved.witness, [1, 2], 16,
    );
    assert.equal(parsedWitness.state, CALL_CELL_REDUCE_SNAPSHOT_STATE.AVAILABLE);

    const reduceLease = await harness.coordinator.acquireReduceLease(nestedId, 'replica-r', 3);
    assert.equal(reduceLease.slot_id, 3);

    const published = await harness.coordinator.publishFinalSnapshot(
      nestedId, '{"ok":true}', resolved.witness,
    );
    assert.equal(published.computedAt, harness.now());
    assert.deepEqual(published.witness, resolved.witness);

    assert.equal(harness.sqlCalls.length, 0,
      'ephemeral nested #call- lifecycle must execute zero SQL statements');
    assert.equal(harness.metrics.length, 0,
      'ephemeral nested #call- lifecycle must record zero SQL coordination metrics');
    assert.equal(
      harness.db.prepare(`SELECT COUNT(*) AS cnt FROM ${COORDINATION_TABLE}`).get().cnt,
      0,
    );
    assert.equal(
      harness.db.prepare(`SELECT COUNT(*) AS cnt FROM ${RESULT_TABLE}`).get().cnt,
      0,
    );
  } finally {
    harness.close();
  }
});

test('ephemeral nested #call- enforces every fail-closed gating, lease, and conflict invariant', async () => {
  const harness = createDurableBackedCoordinator({
    leaseMs: 1000,
    maxPartialBytes: 128,
    slotCount: 2,
  });
  try {
    // 1. SLOT_UNAVAILABLE when another replica holds an active lease
    const idLease = 'outer-req-2#call-1';
    await harness.coordinator.seedInvocation(idLease, [1, 2]);
    await harness.coordinator.acquireReduceLease(idLease, 'replica-a', 1);
    await assert.rejects(
      () => harness.coordinator.acquireReduceLease(idLease, 'replica-b', 1),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE &&
        err.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    );
    // Same replica can renew; different replica can take over only after lease expiry
    const renewed = await harness.coordinator.acquireReduceLease(idLease, 'replica-a', 1);
    assert.equal(renewed.replica_id, 'replica-a');

    // 2. DELIVERY_CONFLICT on conflicting partial republish to same slot
    await harness.coordinator.publishPartial(
      idLease, 1, 'replica-a',
      buildPartialJson([{groupKey: 'k1', aggValue: 1}]),
      harness.now(),
    );
    // Identical idempotent replay succeeds
    await harness.coordinator.publishPartial(
      idLease, 1, 'replica-a',
      buildPartialJson([{groupKey: 'k1', aggValue: 1}]),
      harness.now(),
    );
    // Conflicting partial fails closed with DELIVERY_CONFLICT
    await assert.rejects(
      () => harness.coordinator.publishPartial(
        idLease, 1, 'replica-a',
        buildPartialJson([{groupKey: 'k1', aggValue: 2}]),
        harness.now(),
      ),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
    );

    // 3. STALE_DELIVERY when attempt < fenceAttempt
    await assert.rejects(
      () => harness.coordinator.publishPartial(
        idLease, 1, 'replica-a',
        buildPartialJson([{groupKey: 'k1', aggValue: 1}]),
        harness.now(),
        {attempt: 1, fenceAttempt: 2},
      ),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY,
    );

    // 4. SLOT_SET_INCOMPLETE when slot 2 is not published
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idLease, [1, 2], 16),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE,
    );

    // 5. Cross-slot DELIVERY_CONFLICT on conflicting deliveryId
    await harness.coordinator.acquireReduceLease(idLease, 'replica-b', 2);
    await harness.coordinator.publishPartial(
      idLease, 2, 'replica-b',
      buildPartialJson([{deliveryId: 'dup-deliv', groupKey: 'k2', aggValue: 10}]),
      harness.now(),
    );
    const idCrossConflict = 'outer-req-3#call-1';
    await harness.coordinator.seedInvocation(idCrossConflict, [1, 2]);
    await harness.coordinator.acquireReduceLease(idCrossConflict, 'replica-a', 1);
    await harness.coordinator.acquireReduceLease(idCrossConflict, 'replica-b', 2);
    await harness.coordinator.publishPartial(
      idCrossConflict, 1, 'replica-a',
      buildPartialJson([{deliveryId: 'shared-d1', groupKey: 'k', aggValue: 1}]),
      harness.now(),
    );
    await harness.coordinator.publishPartial(
      idCrossConflict, 2, 'replica-b',
      buildPartialJson([{deliveryId: 'shared-d1', groupKey: 'k', aggValue: 99}]),
      harness.now(),
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idCrossConflict, [1, 2], 16),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
    );

    // 6. PARTIAL_UNBOUNDED on count limit and byte limit
    const idBounded = 'outer-req-4#call-1';
    await harness.coordinator.seedInvocation(idBounded, [1]);
    await harness.coordinator.acquireReduceLease(idBounded, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      idBounded, 1, 'replica-a',
      buildPartialJson([
        {groupKey: 'a', aggValue: 1},
        {groupKey: 'b', aggValue: 2},
      ]),
      harness.now(),
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idBounded, [1], 1),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idBounded, [1], 16, 10),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    );

    // 7. PARTIAL_INVALID on malformed JSON
    const idInvalid = 'outer-req-5#call-1';
    await harness.coordinator.seedInvocation(idInvalid, [1]);
    await harness.coordinator.acquireReduceLease(idInvalid, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      idInvalid, 1, 'replica-a', '{not-an-array}', harness.now(),
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idInvalid, [1], 16),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID,
    );

    // 8. SLOT_LEASE_EXPIRED after releaseReduceLease or clock advance past leaseMs
    const idExpired = 'outer-req-6#call-1';
    await harness.coordinator.seedInvocation(idExpired, [1]);
    await harness.coordinator.acquireReduceLease(idExpired, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      idExpired, 1, 'replica-a',
      buildPartialJson([{groupKey: 'x', aggValue: 1}]),
      harness.now(),
    );
    await harness.coordinator.releaseReduceLease(idExpired, 'replica-a', 1);
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idExpired, [1], 16),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_LEASE_EXPIRED,
    );

    // 9. PARTIAL_STALE when partial computedAt falls behind lease window after renewal
    const idStale = 'outer-req-7#call-1';
    await harness.coordinator.seedInvocation(idStale, [1]);
    await harness.coordinator.acquireReduceLease(idStale, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      idStale, 1, 'replica-a',
      buildPartialJson([{groupKey: 'x', aggValue: 1}]),
      harness.now(),
    );
    harness.advance(1500);
    await harness.coordinator.acquireReduceLease(idStale, 'replica-a', 1);
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idStale, [1], 16),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_STALE,
    );

    // 10. Predecessor partial cleared atomically on expired lease takeover
    const idTakeover = 'outer-req-8#call-1';
    await harness.coordinator.seedInvocation(idTakeover, [1]);
    await harness.coordinator.acquireReduceLease(idTakeover, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      idTakeover, 1, 'replica-a',
      buildPartialJson([{groupKey: 'old', aggValue: 1}]),
      harness.now(),
    );
    harness.advance(1200);
    await harness.coordinator.acquireReduceLease(idTakeover, 'replica-b', 1);
    await harness.coordinator.publishPartial(
      idTakeover, 1, 'replica-b',
      buildPartialJson([{groupKey: 'new', aggValue: 2}]),
      harness.now(),
    );
    const resolvedTakeover = await harness.coordinator.resolveCompletePartialSet(
      idTakeover, [1], 16,
    );
    assert.deepEqual(resolvedTakeover.partials, [['new', 2]]);

    assert.equal(harness.sqlCalls.length, 0,
      'all ephemeral fail-closed paths must execute zero SQL statements');
  } finally {
    harness.close();
  }
});

test('ephemeral store has bounded occupancy: cleans up on finalize and reclaims expired entries', async () => {
  const harness = createDurableBackedCoordinator({
    leaseMs: 1000,
    maxEphemeralInvocations: 2,
    slotCount: 1,
  });
  try {
    // Finalized entries are removed immediately so unlimited sequential calls succeed with cap=2
    for (let index = 0; index < 6; index += 1) {
      const id = `seq-req-${index}#call-1`;
      await harness.coordinator.seedInvocation(id, [1, 2]);
      await harness.coordinator.acquireReduceLease(id, 'replica-a', 1);
      await harness.coordinator.publishPartial(
        id, 1, 'replica-a',
        buildPartialJson([{groupKey: `g-${index}`, aggValue: index}]),
        harness.now(),
      );
      const {witness} = await harness.coordinator.resolveCompletePartialSet(id, [1], 16);
      await harness.coordinator.publishFinalSnapshot(id, JSON.stringify({index}), witness);
    }
    assert.equal(harness.sqlCalls.length, 0);

    // Abandoned live entries hit the bounded cap and fail closed
    await harness.coordinator.seedInvocation('abandoned-1#call-1', [1]);
    await harness.coordinator.acquireReduceLease('abandoned-1#call-1', 'replica-a', 1);
    await harness.coordinator.seedInvocation('abandoned-2#call-1', [1]);
    await harness.coordinator.acquireReduceLease('abandoned-2#call-1', 'replica-a', 1);

    await assert.rejects(
      () => harness.coordinator.seedInvocation('overflow-3#call-1', [1]),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    assert.equal(harness.sqlCalls.length, 0);

    // Once leases expire, opportunistic sweep on seedInvocation reclaims abandoned entries
    harness.advance(1500);
    await harness.coordinator.seedInvocation('recovered-1#call-1', [1]);
    await harness.coordinator.seedInvocation('recovered-2#call-1', [1]);
    assert.equal(harness.sqlCalls.length, 0);

    // Explicit reclaimExpiredCoordination also reclaims expired ephemeral entries
    harness.advance(2000);
    await harness.coordinator.reclaimExpiredCoordination(500);
    harness.resetCounters();
    await harness.coordinator.seedInvocation('post-reclaim-1#call-1', [1]);
    await harness.coordinator.seedInvocation('post-reclaim-2#call-1', [1]);
    assert.equal(harness.sqlCalls.length, 0);
  } finally {
    harness.close();
  }
});

test('top-level calls and keyed calls with admissionMeta still use durable SQL coordination', async () => {
  const harness = createDurableBackedCoordinator({slotCount: 1});
  try {
    // 1. Top-level invocation (no #call-) -> durable SQL
    const topLevelId = 'public-call-inv-1';
    await harness.coordinator.seedInvocation(topLevelId, [1, 2]);
    await harness.coordinator.acquireReduceLease(topLevelId, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      topLevelId, 1, 'replica-a',
      buildPartialJson([{groupKey: 'top', aggValue: 42}]),
      harness.now(),
    );
    const topResolved = await harness.coordinator.resolveCompletePartialSet(topLevelId, [1], 16);
    await harness.coordinator.acquireReduceLease(topLevelId, 'replica-r', 2);
    await harness.coordinator.publishFinalSnapshot(topLevelId, '{"top":42}', topResolved.witness);

    assert.ok(harness.sqlCalls.length >= 6,
      `top-level call must persist via SQL, got ${harness.sqlCalls.length}`);
    assert.ok(harness.metrics.length >= 6);
    const topRow = harness.db.prepare(
      `SELECT result_id, result_json FROM ${RESULT_TABLE} WHERE result_id = ?`,
    ).get(topLevelId);
    assert.equal(topRow.result_id, topLevelId);
    assert.equal(topRow.result_json, '{"top":42}');

    // 2. Keyed invocation carrying admissionMeta (even with #call-) -> durable SQL
    harness.resetCounters();
    const keyedId = 'outer-keyed#call-1';
    await harness.coordinator.seedInvocation(
      keyedId, [1, 2], {status: 'pending', invocationKey: 'idem-key-1'},
    );
    await harness.coordinator.acquireReduceLease(keyedId, 'replica-a', 1);
    await harness.coordinator.publishPartial(
      keyedId, 1, 'replica-a',
      buildPartialJson([{groupKey: 'keyed', aggValue: 7}]),
      harness.now(),
    );
    const keyedResolved = await harness.coordinator.resolveCompletePartialSet(keyedId, [1], 16);
    await harness.coordinator.acquireReduceLease(keyedId, 'replica-r', 2);
    await harness.coordinator.publishFinalSnapshot(keyedId, '{"keyed":7}', keyedResolved.witness);

    assert.ok(harness.sqlCalls.length >= 6,
      `keyed invocation with admissionMeta must persist via SQL, got ${harness.sqlCalls.length}`);
    const keyedRow = harness.db.prepare(
      `SELECT result_id, result_json FROM ${RESULT_TABLE} WHERE result_id = ?`,
    ).get(keyedId);
    assert.equal(keyedRow.result_id, keyedId);
    assert.equal(keyedRow.result_json, '{"keyed":7}');
  } finally {
    harness.close();
  }
});

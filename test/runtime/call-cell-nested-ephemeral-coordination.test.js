import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  authorizeEphemeralNestedRequest,
  mintEphemeralReduceToken,
} from '../../src/runtime/call-cell-ephemeral-reduce-store.js';
import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
  CALL_CELL_REDUCE_SNAPSHOT_STATE,
  createCallCellReduceCoordinator,
} from '../../src/runtime/call-cell-reduce-coordinator.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  computeResolvedPartialsDigest,
} from '../../src/service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
} from '../../src/service/call-cell-routing-contract.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {createRequestCellCallBridge} from '../../src/service/request-cell-call-bridge.js';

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

function mintAuthorizedOptions(invocationId, admissionMeta = undefined) {
  const req = {invocationId};
  authorizeEphemeralNestedRequest(req, invocationId);
  const ephemeralToken = mintEphemeralReduceToken(req, invocationId, admissionMeta);
  return ephemeralToken ? Object.freeze({ephemeralToken}) : undefined;
}

function buildPartialJson(entries) {
  return JSON.stringify(entries);
}

test('authorized nested #call- invocation completes end-to-end with zero SQL calls and zero telemetry SQL writes', async () => {
  const harness = createDurableBackedCoordinator({slotCount: 2});
  try {
    const nestedId = 'outer-req-1#call-1';
    const eph = mintAuthorizedOptions(nestedId);
    assert.ok(eph?.ephemeralToken);
    const seed = await harness.coordinator.seedInvocation(nestedId, [1, 2, 3], undefined, eph);
    assert.deepEqual(seed.slotIds, [1, 2, 3]);

    const lease1 = await harness.coordinator.acquireReduceLease(nestedId, 'replica-a', 1, eph);
    const lease2 = await harness.coordinator.acquireReduceLease(nestedId, 'replica-b', 2, eph);
    assert.equal(lease1.replica_id, 'replica-a');
    assert.equal(lease2.replica_id, 'replica-b');

    await harness.coordinator.publishPartial(
      nestedId, 1, 'replica-a',
      buildPartialJson([{groupKey: 'acct-1', aggValue: {rows: 3}, shardId: 'p-1'}]),
      harness.now(), eph,
    );
    await harness.coordinator.publishPartial(
      nestedId, 2, 'replica-b',
      buildPartialJson([{groupKey: 'acct-2', aggValue: {rows: 5}, shardId: 'p-2'}]),
      harness.now(), eph,
    );

    const resolved = await harness.coordinator.resolveCompletePartialSet(
      nestedId, [1, 2], 16, eph,
    );
    assert.equal(resolved.complete, true);
    assert.deepEqual(resolved.partials, [
      ['acct-1', {rows: 3}],
      ['acct-2', {rows: 5}],
    ]);
    const parsedWitness = harness.coordinator.parseResultSnapshotWitness(
      resolved.witness, [1, 2], 16,
    );
    assert.equal(parsedWitness.state, CALL_CELL_REDUCE_SNAPSHOT_STATE.AVAILABLE);

    const reduceLease = await harness.coordinator.acquireReduceLease(nestedId, 'replica-r', 3, eph);
    assert.equal(reduceLease.slot_id, 3);

    const published = await harness.coordinator.publishFinalSnapshot(
      nestedId, '{"ok":true}', resolved.witness, eph,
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
    const ephLease = mintAuthorizedOptions(idLease);
    await harness.coordinator.seedInvocation(idLease, [1, 2], undefined, ephLease);
    await harness.coordinator.acquireReduceLease(idLease, 'replica-a', 1, ephLease);
    await assert.rejects(
      () => harness.coordinator.acquireReduceLease(idLease, 'replica-b', 1, ephLease),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE &&
        err.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    );
    const renewed = await harness.coordinator.acquireReduceLease(
      idLease, 'replica-a', 1, ephLease,
    );
    assert.equal(renewed.replica_id, 'replica-a');

    // 2. DELIVERY_CONFLICT on conflicting partial republish to same slot
    await harness.coordinator.publishPartial(
      idLease, 1, 'replica-a',
      buildPartialJson([{groupKey: 'k1', aggValue: 1}]),
      harness.now(), ephLease,
    );
    await harness.coordinator.publishPartial(
      idLease, 1, 'replica-a',
      buildPartialJson([{groupKey: 'k1', aggValue: 1}]),
      harness.now(), ephLease,
    );
    await assert.rejects(
      () => harness.coordinator.publishPartial(
        idLease, 1, 'replica-a',
        buildPartialJson([{groupKey: 'k1', aggValue: 2}]),
        harness.now(), ephLease,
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
        {attempt: 1, fenceAttempt: 2, ephemeralToken: ephLease.ephemeralToken},
      ),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY,
    );

    // 4. SLOT_SET_INCOMPLETE when slot 2 is not published
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idLease, [1, 2], 16, ephLease),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE,
    );

    // 5. Cross-slot DELIVERY_CONFLICT on conflicting deliveryId
    const idCrossConflict = 'outer-req-3#call-1';
    const ephCross = mintAuthorizedOptions(idCrossConflict);
    await harness.coordinator.seedInvocation(idCrossConflict, [1, 2], undefined, ephCross);
    await harness.coordinator.acquireReduceLease(idCrossConflict, 'replica-a', 1, ephCross);
    await harness.coordinator.acquireReduceLease(idCrossConflict, 'replica-b', 2, ephCross);
    await harness.coordinator.publishPartial(
      idCrossConflict, 1, 'replica-a',
      buildPartialJson([{deliveryId: 'shared-d1', groupKey: 'k', aggValue: 1}]),
      harness.now(), ephCross,
    );
    await harness.coordinator.publishPartial(
      idCrossConflict, 2, 'replica-b',
      buildPartialJson([{deliveryId: 'shared-d1', groupKey: 'k', aggValue: 99}]),
      harness.now(), ephCross,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idCrossConflict, [1, 2], 16, ephCross),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
    );

    // 6. PARTIAL_UNBOUNDED on count limit and byte limit
    const idBounded = 'outer-req-4#call-1';
    const ephBounded = mintAuthorizedOptions(idBounded);
    await harness.coordinator.seedInvocation(idBounded, [1], undefined, ephBounded);
    await harness.coordinator.acquireReduceLease(idBounded, 'replica-a', 1, ephBounded);
    await harness.coordinator.publishPartial(
      idBounded, 1, 'replica-a',
      buildPartialJson([
        {groupKey: 'a', aggValue: 1},
        {groupKey: 'b', aggValue: 2},
      ]),
      harness.now(), ephBounded,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idBounded, [1], 1, ephBounded),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idBounded, [1], 16, 10, ephBounded),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
    );

    // 7. PARTIAL_INVALID on malformed JSON
    const idInvalid = 'outer-req-5#call-1';
    const ephInvalid = mintAuthorizedOptions(idInvalid);
    await harness.coordinator.seedInvocation(idInvalid, [1], undefined, ephInvalid);
    await harness.coordinator.acquireReduceLease(idInvalid, 'replica-a', 1, ephInvalid);
    await harness.coordinator.publishPartial(
      idInvalid, 1, 'replica-a', '{not-an-array}', harness.now(), ephInvalid,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idInvalid, [1], 16, ephInvalid),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_INVALID,
    );

    // 8. SLOT_LEASE_EXPIRED after releaseReduceLease
    const idExpired = 'outer-req-6#call-1';
    const ephExpired = mintAuthorizedOptions(idExpired);
    await harness.coordinator.seedInvocation(idExpired, [1], undefined, ephExpired);
    await harness.coordinator.acquireReduceLease(idExpired, 'replica-a', 1, ephExpired);
    await harness.coordinator.publishPartial(
      idExpired, 1, 'replica-a',
      buildPartialJson([{groupKey: 'x', aggValue: 1}]),
      harness.now(), ephExpired,
    );
    await harness.coordinator.releaseReduceLease(idExpired, 'replica-a', 1, ephExpired);
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idExpired, [1], 16, ephExpired),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_LEASE_EXPIRED,
    );

    // 9. PARTIAL_STALE when partial computedAt falls behind lease window after renewal
    const idStale = 'outer-req-7#call-1';
    const ephStale = mintAuthorizedOptions(idStale);
    await harness.coordinator.seedInvocation(idStale, [1], undefined, ephStale);
    await harness.coordinator.acquireReduceLease(idStale, 'replica-a', 1, ephStale);
    await harness.coordinator.publishPartial(
      idStale, 1, 'replica-a',
      buildPartialJson([{groupKey: 'x', aggValue: 1}]),
      harness.now(), ephStale,
    );
    harness.advance(1500);
    await harness.coordinator.acquireReduceLease(idStale, 'replica-a', 1, ephStale);
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(idStale, [1], 16, ephStale),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_STALE,
    );

    // 10. Predecessor partial cleared atomically on expired lease takeover
    const idTakeover = 'outer-req-8#call-1';
    const ephTakeover = mintAuthorizedOptions(idTakeover);
    await harness.coordinator.seedInvocation(idTakeover, [1], undefined, ephTakeover);
    await harness.coordinator.acquireReduceLease(idTakeover, 'replica-a', 1, ephTakeover);
    await harness.coordinator.publishPartial(
      idTakeover, 1, 'replica-a',
      buildPartialJson([{groupKey: 'old', aggValue: 1}]),
      harness.now(), ephTakeover,
    );
    harness.advance(1200);
    await harness.coordinator.acquireReduceLease(idTakeover, 'replica-b', 1, ephTakeover);
    await harness.coordinator.publishPartial(
      idTakeover, 1, 'replica-b',
      buildPartialJson([{groupKey: 'new', aggValue: 2}]),
      harness.now(), ephTakeover,
    );
    const resolvedTakeover = await harness.coordinator.resolveCompletePartialSet(
      idTakeover, [1], 16, ephTakeover,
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
    for (let index = 0; index < 6; index += 1) {
      const id = `seq-req-${index}#call-1`;
      const eph = mintAuthorizedOptions(id);
      await harness.coordinator.seedInvocation(id, [1, 2], undefined, eph);
      await harness.coordinator.acquireReduceLease(id, 'replica-a', 1, eph);
      await harness.coordinator.publishPartial(
        id, 1, 'replica-a',
        buildPartialJson([{groupKey: `g-${index}`, aggValue: index}]),
        harness.now(), eph,
      );
      const {witness} = await harness.coordinator.resolveCompletePartialSet(id, [1], 16, eph);
      await harness.coordinator.publishFinalSnapshot(id, JSON.stringify({index}), witness, eph);
    }
    assert.equal(harness.sqlCalls.length, 0);

    const ephAb1 = mintAuthorizedOptions('abandoned-1#call-1');
    const ephAb2 = mintAuthorizedOptions('abandoned-2#call-1');
    const ephOv3 = mintAuthorizedOptions('overflow-3#call-1');
    await harness.coordinator.seedInvocation('abandoned-1#call-1', [1], undefined, ephAb1);
    await harness.coordinator.acquireReduceLease('abandoned-1#call-1', 'replica-a', 1, ephAb1);
    await harness.coordinator.seedInvocation('abandoned-2#call-1', [1], undefined, ephAb2);
    await harness.coordinator.acquireReduceLease('abandoned-2#call-1', 'replica-a', 1, ephAb2);

    await assert.rejects(
      () => harness.coordinator.seedInvocation('overflow-3#call-1', [1], undefined, ephOv3),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    assert.equal(harness.sqlCalls.length, 0);

    harness.advance(1500);
    await harness.coordinator.seedInvocation(
      'recovered-1#call-1', [1], undefined, mintAuthorizedOptions('recovered-1#call-1'),
    );
    await harness.coordinator.seedInvocation(
      'recovered-2#call-1', [1], undefined, mintAuthorizedOptions('recovered-2#call-1'),
    );
    assert.equal(harness.sqlCalls.length, 0);

    harness.advance(2000);
    await harness.coordinator.reclaimExpiredCoordination(500);
    harness.resetCounters();
    await harness.coordinator.seedInvocation(
      'post-reclaim-1#call-1', [1], undefined, mintAuthorizedOptions('post-reclaim-1#call-1'),
    );
    await harness.coordinator.seedInvocation(
      'post-reclaim-2#call-1', [1], undefined, mintAuthorizedOptions('post-reclaim-2#call-1'),
    );
    assert.equal(harness.sqlCalls.length, 0);
  } finally {
    harness.close();
  }
});

test('disappearing ephemeral state NEVER falls through to durable SQL and fails closed on every operation', async () => {
  const harness = createDurableBackedCoordinator({
    leaseMs: 1000,
    maxEphemeralInvocations: 2,
    slotCount: 1,
  });
  try {
    const expiredId = 'vanished-req#call-1';
    const eph = mintAuthorizedOptions(expiredId);
    await harness.coordinator.seedInvocation(expiredId, [1, 2], undefined, eph);
    await harness.coordinator.acquireReduceLease(expiredId, 'replica-a', 1, eph);

    // Expire and evict the ephemeral entry via opportunistic sweep on a new seed.
    harness.advance(2000);
    await harness.coordinator.seedInvocation(
      'fresh-1#call-1', [1], undefined, mintAuthorizedOptions('fresh-1#call-1'),
    );
    await harness.coordinator.seedInvocation(
      'fresh-2#call-1', [1], undefined, mintAuthorizedOptions('fresh-2#call-1'),
    );
    assert.equal(harness.sqlCalls.length, 0);

    // Every single follow-up operation on the disappeared ephemeral entry must
    // execute ZERO SQL statements and fail closed cleanly.
    await assert.rejects(
      () => harness.coordinator.acquireReduceLease(expiredId, 'replica-a', 1, eph),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    await assert.rejects(
      () => harness.coordinator.publishPartial(
        expiredId, 1, 'replica-a',
        buildPartialJson([{groupKey: 'late', aggValue: 1}]),
        harness.now(), eph,
      ),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    await assert.rejects(
      () => harness.coordinator.resolveCompletePartialSet(expiredId, [1], 16, eph),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_SET_INCOMPLETE,
    );
    await assert.rejects(
      () => harness.coordinator.publishFinalSnapshot(expiredId, '{"late":1}', {}, eph),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    await assert.rejects(
      () => harness.coordinator.updateResultWitness(expiredId, {status: 'late'}, eph),
      (err) => err.code === CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE &&
        err.reason === CALL_CELL_REDUCE_INCOMPLETE_REASON.SLOT_UNAVAILABLE,
    );
    assert.deepEqual(await harness.coordinator.readSlotRows(expiredId, undefined, eph), []);
    assert.equal(await harness.coordinator.readResultRow(expiredId, undefined, eph), null);
    await harness.coordinator.releaseReduceLease(expiredId, 'replica-a', 1, eph);

    assert.equal(
      harness.sqlCalls.length,
      0,
      'disappearing ephemeral state must execute ZERO durable SQL statements',
    );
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

test('untrusted #call- strings, forged tokens, and cross-invocation tokens cannot spoof ephemeral mode', async () => {
  const harness = createDurableBackedCoordinator({slotCount: 1});
  try {
    // 1. Direct coordinator call with #call- string and NO token -> durable SQL
    const untrustedId = 'external-spoof#call-1';
    await harness.coordinator.seedInvocation(untrustedId, [1, 2]);
    assert.ok(harness.sqlCalls.length >= 2, 'untrusted #call- without token must use durable SQL');

    // 2. Forged plain-object ephemeralToken -> rejected as untrusted -> durable SQL
    harness.resetCounters();
    const forgedId = 'forged-token#call-1';
    await harness.coordinator.seedInvocation(
      forgedId, [1, 2], undefined, {ephemeralToken: {invocationId: forgedId}},
    );
    assert.ok(harness.sqlCalls.length >= 2, 'forged plain-object token must use durable SQL');

    // 3. Real token minted for invocation A cannot authorize invocation B
    harness.resetCounters();
    const tokenForA = mintAuthorizedOptions('inv-a#call-1');
    const idB = 'inv-b#call-1';
    await harness.coordinator.seedInvocation(idB, [1, 2], undefined, tokenForA);
    assert.ok(harness.sqlCalls.length >= 2, 'mismatched invocation token must use durable SQL');

    // 4. Keyed invocation carrying admissionMeta (even with authorized request) -> durable SQL
    harness.resetCounters();
    const keyedId = 'outer-keyed#call-1';
    assert.equal(
      mintAuthorizedOptions(keyedId, {status: 'pending', invocationKey: 'idem-key-1'}),
      undefined,
      'admissionMeta must prevent minting an ephemeral token',
    );
    await harness.coordinator.seedInvocation(
      keyedId, [1, 2], {status: 'pending', invocationKey: 'idem-key-1'},
    );
    assert.ok(harness.sqlCalls.length >= 2, 'keyed call with admissionMeta must use durable SQL');
  } finally {
    harness.close();
  }
});

test('CallCellInvoker trusts ephemeral mode ONLY for requests authorized by RequestCellCallBridge', async () => {
  const harness = createDurableBackedCoordinator({slotCount: 1});
  try {
    const securityContext = Object.freeze({
      authenticated: true,
      principal: 'principal-1',
      roles: Object.freeze(['reader']),
      tenantId: 'tenant-1',
    });
    const invoker = new CallCellInvoker({
      batchExecutor: {
        executeBatches: async () => ({
          batches: [{
            batchHash: 'h1',
            hostTopology: {hostNodeId: 'node-1'},
            partitionId: 'p-1',
            rows: [],
          }],
        }),
        planShards: () => ({
          shards: [{
            batchHash: 'h1',
            hostTopology: {hostNodeId: 'node-1'},
            partitionId: 'p-1',
            rows: [],
          }],
          boundParameters: {},
          parametersDigest: null,
        }),
      },
      localNodeId: 'node-1',
      nowProvider: harness.now,
      partialLimit: 16,
      partitionTopology: {
        resolveShardHost: () => ({hostNodeId: 'node-1'}),
      },
      reduceCoordinator: harness.coordinator,
      routeResolver: {
        resolve: ({invocationId, name}) => ({
          bindingVersionId: 'bv-1',
          invocationId,
          name,
          parameters: [],
          replicaId: 'replica-1',
          serviceId: 'svc-target',
          statement: 'SELECT 1',
        }),
      },
      statementAdapter: {
        invoke: async ({exportName, fusedReduce}) => {
          if (exportName === 'reduce') {
            return {componentResult: '{"score":7}', replicaId: 'replica-1'};
          }
          const partials = [{key: 'partial:acct-1', partial: '7'}];
          return {
            ...(fusedReduce ? {
              fusedReduce: {
                componentResult: '{"score":7}',
                inputPartialsDigest: computeResolvedPartialsDigest([['acct-1', 7]]),
                replicaId: 'replica-1',
                status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
              },
            } : {}),
            partials,
            replicaId: 'replica-1',
          };
        },
      },
    });

    // 1. Direct caller passing a spoofed `#call-` invocationId MUST use durable SQL
    const directResult = await invoker.invoke({
      argumentsJson: '{}',
      deadlineMs: harness.now() + 5000,
      invocationId: 'direct-spoof#call-1',
      name: 'risk-calc',
      securityContext,
    });
    assert.equal(directResult, '{"score":7}');
    assert.ok(
      harness.sqlCalls.length >= 6,
      `direct caller supplying #call- must use durable SQL, got ${harness.sqlCalls.length}`,
    );

    // 2. Authentic parent RequestCellCallBridge child call MUST execute zero SQL
    harness.resetCounters();
    const bridge = createRequestCellCallBridge({
      callCellInvoker: invoker,
      nowProvider: harness.now,
      runtimeAccessPolicyOwner: {
        getOutboundCallPolicy: async () => Object.freeze({
          calls: Object.freeze(['risk-calc']),
          status: 'resolved',
        }),
      },
    });
    const bridged = await bridge.invoke({
      argumentsJson: '{}',
      invocation: {
        deadlineMs: harness.now() + 5000,
        invocationId: 'parent-req-1',
        invocationServiceId: 'svc-parent',
        securityContext,
      },
      name: 'risk-calc',
      replicaContext: {},
    });
    assert.equal(bridged, '{"score":7}');
    assert.equal(
      harness.sqlCalls.length,
      0,
      'RequestCellCallBridge child call must coordinate ephemerally with zero SQL calls',
    );
  } finally {
    harness.close();
  }
});

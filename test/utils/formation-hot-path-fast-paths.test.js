import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  concatenateArraysByIndex,
  copyArrayByIndex,
  digest,
  serializeJsonData,
} from '../../src/utils/canonical-json-data.js';
import {
  copyDenseOwnDataArray,
  copyDenseOwnDataRecordArray,
} from '../../src/utils/strict-own-data.js';
import {ControlPlaneDiagnosticsLedger} from
  '../../src/control-plane/control-plane-diagnostics-ledger.js';
import {sqliteConnectionState} from '../../src/storage/sqlite-connection-state.js';
import {
  buildCommittedCdcOutcome,
  buildProvisionalCdcOutcome,
  cdcCommitWaitIdentity,
  durableCdcBindings,
  isCommittedCdcOutcome,
  isProvisionalCdcOutcome,
} from '../../src/cdc/cdc-delivery-outcome.js';

function withPollutedArrayIndexZero(fn) {
  const arrayPrototype = Object.getPrototypeOf([]);
  Object.defineProperty(arrayPrototype, '0', {
    configurable: true,
    set() {
      throw new Error('Array.prototype[0] setter must not be invoked');
    },
  });
  try {
    return fn();
  } finally {
    delete arrayPrototype['0'];
  }
}

test('canonical-json-data serialization, digest, and array copies stay immune to Array.prototype[0] pollution', () => {
  const payload = {
    z: 1,
    a: [{c: 'x', b: true}, null, 42],
    m: {k2: 'two', k1: 'one'},
  };
  const expectedJson = serializeJsonData(payload, {sortKeys: true});
  const expectedDigest = digest(payload);

  const observed = withPollutedArrayIndexZero(() => ({
    json: serializeJsonData(payload, {sortKeys: true}),
    sha: digest(payload),
    copied: copyArrayByIndex(['alpha', 'beta'], (item) => `${item}!`),
    concatenated: concatenateArraysByIndex(['a'], ['b', 'c']),
    emptyCopy: copyArrayByIndex([]),
  }));

  assert.equal(observed.json, expectedJson);
  assert.equal(observed.sha, expectedDigest);
  assert.deepEqual(observed.copied, ['alpha!', 'beta!']);
  assert.deepEqual(observed.concatenated, ['a', 'b', 'c']);
  assert.deepEqual(observed.emptyCopy, []);
});

test('strict-own-data dense array and record-array copies stay immune to Array.prototype[0] pollution and reject invalid inputs', () => {
  const input = [{id: 'r1', count: 1}, {id: 'r2', count: 2}];
  const observed = withPollutedArrayIndexZero(() => ({
    values: copyDenseOwnDataArray(['x', 'y']),
    records: copyDenseOwnDataRecordArray(input),
    empty: copyDenseOwnDataRecordArray([]),
  }));

  assert.deepEqual(observed.values, ['x', 'y']);
  assert.equal(observed.records.length, 2);
  assert.equal(observed.records[0].id, 'r1');
  assert.equal(observed.records[1].count, 2);
  assert.equal(Object.getPrototypeOf(observed.records[0]), null);
  assert.deepEqual(observed.empty, []);

  // Sparse arrays and getter properties must still be rejected.
  const sparse = new Array(2);
  sparse[1] = {id: 'only-one'};
  assert.equal(copyDenseOwnDataArray(sparse), null);
  assert.equal(copyDenseOwnDataRecordArray(sparse), null);
  const withGetter = {};
  Object.defineProperty(withGetter, 'id', {
    enumerable: true,
    get: () => 'trap',
  });
  assert.equal(copyDenseOwnDataRecordArray([withGetter]), null);
});

test('ControlPlaneDiagnosticsLedger preserves distinct aggregation keys and caches ISO timestamps per millisecond', () => {
  let nowMs = 1_700_000_000_123;
  const ledger = new ControlPlaneDiagnosticsLedger({
    maxEntries: 3,
    maxAggregatedKeys: 4,
    now: () => nowMs,
  });

  const e1 = ledger.append({boundary: 'read', cause: 'ok', identity: 'k1'});
  const e2 = ledger.append({boundary: 'read', cause: 'ok', identity: 'k1'});
  assert.equal(e1.recordedAt, e2.recordedAt);

  nowMs += 5;
  const e3 = ledger.append({boundary: 'read', cause: 'ok', identity: 'k2'});
  assert.notEqual(e3.recordedAt, e2.recordedAt);

  // Adding a 4th entry when maxEntries=3 must evict the duplicate 'k1' first,
  // retaining distinct keys 'k1', 'k2', 'k3'.
  nowMs += 5;
  ledger.append({boundary: 'read', cause: 'ok', identity: 'k3'});
  assert.equal(ledger.entries.length, 3);
  assert.deepEqual(
    ledger.entries.map((item) => item.identity),
    ['k1', 'k2', 'k3'],
  );

  // Adding another distinct key with no duplicates evicts the oldest entry.
  ledger.append({boundary: 'read', cause: 'ok', identity: 'k4'});
  assert.deepEqual(
    ledger.entries.map((item) => item.identity),
    ['k2', 'k3', 'k4'],
  );
  assert.equal(ledger.getLossAccounting().overwrittenEntries, 2);

  // Explicit empty/null aggregationKey in caller input must stay aligned with resolved key counts.
  const falsyKeyLedger = new ControlPlaneDiagnosticsLedger({
    maxEntries: 2,
    now: () => nowMs,
  });
  const f1 = falsyKeyLedger.append({boundary: 'read', cause: 'c', identity: 'x', aggregationKey: ''});
  const f2 = falsyKeyLedger.append({boundary: 'read', cause: 'c', identity: 'x', aggregationKey: null});
  assert.ok(f1.aggregationKey.length > 0 && f1.aggregationKey === f2.aggregationKey);
  falsyKeyLedger.append({boundary: 'read', cause: 'c', identity: 'y'});
  assert.deepEqual(
    falsyKeyLedger.entries.map((item) => item.identity),
    ['x', 'y'],
  );
});

test('sqliteConnectionState.retainedRowMemo stays scoped to open connection lifetime and clears on close', () => {
  const db = new Database(':memory:');
  const state = sqliteConnectionState(db);
  const memoA = state.retainedRowMemo('ns-a');
  const memoB = state.retainedRowMemo('ns-b');
  assert.notEqual(memoA, memoB);
  memoA.set('k1', 'v1');
  assert.equal(state.retainedRowMemo('ns-a').get('k1'), 'v1');
  db.close();
  assert.equal(state.retainedRowMemo('ns-a'), null);
  assert.equal(memoA.size, 1);
});

test('cdc-delivery-outcome precomputed digest and bindings match full computation and still reject tampered receipts', () => {
  const events = [{
    tableName: 'services',
    operation: 'UPDATE',
    data: {service_id: 's1', status: 'active'},
    timestamp: '1700000000000-0-node-1',
    sourcePartition: 'services-p1',
    eventKey: 'evt-1',
    sourceLogIndex: 5,
    sourceOrdinal: 0,
    sourceScope: 'services-p1',
  }];
  const precomputed = {
    vectorDigest: cdcCommitWaitIdentity(events),
    bindings: durableCdcBindings(events),
  };

  const committed = buildCommittedCdcOutcome(
    events, 'mg-1', {index: 10, term: 2}, precomputed,
  );
  assert.equal(isCommittedCdcOutcome(committed, events, 'mg-1', precomputed), true);
  assert.equal(isCommittedCdcOutcome(committed, events, 'mg-1'), true);

  const tampered = {
    ...committed,
    cdcCommitted: [{...committed.cdcCommitted[0], eventDigest: 'sha256:' + '0'.repeat(64)}],
  };
  assert.equal(isCommittedCdcOutcome(tampered, events, 'mg-1', precomputed), false);

  const provisional = buildProvisionalCdcOutcome(events, 50, 'mg-1', precomputed);
  assert.equal(isProvisionalCdcOutcome(provisional, events, 'mg-1', precomputed), true);
  assert.equal(isProvisionalCdcOutcome(provisional, events, 'mg-1'), true);
  assert.notEqual(
    provisional.cdcProvisional,
    precomputed.bindings,
    'provisional outcome clones bindings instead of aliasing caller array',
  );
  assert.notEqual(provisional.cdcProvisional[0], precomputed.bindings[0]);
});

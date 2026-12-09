import {test} from '../../src/test-helpers/tap.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CDC_OPERATION,
  COLUMN,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {PRESSURE_STATE, RESERVATION_STATUS} from
  '../../src/rebalancer/storage-capacity-constants.js';
import {StorageCapacityAccountingService} from
  '../../src/rebalancer/storage-capacity-accounting-service.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';

const NOW_MS = 1_000;
const NODE_A = 'node-a';
const NODE_B = 'node-b';

function createServiceFixture(options = {}) {
  const timeSource = options.timeSource ||
    new VirtualTimeSource({startMs: NOW_MS});
  const rowsByTable = new Map([
    [TABLES.NODES, options.nodes || [{
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    }]],
    [TABLES.PARTITIONS, options.partitions || []],
    [TABLES.SERVICES, options.services || []],
    [TABLES.STORAGE_RESERVATIONS, options.reservations || []],
    [TABLES.REPLICA_OPERATIONS, options.operations || []],
  ]);
  const service = new StorageCapacityAccountingService({
    clearTimeoutFn: options.clearTimeoutFn,
    now: options.now,
    setTimeoutFn: options.setTimeoutFn,
    systemTableCache: {
      getAll: (tableName) => rowsByTable.get(tableName) || [],
    },
    timeSource,
  });
  return {rowsByTable, service, timeSource};
}

function createFixture({liveOperation = false} = {}) {
  const timeSource = new VirtualTimeSource({startMs: NOW_MS});
  const reservation = {
    [COLUMN.AMPLIFICATION_FACTOR]: 1,
    [COLUMN.ESTIMATED_BYTES]: 100,
    [COLUMN.EXPIRES_AT]: NOW_MS + 5,
    [COLUMN.OPERATION_ID]: liveOperation ? 'operation-a' : null,
    [COLUMN.RESERVATION_ID]: 'reservation-a',
    [COLUMN.STATUS]: 'active',
    [COLUMN.TARGET_NODE_ID]: NODE_A,
  };
  const operation = {
    [COLUMN.OPERATION_ID]: 'operation-a',
    [COLUMN.STATUS]: 'pending',
    type: 'ADD',
    workflow_step: 'pending',
  };
  const fixture = createServiceFixture({
    operations: liveOperation ? [operation] : [],
    reservations: [reservation],
    timeSource,
  });
  return {operation, reservation, ...fixture};
}

test('capacity semantic owner rotates at reservation expiry without a write',
  (t) => {
    const fixture = createFixture();
    const changes = [];
    fixture.service.subscribeCapacitySemanticChanges(
      (change) => changes.push(change),
    );
    const before = fixture.service.getCapacitySemanticIdentity(
      NODE_A,
      NOW_MS,
    );

    t.equal(before.projection.capacity.reservedBytes, 100,
      'the active reservation is counted before its owned deadline');
    t.equal(before.projection.nextSemanticChangeAtMs, NOW_MS + 5,
      'the projection exposes the exact next capacity transition');
    t.equal(fixture.timeSource.pendingTimerCount(), 1,
      'one coalesced capacity timer is armed');
    t.equal(changes.length, 1,
      'the first projection is an observable owner baseline');

    fixture.timeSource.advance(4);
    t.equal(changes.length, 1, 'no early capacity transition fires');
    fixture.timeSource.advance(1);

    const after = fixture.service.getCapacitySemanticIdentity(
      NODE_A,
      NOW_MS + 5,
    );
    t.equal(after.projection.capacity.reservedBytes, 0,
      'the reservation expires from capacity without a row write');
    t.equal(after.generation, before.generation + 1,
      'time-only capacity movement advances the semantic generation');
    t.equal(changes.length, 2, 'the owner emits exactly one expiry change');
    t.equal(fixture.timeSource.pendingTimerCount(), 0,
      'no timer remains after the final known deadline');

    fixture.service.shutdownCapacitySemanticProjection();
    fixture.timeSource.advance(100);
    t.equal(changes.length, 2, 'shutdown fences late capacity updates');
    t.end();
  });

test('a live operation owns post-expiry capacity until it becomes terminal',
  (t) => {
    const fixture = createFixture({liveOperation: true});
    const before = fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(before.projection.capacity.reservedBytes, 100,
      'a live operation keeps its reservation counted');
    t.equal(before.projection.nextSemanticChangeAtMs, null,
      'expiry is not a semantic deadline while the operation is live');
    t.equal(fixture.timeSource.pendingTimerCount(), 0,
      'no false expiry timer is armed for live work');

    fixture.timeSource.advance(5);
    let projectionBuilds = 0;
    const build = fixture.service.buildCapacitySemanticProjection;
    fixture.service.buildCapacitySemanticProjection = function(...args) {
      projectionBuilds += 1;
      return build.apply(this, args);
    };
    fixture.operation[COLUMN.STATUS] = 'pending';
    fixture.operation.workflow_step = 'sending';
    fixture.service.recordCapacitySourceChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.UPDATE,
      fixture.operation,
      fixture.timeSource.now(),
    );

    const afterLiveProgress = fixture.service.getCapacitySemanticIdentity(
      NODE_A,
      fixture.timeSource.now(),
    );
    t.equal(projectionBuilds, 0,
      'nonterminal workflow progress does not rebuild capacity semantics');
    t.equal(afterLiveProgress.projection, before.projection,
      'nonterminal workflow progress retains capacity projection identity');

    fixture.operation[COLUMN.STATUS] = 'active';
    fixture.operation.workflow_step = 'active';
    fixture.service.recordCapacitySourceChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.UPDATE,
      fixture.operation,
      fixture.timeSource.now(),
    );

    const after = fixture.service.getCapacitySemanticIdentity(
      NODE_A,
      fixture.timeSource.now(),
    );
    t.equal(after.projection.capacity.reservedBytes, 0,
      'the terminal operation releases the already-expired reservation');
    t.equal(projectionBuilds, 1,
      'the live-to-terminal transition reprojects capacity exactly once');
    t.equal(after.generation, before.generation + 1,
      'the authoritative operation change advances capacity semantics once');
    fixture.service.shutdownCapacitySemanticProjection();
    t.end();
  });

test('capacity source changes preserve old/new attribution and cancel stale ' +
  'deadlines', (t) => {
  const reservation = {
    [COLUMN.AMPLIFICATION_FACTOR]: 1,
    [COLUMN.ESTIMATED_BYTES]: 100,
    [COLUMN.EXPIRES_AT]: NOW_MS + 5,
    [COLUMN.RESERVATION_ID]: 'reservation-a',
    [COLUMN.STATUS]: 'active',
    [COLUMN.TARGET_NODE_ID]: NODE_A,
  };
  const fixture = createServiceFixture({
    nodes: [{
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    }, {
      [COLUMN.NODE_ID]: NODE_B,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    }],
    reservations: [reservation],
  });
  fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
  fixture.service.getCapacitySemanticIdentity(NODE_B, NOW_MS);
  let projectionBuilds = 0;
  const build = fixture.service.buildCapacitySemanticProjection;
  fixture.service.buildCapacitySemanticProjection = function(...args) {
    projectionBuilds += 1;
    return build.apply(this, args);
  };
  reservation[COLUMN.TARGET_NODE_ID] = NODE_B;
  fixture.service.recordCapacitySourceChange(
    TABLES.STORAGE_RESERVATIONS,
    CDC_OPERATION.UPDATE,
    reservation,
    NOW_MS,
  );
  t.equal(projectionBuilds, 2,
    'a reservation move reprojects exactly its old and new target nodes');
  t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS)
    .projection.capacity.reservedBytes, 0);
  t.equal(fixture.service.getCapacitySemanticIdentity(NODE_B, NOW_MS)
    .projection.capacity.reservedBytes, 100);

  projectionBuilds = 0;
  fixture.rowsByTable.get(TABLES.STORAGE_RESERVATIONS).splice(0, 1);
  fixture.service.recordCapacitySourceChange(
    TABLES.STORAGE_RESERVATIONS,
    CDC_OPERATION.DELETE,
    reservation,
    NOW_MS,
  );
  t.equal(projectionBuilds, 1,
    'delete reprojects only the evicted reservation target');
  t.equal(fixture.timeSource.pendingTimerCount(), 0,
    'moving then deleting the reservation cancels its old timer');
  fixture.service.shutdownCapacitySemanticProjection();
  t.end();
});

test('a live operation cancels expiry without rotating unchanged capacity',
  (t) => {
    const fixture = createFixture();
    const before = fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    const operation = {
      [COLUMN.OPERATION_ID]: 'operation-a',
      [COLUMN.STATUS]: 'pending',
      type: 'ADD',
      workflow_step: 'pending',
    };
    fixture.reservation[COLUMN.OPERATION_ID] = 'operation-a';
    fixture.service.recordCapacitySourceChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.UPDATE,
      fixture.reservation,
      NOW_MS,
    );
    fixture.rowsByTable.get(TABLES.REPLICA_OPERATIONS).push(operation);
    fixture.service.recordCapacitySourceChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.INSERT,
      operation,
      NOW_MS,
    );
    const guarded = fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(guarded.generation, before.generation,
      'adding a live operation does not rotate unchanged byte semantics');
    t.equal(guarded.projection.nextSemanticChangeAtMs, null,
      'but it removes the no-longer-real expiry deadline');
    t.equal(fixture.timeSource.pendingTimerCount(), 0,
      'the coalesced expiry timer is cancelled');
    fixture.timeSource.advance(5);
    t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS + 5)
      .projection.capacity.reservedBytes, 100,
    'the live operation keeps capacity reserved past the former deadline');
    fixture.service.shutdownCapacitySemanticProjection();
    t.end();
  });

test('partition and service changes reproject only their joined old/new nodes',
  (t) => {
    const partitions = [{
      [COLUMN.PARTITION_ID]: 'partition-a',
      [COLUMN.SIZE_BYTES]: 100_000_000,
    }, {
      [COLUMN.PARTITION_ID]: 'partition-b',
      [COLUMN.SIZE_BYTES]: 200_000_000,
    }];
    const services = [{
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.PARTITION_ID]: 'partition-a',
      [COLUMN.SERVICE_ID]: 'service-a',
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    }, {
      [COLUMN.NODE_ID]: NODE_B,
      [COLUMN.PARTITION_ID]: 'partition-b',
      [COLUMN.SERVICE_ID]: 'service-b',
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    }];
    const fixture = createServiceFixture({
      nodes: [NODE_A, NODE_B].map((nodeId) => ({
        [COLUMN.NODE_ID]: nodeId,
        [COLUMN.STORAGE_BUDGET_BYTES]: 1_000_000_000,
      })),
      partitions,
      services,
    });
    const beforeA = fixture.service.getCapacitySemanticIdentity(NODE_A);
    const beforeB = fixture.service.getCapacitySemanticIdentity(NODE_B);
    let projectionBuilds = 0;
    const build = fixture.service.buildCapacitySemanticProjection;
    fixture.service.buildCapacitySemanticProjection = function(...args) {
      projectionBuilds++;
      return build.apply(this, args);
    };

    partitions[0][COLUMN.SIZE_BYTES] = 400_000_000;
    fixture.service.recordCapacitySourceChange(
      TABLES.PARTITIONS,
      CDC_OPERATION.UPDATE,
      partitions[0],
      NOW_MS,
    );
    t.equal(projectionBuilds, 1,
      'a partition-size change reprojects only its hosting node');
    t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A).generation,
      beforeA.generation + 1,
      'the hosting node capacity identity advances');
    t.equal(fixture.service.getCapacitySemanticIdentity(NODE_B).generation,
      beforeB.generation,
      'an unrelated partition host keeps its identity');

    projectionBuilds = 0;
    services[0][COLUMN.NODE_ID] = NODE_B;
    fixture.service.recordCapacitySourceChange(
      TABLES.SERVICES,
      CDC_OPERATION.UPDATE,
      services[0],
      NOW_MS,
    );
    t.equal(projectionBuilds, 2,
      'a service move reprojects exactly its old and new nodes');
    fixture.service.shutdownCapacitySemanticProjection();
    t.end();
  });

test('co-due expiry delivery is reentrant-safe and progresses before observer ' +
  'failure escapes', (t) => {
  const reservations = [NODE_A, NODE_B].map((nodeId) => ({
    [COLUMN.AMPLIFICATION_FACTOR]: 1,
    [COLUMN.ESTIMATED_BYTES]: 100,
    [COLUMN.EXPIRES_AT]: NOW_MS + 5,
    [COLUMN.RESERVATION_ID]: `reservation-${nodeId}`,
    [COLUMN.STATUS]: 'active',
    [COLUMN.TARGET_NODE_ID]: nodeId,
  }));
  const fixture = createServiceFixture({
    nodes: [NODE_A, NODE_B].map((nodeId) => ({
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    })),
    reservations,
  });
  const delivered = [];
  fixture.service.subscribeCapacitySemanticChanges((change) => {
    if (change.previousProjection && change.nodeId === NODE_A) {
      fixture.service.getCapacitySemanticIdentity(NODE_B, NOW_MS + 5);
      throw new Error('observer failed');
    }
  });
  fixture.service.subscribeCapacitySemanticChanges((change) => {
    if (change.previousProjection) delivered.push(change.nodeId);
  });
  const beforeA = fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
  const beforeB = fixture.service.getCapacitySemanticIdentity(NODE_B, NOW_MS);
  t.equal(fixture.timeSource.pendingTimerCount(), 1,
    'co-due nodes share one timer');
  t.throws(() => fixture.timeSource.advance(5), /observer failed/,
    'observer failure is reported after owner progress');
  t.same(delivered, [NODE_A, NODE_B],
    'reentrant change delivery remains ordered and reaches every listener');
  t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS + 5)
    .generation, beforeA.generation + 1);
  t.equal(fixture.service.getCapacitySemanticIdentity(NODE_B, NOW_MS + 5)
    .generation, beforeB.generation + 1);
  t.equal(fixture.timeSource.pendingTimerCount(), 0,
    'timer rearming completes despite the observer failure');
  fixture.service.shutdownCapacitySemanticProjection();
  t.end();
});

test('partition attribution avoids per-row property definitions while copying',
  async (t) => {
    const partition = {
      [COLUMN.PARTITION_ID]: 'ratings:p1',
      [COLUMN.TABLE_ID]: 'ratings',
    };
    const services = Array.from({length: 128}, (_unused, index) => ({
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.PARTITION_ID]: 'ratings:p1',
      [COLUMN.SERVICE_ID]: `ratings-service-${index}`,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.STATUS]: 'active',
    }));
    const rowsByTable = new Map([
      [TABLES.NODES, [{
        [COLUMN.NODE_ID]: NODE_A,
        [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
      }]],
      [TABLES.PARTITIONS, [partition]],
      [TABLES.SERVICES, services],
      [TABLES.STORAGE_RESERVATIONS, []],
      [TABLES.REPLICA_OPERATIONS, []],
    ]);
    let rowArrayDefinitions = 0;
    const originalDefineProperty = Object.defineProperty;
    const definePropertyDescriptor = Object.getOwnPropertyDescriptor(
      Object,
      'defineProperty',
    );
    originalDefineProperty(Object, 'defineProperty', {
      ...definePropertyDescriptor,
      value: (target, name, descriptor) => {
        if (Array.isArray(target)) rowArrayDefinitions += 1;
        return originalDefineProperty(target, name, descriptor);
      },
    });
    let MeasuredOwner;
    try {
      const moduleUrl = new URL(
        '../../src/rebalancer/' +
          'storage-capacity-semantic-projection-owner.js',
        import.meta.url,
      );
      moduleUrl.searchParams.set('work-count', 'shadow-row-materialization');
      ({StorageCapacitySemanticProjectionOwner: MeasuredOwner} =
        await import(moduleUrl.href));
    } finally {
      originalDefineProperty(
        Object,
        'defineProperty',
        definePropertyDescriptor,
      );
    }
    const timeSource = new VirtualTimeSource({startMs: NOW_MS});
    const owner = new MeasuredOwner({
      service: {
        buildCapacitySemanticProjection(nodeId) {
          return Object.freeze({
            capacity: Object.freeze({
              availableBytes: 1_000,
              budgetBytes: 1_000,
              nodeId,
              pressureState: 'normal',
              reservedBytes: 0,
              usedBytes: 0,
              utilizationPercent: 0,
            }),
            nextSemanticChangeAtMs: null,
          });
        },
        getSystemTableRowsSync(tableName) {
          return rowsByTable.get(tableName) || [];
        },
      },
      timeSource,
    });
    owner.getIdentity(NODE_A, NOW_MS);
    rowArrayDefinitions = 0;

    owner.recordSourceChange(
      TABLES.PARTITIONS,
      CDC_OPERATION.UPDATE,
      {...partition, state: 'active'},
      NOW_MS,
    );

    t.equal(
      rowArrayDefinitions,
      0,
      'the real partition join uses native safe materialization for shadow rows',
    );
    owner.shutdown();
    t.end();
  });

test('stale and synchronously-fired timer callbacks cannot double-transition',
  (t) => {
    const clock = {value: NOW_MS};
    const callbacks = [];
    const cleared = [];
    let unrefCalls = 0;
    const reservation = {
      [COLUMN.AMPLIFICATION_FACTOR]: 1,
      [COLUMN.ESTIMATED_BYTES]: 100,
      [COLUMN.EXPIRES_AT]: NOW_MS + 5,
      [COLUMN.RESERVATION_ID]: 'reservation-a',
      [COLUMN.STATUS]: 'active',
      [COLUMN.TARGET_NODE_ID]: NODE_A,
    };
    const fixture = createServiceFixture({
      clearTimeoutFn: (handle) => cleared.push(handle.id),
      now: () => clock.value,
      reservations: [reservation],
      setTimeoutFn: (callback) => {
        callbacks.push(callback);
        callback();
        return {
          id: callbacks.length,
          unref: () => {
            unrefCalls += 1;
            throw new Error('unref unavailable');
          },
        };
      },
    });
    const before = fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(before.projection.capacity.reservedBytes, 100);
    t.equal(callbacks.length, 1,
      'a premature synchronous callback is fenced without recursive rearm');
    t.equal(unrefCalls, 1, 'optional unref is attempted once and contained');

    reservation[COLUMN.EXPIRES_AT] = NOW_MS + 10;
    fixture.service.recordCapacitySourceChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.UPDATE,
      reservation,
      NOW_MS,
    );
    t.equal(callbacks.length, 2, 'moving the deadline installs one new timer');
    callbacks[0]();
    t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A, NOW_MS)
      .generation, before.generation,
    'the stale first callback cannot rotate capacity semantics');
    clock.value = NOW_MS + 10;
    callbacks[1]();
    const after = fixture.service.getCapacitySemanticIdentity(
      NODE_A,
      clock.value,
    );
    t.equal(after.generation, before.generation + 1,
      'the current callback transitions exactly once at the new deadline');
    callbacks[1]();
    t.equal(fixture.service.getCapacitySemanticIdentity(NODE_A, clock.value)
      .generation, after.generation,
    'a duplicate callback is fenced by timer revision');
    t.ok(cleared.length >= 1, 'the superseded timer handle is cleared');
    fixture.service.shutdownCapacitySemanticProjection();
    t.end();
  });

function createRealCacheProjectionFixture(startMs = NOW_MS, config = {}) {
  ConfigurationManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    rebalancer: {
      minimumReplicaBytes: 10,
      partitionReplicaOverheadBytes: 5,
      messageGroupReplicaOverheadBytes: 2,
      serviceReplicaOverheadBytes: 1,
      storageSoftPressurePercent: 70,
      storageHardPressurePercent: 85,
      ...config,
    },
  });
  const timeSource = new VirtualTimeSource({startMs});
  const deferred = [];
  const cache = new SystemTableCache({
    timeSource,
    scheduleCacheChangeNotification: (cb) => deferred.push(cb),
  });
  const service = new StorageCapacityAccountingService({
    systemTableCache: cache,
    timeSource,
  });
  cache.onCacheChange((tableName, operation, record) => {
    service.recordCapacitySourceChange(
      tableName,
      operation,
      record,
      timeSource.now(),
    );
  });
  const flush = () => {
    while (deferred.length > 0) deferred.shift()();
  };
  return {cache, flush, service, timeSource};
}

function measurePartitionJoinWork(unrelatedServiceCount) {
  const fixture = createRealCacheProjectionFixture(NOW_MS);
  const {cache, flush, service} = fixture;
  try {
    const replicaNodes = ['node-0', 'node-1', 'node-2'];
    for (const nodeId of replicaNodes) {
      cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
        [COLUMN.NODE_ID]: nodeId,
        [COLUMN.STORAGE_BUDGET_BYTES]: 100_000,
      });
    }
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT, {
      [COLUMN.PARTITION_ID]: 'target-p',
      [COLUMN.SIZE_BYTES]: 100,
    });
    for (let idx = 0; idx < replicaNodes.length; idx += 1) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
        [COLUMN.SERVICE_ID]: `target-svc-${idx}`,
        [COLUMN.NODE_ID]: replicaNodes[idx],
        [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
        [COLUMN.PARTITION_ID]: 'target-p',
        [COLUMN.STATUS]: 'active',
      });
    }
    for (let idx = 0; idx < unrelatedServiceCount; idx += 1) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
        [COLUMN.SERVICE_ID]: `other-svc-${idx}`,
        [COLUMN.NODE_ID]: replicaNodes[idx % replicaNodes.length],
        [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
        [COLUMN.PARTITION_ID]: `other-p-${idx % 50}`,
        [COLUMN.STATUS]: 'active',
      });
    }
    flush();
    for (const nodeId of replicaNodes) {
      service.getCapacitySemanticIdentity(nodeId, NOW_MS);
    }
    const before = service.getCapacityAccountingDiagnostics();
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
      [COLUMN.PARTITION_ID]: 'target-p',
      [COLUMN.SIZE_BYTES]: 400,
    });
    flush();
    const after = service.getCapacityAccountingDiagnostics();
    return {
      visited: after.joinServiceRowsVisited - before.joinServiceRowsVisited,
      usedNode0: service.getCapacitySemanticIdentity('node-0', NOW_MS)
        .projection.capacity.usedBytes,
    };
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
}

test('T3: partition size change visits O(fan-out) service rows independent ' +
  'of total cluster services and preserves multi-replica node associations',
(t) => {
  const small = measurePartitionJoinWork(1_000);
  const large = measurePartitionJoinWork(10_000);
  t.equal(small.visited, 3,
    '3-replica partition visits exactly 3 service rows at 1,000 unrelated');
  t.equal(large.visited, 3,
    '3-replica partition visits exactly 3 service rows at 10,000 unrelated');
  t.ok(large.usedNode0 > 0, 'affected node reflects updated partition size');

  // Row-keyed reverse index check: deleting 1 of 2 replicas on the same node
  // must retain that node's association for subsequent partition updates.
  const fixture = createRealCacheProjectionFixture(NOW_MS);
  const {cache, flush, service} = fixture;
  try {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.STORAGE_BUDGET_BYTES]: 10_000,
    });
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.INSERT, {
      [COLUMN.PARTITION_ID]: 'shared-p',
      [COLUMN.SIZE_BYTES]: 100,
    });
    for (const svcId of ['replica-1', 'replica-2']) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, {
        [COLUMN.SERVICE_ID]: svcId,
        [COLUMN.NODE_ID]: NODE_A,
        [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
        [COLUMN.PARTITION_ID]: 'shared-p',
        [COLUMN.STATUS]: 'active',
      });
    }
    flush();
    service.getCapacitySemanticIdentity(NODE_A, NOW_MS);

    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
      [COLUMN.SERVICE_ID]: 'replica-1',
    });
    flush();
    const afterDelete = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(afterDelete.projection.capacity.usedBytes, 105);

    const beforeResize = service.getCapacityAccountingDiagnostics();
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
      [COLUMN.PARTITION_ID]: 'shared-p',
      [COLUMN.SIZE_BYTES]: 500,
    });
    flush();
    const afterResize = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    const diagResize = service.getCapacityAccountingDiagnostics();
    t.equal(afterResize.projection.capacity.usedBytes, 505,
      'remaining replica on same node still attributes partition resize');
    t.equal(
      diagResize.joinServiceRowsVisited - beforeResize.joinServiceRowsVisited,
      1,
      'only the remaining 1 service row is visited after deletion',
    );
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

function measureOperationJoinWork(unrelatedReservationCount) {
  const fixture = createRealCacheProjectionFixture(NOW_MS);
  const {cache, flush, service, timeSource} = fixture;
  try {
    for (const nodeId of [NODE_A, NODE_B]) {
      cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
        [COLUMN.NODE_ID]: nodeId,
        [COLUMN.STORAGE_BUDGET_BYTES]: 100_000,
      });
    }
    cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.OPERATION_ID]: 'target-op',
        type: 'ADD',
        workflow_step: 'syncing',
        [COLUMN.STATUS]: 'syncing',
      },
    );
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'target-res-1',
        [COLUMN.TARGET_NODE_ID]: NODE_A,
        [COLUMN.OPERATION_ID]: 'target-op',
        [COLUMN.ESTIMATED_BYTES]: 250,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.EXPIRES_AT]: NOW_MS + 1,
      },
    );
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'target-res-2',
        [COLUMN.TARGET_NODE_ID]: NODE_B,
        [COLUMN.OPERATION_ID]: 'target-op',
        [COLUMN.ESTIMATED_BYTES]: 300,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.EXPIRES_AT]: NOW_MS + 1,
      },
    );
    for (let idx = 0; idx < unrelatedReservationCount; idx += 1) {
      cache.applySystemTableChange(
        TABLES.STORAGE_RESERVATIONS,
        CDC_OPERATION.INSERT,
        {
          [COLUMN.RESERVATION_ID]: `other-res-${idx}`,
          [COLUMN.TARGET_NODE_ID]: idx % 2 === 0 ? NODE_A : NODE_B,
          [COLUMN.OPERATION_ID]: `other-op-${idx % 100}`,
          [COLUMN.ESTIMATED_BYTES]: 1,
          [COLUMN.AMPLIFICATION_FACTOR]: 1,
          [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
          [COLUMN.EXPIRES_AT]: NOW_MS + 60_000,
        },
      );
    }
    flush();
    service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    service.getCapacitySemanticIdentity(NODE_B, NOW_MS);
    timeSource.advance(10);

    const before = service.getCapacityAccountingDiagnostics();
    cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.UPDATE,
      {
        [COLUMN.OPERATION_ID]: 'target-op',
        type: 'ADD',
        workflow_step: 'active',
        [COLUMN.STATUS]: 'active',
      },
    );
    flush();
    const after = service.getCapacityAccountingDiagnostics();
    return {
      visited:
        after.joinReservationRowsVisited - before.joinReservationRowsVisited,
      reservedA: service.getCapacitySemanticIdentity(NODE_A, timeSource.now())
        .projection.capacity.reservedBytes,
      reservedB: service.getCapacitySemanticIdentity(NODE_B, timeSource.now())
        .projection.capacity.reservedBytes,
    };
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
}

test('T4: operation terminal transition visits O(fan-out) reservation rows ' +
  'independent of 1,000 vs 10,000 unrelated reservations', (t) => {
  const small = measureOperationJoinWork(1_000);
  const large = measureOperationJoinWork(10_000);
  t.equal(small.visited, 2,
    '2-reservation operation visits exactly 2 rows at 1,000 unrelated');
  t.equal(large.visited, 2,
    '2-reservation operation visits exactly 2 rows at 10,000 unrelated');
  t.equal(small.reservedA, 500,
    'expired target reservation released on NODE_A');
  t.equal(large.reservedB, 5_000,
    'expired target reservation released on NODE_B');
  t.end();
});

test('T5: pressure band transitions advance both generations while ' +
  'intra-band changes advance exact generation only', (t) => {
  const fixture = createRealCacheProjectionFixture(NOW_MS);
  const {cache, flush, service} = fixture;
  try {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    });
    flush();
    const base = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(base.projection.capacity.pressureState, PRESSURE_STATE.NORMAL);

    // Intra-band change: 0% -> 40% (stays NORMAL)
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'res-band',
        [COLUMN.TARGET_NODE_ID]: NODE_A,
        [COLUMN.ESTIMATED_BYTES]: 400,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.EXPIRES_AT]: NOW_MS + 10_000,
      },
    );
    flush();
    const intra = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(intra.projection.capacity.pressureState, PRESSURE_STATE.NORMAL);
    t.equal(intra.generation, base.generation + 1,
      'intra-band change advances exact generation');
    t.equal(intra.readinessGeneration, base.readinessGeneration,
      'intra-band change does not advance readinessGeneration');

    // Cross normal -> soft (75%)
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.UPDATE,
      {
        [COLUMN.RESERVATION_ID]: 'res-band',
        [COLUMN.ESTIMATED_BYTES]: 750,
      },
    );
    flush();
    const soft = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(soft.projection.capacity.pressureState, PRESSURE_STATE.SOFT);
    t.equal(soft.generation, intra.generation + 1,
      'normal -> soft advances exact generation');
    t.equal(soft.readinessGeneration, intra.readinessGeneration + 1,
      'normal -> soft advances readinessGeneration');

    // Cross soft -> hard (90%)
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.UPDATE,
      {
        [COLUMN.RESERVATION_ID]: 'res-band',
        [COLUMN.ESTIMATED_BYTES]: 900,
      },
    );
    flush();
    const hard = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(hard.projection.capacity.pressureState, PRESSURE_STATE.HARD);
    t.equal(hard.generation, soft.generation + 1,
      'soft -> hard advances exact generation');
    t.equal(hard.readinessGeneration, soft.readinessGeneration + 1,
      'soft -> hard advances readinessGeneration');
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

test('T6: real SystemTableCache time-only expiry rebuilds reserved domain ' +
  'only and live-op deadline cancellation preserves both generations', (t) => {
  const fixture = createRealCacheProjectionFixture(NOW_MS);
  const {cache, flush, service, timeSource} = fixture;
  try {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
      [COLUMN.NODE_ID]: NODE_A,
      [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
    });
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'res-exp',
        [COLUMN.TARGET_NODE_ID]: NODE_A,
        [COLUMN.ESTIMATED_BYTES]: 100,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.OPERATION_ID]: 'op-guard',
        [COLUMN.EXPIRES_AT]: NOW_MS + 10,
      },
    );
    flush();
    const before = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(before.projection.nextSemanticChangeAtMs, NOW_MS + 10);

    // Attach live operation before expiry: cancels deadline, keeps generations.
    cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.OPERATION_ID]: 'op-guard',
        type: 'ADD',
        workflow_step: 'pending',
        [COLUMN.STATUS]: 'pending',
      },
    );
    flush();
    const guarded = service.getCapacitySemanticIdentity(NODE_A, NOW_MS);
    t.equal(guarded.generation, before.generation,
      'deadline cancellation does not advance exact generation');
    t.equal(guarded.readinessGeneration, before.readinessGeneration,
      'deadline cancellation does not advance readinessGeneration');
    t.equal(guarded.projection.nextSemanticChangeAtMs, null,
      'live operation removes pending expiry deadline');
    t.equal(timeSource.pendingTimerCount(), 0,
      'pending expiry timer is cancelled');

    // Advance past expiry: live operation retains reserved capacity.
    timeSource.advance(15);
    const postExpiryLive = service.getCapacitySemanticIdentity(
      NODE_A,
      timeSource.now(),
    );
    t.equal(postExpiryLive.projection.capacity.reservedBytes, 100,
      'live operation keeps reservation counted past expiry');

    // Add an unguarded expiring reservation and verify component-only expiry.
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'res-unguarded',
        [COLUMN.TARGET_NODE_ID]: NODE_A,
        [COLUMN.ESTIMATED_BYTES]: 200,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.EXPIRES_AT]: timeSource.now() + 5,
      },
    );
    flush();
    const armed = service.getCapacitySemanticIdentity(NODE_A, timeSource.now());
    t.equal(armed.projection.capacity.reservedBytes, 300);
    const beforeExpiryDiag = service.getCapacityAccountingDiagnostics();
    timeSource.advance(5);
    const expired = service.getCapacitySemanticIdentity(
      NODE_A,
      timeSource.now(),
    );
    const afterExpiryDiag = service.getCapacityAccountingDiagnostics();
    t.equal(expired.projection.capacity.reservedBytes, 100,
      'unguarded reservation expires while live-op reservation stays counted');
    t.equal(
      afterExpiryDiag.aggregateFullRebuilds -
        beforeExpiryDiag.aggregateFullRebuilds,
      0,
      'time-only expiry performs zero full aggregate rebuilds',
    );
    t.equal(
      afterExpiryDiag.aggregateComponentRebuilds -
        beforeExpiryDiag.aggregateComponentRebuilds,
      1,
      'time-only expiry performs one reserved-domain component rebuild',
    );
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

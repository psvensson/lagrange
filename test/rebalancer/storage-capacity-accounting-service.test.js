/**
 * Tests for StorageCapacityAccountingService.
 * Requirements: 2.2, 2.3, 2.4, 8.1
 */

import {test} from '../../src/test-helpers/tap.js';
import fc from 'fast-check';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {
  COLUMN,
  NUM,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {
  PRESSURE_STATE,
  RESERVATION_STATUS,
  STORAGE_CAPACITY_DEFAULT,
  STORAGE_CAPACITY_ERROR_MSG,
} from '../../src/rebalancer/storage-capacity-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  isTerminalReplicaOperationRecord,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  StorageCapacityAccountingService,
} from '../../src/rebalancer/storage-capacity-accounting-service.js';

function initializeConfig(overrides = {}) {
  ConfigurationManager.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({
    rebalancer: {
      minimumReplicaBytes: NUM.TEN,
      partitionReplicaOverheadBytes: NUM.FIVE,
      messageGroupReplicaOverheadBytes: 2,
      serviceReplicaOverheadBytes: 1,
      ...overrides,
    },
  });
}

function insertRow(cache, tableName, row) {
  cache.applySystemTableChange(
    tableName,
    CDC_OPERATION.INSERT,
    row,
  );
}

// --- estimateReplicaBytes ---

test('estimateReplicaBytes - applies minimum, overhead, and amplification',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.PARTITION,
      sizeBytes: 1,
      amplificationFactor: 2,
    });

    // min(1, 10) = 10, + overhead 5 = 15, * 2 = 30
    const expected = Math.ceil(
      (Math.max(1, NUM.TEN) + NUM.FIVE) * 2,
    );
    t.equal(estimate, expected);
    t.end();
  });

test('estimateReplicaBytes - uses payload when larger than minimum',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.PARTITION,
      sizeBytes: NUM.HUNDRED,
    });

    // max(100, 10) = 100, + overhead 5 = 105, * 1 = 105
    t.equal(estimate, NUM.HUNDRED + NUM.FIVE);
    t.end();
  });

test('estimateReplicaBytes - message group overhead',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.MESSAGE_GROUP,
      sizeBytes: 0,
    });

    // max(0, 10) = 10, + overhead 2 = 12
    t.equal(estimate, NUM.TEN + 2);
    t.end();
  });

test('estimateReplicaBytes - wasm service overhead',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.WASM_SERVICE,
      sizeBytes: 0,
    });

    // max(0, 10) = 10, + overhead 1 = 11
    t.equal(estimate, NUM.TEN + 1);
    t.end();
  });

test('estimateReplicaBytes - invalid sizeBytes defaults to zero',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.PARTITION,
      sizeBytes: NaN,
    });

    // max(0, 10) = 10, + overhead 5 = 15
    t.equal(estimate, NUM.TEN + NUM.FIVE);
    t.end();
  });

test('getCapacitySnapshotForNodeSync derives capacity from cache-backed tables',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-sync',
      [COLUMN.STORAGE_BUDGET_BYTES]: 1000,
      [COLUMN.STATUS]: 'active',
    });
    insertRow(cache, TABLES.PARTITIONS, {
      [COLUMN.PARTITION_ID]: 'part-1',
      [COLUMN.SIZE_BYTES]: 100,
    });
    insertRow(cache, TABLES.SERVICES, {
      [COLUMN.SERVICE_ID]: 'svc-sync',
      [COLUMN.NODE_ID]: 'node-sync',
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: 'part-1',
      [COLUMN.STATUS]: 'active',
    });

    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });

    const snapshot = service.getCapacitySnapshotForNodeSync('node-sync');

    t.equal(snapshot.nodeId, 'node-sync');
    t.equal(snapshot.budgetBytes, 1000);
    t.equal(snapshot.pressureState, PRESSURE_STATE.NORMAL);
    t.ok(snapshot.budgetBytes > 0,
      'sync capacity snapshot should derive a positive budget from cached capacity');
    t.end();
  });

test('estimateReplicaBytes - negative sizeBytes defaults to zero',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.PARTITION,
      sizeBytes: -1,
    });

    // max(0, 10) = 10, + overhead 5 = 15
    t.equal(estimate, NUM.TEN + NUM.FIVE);
    t.end();
  });

test('estimateReplicaBytes - invalid amplification defaults to 1',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const estimate = service.estimateReplicaBytes({
      entityType: SERVICE_TYPE.PARTITION,
      sizeBytes: NUM.TEN,
      amplificationFactor: -1,
    });

    // max(10, 10) = 10, + overhead 5 = 15, * 1 = 15
    t.equal(estimate, NUM.TEN + NUM.FIVE);
    t.end();
  });

// --- getPressureState ---

test('getPressureState - normal when utilization below soft threshold',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    // Default soft = 70%, so 50/100 = 50% -> normal
    const state = service.getPressureState(NUM.FIVE * NUM.TEN, NUM.HUNDRED);
    t.equal(state, PRESSURE_STATE.NORMAL);
    t.end();
  });

test('getPressureState - soft when at soft threshold',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    // 70/100 = 70% = soft threshold
    const allocated = STORAGE_CAPACITY_DEFAULT.SOFT_PRESSURE_PERCENT;
    const state = service.getPressureState(allocated, NUM.HUNDRED);
    t.equal(state, PRESSURE_STATE.SOFT);
    t.end();
  });

test('getPressureState - hard when at hard threshold',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    // 85/100 = 85% = hard threshold
    const allocated = STORAGE_CAPACITY_DEFAULT.HARD_PRESSURE_PERCENT;
    const state = service.getPressureState(allocated, NUM.HUNDRED);
    t.equal(state, PRESSURE_STATE.HARD);
    t.end();
  });

test('getPressureState - exhausted at 100%',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const state = service.getPressureState(NUM.HUNDRED, NUM.HUNDRED);
    t.equal(state, PRESSURE_STATE.EXHAUSTED);
    t.end();
  });

test('getPressureState - exhausted when budget is null',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const state = service.getPressureState(NUM.TEN, null);
    t.equal(state, PRESSURE_STATE.EXHAUSTED);
    t.end();
  });

test('getPressureState - exhausted when budget is zero',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const state = service.getPressureState(0, 0);
    t.equal(state, PRESSURE_STATE.EXHAUSTED);
    t.end();
  });

// --- getCapacitySnapshots ---

test('getCapacitySnapshots - returns empty for no nodes',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    const snapshots = await service.getCapacitySnapshots();
    t.equal(snapshots.length, 0);
    t.end();
  });

test('getCapacitySnapshots - computes full snapshot with all entity types',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    const nodeId = 'node-1';
    const partitionId = 'partition-1';
    const now = Date.now();

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.HUNDRED,
    });
    insertRow(cache, TABLES.PARTITIONS, {
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.SIZE_BYTES]: NUM.FOUR * NUM.TEN,
    });
    insertRow(cache, TABLES.SERVICES, {
      [COLUMN.SERVICE_ID]: 'svc-1',
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
    });
    insertRow(cache, TABLES.SERVICES, {
      [COLUMN.SERVICE_ID]: 'svc-2',
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.MESSAGE_GROUP,
      [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
    });
    insertRow(cache, TABLES.SERVICES, {
      [COLUMN.SERVICE_ID]: 'svc-3',
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.WASM_SERVICE,
      [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
    });
    insertRow(cache, TABLES.STORAGE_RESERVATIONS, {
      [COLUMN.RESERVATION_ID]: 'res-1',
      [COLUMN.TARGET_NODE_ID]: nodeId,
      [COLUMN.ESTIMATED_BYTES]: NUM.TEN,
      [COLUMN.AMPLIFICATION_FACTOR]: 2,
      [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
      [COLUMN.EXPIRES_AT]: now + NUM.THOUSAND,
    });

    const snapshots = await service.getCapacitySnapshots();
    t.equal(snapshots.length, 1);

    const snapshot = snapshots[0];
    // partition: max(40, 10) + 5 = 45
    // message_group: max(0, 10) + 2 = 12
    // wasm_service: max(0, 10) + 1 = 11
    const expectedUsed = 45 + 12 + 11;
    const expectedReserved = Math.ceil(NUM.TEN * 2);
    const expectedAvailable = NUM.HUNDRED - (expectedUsed + expectedReserved);

    t.equal(snapshot.usedBytes, expectedUsed);
    t.equal(snapshot.reservedBytes, expectedReserved);
    t.equal(snapshot.availableBytes, expectedAvailable);
    t.equal(snapshot.pressureState, PRESSURE_STATE.HARD);
    t.end();
  });

test('getCapacitySnapshots - excludes removed services from used bytes',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.THOUSAND,
    });
    insertRow(cache, TABLES.PARTITIONS, {
      [COLUMN.PARTITION_ID]: 'p-1',
      [COLUMN.SIZE_BYTES]: NUM.HUNDRED,
    });
    insertRow(cache, TABLES.SERVICES, {
      [COLUMN.SERVICE_ID]: 'svc-removed',
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: 'p-1',
      [COLUMN.STATUS]: ReplicaStatus.REMOVED,
    });

    const snapshots = await service.getCapacitySnapshots();
    t.equal(snapshots[0].usedBytes, 0);
    t.end();
  });

test('getCapacitySnapshots - excludes expired reservations',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.THOUSAND,
    });
    insertRow(cache, TABLES.STORAGE_RESERVATIONS, {
      [COLUMN.RESERVATION_ID]: 'res-expired',
      [COLUMN.TARGET_NODE_ID]: 'node-1',
      [COLUMN.ESTIMATED_BYTES]: NUM.HUNDRED,
      [COLUMN.AMPLIFICATION_FACTOR]: 1,
      [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
      [COLUMN.EXPIRES_AT]: 1,
    });

    const snapshots = await service.getCapacitySnapshots();
    t.equal(snapshots[0].reservedBytes, 0);
    t.end();
  });

test('getCapacitySnapshots - excludes released reservations',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.THOUSAND,
    });
    insertRow(cache, TABLES.STORAGE_RESERVATIONS, {
      [COLUMN.RESERVATION_ID]: 'res-released',
      [COLUMN.TARGET_NODE_ID]: 'node-1',
      [COLUMN.ESTIMATED_BYTES]: NUM.HUNDRED,
      [COLUMN.AMPLIFICATION_FACTOR]: 1,
      [COLUMN.STATUS]: RESERVATION_STATUS.RELEASED,
      [COLUMN.EXPIRES_AT]: Date.now() + NUM.THOUSAND,
    });

    const snapshots = await service.getCapacitySnapshots();
    t.equal(snapshots[0].reservedBytes, 0);
    t.end();
  });

// --- getCapacitySnapshotForNode ---

test('getCapacitySnapshotForNode - returns null for missing nodeId',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    const snapshot = await service.getCapacitySnapshotForNode(null);
    t.equal(snapshot, null);
    t.end();
  });

test('getCapacitySnapshotForNode - returns null for unknown node',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    const snapshot = await service.getCapacitySnapshotForNode('no-such-node');
    t.equal(snapshot, null);
    t.end();
  });

test('getCapacitySnapshotForNode - returns snapshot for known node',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.THOUSAND,
    });

    const snapshot = await service.getCapacitySnapshotForNode('node-1');
    t.equal(snapshot.nodeId, 'node-1');
    t.equal(snapshot.budgetBytes, NUM.THOUSAND);
    t.equal(snapshot.usedBytes, 0);
    t.equal(snapshot.reservedBytes, 0);
    t.equal(snapshot.availableBytes, NUM.THOUSAND);
    t.equal(snapshot.pressureState, PRESSURE_STATE.NORMAL);
    t.end();
  });

// --- buildSnapshot edge cases ---

test('buildSnapshot - node without budget returns exhausted',
  async (t) => {
    initializeConfig();
    const cache = new SystemTableCache();
    const service = new StorageCapacityAccountingService({
      systemTableCache: cache,
    });
    service.initialize({systemTableCache: cache});

    insertRow(cache, TABLES.NODES, {
      [COLUMN.NODE_ID]: 'node-no-budget',
    });

    const snapshots = await service.getCapacitySnapshots();
    const snapshot = snapshots[0];
    t.equal(snapshot.budgetBytes, null);
    t.equal(snapshot.availableBytes, 0);
    t.equal(snapshot.pressureState, PRESSURE_STATE.EXHAUSTED);
    t.end();
  });

// --- ensureDataSource ---

test('ensureDataSource - throws when no data source provided',
  async (t) => {
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    t.throws(
      () => service.initialize({}),
      {message: STORAGE_CAPACITY_ERROR_MSG.ACCOUNTING_SOURCE_REQUIRED},
    );
    t.end();
  });

// --- configurable thresholds ---

test('getPressureState - respects custom thresholds',
  async (t) => {
    initializeConfig({
      storageSoftPressurePercent: 50,
      storageHardPressurePercent: 60,
    });

    const service = new StorageCapacityAccountingService();

    // 55% should be soft with custom thresholds (50 soft, 60 hard)
    const state = service.getPressureState(55, NUM.HUNDRED);
    t.equal(state, PRESSURE_STATE.SOFT);
    t.end();
  });

// --- Property-based tests ---

test('PBT: available = budget - used - reserved (accounting invariant)',
  async (t) => {
    /**
     * Validates: Requirements 2.3
     *
     * The accounting invariant: available bytes must equal
     * budget minus used minus reserved, clamped to zero.
     */
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    fc.assert(
      fc.property(
        fc.nat({max: 10000}),
        fc.nat({max: 5000}),
        fc.nat({max: 5000}),
        (budget, used, reserved) => {
          const snapshot = service.buildSnapshot(
            {[COLUMN.NODE_ID]: 'n', [COLUMN.STORAGE_BUDGET_BYTES]: budget},
            used,
            reserved,
          );

          if (budget <= 0) {
            return snapshot.availableBytes === 0;
          }

          const expectedAvailable = Math.max(
            0,
            Math.floor(budget) - (used + reserved),
          );
          return snapshot.availableBytes === expectedAvailable;
        },
      ),
      {numRuns: 10},
    );
    t.pass('Accounting invariant holds');
    t.end();
  });

test('PBT: pressure state is monotonic with utilization',
  async (t) => {
    /**
     * Validates: Requirements 8.1
     *
     * As utilization increases, pressure state must not decrease.
     * Order: normal < soft < hard < exhausted.
     */
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const stateOrder = {
      [PRESSURE_STATE.NORMAL]: 0,
      [PRESSURE_STATE.SOFT]: 1,
      [PRESSURE_STATE.HARD]: 2,
      [PRESSURE_STATE.EXHAUSTED]: NUM.THREE,
    };

    fc.assert(
      fc.property(
        fc.nat({max: 10000}),
        fc.nat({max: 10000}),
        (allocLow, delta) => {
          const budget = NUM.THOUSAND * NUM.TEN;
          const allocHigh = allocLow + delta;

          const stateLow = service.getPressureState(allocLow, budget);
          const stateHigh = service.getPressureState(allocHigh, budget);

          return stateOrder[stateHigh] >= stateOrder[stateLow];
        },
      ),
      {numRuns: 10},
    );
    t.pass('Pressure state monotonicity holds');
    t.end();
  });

test('PBT: estimateReplicaBytes always >= minimumReplicaBytes + overhead',
  async (t) => {
    /**
     * Validates: Requirements 2.4
     *
     * Estimation must always include at least the minimum replica
     * bytes plus entity-type overhead.
     */
    initializeConfig();
    const service = new StorageCapacityAccountingService();

    const entityTypes = [
      SERVICE_TYPE.PARTITION,
      SERVICE_TYPE.MESSAGE_GROUP,
      SERVICE_TYPE.WASM_SERVICE,
    ];

    fc.assert(
      fc.property(
        fc.nat({max: 100000}),
        fc.constantFrom(...entityTypes),
        (sizeBytes, entityType) => {
          const estimate = service.estimateReplicaBytes({
            entityType,
            sizeBytes,
          });
          const minPayload = service.minimumReplicaBytes;
          const overhead = service.getOverheadBytes(entityType);
          return estimate >= minPayload + overhead;
        },
      ),
      {numRuns: 10},
    );
    t.pass('Estimation floor invariant holds');
    t.end();
  });

test('getCapacitySnapshots - SQL fallback uses injected control-plane ' +
  'system-table gateway', async (t) => {
  initializeConfig();

  const gatewayCalls = [];
  const gatewayRows = {
    [TABLES.NODES]: [{
      [COLUMN.NODE_ID]: 'node-gateway',
      [COLUMN.STORAGE_BUDGET_BYTES]: NUM.HUNDRED,
    }],
    [TABLES.PARTITIONS]: [],
    [TABLES.SERVICES]: [],
    [TABLES.STORAGE_RESERVATIONS]: [],
  };
  const service = new StorageCapacityAccountingService({
    controlPlaneSystemTableGateway: {
      async readRows(tableName, sql) {
        gatewayCalls.push({tableName, sql});
        return {
          success: true,
          rows: gatewayRows[tableName] || [],
        };
      },
    },
    sqlQueryEngine: {
      async executeQuery() {
        throw new Error('raw SQL path should not be used');
      },
    },
  });
  service.initialize();

  const snapshots = await service.getCapacitySnapshots();

  t.equal(snapshots.length, 1, 'gateway rows should build a snapshot');
  t.same(
    gatewayCalls.map((call) => call.tableName),
    [
      TABLES.NODES,
      TABLES.PARTITIONS,
      TABLES.SERVICES,
      TABLES.STORAGE_RESERVATIONS,
      // Live-operation consult (finding 4): expiry-aware accounting reads
      // replica_operations to keep a live operation's reservation counted.
      TABLES.REPLICA_OPERATIONS,
    ],
    'gateway should own fallback reads for storage accounting',
  );
});

// --- Scaling Slices A-C discriminating tests (real SystemTableCache) ---

function createDeferredCacheFixture(startMs = 10_000) {
  const timeSource = new VirtualTimeSource({startMs});
  const pendingNotifications = [];
  const cache = new SystemTableCache({
    timeSource,
    scheduleCacheChangeNotification: (callback) => {
      pendingNotifications.push(callback);
    },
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
  const flushDeferred = () => {
    while (pendingNotifications.length > 0) {
      const next = pendingNotifications.shift();
      next();
    }
  };
  return {cache, flushDeferred, pendingNotifications, service, timeSource};
}

function oracleLiveOperationIds(operations) {
  const live = new Set();
  for (const op of operations) {
    if (!isTerminalReplicaOperationRecord(op) && op?.[COLUMN.OPERATION_ID]) {
      live.add(op[COLUMN.OPERATION_ID]);
    }
  }
  return live;
}

function oraclePartitionSizes(partitions) {
  const partSizes = new Map();
  for (const part of partitions) {
    const id = part?.[COLUMN.PARTITION_ID];
    if (!id) continue;
    const raw = Number(part?.[COLUMN.SIZE_BYTES]);
    partSizes.set(id, Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0);
  }
  return partSizes;
}

function oracleServiceBytes(service, svc, partSizes) {
  const rawType = svc?.[COLUMN.SERVICE_TYPE];
  const entityType = rawType || SERVICE_TYPE.PARTITION;
  const partId = svc?.[COLUMN.PARTITION_ID];
  const payload = rawType === SERVICE_TYPE.PARTITION && partId ?
    (partSizes.get(partId) || 0) : 0;
  return service.estimateReplicaBytes({entityType, sizeBytes: payload});
}

function oracleUsedBytes(service, services, partitions) {
  const partSizes = oraclePartitionSizes(partitions);
  const used = new Map();
  for (const svc of services) {
    const nodeId = svc?.[COLUMN.NODE_ID];
    if (!nodeId || !service.shouldCountService(svc)) continue;
    const bytes = oracleServiceBytes(service, svc, partSizes);
    used.set(nodeId, (used.get(nodeId) || 0) + bytes);
  }
  return used;
}

function oracleActivePositiveReservation(res, nodeId) {
  if (!res || res[COLUMN.STATUS] !== RESERVATION_STATUS.ACTIVE) return null;
  if (res[COLUMN.TARGET_NODE_ID] !== nodeId) return null;
  const est = Number(res[COLUMN.ESTIMATED_BYTES]);
  if (!Number.isFinite(est) || est <= 0) return null;
  const amp = Number(res[COLUMN.AMPLIFICATION_FACTOR]);
  const mult = Number.isFinite(amp) && amp > 0 ? amp : 1;
  return {
    bytes: Math.ceil(est * mult),
    exp: Number(res[COLUMN.EXPIRES_AT]),
    opId: res[COLUMN.OPERATION_ID],
  };
}

function oracleReservationContribution(res, liveIds, nodeId, nowMs) {
  const active = oracleActivePositiveReservation(res, nodeId);
  if (!active) return null;
  const live = Boolean(active.opId && liveIds.has(active.opId));
  if (!live && Number.isFinite(active.exp) && active.exp <= nowMs) {
    return null;
  }
  const deadline = !live && Number.isSafeInteger(active.exp) &&
    active.exp > nowMs ? active.exp : null;
  return {bytes: active.bytes, deadline};
}

function oracleReservedForNode(reservations, liveIds, nodeId, nowMs) {
  let reservedBytes = 0;
  let nextSemanticChangeAtMs = null;
  for (const res of reservations) {
    const item = oracleReservationContribution(res, liveIds, nodeId, nowMs);
    if (!item) continue;
    reservedBytes += item.bytes;
    if (item.deadline !== null &&
        (nextSemanticChangeAtMs === null ||
          item.deadline < nextSemanticChangeAtMs)) {
      nextSemanticChangeAtMs = item.deadline;
    }
  }
  return {nextSemanticChangeAtMs, reservedBytes};
}

function computeOracleProjection(cache, service, nodeId, nowMs) {
  const nodes = cache.getAll(TABLES.NODES);
  const node = nodes.find((row) => row?.[COLUMN.NODE_ID] === nodeId) || null;
  if (!node) {
    return {capacity: null, nextSemanticChangeAtMs: null};
  }
  const partitions = cache.getAll(TABLES.PARTITIONS);
  const services = cache.getAll(TABLES.SERVICES);
  const reservations = cache.getAll(TABLES.STORAGE_RESERVATIONS);
  const operations = cache.getAll(TABLES.REPLICA_OPERATIONS);
  const usedByNode = oracleUsedBytes(service, services, partitions);
  const liveIds = oracleLiveOperationIds(operations);
  const reserved = oracleReservedForNode(reservations, liveIds, nodeId, nowMs);
  return {
    capacity: service.buildSnapshot(
      node,
      usedByNode.get(nodeId) || 0,
      reserved.reservedBytes,
    ),
    nextSemanticChangeAtMs: reserved.nextSemanticChangeAtMs,
  };
}

function seedBaselineCluster(cache, nowMs) {
  insertRow(cache, TABLES.NODES, {
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.STORAGE_BUDGET_BYTES]: 10_000,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 60_000,
    [COLUMN.STATUS]: 'active',
  });
  insertRow(cache, TABLES.PARTITIONS, {
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.SIZE_BYTES]: 200,
    [COLUMN.LEADER_NODE_ID]: 'node-1',
  });
  insertRow(cache, TABLES.SERVICES, {
    [COLUMN.SERVICE_ID]: 'svc-1',
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
  });
  insertRow(cache, TABLES.REPLICA_OPERATIONS, {
    [COLUMN.OPERATION_ID]: 'op-1',
    type: 'ADD',
    workflow_step: 'pending',
    [COLUMN.STATUS]: ReplicaStatus.PENDING,
  });
}

test('T1: 1,000 capacity-neutral heartbeats and metadata updates perform ' +
  'zero aggregate rebuilds and zero generation advances', (t) => {
  initializeConfig();
  const fixture = createDeferredCacheFixture(10_000);
  try {
    seedBaselineCluster(fixture.cache, 10_000);
    fixture.flushDeferred();
    const initial = fixture.service.getCapacitySemanticIdentity('node-1', 10_000);
    const before = fixture.service.getCapacityAccountingDiagnostics();

    for (let index = 1; index <= 1_000; index += 1) {
      fixture.cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPDATE, {
        [COLUMN.NODE_ID]: 'node-1',
        [COLUMN.LAST_HEARTBEAT]: 10_000 + index,
        [COLUMN.READY_LEASE_EXPIRES_AT]: 70_000 + index,
      });
    }
    fixture.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
      [COLUMN.PARTITION_ID]: 'p-1',
      [COLUMN.LEADER_NODE_ID]: 'node-2',
    });
    fixture.cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.UPDATE,
      {
        [COLUMN.OPERATION_ID]: 'op-1',
        type: 'ADD',
        workflow_step: 'syncing',
        [COLUMN.STATUS]: ReplicaStatus.SYNCING,
      },
    );
    fixture.flushDeferred();

    const syncSnap = fixture.service.getCapacitySnapshotForNodeSync(
      'node-1',
      10_000,
    );
    const afterIdentity = fixture.service.getCapacitySemanticIdentity(
      'node-1',
      10_000,
    );
    const after = fixture.service.getCapacityAccountingDiagnostics();

    t.equal(after.aggregateFullRebuilds - before.aggregateFullRebuilds, 0,
      'zero full aggregate rebuilds after 1,000 heartbeats and no-ops');
    t.equal(
      after.aggregateComponentRebuilds - before.aggregateComponentRebuilds,
      0,
      'zero component rebuilds after 1,000 heartbeats and no-ops',
    );
    t.equal(after.projectionBuilds - before.projectionBuilds, 0,
      'zero projection builds on semantic no-ops');
    t.equal(after.sourceSemanticNoops - before.sourceSemanticNoops, 1_002,
      'all 1,000 heartbeats + leader change + nonterminal progress classified');
    t.equal(afterIdentity.generation, initial.generation,
      'exact capacity generation does not advance');
    t.equal(afterIdentity.readinessGeneration, initial.readinessGeneration,
      'readiness capacity generation does not advance');
    t.same(syncSnap, initial.projection.capacity,
      'sync snapshot remains exact after semantic no-ops');
  } finally {
    fixture.service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

test('T2: 100 nodes x 10,000 reservations warm aggregate performs zero ' +
  'per-node reservation deadline scans', (t) => {
  initializeConfig();
  const fixture = createDeferredCacheFixture(20_000);
  try {
    const nodeCount = 100;
    const reservationCount = 10_000;
    for (let nodeIdx = 0; nodeIdx < nodeCount; nodeIdx += 1) {
      insertRow(fixture.cache, TABLES.NODES, {
        [COLUMN.NODE_ID]: `node-${nodeIdx}`,
        [COLUMN.STORAGE_BUDGET_BYTES]: 1_000_000,
      });
    }
    insertRow(fixture.cache, TABLES.REPLICA_OPERATIONS, {
      [COLUMN.OPERATION_ID]: 'op-live',
      type: 'ADD',
      workflow_step: 'syncing',
      [COLUMN.STATUS]: ReplicaStatus.SYNCING,
    });
    for (let resIdx = 0; resIdx < reservationCount; resIdx += 1) {
      const nodeIdx = resIdx % nodeCount;
      const isLive = resIdx < nodeCount;
      insertRow(fixture.cache, TABLES.STORAGE_RESERVATIONS, {
        [COLUMN.RESERVATION_ID]: `res-${resIdx}`,
        [COLUMN.TARGET_NODE_ID]: `node-${nodeIdx}`,
        [COLUMN.ESTIMATED_BYTES]: 10,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.OPERATION_ID]: isLive ? 'op-live' : null,
        [COLUMN.EXPIRES_AT]: isLive ? 20_001 : 20_050 + resIdx,
      });
    }
    fixture.flushDeferred();

    const first = fixture.service.buildCapacitySemanticProjection(
      'node-0',
      20_000,
    );
    const afterWarmup = fixture.service.getCapacityAccountingDiagnostics();
    t.equal(afterWarmup.aggregateFullRebuilds, 1,
      'cold build performs exactly one full aggregate pass');
    t.equal(afterWarmup.deadlineReservationRowsVisited, 0,
      'precomputed per-node deadlines visit zero extra reservation rows');
    t.equal(first.nextSemanticChangeAtMs, 20_050 + nodeCount,
      'live-operation reservation does not produce a false earliest deadline');

    for (let nodeIdx = 0; nodeIdx < nodeCount; nodeIdx += 1) {
      const nodeId = `node-${nodeIdx}`;
      const proj = fixture.service.buildCapacitySemanticProjection(
        nodeId,
        20_000,
      );
      t.equal(proj.capacity.reservedBytes, 1_000,
        `${nodeId} reserved bytes match 100 x 10`);
      t.equal(proj.nextSemanticChangeAtMs, 20_050 + nodeCount + nodeIdx,
        `${nodeId} earliest non-live deadline matches exact O(1) map`);
    }
    const absent = fixture.service.buildCapacitySemanticProjection(
      'node-missing',
      20_000,
    );
    t.equal(absent.capacity, null, 'absent node has null capacity snapshot');
    t.equal(absent.nextSemanticChangeAtMs, null,
      'absent node skips deadline lookup cleanly');

    const afterAll = fixture.service.getCapacityAccountingDiagnostics();
    t.equal(afterAll.aggregateFullRebuilds, 1,
      'warm projections across all 100 nodes cause zero extra rebuilds');
    t.equal(afterAll.deadlineReservationRowsVisited, 0,
      'zero reservation deadline scans across all 100 nodes');
    t.equal(afterAll.aggregateCacheHits, nodeCount + 1,
      'every warm node and absent-node lookup hits the aggregate cache');
  } finally {
    fixture.service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

test('T7: apply-time vs deferred gap matches full-scan oracle before ' +
  'deferred notifications fire and survives cache.clear() gaps', (t) => {
  initializeConfig();
  const fixture = createDeferredCacheFixture(30_000);
  const {cache, service} = fixture;
  const assertMatchesOracle = (nodeId, label) => {
    const nowMs = fixture.timeSource.now();
    const expected = computeOracleProjection(cache, service, nodeId, nowMs);
    const syncSnap = service.getCapacitySnapshotForNodeSync(nodeId, nowMs);
    const proj = service.buildCapacitySemanticProjection(nodeId, nowMs);
    const identity = service.getCapacitySemanticIdentity(nodeId, nowMs);
    t.same(syncSnap, expected.capacity, `${label}: sync snapshot exact`);
    t.same(proj.capacity, expected.capacity, `${label}: projection exact`);
    t.equal(proj.nextSemanticChangeAtMs, expected.nextSemanticChangeAtMs,
      `${label}: projection deadline exact`);
    t.same(identity.projection.capacity, expected.capacity,
      `${label}: semantic identity exact before deferred notification`);
    t.equal(
      identity.projection.nextSemanticChangeAtMs,
      expected.nextSemanticChangeAtMs,
      `${label}: semantic identity deadline exact before deferred`,
    );
  };
  try {
    seedBaselineCluster(cache, 30_000);
    fixture.flushDeferred();
    assertMatchesOracle('node-1', 'baseline');

    // Mutation 1: budget change (NOT flushed yet!)
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPDATE, {
      [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STORAGE_BUDGET_BYTES]: 2_000,
    });
    t.ok(fixture.pendingNotifications.length > 0,
      'deferred notification is still queued');
    assertMatchesOracle('node-1', 'nodes budget apply-gap');

    // Mutation 2: partition size change (NOT flushed yet!)
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
      [COLUMN.PARTITION_ID]: 'p-1',
      [COLUMN.SIZE_BYTES]: 500,
    });
    assertMatchesOracle('node-1', 'partitions size apply-gap');

    // Mutation 3: reservation insert backed by live op-1, already past expiry
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.INSERT,
      {
        [COLUMN.RESERVATION_ID]: 'res-gap',
        [COLUMN.TARGET_NODE_ID]: 'node-1',
        [COLUMN.ESTIMATED_BYTES]: 300,
        [COLUMN.AMPLIFICATION_FACTOR]: 1,
        [COLUMN.STATUS]: RESERVATION_STATUS.ACTIVE,
        [COLUMN.OPERATION_ID]: 'op-1',
        [COLUMN.EXPIRES_AT]: 29_000,
      },
    );
    assertMatchesOracle('node-1', 'reservation apply-gap');

    // Mutation 4: op-1 transitions to terminal (NOT flushed yet!)
    cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.UPDATE,
      {
        [COLUMN.OPERATION_ID]: 'op-1',
        type: 'ADD',
        workflow_step: 'active',
        [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
      },
    );
    assertMatchesOracle('node-1', 'operation terminal apply-gap');

    const genBeforeFlush = service.getCapacitySemanticIdentity('node-1', 30_000)
      .generation;
    fixture.flushDeferred();
    const genAfterFlush = service.getCapacitySemanticIdentity('node-1', 30_000)
      .generation;
    t.equal(genAfterFlush, genBeforeFlush,
      'deferred replay of already-observed apply changes does not double-bump');

    // Mutation 5: cache.clear() bumps table versions without apply listeners
    const beforeClear = service.getCapacityAccountingDiagnostics();
    cache.clear();
    assertMatchesOracle('node-1', 'after cache.clear() revision gap');
    const afterClear = service.getCapacityAccountingDiagnostics();
    t.ok(
      afterClear.sourceRevisionGapRebuilds >
        beforeClear.sourceRevisionGapRebuilds,
      'cache.clear() version gap is detected and counted',
    );
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

test('T8: cache replacement with identical raw mutation counters never ' +
  'reuses stale totals', (t) => {
  initializeConfig();
  const timeSource = new VirtualTimeSource({startMs: 40_000});
  const cacheA = new SystemTableCache({timeSource});
  const cacheB = new SystemTableCache({timeSource});
  insertRow(cacheA, TABLES.NODES, {
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.STORAGE_BUDGET_BYTES]: 1_000,
  });
  insertRow(cacheA, TABLES.PARTITIONS, {
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.SIZE_BYTES]: 100,
  });
  insertRow(cacheA, TABLES.SERVICES, {
    [COLUMN.SERVICE_ID]: 'svc-1',
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
  });

  // Identical table mutation versions (1,1,1,0,0), completely different rows.
  insertRow(cacheB, TABLES.NODES, {
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.STORAGE_BUDGET_BYTES]: 5_000,
  });
  insertRow(cacheB, TABLES.PARTITIONS, {
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.SIZE_BYTES]: 600,
  });
  insertRow(cacheB, TABLES.SERVICES, {
    [COLUMN.SERVICE_ID]: 'svc-1',
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
  });

  const service = new StorageCapacityAccountingService({
    systemTableCache: cacheA,
    timeSource,
  });
  try {
    const snapA = service.getCapacitySnapshotForNodeSync('node-1', 40_000);
    const idA = service.getCapacitySemanticIdentity('node-1', 40_000);
    t.equal(snapA.budgetBytes, 1_000);
    t.equal(snapA.usedBytes, 105);
    t.ok(service._syncCapacityState !== null, 'state cached for cacheA');

    service.initialize({systemTableCache: cacheB});
    const snapB = service.getCapacitySnapshotForNodeSync('node-1', 40_000);
    const idB = service.getCapacitySemanticIdentity('node-1', 40_000);
    t.equal(snapB.budgetBytes, 5_000,
      'initialize(cacheB) cannot reuse cacheA budget despite identical stamps');
    t.equal(snapB.usedBytes, 605,
      'initialize(cacheB) cannot reuse cacheA usedBytes');
    t.equal(idB.projection.capacity.usedBytes, 605,
      'semantic projection updates immediately on cache swap');
    t.ok(idB.generation > idA.generation,
      'semantic generation advances across cache swap');

    // Direct property swap without initialize() must also never reuse totals.
    service.systemTableCache = cacheA;
    const snapBack = service.getCapacitySnapshotForNodeSync('node-1', 40_000);
    const idBack = service.getCapacitySemanticIdentity('node-1', 40_000);
    t.equal(snapBack.budgetBytes, 1_000,
      'direct cache replacement cannot reuse cacheB totals');
    t.equal(idBack.projection.capacity.usedBytes, 105,
      'direct cache replacement updates semantic identity');
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

test('T9: initialize() config threshold and overhead changes clear cached ' +
  'aggregate state and recompute immediately', (t) => {
  initializeConfig({
    minimumReplicaBytes: 10,
    partitionReplicaOverheadBytes: 5,
    storageSoftPressurePercent: 70,
    storageHardPressurePercent: 85,
  });
  const timeSource = new VirtualTimeSource({startMs: 50_000});
  const cache = new SystemTableCache({timeSource});
  insertRow(cache, TABLES.NODES, {
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.STORAGE_BUDGET_BYTES]: 100,
  });
  insertRow(cache, TABLES.PARTITIONS, {
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.SIZE_BYTES]: 50,
  });
  insertRow(cache, TABLES.SERVICES, {
    [COLUMN.SERVICE_ID]: 'svc-1',
    [COLUMN.NODE_ID]: 'node-1',
    [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    [COLUMN.PARTITION_ID]: 'p-1',
    [COLUMN.STATUS]: ReplicaStatus.ACTIVE,
  });
  const service = new StorageCapacityAccountingService({
    systemTableCache: cache,
    timeSource,
  });
  try {
    const beforeSnap = service.getCapacitySnapshotForNodeSync('node-1', 50_000);
    const beforeId = service.getCapacitySemanticIdentity('node-1', 50_000);
    t.equal(beforeSnap.usedBytes, 55);
    t.equal(beforeSnap.pressureState, PRESSURE_STATE.NORMAL);

    // Change both overhead and soft/hard thresholds, then call initialize().
    ConfigurationManager.getInstance().initialize({
      rebalancer: {
        minimumReplicaBytes: 10,
        partitionReplicaOverheadBytes: 25,
        messageGroupReplicaOverheadBytes: 2,
        serviceReplicaOverheadBytes: 1,
        storageSoftPressurePercent: 50,
        storageHardPressurePercent: 70,
      },
    });
    service.initialize({systemTableCache: cache});
    const afterSnap = service.getCapacitySnapshotForNodeSync('node-1', 50_000);
    const afterId = service.getCapacitySemanticIdentity('node-1', 50_000);
    t.equal(afterSnap.usedBytes, 75,
      'updated partition overhead recomputes usedBytes immediately');
    t.equal(afterSnap.pressureState, PRESSURE_STATE.HARD,
      'updated pressure thresholds recompute pressureState immediately');
    t.equal(afterId.projection.capacity.usedBytes, 75);
    t.equal(afterId.projection.capacity.pressureState, PRESSURE_STATE.HARD);
    t.ok(afterId.generation > beforeId.generation,
      'config change advances exact generation');
    t.ok(afterId.readinessGeneration > beforeId.readinessGeneration,
      'pressure band change advances readiness generation');
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

function createSeededRng(seed) {
  let state = seed >>> 0;
  return (modulus) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % modulus;
  };
}

function applyDifferentialNodeStep(cache, pick, nowMs) {
  const nodeId = `node-${pick(5)}`;
  const mode = pick(4);
  if (mode === 0) {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPDATE, {
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.LAST_HEARTBEAT]: nowMs,
      [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 60_000,
    });
    return;
  }
  if (mode === 1) {
    const budgets = [0, 500, 1_500, 5_000];
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.UPSERT, {
      [COLUMN.NODE_ID]: nodeId,
      [COLUMN.STORAGE_BUDGET_BYTES]: budgets[pick(budgets.length)],
      [COLUMN.LAST_HEARTBEAT]: nowMs,
    });
    return;
  }
  if (mode === 2) {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.DELETE, {
      [COLUMN.NODE_ID]: nodeId,
    });
    return;
  }
  cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.STORAGE_BUDGET_BYTES]: 2_000,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
  });
}

function applyDifferentialPartitionOrServiceStep(cache, pick, step) {
  if (pick(2) === 0) {
    const partId = `part-${pick(6)}`;
    const mode = pick(3);
    if (mode === 0) {
      cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPDATE, {
        [COLUMN.PARTITION_ID]: partId,
        [COLUMN.LEADER_NODE_ID]: `node-${pick(5)}`,
      });
    } else if (mode === 1) {
      cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.UPSERT, {
        [COLUMN.PARTITION_ID]: partId,
        [COLUMN.SIZE_BYTES]: pick(5) * 100,
      });
    } else {
      cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATION.DELETE, {
        [COLUMN.PARTITION_ID]: partId,
      });
    }
    return;
  }
  const svcId = `svc-${pick(12)}`;
  if (pick(4) === 0) {
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, {
      [COLUMN.SERVICE_ID]: svcId,
    });
    return;
  }
  const statuses = [
    ReplicaStatus.PENDING,
    ReplicaStatus.ACTIVE,
    ReplicaStatus.REMOVED,
  ];
  const types = [
    SERVICE_TYPE.PARTITION,
    SERVICE_TYPE.MESSAGE_GROUP,
    SERVICE_TYPE.WASM_SERVICE,
  ];
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPSERT, {
    [COLUMN.SERVICE_ID]: svcId,
    [COLUMN.NODE_ID]: `node-${pick(5)}`,
    [COLUMN.SERVICE_TYPE]: types[pick(types.length)],
    [COLUMN.PARTITION_ID]: `part-${pick(6)}`,
    [COLUMN.STATUS]: statuses[pick(statuses.length)],
    [COLUMN.UPDATED_AT]: step,
  });
}

function applyDifferentialReservationOrOpStep(cache, pick, nowMs) {
  if (pick(2) === 0) {
    const resId = `res-${pick(12)}`;
    if (pick(4) === 0) {
      cache.applySystemTableChange(
        TABLES.STORAGE_RESERVATIONS,
        CDC_OPERATION.DELETE,
        {[COLUMN.RESERVATION_ID]: resId},
      );
      return;
    }
    const statuses = [
      RESERVATION_STATUS.ACTIVE,
      RESERVATION_STATUS.ACTIVE,
      RESERVATION_STATUS.RELEASED,
      RESERVATION_STATUS.EXPIRED,
    ];
    cache.applySystemTableChange(
      TABLES.STORAGE_RESERVATIONS,
      CDC_OPERATION.UPSERT,
      {
        [COLUMN.RESERVATION_ID]: resId,
        [COLUMN.TARGET_NODE_ID]: `node-${pick(5)}`,
        [COLUMN.ESTIMATED_BYTES]: pick(4) * 150,
        [COLUMN.AMPLIFICATION_FACTOR]: 1 + pick(2),
        [COLUMN.STATUS]: statuses[pick(statuses.length)],
        [COLUMN.OPERATION_ID]: pick(3) === 0 ? null : `op-${pick(5)}`,
        [COLUMN.EXPIRES_AT]: nowMs + (pick(7) - 2) * 5,
      },
    );
    return;
  }
  const opId = `op-${pick(5)}`;
  if (pick(5) === 0) {
    cache.applySystemTableChange(
      TABLES.REPLICA_OPERATIONS,
      CDC_OPERATION.DELETE,
      {[COLUMN.OPERATION_ID]: opId},
    );
    return;
  }
  const steps = ['pending', 'sending', 'syncing', 'active', 'failed'];
  const workflowStep = steps[pick(steps.length)];
  const statusMap = {
    pending: ReplicaStatus.PENDING,
    sending: ReplicaStatus.PENDING,
    syncing: ReplicaStatus.SYNCING,
    active: ReplicaStatus.ACTIVE,
    failed: ReplicaStatus.FAILED,
  };
  cache.applySystemTableChange(TABLES.REPLICA_OPERATIONS, CDC_OPERATION.UPSERT, {
    [COLUMN.OPERATION_ID]: opId,
    type: 'ADD',
    workflow_step: workflowStep,
    [COLUMN.STATUS]: statusMap[workflowStep],
  });
}

test('T11: 1,000-step deterministic differential mutation replay matches ' +
  'full-scan reference oracle with zero divergences', (t) => {
  initializeConfig();
  const fixture = createDeferredCacheFixture(100_000);
  const {cache, service, timeSource} = fixture;
  const pick = createSeededRng(20261209);
  const nodeIds = ['node-0', 'node-1', 'node-2', 'node-3', 'node-4'];
  let comparisons = 0;
  let divergences = 0;
  try {
    for (const nodeId of nodeIds) {
      insertRow(cache, TABLES.NODES, {
        [COLUMN.NODE_ID]: nodeId,
        [COLUMN.STORAGE_BUDGET_BYTES]: 2_000,
        [COLUMN.LAST_HEARTBEAT]: timeSource.now(),
      });
    }
    fixture.flushDeferred();

    for (let step = 1; step <= 1_000; step += 1) {
      const action = pick(10);
      if (action < 3) {
        applyDifferentialNodeStep(cache, pick, timeSource.now());
      } else if (action < 6) {
        applyDifferentialPartitionOrServiceStep(cache, pick, step);
      } else if (action < 9) {
        applyDifferentialReservationOrOpStep(cache, pick, timeSource.now());
      } else if (step % 250 === 0) {
        cache.clear();
      } else {
        timeSource.advance(5);
      }
      if (step % 3 === 0) fixture.flushDeferred();

      const nowMs = timeSource.now();
      for (const nodeId of nodeIds) {
        const expected = computeOracleProjection(cache, service, nodeId, nowMs);
        const actualSnap = service.getCapacitySnapshotForNodeSync(nodeId, nowMs);
        const actualIdentity = service.getCapacitySemanticIdentity(nodeId, nowMs);
        comparisons += 1;
        const snapMatch =
          JSON.stringify(actualSnap) === JSON.stringify(expected.capacity);
        const idMatch =
          JSON.stringify(actualIdentity.projection.capacity) ===
            JSON.stringify(expected.capacity) &&
          actualIdentity.projection.nextSemanticChangeAtMs ===
            expected.nextSemanticChangeAtMs;
        if (!snapMatch || !idMatch) {
          divergences += 1;
        }
      }
    }
    t.equal(comparisons, 5_000,
      'compared all 5 nodes across all 1,000 deterministic steps');
    t.equal(divergences, 0,
      'zero divergences against clean full-scan reference oracle');
    const diagnostics = service.getCapacityAccountingDiagnostics();
    t.equal(diagnostics.deadlineReservationRowsVisited, 0,
      'differential replay performs zero per-node reservation deadline scans');
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
  t.end();
});

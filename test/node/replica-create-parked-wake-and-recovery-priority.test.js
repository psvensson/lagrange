/**
 * Measured RED -> GREEN witness for Bug C:
 * 1. retainCreateReadinessWake tolerates work.service === null, never fires
 *    spurious readiness wakes while waitingForReadiness === false, prevents
 *    duplicate listeners on re-attach, and wakes immediately on terminal
 *    REPLICA_OPERATIONS / SERVICES cache updates.
 * 2. A real ReplicaHandler CREATE_REPLICA worker parked during
 *    PARTICIPANT_RELEASE (work.retained === true, work.waitingForReadiness === false)
 *    attaches retainCreateReadinessWake and wakes immediately when a terminal
 *    FAILED REPLICA_OPERATIONS cache update arrives.
 * 3. recoverRetainedCreateAdmissionRows processes rows holding active local
 *    inProgressOperations claims BEFORE historical non-claimed rows and
 *    verifies requireCurrentBootIncarnation ONCE per scan while failing closed
 *    when boot authority is unavailable.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COLUMN,
  SERVICE_STATUS,
  TABLES,
} from '../../src/constants/index.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  PARTICIPANT_RELEASE_ACTION,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  CREATE_ADMISSION_STATE,
} from '../../src/node/replica-create-admission-state.js';
import {
  ReplicaCreateAdmissionOwner,
} from '../../src/node/replica-create-admission-owner.js';
import {
  recoverRetainedCreateAdmissionRows,
} from '../../src/node/replica-create-admission-retained-recovery.js';
import {
  retainCreateReadinessWake,
} from '../../src/node/replica-handler-create-work.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  createHandlerFixture,
  operationRow,
  sqlOperationsAuthority,
  targetLifecycle,
  waitForPhysicalStart,
} from '../test-helpers/replica-create-admission-recovery-fixture.js';

const NODE_ID = 'node-bug-c';
const PARTITION_ID = 'sql_transactions-p1';
const BOOT_INCARNATION = 3;

function createEventCache() {
  const listeners = new Set();
  const tables = new Map();
  return {
    get(tableName, key) {
      return tables.get(tableName)?.get(key) ?? null;
    },
    set(tableName, key, row) {
      let map = tables.get(tableName);
      if (!map) {
        map = new Map();
        tables.set(tableName, map);
      }
      map.set(key, row);
      for (const fn of [...listeners]) fn(tableName, 'UPDATE', row);
    },
    onCacheChange(fn) {
      listeners.add(fn);
    },
    offCacheChange(fn) {
      listeners.delete(fn);
    },
    listenerCount() {
      return listeners.size;
    },
  };
}

function makeRetainedRow(operationId, overrides = {}) {
  return {
    operation_id: operationId,
    entity_type: 'partition',
    entity_id: PARTITION_ID,
    partition_id: PARTITION_ID,
    replica_id: `replace-${operationId}`,
    target_node_id: NODE_ID,
    type: 'REPLACE',
    status: 'creating',
    workflow_step: 'CREATING',
    create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED,
    create_admission_token: `tok-${operationId}`,
    create_admission_replica_created_at: 1000,
    create_admission_attempt_token: `att-${operationId}`,
    create_admission_attempt_seq: 1,
    create_admission_owner_incarnation: BOOT_INCARNATION,
    ...overrides,
  };
}

test('Bug C1a: retainCreateReadinessWake tolerates null service, prevents duplicate ' +
  'listeners, suppresses non-readiness wakes, and wakes immediately on terminal updates', () => {
  const cache = createEventCache();
  let rearmCount = 0;
  const tracker = {operationId: 'op-null-svc', retainedActivation: null};
  const handler = {
    nodeId: NODE_ID,
    shuttingDown: false,
    systemTableCache: cache,
    inProgressOperations: new Map([['op-null-svc', tracker]]),
    localServices: {subscribeServiceChanges: () => () => {}},
    consensusEvents: {subscribe: () => () => {}},
    getTrackedService: () => null,
    replicaCreateAdmissionRecoveryRearmOwner: {
      current: () => false,
      arm: () => {
        rearmCount += 1;
      },
    },
  };
  const work = {
    operationId: 'op-null-svc',
    replicaId: 'replace-null-svc',
    partitionId: PARTITION_ID,
    service: null,
    tracker,
    retained: true,
    waitingForReadiness: false,
    voterReadinessRequired: false,
    createAdmissionEvidence: {
      replicaCreatedAt: 1000,
      attemptToken: 'att-null-svc',
      ownerIncarnation: BOOT_INCARNATION,
    },
    stopReadinessWake: null,
  };
  tracker.retainedActivation = {work};

  retainCreateReadinessWake(handler, work);
  retainCreateReadinessWake(handler, work);
  assert.equal(cache.listenerCount(), 1, 're-attaching must replace previous listener without leaking');
  assert.equal(rearmCount, 0, 'attaching wake to non-terminal parked work must not spuriously rearm');

  cache.set(TABLES.SERVICES, 'replace-null-svc', {
    [COLUMN.SERVICE_ID]: 'replace-null-svc',
    [COLUMN.PARTITION_ID]: PARTITION_ID,
    [COLUMN.STATUS]: ReplicaStatus.SYNCING,
    created_at: 1000,
    create_attempt_token: 'att-null-svc',
  });
  assert.equal(rearmCount, 0, 'non-terminal SYNCING update must not spuriously wake parked work');

  cache.set(TABLES.REPLICA_OPERATIONS, 'op-null-svc', {
    operation_id: 'op-null-svc',
    partition_id: PARTITION_ID,
    replica_id: 'replace-null-svc',
    status: ReplicaStatus.FAILED,
    workflow_step: 'FAILED',
    completed_at: 2000,
  });
  assert.equal(rearmCount, 1, 'terminal FAILED operation update must wake parked worker immediately');

  cache.set(TABLES.SERVICES, 'replace-null-svc', {
    [COLUMN.SERVICE_ID]: 'replace-null-svc',
    [COLUMN.PARTITION_ID]: PARTITION_ID,
    [COLUMN.STATUS]: ReplicaStatus.FAILED,
    created_at: 1000,
    create_attempt_token: 'att-null-svc',
  });
  assert.equal(rearmCount, 2, 'terminal FAILED service update must wake parked worker immediately');

  work.stopReadinessWake?.();
  assert.equal(cache.listenerCount(), 0, 'stopReadinessWake removes cache listener cleanly');
});

test('Bug C1b: real ReplicaHandler CREATE_REPLICA parked in PARTICIPANT_RELEASE ' +
  '(waitingForReadiness=false) wakes immediately on terminal FAILED operation update',
async () => {
  const row = operationRow();
  const clock = new VirtualTimeSource({startMs: 1000});
  const fixture = await createHandlerFixture({
    row,
    targetRow: targetLifecycle(row),
    timeSource: clock,
    authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
  });
  const {handler, authority, cache} = fixture;
  handler.syncTimeoutMs = 20;
  let rearmCount = 0;
  const rearmOwner = handler.replicaCreateAdmissionRecoveryRearmOwner;
  const origArm = rearmOwner.arm.bind(rearmOwner);
  rearmOwner.arm = (callback, delayMs) => {
    rearmCount += 1;
    return origArm(callback, delayMs);
  };
  const deliverOrig = handler.messageRouter.deliver.bind(handler.messageRouter);
  handler.messageRouter.deliver = async (address, payload, options) => {
    if (payload?.action === PARTICIPANT_RELEASE_ACTION.RELEASE) {
      clock.advance(25);
      return buildDeliveryEnvelope({acknowledged: false, error: 'release unavailable'});
    }
    return deliverOrig(address, payload, options);
  };

  handler.initialize();
  await handler.awaitReplicaCreateAdmissionRecoveryBarrier();
  await waitForPhysicalStart(fixture);
  const worker = Promise.all([...handler.operationTasks]);
  try {
    fixture.releaseFactory();
    await worker;
    const tracker = handler.inProgressOperations.get(row.operation_id);
    assert.ok(tracker?.retainedActivation, 'CREATE_REPLICA must be parked in retainedActivation');
    const parkedWork = tracker.retainedActivation.work;
    assert.equal(parkedWork.retained, true);
    assert.equal(parkedWork.waitingForReadiness, false);
    assert.equal(
      typeof parkedWork.stopReadinessWake,
      'function',
      'parked PARTICIPANT_RELEASE worker must attach retainCreateReadinessWake',
    );
    rearmOwner.cancel?.();
    const rearmBeforeTerminal = rearmCount;
    cache.applySystemTableChange(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, 'UPDATE', {
      ...row,
      status: ReplicaStatus.FAILED,
      workflow_step: 'FAILED',
      completed_at: 2000,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      rearmCount,
      rearmBeforeTerminal + 1,
      'terminal FAILED operation cache update must immediately wake parked PARTICIPANT_RELEASE worker',
    );
  } finally {
    await handler.shutdown();
    authority.close();
  }
});

test('Bug C2: recoverRetainedCreateAdmissionRows prioritizes locally-claimed rows first ' +
  'and verifies requireCurrentBootIncarnation once per scan while failing closed when unavailable',
async () => {
  const rows = [
    makeRetainedRow('hist-1'),
    makeRetainedRow('hist-2'),
    makeRetainedRow('hist-3'),
    makeRetainedRow('local-1'),
    makeRetainedRow('local-2'),
  ];
  const rowById = new Map(rows.map((r) => [r.operation_id, r]));
  let nodeIncarnationReads = 0;
  let incarnationAvailable = true;

  const gateway = {
    async readAuthoritativeRows(tableName, sql, params) {
      if (tableName === TABLES.NODES) {
        nodeIncarnationReads += 1;
        if (!incarnationAvailable) return {success: false, error: 'unavailable'};
        return {
          success: true,
          rows: [{
            [COLUMN.NODE_ID]: NODE_ID,
            [COLUMN.BOOT_INCARNATION]: BOOT_INCARNATION,
            [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
          }],
        };
      }
      if (tableName === TABLES.REPLICA_OPERATIONS) {
        const op = rowById.get(params?.[0]);
        return {success: true, rows: op ? [op] : []};
      }
      return {success: true, rows: []};
    },
    async updateSystemTableRow() {
      return {success: true, affectedRows: 1};
    },
  };

  const owner = new ReplicaCreateAdmissionOwner({
    nodeId: NODE_ID,
    ownerIncarnation: BOOT_INCARNATION,
    gateway,
  });

  const processedOrder = [];
  const handler = {
    nodeId: NODE_ID,
    shuttingDown: false,
    throwIfShuttingDown: () => {},
    inProgressOperations: new Map([
      ['local-1', {operationId: 'local-1', retainedActivation: {work: {}}}],
      ['local-2', {operationId: 'local-2', retainedActivation: {work: {}}}],
    ]),
    resumeRetainedReplicaCreateActivation: async (evidence) => {
      processedOrder.push(evidence.operationId);
      return true;
    },
    handleCreateReplica: async (request) => {
      processedOrder.push(request.operationId);
    },
  };

  const deferred = await recoverRetainedCreateAdmissionRows(handler, owner, rows, {
    reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
    onFailure: (_row, err) => {
      throw err;
    },
  });

  assert.deepEqual(deferred, []);
  assert.deepEqual(
    processedOrder,
    ['local-1', 'local-2', 'hist-1', 'hist-2', 'hist-3'],
    'locally-claimed retained rows must execute BEFORE historical non-claimed rows',
  );
  assert.equal(
    nodeIncarnationReads,
    1,
    `requireCurrentBootIncarnation must run ONCE for the 5-row scan (got ${nodeIncarnationReads})`,
  );

  // Fail-closed negative control: when boot incarnation authority is unavailable,
  // zero takeovers proceed and all rows defer cleanly!
  incarnationAvailable = false;
  processedOrder.length = 0;
  const deferredUnavailable = await recoverRetainedCreateAdmissionRows(handler, owner, rows, {
    reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
    onFailure: (_row, err) => {
      throw err;
    },
  });
  assert.deepEqual(processedOrder, [], 'zero takeovers may proceed when boot authority is unavailable');
  assert.equal(deferredUnavailable.length, 5, 'all rows defer cleanly when boot authority unavailable');
});

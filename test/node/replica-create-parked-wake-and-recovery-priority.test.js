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

test('Bug C2 + Adversarial Check 2: local-claim prioritization, zero NODES reads on ' +
  'non-actionable rows, and fresh boot-incarnation fencing between rows and before effects',
async () => {
  // Witness C: Local-claim prioritization + non-actionable rows skip NODES reads,
  // while actionable rows run fresh authority checks.
  const rows = [
    makeRetainedRow('hist-closed', {create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED}),
    makeRetainedRow('hist-1'),
    makeRetainedRow('hist-2'),
    makeRetainedRow('local-1'),
    makeRetainedRow('local-2'),
  ];
  const rowById = new Map(rows.map((r) => [r.operation_id, r]));
  // Simulate hist-closed having closed durably since the snapshot was taken.
  rowById.set('hist-closed', makeRetainedRow('hist-closed', {
    create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
  }));
  let nodeIncarnationReads = 0;
  const currentAuthoritativeIncarnation = BOOT_INCARNATION;
  let incarnationAvailable = true;

  const gateway = {
    async readAuthoritativeRows(tableName, _sql, params) {
      if (tableName === TABLES.NODES) {
        nodeIncarnationReads += 1;
        if (!incarnationAvailable) return {success: false, error: 'unavailable'};
        return {
          success: true,
          rows: [{
            [COLUMN.NODE_ID]: NODE_ID,
            [COLUMN.BOOT_INCARNATION]: currentAuthoritativeIncarnation,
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

  // First test ONLY the non-actionable row -> MUST perform 0 NODES reads!
  const deferredNonActionable = await recoverRetainedCreateAdmissionRows(
    handler, owner, [rows[0]], {
      reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
      onFailure: (_row, err) => {
        throw err;
      },
    },
  );
  assert.deepEqual(deferredNonActionable, []);
  assert.equal(
    nodeIncarnationReads,
    0,
    'non-actionable same-owner row whose current durable row is CLOSED must perform 0 NODES reads',
  );

  // Full scan preserves local-claim prioritization (local-1, local-2 before hist-1, hist-2)
  // and runs fresh authority checks on actionable rows.
  const deferred = await recoverRetainedCreateAdmissionRows(handler, owner, rows, {
    reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
    onFailure: (_row, err) => {
      throw err;
    },
  });
  assert.deepEqual(deferred, []);
  assert.deepEqual(
    processedOrder,
    ['local-1', 'local-2', 'hist-1', 'hist-2'],
    'locally-claimed retained rows must execute BEFORE historical non-claimed rows',
  );

  // Fail-closed negative control: when boot incarnation authority is unavailable,
  // zero takeovers proceed and all actionable rows defer cleanly!
  incarnationAvailable = false;
  processedOrder.length = 0;
  const deferredUnavailable = await recoverRetainedCreateAdmissionRows(
    handler, owner, rows.slice(1), {
      reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
      onFailure: (_row, err) => {
        throw err;
      },
    },
  );
  assert.deepEqual(processedOrder, [], 'zero takeovers may proceed when boot authority is unavailable');
  assert.equal(deferredUnavailable.length, 4, 'all actionable rows defer cleanly when boot authority unavailable');
});

test('Adversarial Check 2A: incarnation supersession between Row 1 and Row 2 blocks ' +
  'all physical activation, cleanup, and settlement on Row 2+', async () => {
  const rows = [
    makeRetainedRow('row-1'),
    makeRetainedRow('row-2'),
    makeRetainedRow('row-3'),
  ];
  const rowById = new Map(rows.map((r) => [r.operation_id, r]));
  let authoritativeIncarnation = BOOT_INCARNATION;
  const gateway = {
    async readAuthoritativeRows(tableName, _sql, params) {
      if (tableName === TABLES.NODES) {
        return {
          success: true,
          rows: [{
            [COLUMN.NODE_ID]: NODE_ID,
            [COLUMN.BOOT_INCARNATION]: authoritativeIncarnation,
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
  const activated = [];
  const row3Tracker = {
    operationId: 'row-3',
    retainedActivation: {
      work: {operationId: 'row-3', replicaId: 'replace-row-3'},
      released: false,
      release() {
        this.released = true;
      },
    },
  };
  const handler = {
    nodeId: NODE_ID,
    shuttingDown: false,
    throwIfShuttingDown: () => {},
    inProgressOperations: new Map([['row-3', row3Tracker]]),
    getTrackedService: () => null,
    resumeRetainedReplicaCreateActivation: async (evidence) => {
      activated.push(evidence.operationId);
      // Supersede this process's boot incarnation right as the first row executes!
      authoritativeIncarnation = BOOT_INCARNATION + 1;
      return true;
    },
    handleCreateReplica: async (request) => {
      activated.push(request.operationId);
    },
  };

  // Place row-1 and row-2 ahead by passing rows without row-3 in inProgressOperations first?
  // Note: row-3 IS in inProgressOperations so row-3 runs FIRST, then supersedes before row-1 & row-2!
  const deferred = await recoverRetainedCreateAdmissionRows(handler, owner, rows, {
    reconcileLifecycle: async (_h, evidence) => ({evidence, row: null}),
    onFailure: (_row, err) => {
      throw err;
    },
  });
  assert.deepEqual(deferred, []);
  assert.deepEqual(
    activated,
    ['row-3'],
    'once boot incarnation is superseded after the first row, zero subsequent rows may activate',
  );
});

test('Adversarial Check 2B: incarnation supersession DURING awaited reconcileLifecycle ' +
  'blocks BOTH physical activation AND failed-create cleanup effects', async () => {
  const activeRow = makeRetainedRow('op-activate');
  const failedRow = makeRetainedRow('op-failed-cleanup', {
    create_admission_state: CREATE_ADMISSION_STATE.FAILED,
  });
  const rowById = new Map([
    [activeRow.operation_id, activeRow],
    [failedRow.operation_id, failedRow],
  ]);

  for (const scenario of ['activation', 'failed_cleanup']) {
    let authoritativeIncarnation = BOOT_INCARNATION;
    const effects = [];
    const gateway = {
      async readAuthoritativeRows(tableName, _sql, params) {
        if (tableName === TABLES.NODES) {
          return {
            success: true,
            rows: [{
              [COLUMN.NODE_ID]: NODE_ID,
              [COLUMN.BOOT_INCARNATION]: authoritativeIncarnation,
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
        effects.push('update_op');
        return {success: true, affectedRows: 1};
      },
    };
    const owner = new ReplicaCreateAdmissionOwner({
      nodeId: NODE_ID,
      ownerIncarnation: BOOT_INCARNATION,
      gateway,
    });
    const handler = {
      nodeId: NODE_ID,
      shuttingDown: false,
      throwIfShuttingDown: () => {},
      inProgressOperations: new Map(),
      getTrackedService: () => null,
      replicaStateMachine: {
        claimFailedCreateCleanup: async () => {
          effects.push('claim_failed_cleanup');
        },
      },
      resumeRetainedReplicaCreateActivation: async () => {
        effects.push('resume_activation');
        return true;
      },
      handleCreateReplica: async () => {
        effects.push('handle_create');
      },
    };
    const targetRow = scenario === 'activation' ? activeRow : failedRow;
    await recoverRetainedCreateAdmissionRows(handler, owner, [targetRow], {
      reconcileLifecycle: async (_h, evidence) => {
        // Supersede boot incarnation WHILE reconcileLifecycle RPC is in flight!
        authoritativeIncarnation = BOOT_INCARNATION + 1;
        if (scenario === 'failed_cleanup') {
          return {
            evidence: {...evidence, operationTerminal: true, operationTerminalFailed: true},
            row: {
              service_id: targetRow.replica_id,
              partition_id: PARTITION_ID,
              status: ReplicaStatus.FAILED,
              cleanup_token: null,
              create_attempt_token: targetRow.create_admission_attempt_token,
            },
          };
        }
        return {evidence, row: null};
      },
      onFailure: (_row, err) => {
        throw err;
      },
    });
    assert.deepEqual(
      effects,
      [],
      `${scenario}: supersession during reconcileLifecycle must execute ZERO physical/cleanup/mutation effects`,
    );
  }
});

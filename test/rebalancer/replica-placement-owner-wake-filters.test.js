import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import {PRESSURE_STATE} from '../../src/rebalancer/storage-capacity-constants.js';
import {PARTITION_CDC_COMMAND} from '../../src/partition/partition-cdc-obligation-constants.js';
import {encodeTypedParams} from '../../src/query/sql-value-codec.js';
import {
  PLACEMENT_ADAPTIVE_BUDGET_REASON,
  createAdaptivePlacementBudgetController,
} from '../../src/rebalancer/replica-placement-adaptive-budget.js';
import {PLACEMENT_DISPATCH_HOLD} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  extractSingleOperationUpdateId,
  hasStorageExclusionChanged,
  shouldWakeOnCommittedLedgerEntry,
} from '../../src/rebalancer/replica-placement-owner-wake-filters.js';

function createLedgerDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE replica_operations (
    operation_id TEXT PRIMARY KEY,
    workflow_step TEXT,
    status TEXT,
    steps_history TEXT,
    lease_expires_at INTEGER
  )`);
  return db;
}

test('extractSingleOperationUpdateId handles quoted SQL, typedParams, and quoted question marks', () => {
  assert.equal(extractSingleOperationUpdateId({
    sql: 'UPDATE replica_operations SET lease_expires_at = ? WHERE operation_id = ? AND completed_at IS NULL',
    params: [123456, 'op-1'],
  }), 'op-1');

  assert.equal(extractSingleOperationUpdateId({
    sql: 'UPDATE "replica_operations" SET "error_message" = \'what?\', "workflow_step" = ? WHERE "operation_id" = ?',
    typedParams: encodeTypedParams(['CREATING', 'op-2']),
  }), 'op-2');

  assert.equal(extractSingleOperationUpdateId({
    sql: 'UPDATE replica_operations SET status = ? WHERE operation_id = ? OR status = ?',
    params: ['failed', 'op-3', 'pending'],
  }), null);

  assert.equal(extractSingleOperationUpdateId({
    sql: 'INSERT INTO replica_operations (operation_id) VALUES (?)',
    params: ['op-4'],
  }), null);
});

test('shouldWakeOnCommittedLedgerEntry suppresses CDC_DELIVERED, lease touches, and copy-phase step transitions while waking on terminal, hold, and retained triggers', () => {
  const db = createLedgerDb();
  try {
    const ledger = {db};
    const seen = new Map();
    const own = new Set(['own-entry-1']);
    const insert = db.prepare(
      'INSERT INTO replica_operations (operation_id, workflow_step, status, steps_history, lease_expires_at) VALUES (?, ?, ?, ?, ?)',
    );
    const update = db.prepare(
      'UPDATE replica_operations SET workflow_step = ?, status = ?, steps_history = ?, lease_expires_at = ? WHERE operation_id = ?',
    );
    insert.run('op-copy', 'PENDING', 'in_progress', '[]', 1000);

    // CDC_DELIVERED and own entry never wake.
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: {type: PARTITION_CDC_COMMAND.DELIVERED},
    }), false);
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: {entryId: 'own-entry-1'},
    }), false);

    // First observation of op-copy wakes and records its signature.
    const stepCmd = {
      sql: 'UPDATE replica_operations SET workflow_step = ? WHERE operation_id = ?',
      params: ['PENDING', 'op-copy'],
    };
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: stepCmd,
    }), true);

    // Pure owner-lease touch leaves workflow_step/status/steps_history unchanged -> suppressed.
    update.run('PENDING', 'in_progress', '[]', 5000, 'op-copy');
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: {
        sql: 'UPDATE replica_operations SET lease_expires_at = ? WHERE operation_id = ? AND completed_at IS NULL',
        params: [5000, 'op-copy'],
      },
    }), false);

    // Copy-phase transitions PENDING -> CREATING -> SYNCING -> suppressed.
    update.run('CREATING', 'in_progress', '["CREATING"]', 5000, 'op-copy');
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: {
        sql: 'UPDATE replica_operations SET workflow_step = ?, steps_history = ? WHERE operation_id = ?',
        params: ['CREATING', '["CREATING"]', 'op-copy'],
      },
    }), false);

    update.run('SYNCING', 'in_progress', '["CREATING","SYNCING"]', 5000, 'op-copy');
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: {
        sql: 'UPDATE replica_operations SET workflow_step = ?, steps_history = ? WHERE operation_id = ?',
        params: ['SYNCING', '["CREATING","SYNCING"]', 'op-copy'],
      },
    }), false);

    // Dispatch hold introduction wakes immediately.
    update.run('SYNCING', 'in_progress', JSON.stringify([PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE]), 5000, 'op-copy');
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: stepCmd,
    }), true);

    // Retained triggers from a failed pass always wake even on an unchanged row.
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(['RESYNC']), {
      command: stepCmd,
    }), true);

    // Terminal transition COMPLETED wakes immediately, and duplicate echo does not re-wake.
    update.run('COMPLETED', 'completed', '["COMPLETED"]', 5000, 'op-copy');
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: stepCmd,
    }), true);
    assert.equal(shouldWakeOnCommittedLedgerEntry(ledger, seen, own, new Set(), {
      command: stepCmd,
    }), false);
  } finally {
    db.close();
  }
});

test('hasStorageExclusionChanged skips healthy byte-only deltas and wakes on exclusion changes or missing projections', () => {
  const healthyA = {capacity: {budgetBytes: 1000, availableBytes: 900,
    pressureState: PRESSURE_STATE.NORMAL}};
  const healthyB = {capacity: {budgetBytes: 1000, availableBytes: 850,
    pressureState: PRESSURE_STATE.NORMAL}};
  const hard = {capacity: {budgetBytes: 1000, availableBytes: 10,
    pressureState: PRESSURE_STATE.HARD}};
  const exhausted = {capacity: {budgetBytes: 1000, availableBytes: 0,
    pressureState: PRESSURE_STATE.EXHAUSTED}};
  const unbudgeted = {capacity: null};

  assert.equal(
    hasStorageExclusionChanged({previousProjection: healthyA, projection: healthyB}), false,
  );
  assert.equal(
    hasStorageExclusionChanged({previousProjection: healthyA, projection: hard}), true,
  );
  assert.equal(
    hasStorageExclusionChanged({previousProjection: hard, projection: exhausted}), false,
  );
  assert.equal(
    hasStorageExclusionChanged({previousProjection: hard, projection: healthyB}), true,
  );
  assert.equal(
    hasStorageExclusionChanged({previousProjection: healthyA, projection: unbudgeted}), true,
  );
  assert.equal(hasStorageExclusionChanged({previousProjection: null, projection: healthyA}), true);
  assert.equal(hasStorageExclusionChanged(undefined), true);
});

test('adaptive budget controller suppresses healthy observation wakes when window is idle/unconstrained while waking on congestion or constrained demand', () => {
  const controller = createAdaptivePlacementBudgetController();
  let wakes = 0;
  controller.subscribe(() => {
    wakes += 1;
  });
  const obs = (sampleId, sampledAtMs, overrides = {}) => ({
    sampleId,
    sampledAtMs,
    bootIncarnation: 1,
    congestionEpochId: sampleId,
    pressureSensorsComplete: true,
    eventLoopUtilizationPercent: 20,
    eventLoopDelayMs: 2,
    mainThreadCpuPercent: 20,
    ...overrides,
  });

  // Initial pass with zero demand sets WORKLOAD_IDLE_OR_UNCONSTRAINED on n2.
  controller.recordObservation('n2', obs(1, 1000), {nowMs: 1000, notifyOnRecovery: false});
  const idleDecisions = controller.evaluatePassBudgets({
    nodeInput: {
      eligibility: {
        eligibleNodeIds: ['n2'],
        nodeBoots: new Map([['n2', 1]]),
        declaredHosts: new Map([['n2', 'h2']]),
      },
    },
    occupancy: {bySource: new Map(), byTarget: new Map(), unrecordedSourceCopies: 0},
    waitingBySource: new Map(),
    waitingByTarget: new Map(),
    nowMs: 1000,
  });
  assert.equal(idleDecisions.sourceDecisions.get('n2').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.WORKLOAD_IDLE_OR_UNCONSTRAINED);

  // Subsequent healthy heartbeats while idle must NOT wake ReplicaPlacementOwner.
  wakes = 0;
  controller.recordObservation('n2', obs(2, 3000), {nowMs: 3000});
  controller.recordObservation('n2', obs(3, 5000), {nowMs: 5000});
  assert.equal(wakes, 0);

  // Congestion onset MUST wake immediately.
  controller.recordObservation('n2', obs(4, 7000, {eventLoopDelayMs: 200}), {nowMs: 7000});
  assert.equal(wakes, 1);

  // Congestion recovery MUST wake immediately.
  controller.recordObservation('n2', obs(5, 9000, {eventLoopDelayMs: 2}), {nowMs: 9000});
  assert.equal(wakes, 2);
});

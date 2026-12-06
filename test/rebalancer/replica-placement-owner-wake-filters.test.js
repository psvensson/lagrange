import assert from 'node:assert/strict';
import test from 'node:test';

import {PRESSURE_STATE} from '../../src/rebalancer/storage-capacity-constants.js';
import {PARTITION_CDC_COMMAND} from '../../src/partition/partition-cdc-obligation-constants.js';
import {
  PLACEMENT_ADAPTIVE_BUDGET_REASON,
  createAdaptivePlacementBudgetController,
} from '../../src/rebalancer/replica-placement-adaptive-budget.js';
import {PLACEMENT_DISPATCH_HOLD} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  hasStorageExclusionChanged,
  shouldWakeOnCommittedLedgerEntry,
} from '../../src/rebalancer/replica-placement-owner-wake-filters.js';

function rowOf(operationId, workflowStep, status, stepsHistory) {
  return {
    operation_id: operationId,
    workflow_step: workflowStep,
    status,
    steps_history: stepsHistory,
  };
}

test('shouldWakeOnCommittedLedgerEntry uses typed effect metadata and wakes conservatively on unrecognized commands', () => {
  const seen = new Map();
  const own = new Set(['own-entry-1']);

  // CDC_DELIVERED and own placement admission entries never wake.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: PARTITION_CDC_COMMAND.DELIVERED},
  }), false);
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {entryId: 'own-entry-1'},
  }), false);

  // Zero-row UPDATE/DELETE proven by SQLite execution does not wake.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-noop'},
    mutationKind: 'UPDATE',
    changes: 0,
    affectedRows: [],
  }), false);

  // Unrecognized command or missing typed affectedRows wakes conservatively.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'UNKNOWN_COMMAND', entryId: 'e-unknown'},
  }), true);
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-no-rows'},
    mutationKind: 'UPDATE',
    changes: 1,
  }), true);
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-insert'},
    mutationKind: 'INSERT',
    changes: 1,
    affectedRows: [rowOf('op-new', 'PENDING', 'in_progress', '[]')],
  }), true);

  // First observation of an updated op wakes and records its signature.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-1'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'PENDING', 'in_progress', '[]')],
  }), true);

  // Pure owner-lease touch leaves workflow_step/status/steps_history unchanged -> suppressed.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-lease'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'PENDING', 'in_progress', '[]')],
  }), false);

  // Copy-phase transitions PENDING -> CREATING -> SYNCING -> suppressed.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-creating'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'CREATING', 'in_progress', '["CREATING"]')],
  }), false);
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-syncing'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'SYNCING', 'in_progress', '["CREATING","SYNCING"]')],
  }), false);

  // Multi-row UPDATE wakes if ANY affected row reaches terminal or hold, updating all signatures.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-multi'},
    mutationKind: 'UPDATE',
    changes: 2,
    affectedRows: [
      rowOf('op-copy', 'SYNCING', 'in_progress', '["CREATING","SYNCING"]'),
      rowOf('op-other', 'COMPLETED', 'completed', '["COMPLETED"]'),
    ],
  }), true);

  // Dispatch hold introduction wakes immediately.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-hold'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf(
      'op-copy',
      'SYNCING',
      'in_progress',
      JSON.stringify([PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE]),
    )],
  }), true);

  // Retained triggers from a failed pass always wake even on an unchanged row.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(['RESYNC']), {
    command: {type: 'QUERY', entryId: 'e-retained'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf(
      'op-copy',
      'SYNCING',
      'in_progress',
      JSON.stringify([PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE]),
    )],
  }), true);

  // Terminal transition COMPLETED wakes immediately, and duplicate echo does not re-wake.
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-done'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'COMPLETED', 'completed', '["COMPLETED"]')],
  }), true);
  assert.equal(shouldWakeOnCommittedLedgerEntry(seen, own, new Set(), {
    command: {type: 'QUERY', entryId: 'e-done-echo'},
    mutationKind: 'UPDATE',
    changes: 1,
    affectedRows: [rowOf('op-copy', 'COMPLETED', 'completed', '["COMPLETED"]')],
  }), false);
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
  assert.equal(hasStorageExclusionChanged({previousProjection: healthyA, projection: null}), true);
});

test('adaptive placement budget suppresses idle healthy heartbeats but wakes on burst unmet demand and congestion', () => {
  let wakes = 0;
  const controller = createAdaptivePlacementBudgetController();
  controller.subscribe(() => {
    wakes += 1;
  });

  const healthyObs = (ts) => ({
    sampledAtMs: ts,
    bootIncarnation: 1,
    eventLoopUtilizationPercent: 10,
    eventLoopDelayP99Ms: 2,
    mainThreadCpuPercent: 15,
    memoryAvailableRatio: 0.8,
    processRssRatio: 0.2,
    storageHardConstrained: false,
    raftQueueDepth: 0,
  });

  // First healthy sample with no prior state wakes once; idle evaluation marks WORKLOAD_IDLE_OR_UNCONSTRAINED.
  controller.recordObservation('n1', healthyObs(1000), 1000);
  assert.equal(wakes, 1);

  const idleDecision = controller.evaluatePassBudgets({
    nowMs: 1100,
    nodeInput: {eligibleIds: ['n1'], nodeBoots: new Map([['n1', 1]])},
    occupancy: {bySource: new Map([['n1', 0]]), byTarget: new Map([['n1', 0]])},
    waitingBySource: new Map([['n1', 0]]),
    waitingByTarget: new Map([['n1', 0]]),
  });
  assert.equal(idleDecision.sourceDecisions.get('n1').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.WORKLOAD_IDLE_OR_UNCONSTRAINED);

  // Subsequent healthy heartbeats while genuinely idle do NOT wake.
  controller.recordObservation('n1', healthyObs(4000), 4000);
  controller.recordObservation('n1', healthyObs(7000), 7000);
  assert.equal(wakes, 1);

  // Unconstrained demand (occupancy=0 + waiting=4 <= initialLimit=6) stays quiet on healthy heartbeats.
  const unconstrained = controller.evaluatePassBudgets({
    nowMs: 7050,
    nodeInput: {eligibleIds: ['n1'], nodeBoots: new Map([['n1', 1]])},
    occupancy: {bySource: new Map([['n1', 0]]), byTarget: new Map([['n1', 0]])},
    waitingBySource: new Map([['n1', 4]]),
    waitingByTarget: new Map([['n1', 0]]),
  });
  assert.equal(unconstrained.sourceDecisions.get('n1').nextState.lastPassHadUnmetDemand, false);
  controller.recordObservation('n1', healthyObs(8000), 8000);
  assert.equal(wakes, 1);

  // Burst transition: occupancy=0 < initialLimit=6, waiting=8 > 6 -> unmet demand keeps growth wake armed.
  const burstDecision = controller.evaluatePassBudgets({
    nowMs: 8100,
    nodeInput: {eligibleIds: ['n1'], nodeBoots: new Map([['n1', 1]])},
    occupancy: {bySource: new Map([['n1', 0]]), byTarget: new Map([['n1', 0]])},
    waitingBySource: new Map([['n1', 8]]),
    waitingByTarget: new Map([['n1', 0]]),
  });
  assert.equal(burstDecision.sourceDecisions.get('n1').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.WORKLOAD_IDLE_OR_UNCONSTRAINED);
  assert.equal(burstDecision.sourceDecisions.get('n1').nextState.lastPassHadUnmetDemand, true);
  controller.recordObservation('n1', healthyObs(10_000), 10_000);
  assert.equal(wakes, 2);

  // Once congestion hits, wake fires immediately.
  controller.recordObservation('n1', {
    ...healthyObs(12_000),
    eventLoopDelayP99Ms: 250,
    eventLoopUtilizationPercent: 98,
  }, 12_000);
  assert.equal(wakes, 3);
});

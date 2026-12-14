import assert from 'node:assert/strict';
import test from 'node:test';

import {PRESSURE_STATE} from '../../src/rebalancer/storage-capacity-constants.js';
import {PARTITION_CDC_COMMAND} from '../../src/partition/partition-cdc-obligation-constants.js';
import {
  PLACEMENT_ADAPTIVE_BUDGET_REASON,
  createAdaptivePlacementBudgetController,
} from '../../src/rebalancer/replica-placement-adaptive-budget.js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/unified-service-lifecycle.js';
import {
  PLACEMENT_DISPATCH_HOLD,
  PLACEMENT_TRIGGER,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  canSkipBusyServiceOnlyPass,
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

test('adaptive placement budget suppresses idle heartbeats after boot reset and direct-sensor-less max window', () => {
  let wakes = 0;
  const controller = createAdaptivePlacementBudgetController();
  controller.subscribe(() => {
    wakes += 1;
  });
  const sensorlessHealthyObs = (ts, bootIncarnation = 1) => ({
    sampledAtMs: ts,
    bootIncarnation,
    eventLoopUtilizationPercent: 12,
    eventLoopDelayP99Ms: 2,
    mainThreadCpuPercent: 18,
    memoryAvailableRatio: 0.8,
    processRssRatio: 0.2,
    storageHardConstrained: false,
  });

  // Seed boot incarnation 1, then rotate to boot incarnation 2 with 0 demand -> BOOT_INCARNATION_RESET.
  controller.recordObservation('n2', sensorlessHealthyObs(500, 1), 500);
  controller.evaluatePassBudgets({
    nowMs: 600,
    nodeInput: {eligibility: {eligibleNodeIds: ['n2'], nodeBoots: new Map([['n2', 1]])}},
    occupancy: {bySource: new Map([['n2', 0]]), byTarget: new Map([['n2', 0]])},
    waitingBySource: new Map([['n2', 0]]),
    waitingByTarget: new Map([['n2', 0]]),
  });
  controller.recordObservation('n2', sensorlessHealthyObs(1000, 2), 1000);
  const bootDecision = controller.evaluatePassBudgets({
    nowMs: 1100,
    nodeInput: {eligibility: {eligibleNodeIds: ['n2'], nodeBoots: new Map([['n2', 2]])}},
    occupancy: {bySource: new Map([['n2', 0]]), byTarget: new Map([['n2', 0]])},
    waitingBySource: new Map([['n2', 0]]),
    waitingByTarget: new Map([['n2', 0]]),
  });
  assert.equal(bootDecision.sourceDecisions.get('n2').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.BOOT_INCARNATION_RESET);
  const wakesAfterBoot = wakes;
  // Idle follower heartbeats after BOOT_INCARNATION_RESET must NOT wake TARGET_CAPACITY_CHANGED.
  controller.recordObservation('n2', sensorlessHealthyObs(6000, 2), 6000);
  controller.recordObservation('n2', sensorlessHealthyObs(11_000, 2), 11_000);
  assert.equal(wakes, wakesAfterBoot);

  // Sensorless node at its effectiveMaxLimit (initialLimit=6 source / K_TGT=3 target) evaluates
  // AT_MAXIMUM_WINDOW; subsequent routine heartbeats must NOT wake.
  const maxDecision = controller.evaluatePassBudgets({
    nowMs: 11_100,
    nodeInput: {eligibility: {eligibleNodeIds: ['n2'], nodeBoots: new Map([['n2', 2]])}},
    occupancy: {bySource: new Map([['n2', 6]]), byTarget: new Map([['n2', 3]])},
    waitingBySource: new Map([['n2', 4]]),
    waitingByTarget: new Map([['n2', 4]]),
  });
  assert.equal(maxDecision.sourceDecisions.get('n2').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.AT_MAXIMUM_WINDOW);
  assert.equal(maxDecision.targetDecisions.get('n2').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.AT_MAXIMUM_WINDOW);
  controller.recordObservation('n2', sensorlessHealthyObs(18_000, 2), 18_000);
  assert.equal(wakes, wakesAfterBoot);

  // Negative control: when direct queue/stage sensors arrive on a node capped at sensorless
  // AT_MAXIMUM_WINDOW with unmet demand, effectiveMaxLimit rises to maxLimit -> MUST wake.
  controller.recordObservation('n2', {
    ...sensorlessHealthyObs(24_000, 2),
    eventLoopDelayMs: 1,
  }, 24_000);
  assert.equal(wakes, wakesAfterBoot + 1);

  // Negative control: idle -> burst unmet demand arrives during OBSERVATION_STALE -> fresh
  // healthy observation arrives -> MUST wake (lastPassHadUnmetDemand updated on stale pass).
  controller.evaluatePassBudgets({
    nowMs: 25_000,
    nodeInput: {eligibility: {eligibleNodeIds: ['n2'], nodeBoots: new Map([['n2', 2]])}},
    occupancy: {bySource: new Map([['n2', 0]]), byTarget: new Map([['n2', 0]])},
    waitingBySource: new Map([['n2', 0]]),
    waitingByTarget: new Map([['n2', 0]]),
  });
  const staleBurst = controller.evaluatePassBudgets({
    nowMs: 120_000,
    nodeInput: {eligibility: {eligibleNodeIds: ['n2'], nodeBoots: new Map([['n2', 2]])}},
    occupancy: {bySource: new Map([['n2', 0]]), byTarget: new Map([['n2', 0]])},
    waitingBySource: new Map([['n2', 10]]),
    waitingByTarget: new Map([['n2', 0]]),
  });
  assert.equal(staleBurst.sourceDecisions.get('n2').reason,
    PLACEMENT_ADAPTIVE_BUDGET_REASON.OBSERVATION_STALE);
  assert.equal(staleBurst.sourceDecisions.get('n2').nextState.lastPassHadUnmetDemand, true);
  const wakesBeforeRecovery = wakes;
  controller.recordObservation('n2', {
    ...sensorlessHealthyObs(125_000, 2),
    eventLoopDelayMs: 1,
  }, 125_000);
  assert.equal(wakes, wakesBeforeRecovery + 1);
});

test('canSkipBusyServiceOnlyPass skips only when every dirty service partition is busy and unheld', () => {
  const serviceOnly = new Set([PLACEMENT_TRIGGER.SERVICES_CHANGED]);
  const busyCensus = [
    {entityType: UNIFIED_SERVICE_TYPE.PARTITION, entityId: 'p1', incomplete: true},
    {entityType: UNIFIED_SERVICE_TYPE.PARTITION, entityId: 'p2', incomplete: true},
  ];
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: serviceOnly,
    repeatOnly: false,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1', 'p2'], unscoped: false},
    census: busyCensus,
  }), true);
  // Any non-busy dirty partition must NOT skip.
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: serviceOnly,
    repeatOnly: false,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1', 'p3'], unscoped: false},
    census: busyCensus,
  }), false);
  // Unscoped service wake, repeatOnly diagnostic pass, or dispatchHold must NOT skip.
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: serviceOnly,
    repeatOnly: false,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1'], unscoped: true},
    census: busyCensus,
  }), false);
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: serviceOnly,
    repeatOnly: true,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1'], unscoped: false},
    census: busyCensus,
  }), false);
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: serviceOnly,
    repeatOnly: false,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1'], unscoped: false},
    census: [{...busyCensus[0], dispatchHold: PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE}],
  }), false);
  // Any non-service trigger (e.g. LEDGER_COMMIT) must NOT skip.
  assert.equal(canSkipBusyServiceOnlyPass({
    triggers: new Set([PLACEMENT_TRIGGER.SERVICES_CHANGED, PLACEMENT_TRIGGER.LEDGER_COMMIT]),
    repeatOnly: false,
    hasLastDecision: true,
    serviceScope: {partitionIds: ['p1'], unscoped: false},
    census: busyCensus,
  }), false);
});

/**
 * Deterministic proof for the blocked-spread-evaluation-event-wake quest.
 *
 * Receipt `blocked-spread-wakes-on-release`: a background entity parked on
 * the blocked branch of resolvePrioritySpreadPlanningGateDecision (flat
 * [stableWindow, stableWindow+jitter) timer) is woken through the owner
 * reconcile-queue ingress the moment the shared release tracker declares
 * its stable release, instead of sleeping out the timer. The priority
 * partition — whose evaluations are already event-driven — advances the
 * shared fence and resolves the release.
 *
 * Receipt `stability-window-and-fallback-preserved`: the wake never
 * shortens the recorded oscillation cure — release still requires the full
 * continuous-clear stability window, a fresh blocked observation re-arms a
 * full window with no residual credit, and the fallback timers (the flat
 * blocked-branch delay and the stabilizing-branch exact-deadline delay)
 * are still scheduled regardless of wake registration.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  UnifiedRebalancer,
  EntityType,
} from '../../src/rebalancer/unified-rebalancer.js';
import {
  REBALANCE_PLANNING_GATE,
} from '../../src/rebalancer/rebalancer-planning-gate-constants.js';
import {
  isLocalMutationReadinessWakeArmed,
} from '../../src/rebalancer/rebalancer-local-mutation-readiness-wake.js';
import {
  RECONCILE_REASON,
} from '../../src/workflow/reconcile-queue-constants.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {createTestCoordinator} from './test-helpers.js';

const TEST_NODE_ID = 'node-1';
const TEST_LOG_LEVEL = 'error';
const PARKED_BACKGROUND_ENTITY_ID = 'nodes-p1';
const PRIORITY_RESOLVER_ENTITY_ID = 'replica_operations-p1';

function initializeTestEnvironment() {
  ConfigurationManager.resetInstance();
  const config = ConfigurationManager.getInstance();
  if (!config.isInitialized()) {
    config.initialize({
      node: {id: TEST_NODE_ID},
      logging: {level: TEST_LOG_LEVEL},
    });
  }
  const logging = LoggingService.getInstance();
  if (!logging.isInitialized()) {
    logging.initialize({level: TEST_LOG_LEVEL});
  }
}

function createEmptySystemTableCache() {
  return {
    get: () => undefined,
    filter: () => [],
    getAll: () => [],
  };
}

function createFenceTestRebalancer({entityId, readinessOwner, nowFn}) {
  return new UnifiedRebalancer({
    entityId,
    entityType: EntityType.PARTITION,
    nodeId: TEST_NODE_ID,
    systemTableCache: createEmptySystemTableCache(),
    cdcIntegrationService: {
      insertSystemTableRow: async () => ({success: true}),
      updateSystemTableRow: async () => ({success: true}),
    },
    tablePolicyService: {
      getPolicyForPartition: () => ({}),
    },
    messageRouter: {
      getConnectionState: () => 'connected',
      getConnectedNodes: () => [],
    },
    rebalanceCoordinator: {
      getMoveSafetyError: () => null,
    },
    sqlQueryEngine: {
      async executeQuery() {
        return {success: true, rows: []};
      },
    },
    controlPlaneReadinessService: readinessOwner,
    nowFn,
  });
}

// Witness (m') (owner decision 2026-10-04): a non-priority system rebalancer
// deferred on local mutation readiness (published convergence pending) used
// to back off up to 2x the periodic interval with no wake on readiness
// change, so a deferral outlived spread completion by a timer. The wake now
// rides the system-table cache seam: the first publication/operation change
// that leaves no local mutation-readiness blocker resets the interval and
// enqueues one check through the owner reconcile queue.
function createListenableSystemTableCache(get = () => undefined) {
  const listeners = new Set();
  return {
    get,
    filter: () => [],
    getAll: () => [],
    onCacheChange(listener) {
      listeners.add(listener);
    },
    offCacheChange(listener) {
      listeners.delete(listener);
    },
    emit(tableName, operation = 'update', row = {}) {
      for (const listener of [...listeners]) {
        listener(tableName, operation, row);
      }
    },
    listenerCount: () => listeners.size,
  };
}

test('(m\') a local-mutation-readiness deferral is ended by the readiness ' +
  'change event, not the backed-off timer', async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache();
  const rebalancer = createFenceTestRebalancer({
    entityId: PARKED_BACKGROUND_ENTITY_ID,
    readinessOwner: {},
    nowFn: () => 1_000,
  });
  rebalancer.systemTableCache = cache;
  rebalancer.isLeader = true;
  let blocker = {
    failedDimensions: ['published_convergence_pending'],
    reasonCodes: [],
  };
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => blocker;
  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    const decision = rebalancer.resolveLocalMutationPlanningGateDecision();
    t.equal(decision?.gate, REBALANCE_PLANNING_GATE.LOCAL_MUTATION_READINESS,
      'the system partition defers on local mutation readiness');
    t.ok(rebalancer.currentInterval > rebalancer.periodicCheckIntervalMs,
      'the deferral backs the interval off');
    t.equal(cache.listenerCount(), 1, 'the readiness wake is armed');

    cache.emit('control_plane_publications');
    await Promise.resolve();
    t.same(wakeReasons, [], 'still blocked: no wake');

    cache.emit('nodes');
    blocker = null;
    await Promise.resolve();
    t.same(wakeReasons, [],
      'a table that cannot end the deferral never evaluates readiness');

    cache.emit('control_plane_publications');
    cache.emit('replica_operations');
    await Promise.resolve();
    t.same(wakeReasons, [RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE],
      'the readiness change enqueues exactly one check');
    t.equal(rebalancer.currentInterval, rebalancer.periodicCheckIntervalMs,
      'the backed-off interval is reset');
    t.equal(cache.listenerCount(), 0, 'the wake disarms once fired');
  } finally {
    rebalancer.shutdown();
  }
});

test('(l2) local mutation readiness wake also fires on readiness planning snapshot refresh completion', async (t) => {
  initializeTestEnvironment();
  const planningListeners = new Set();
  const readinessOwner = {
    subscribeReadinessPlanningSnapshots(listener) {
      planningListeners.add(listener);
      return () => planningListeners.delete(listener);
    },
  };
  const rebalancer = createFenceTestRebalancer({
    entityId: PARKED_BACKGROUND_ENTITY_ID,
    readinessOwner,
    nowFn: () => 1_000,
  });
  rebalancer.isLeader = true;
  let blocker = {
    failedDimensions: ['controlPlaneWritable', 'metadataPublicationHealthy'],
    reasonCodes: ['planning_snapshot_refresh_pending'],
  };
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => blocker;
  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    const decision = rebalancer.resolveLocalMutationPlanningGateDecision();
    t.equal(decision?.gate, REBALANCE_PLANNING_GATE.LOCAL_MUTATION_READINESS);
    t.equal(planningListeners.size, 1, 'planning snapshot listener is armed');
    blocker = null;
    for (const listener of [...planningListeners]) {
      listener({nodeId: rebalancer.nodeId});
    }
    await Promise.resolve();
    t.same(wakeReasons, [RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE]);
    t.equal(planningListeners.size, 0, 'planning snapshot listener disarms once fired');
  } finally {
    rebalancer.shutdown();
  }
});

test('(m) a priority partition\'s terminal ADD enqueues the next check by ' +
  'event', async (t) => {
  initializeTestEnvironment();
  const listeners = new Map();
  const coordinator = {
    on(eventName, listener) {
      listeners.set(eventName, listener);
    },
    off(eventName) {
      listeners.delete(eventName);
    },
    getMoveSafetyError: () => null,
  };
  const rebalancer = createFenceTestRebalancer({
    entityId: PRIORITY_RESOLVER_ENTITY_ID,
    readinessOwner: {},
    nowFn: () => 1_000,
  });
  rebalancer.isLeader = true;
  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    rebalancer.bindCoordinatorProgressListeners(coordinator);
    listeners.get('operationCompleted')({
      operation: {
        operationId: 'op-r5',
        type: 'ADD',
        partitionId: PRIORITY_RESOLVER_ENTITY_ID,
        workflowStep: 'COMPLETED',
      },
    });
    t.same(wakeReasons, [RECONCILE_REASON.PRIORITY_RECOVERY_PROGRESS],
      'the terminal event enqueues the check immediately, well inside the ' +
        'priority retry delay');
  } finally {
    rebalancer.unbindCoordinatorProgressListeners();
    rebalancer.shutdown();
  }
});

test('W1-Live-1: topology-settling sync deferral stays armed across ' +
  'collectRebalancePlanningGateDecisions and does not spin while local ' +
  'mutation readiness is healthy', async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache();
  const planningListeners = new Set();
  const readinessOwner = {
    subscribeReadinessPlanningSnapshots(listener) {
      planningListeners.add(listener);
      return () => planningListeners.delete(listener);
    },
  };
  const rebalancer = createFenceTestRebalancer({
    entityId: PARKED_BACKGROUND_ENTITY_ID,
    readinessOwner,
    nowFn: () => 1_000,
  });
  rebalancer.systemTableCache = cache;
  rebalancer.isLeader = true;
  rebalancer.clusterReadinessConfirmed = true;
  rebalancer.isStabilized = () => true;
  rebalancer.resolveStartDelayPlanningGateDecision = () => null;
  rebalancer.resolveTrafficReadinessPlanningGateDecision = () => null;
  rebalancer.resolvePrioritySpreadPlanningGateDecision = () => null;
  rebalancer.resolveTransportBackpressurePlanningGateDecision = () => null;
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => null;

  let syncBlocker = Object.freeze({
    reason: 'node_ready_lease_incomplete',
    unreadyNodeIds: Object.freeze(['node-2']),
  });
  rebalancer.getCriticalSystemTopologySettlingBlocker = () => syncBlocker;
  rebalancer.revalidateCriticalSystemTopologySettlingBlocker = async (b) => b;

  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    const decisions = await rebalancer.collectRebalancePlanningGateDecisions();
    t.equal(decisions[0]?.gate, REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING,
      'planning gate defers on topology settling while local readiness is clear');
    t.equal(cache.listenerCount(), 1,
      'local-mutation clear pass does not disarm the topology-settling wake');
    t.equal(planningListeners.size, 1,
      'planning snapshot listener stays armed for topology settling');
    const backedOffInterval = rebalancer.currentInterval;
    t.ok(backedOffInterval > rebalancer.periodicCheckIntervalMs);

    // Emit repeated replica_operations, publications, and readiness snapshots
    // while topology settling is still blocked: ZERO spin wakes!
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'other-entity',
      type: 'ADD',
      workflow_step: 'ACTIVE',
    });
    cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
    for (const listener of [...planningListeners]) {
      listener({nodeId: rebalancer.nodeId});
    }
    await Promise.resolve();
    t.same(wakeReasons, [],
      'still blocked on topology settling: zero spin wakes');
    t.equal(cache.listenerCount(), 1, 'wake remains armed while blocked');
    t.equal(rebalancer.currentInterval, backedOffInterval,
      'backed-off interval is preserved while blocked');

    // Clear the topology-settling blocker -> next event wakes immediately!
    syncBlocker = null;
    for (const listener of [...planningListeners]) {
      listener({nodeId: rebalancer.nodeId});
    }
    await Promise.resolve();
    t.same(wakeReasons, [RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE],
      'clearing topology settling immediately wakes the rebalancer');
    t.equal(rebalancer.currentInterval, rebalancer.periodicCheckIntervalMs);
    t.equal(cache.listenerCount(), 0, 'wake disarms once fired');
    t.equal(planningListeners.size, 0);
  } finally {
    rebalancer.shutdown();
  }
});

test('W1-Live-1: runtime-service TOPOLOGY_OPERATIONS_IN_FLIGHT deferral does ' +
  'not spin on unrelated/non-terminal events and wakes on own terminal op',
async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache((tableName, key) => (
    tableName === 'service_definitions' && key === 'svc-binding-alpha' ?
      {
        replica_count: 3,
        runtime_kind: 'native_js',
        service_id: 'svc-binding-alpha',
        status: 'active',
      } :
      undefined
  ));
  const planningListeners = new Set();
  const readinessOwner = {
    subscribeReadinessPlanningSnapshots(listener) {
      planningListeners.add(listener);
      return () => planningListeners.delete(listener);
    },
  };
  const rebalancer = new UnifiedRebalancer({
    entityId: 'svc-binding-alpha',
    entityType: EntityType.RUNTIME_SERVICE,
    nodeId: TEST_NODE_ID,
    systemTableCache: cache,
    cdcIntegrationService: {
      insertSystemTableRow: async () => ({success: true}),
      updateSystemTableRow: async () => ({success: true}),
    },
    tablePolicyService: {getPolicyForPartition: () => ({})},
    messageRouter: {
      getConnectionState: () => 'connected',
      getConnectedNodes: () => [],
    },
    rebalanceCoordinator: {getMoveSafetyError: () => null},
    sqlQueryEngine: {executeQuery: async () => ({success: true, rows: []})},
    controlPlaneReadinessService: readinessOwner,
    nowFn: () => 1_000,
  });
  rebalancer.isLeader = true;
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => null;
  rebalancer.revalidateCriticalSystemTopologySettlingBlocker = async () =>
    Object.freeze({
      inFlightReplicaOperationDetails: Object.freeze([
        Object.freeze({
          operationId: 'op-alpha-n2',
          partitionId: 'svc-binding-alpha',
          targetNodeId: 'n2',
          type: 'ADD',
          workflowStep: 'CREATING',
        }),
      ]),
      inFlightReplicaOperations: 1,
      inFlightReplicaOperationsSource: 'authoritative',
      reason: 'topology_operations_in_flight',
    });

  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    const decision =
      await rebalancer.resolveTopologySettlingPlanningGateDecision();
    t.equal(decision?.gate, REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING);
    t.equal(cache.listenerCount(), 1, 'wake armed for in-flight entity op');

    // Unrelated op completion, non-terminal own op step, publication update,
    // and readiness snapshot refresh must produce ZERO wakes.
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'svc-binding-beta',
      operation_id: 'op-beta-n2',
      type: 'ADD',
      workflow_step: 'ACTIVE',
    });
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'svc-binding-alpha',
      operation_id: 'op-alpha-n2',
      type: 'ADD',
      workflow_step: 'CREATING',
    });
    cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
    for (const listener of [...planningListeners]) {
      listener({nodeId: rebalancer.nodeId});
    }
    await Promise.resolve();
    t.same(wakeReasons, [],
      'unrelated ops, non-terminal own steps, and readiness ticks never spin');
    t.equal(cache.listenerCount(), 1, 'wake remains armed');

    // Terminal completion of this entity's own op wakes immediately.
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'svc-binding-alpha',
      operation_id: 'op-alpha-n2',
      type: 'ADD',
      workflow_step: 'ACTIVE',
    });
    await Promise.resolve();
    t.same(wakeReasons, [RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE],
      'own terminal op immediately wakes deferred runtime-service rebalancer');
    t.equal(cache.listenerCount(), 0, 'wake disarms once fired');
  } finally {
    rebalancer.shutdown();
  }
});

test('W1-Live-1: dual LOCAL_MUTATION_READINESS + TOPOLOGY_OPERATIONS_IN_FLIGHT ' +
  'deferral preserves op completion until local readiness clears', async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache();
  const planningListeners = new Set();
  const readinessOwner = {
    subscribeReadinessPlanningSnapshots(listener) {
      planningListeners.add(listener);
      return () => planningListeners.delete(listener);
    },
  };
  const rebalancer = createFenceTestRebalancer({
    entityId: 'svc-dual-gate',
    readinessOwner,
    nowFn: () => 1_000,
  });
  rebalancer.systemTableCache = cache;
  rebalancer.isLeader = true;
  rebalancer.getCriticalSystemTopologySettlingBlocker = () => null;
  rebalancer.revalidateCriticalSystemTopologySettlingBlocker = async () =>
    Object.freeze({
      inFlightReplicaOperationDetails: Object.freeze([
        Object.freeze({operationId: 'op-dual-1', partitionId: 'svc-dual-gate'}),
      ]),
      inFlightReplicaOperations: 1,
      reason: 'topology_operations_in_flight',
    });
  let localBlocker = {
    failedDimensions: ['controlPlaneWritable'],
    reasonCodes: ['control_plane_write_unhealthy'],
  };
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;

  const wakeReasons = [];
  rebalancer.enqueueRebalanceCheck = (reason) => {
    wakeReasons.push(reason);
    return true;
  };
  try {
    await rebalancer.resolveTopologySettlingPlanningGateDecision();
    rebalancer.resolveLocalMutationPlanningGateDecision();

    // Op completes while local readiness is still blocked: no premature wake,
    // and completion signal is retained!
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'svc-dual-gate',
      operation_id: 'op-dual-1',
      type: 'ADD',
      workflow_step: 'ACTIVE',
    });
    await Promise.resolve();
    t.same(wakeReasons, [], 'still blocked on local mutation readiness');

    // Local readiness clears via snapshot -> retained completion wakes at once!
    localBlocker = null;
    for (const listener of [...planningListeners]) {
      listener({nodeId: rebalancer.nodeId});
    }
    await Promise.resolve();
    t.same(wakeReasons, [RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE],
      'wakes immediately once both gates have cleared with no lost wakeup');
  } finally {
    rebalancer.shutdown();
  }
});

test('W1-Live-1: async RPC UNAVAILABLE in topology settling relies on backed-off ' +
  'timer instead of arming a spin-prone cache wake', async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache();
  const rebalancer = createFenceTestRebalancer({
    entityId: 'svc-rpc-unavail',
    readinessOwner: {},
    nowFn: () => 1_000,
  });
  rebalancer.systemTableCache = cache;
  rebalancer.isLeader = true;
  rebalancer.getCriticalSystemTopologySettlingBlocker = () => null;
  rebalancer.revalidateCriticalSystemTopologySettlingBlocker = async () =>
    Object.freeze({error: 'leader_unavailable', reason: 'unavailable'});
  try {
    const decision =
      await rebalancer.resolveTopologySettlingPlanningGateDecision();
    t.equal(decision?.gate, REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING);
    t.equal(decision?.blocker?.reason, 'unavailable');
    t.equal(cache.listenerCount(), 0,
      'async RPC UNAVAILABLE does not arm a spin-prone cache event wake');

    // N1: RPC UNAVAILABLE after a non-UNAVAILABLE sync blocker (e.g. endpoint
    // visibility cleared during revalidation) also avoids arming a cache wake.
    rebalancer.getCriticalSystemTopologySettlingBlocker = () => Object.freeze({
      missingNodeEndpointNodeIds: Object.freeze(['node-2']),
      reason: 'endpoint_visibility_incomplete',
    });
    const endpointThenRpcDecision =
      await rebalancer.resolveTopologySettlingPlanningGateDecision();
    t.equal(endpointThenRpcDecision?.gate, REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING);
    t.equal(endpointThenRpcDecision?.blocker?.reason, 'unavailable');
    t.equal(cache.listenerCount(), 0,
      'async RPC UNAVAILABLE after endpoint revalidation does not arm cache wake');
  } finally {
    rebalancer.shutdown();
  }
});

test('W1-Live-1 (B1): leadership demotion via setLeader(false) disarms ' +
  'readiness/topology-settling wake listeners and clears cross-term state',
async (t) => {
  initializeTestEnvironment();
  const cache = createListenableSystemTableCache();
  const planningListeners = new Set();
  const readinessOwner = {
    subscribeReadinessPlanningSnapshots(listener) {
      planningListeners.add(listener);
      return () => planningListeners.delete(listener);
    },
  };
  const rebalancer = createFenceTestRebalancer({
    entityId: 'svc-demote-clean',
    readinessOwner,
    nowFn: () => 1_000,
  });
  rebalancer.systemTableCache = cache;
  rebalancer.scheduleNextCheck = () => {};
  rebalancer.getCriticalSystemTopologySettlingBlocker = () => null;
  rebalancer.revalidateCriticalSystemTopologySettlingBlocker = async () =>
    Object.freeze({
      inFlightReplicaOperationDetails: Object.freeze([
        Object.freeze({operationId: 'op-demote-1', partitionId: 'svc-demote-clean'}),
      ]),
      inFlightReplicaOperations: 1,
      reason: 'topology_operations_in_flight',
    });
  rebalancer.getLocalControlPlaneMutationReadinessBlocker = () => ({
    failedDimensions: ['controlPlaneWritable'],
    reasonCodes: ['control_plane_write_unhealthy'],
  });
  try {
    rebalancer.setLeader(true);
    await rebalancer.resolveTopologySettlingPlanningGateDecision();
    rebalancer.resolveLocalMutationPlanningGateDecision();
    cache.emit('replica_operations', 'UPDATE', {
      entity_id: 'svc-demote-clean',
      operation_id: 'op-demote-1',
      type: 'ADD',
      workflow_step: 'ACTIVE',
    });

    t.equal(isLocalMutationReadinessWakeArmed(rebalancer), true,
      'wake is armed while leading');
    t.equal(cache.listenerCount(), 1, 'cache listener registered while leading');
    t.equal(planningListeners.size, 1, 'planning listener registered while leading');
    t.equal(rebalancer.localMutationReadinessWakeGates?.size, 2,
      'both deferring gates are tracked while leading');
    t.equal(rebalancer.localMutationReadinessWakeEntityOpCompleted, true,
      'entity op completion flag recorded before demotion');

    // Demote leadership -> immediate disarm with zero leaked listeners or gates.
    rebalancer.setLeader(false);
    t.equal(isLocalMutationReadinessWakeArmed(rebalancer), false,
      'demotion immediately disarms the wake');
    t.equal(cache.listenerCount(), 0,
      'demotion removes the systemTableCache listener');
    t.equal(planningListeners.size, 0,
      'demotion removes the readiness planning snapshot listener');
    t.equal(rebalancer.localMutationReadinessWakeGates, null,
      'demotion clears tracked wake gates');
    t.equal(rebalancer.localMutationReadinessWakeEntityOpCompleted, false,
      'demotion clears entity op completion state');

    // Re-election starts a fresh term with zero inherited wake state.
    rebalancer.setLeader(true);
    t.equal(isLocalMutationReadinessWakeArmed(rebalancer), false,
      're-election does not inherit stale armed wake state');
    t.equal(rebalancer.localMutationReadinessWakeGates, null,
      're-election starts with empty gate map');
  } finally {
    rebalancer.shutdown();
  }
});

// ===========================================================================
// Part A: One-shot epoch-validated cadence exemption for a legitimately
// cleared deferral wake (strictly scoped to the stale minInterval delay).
// ===========================================================================

const PART_A_LOCAL_BLOCKER = Object.freeze({
  failedDimensions: Object.freeze(['controlPlaneWritable']),
  reasonCodes: Object.freeze(['write_unhealthy']),
});

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createPartACadenceHarness({
  entityId = 'svc-part-a',
  entityType = EntityType.RUNTIME_SERVICE,
  cache = createListenableSystemTableCache(),
  readinessOwner = {},
  nowMs = 100_344,
  priorityCadence = false,
} = {}) {
  let currentNowMs = nowMs;
  let planned = 0;
  let nextTimerId = 1;
  const scheduled = [];
  const timerDelays = [];
  const activeTimers = new Map();
  const rb = new UnifiedRebalancer({
    entityId,
    entityType,
    nodeId: TEST_NODE_ID,
    systemTableCache: cache,
    cdcIntegrationService: {
      insertSystemTableRow: async () => ({success: true}),
      updateSystemTableRow: async () => ({success: true}),
    },
    tablePolicyService: {
      getPolicyForPartition: () => ({targetReplicaCount: 3}),
      getMessageGroupPolicy: () => ({targetReplicaCount: 3}),
    },
    messageRouter: {
      getConnectionState: () => 'connected',
      getConnectedNodes: () => [],
    },
    rebalanceCoordinator: {getMoveSafetyError: () => null},
    sqlQueryEngine: {executeQuery: async () => ({success: true, rows: []})},
    controlPlaneReadinessService: {now: () => currentNowMs, ...readinessOwner},
    nowFn: () => currentNowMs,
    setTimeoutFn: (fn, delayMs) => {
      const id = nextTimerId++;
      timerDelays.push(delayMs);
      activeTimers.set(id, {fn, delayMs});
      return id;
    },
    clearTimeoutFn: (id) => {
      activeTimers.delete(id);
    },
  });
  rb.isLeader = true;
  rb.clusterReadinessConfirmed = true;
  rb.isStabilized = () => true;
  rb.resolveStartDelayPlanningGateDecision = () => null;
  rb.resolveTrafficReadinessPlanningGateDecision = () => null;
  rb.resolvePrioritySpreadPlanningGateDecision = () => null;
  rb.resolveTransportBackpressurePlanningGateDecision = () => null;
  rb.resolvePriorityRecoveryOperationCreationPlanningGateForEvaluation = () => null;
  rb.getPriorityRecoveryPlanningSnapshotSync = () => null;
  rb.getCriticalSystemTopologySettlingBlocker = () => null;
  rb.revalidateCriticalSystemTopologySettlingBlocker = async () => null;
  rb.getLocalControlPlaneMutationReadinessBlocker = () => null;
  rb.usesPriorityRebalanceCadence = () => priorityCadence;
  rb.getPolicy = async () => ({targetReplicaCount: 3});
  rb.evaluateState = async () => false;
  rb.advanceCheckCadence = async () => false;
  const origSchedule = rb.scheduleNextCheck.bind(rb);
  rb.scheduleNextCheck = (delayMs = null) => {
    scheduled.push(delayMs);
    return origSchedule(delayMs);
  };
  const origCreateCtx = rb.createRebalancePlanningGateEvaluationContext.bind(rb);
  rb.createRebalancePlanningGateEvaluationContext = (...args) => {
    planned += 1;
    return origCreateCtx(...args);
  };
  return {
    rb,
    cache,
    scheduled,
    timerDelays,
    getNow: () => currentNowMs,
    setNow: (ms) => {
      currentNowMs = ms;
    },
    getPlanned: () => planned,
    async fireLatestTimer() {
      const entries = [...activeTimers.entries()];
      if (entries.length === 0) return false;
      const [id, timer] = entries[entries.length - 1];
      activeTimers.delete(id);
      timer.fn();
      await rb.awaitCurrentWorkIdle();
      return true;
    },
  };
}

function armLocalWake(rb, blocker = PART_A_LOCAL_BLOCKER) {
  rb.syncLocalMutationReadinessWake(true, {
    blocker,
    gate: REBALANCE_PLANNING_GATE.LOCAL_MUTATION_READINESS,
  });
}

test('Part A: cleared wake runs promptly across 1s and 5s cadence ' +
  '(PARTITION, RUNTIME_SERVICE, and runtime deficit transitions) while ' +
  'preserving ordinary cadence afterwards', async (t) => {
  initializeTestEnvironment();
  for (const sc of [
    ['ordinary PARTITION (5s)', 'orders-p1', EntityType.PARTITION, false, 1_186, 4_800],
    ['priority PARTITION (1s)', PRIORITY_RESOLVER_ENTITY_ID, EntityType.PARTITION, true, 600, 800],
    ['RUNTIME_SERVICE steady (5s)', 'svc-steady', EntityType.RUNTIME_SERVICE, false, 1_186, 4_800],
    ['RUNTIME_SERVICE deficit (1s)', 'svc-deficit', EntityType.RUNTIME_SERVICE, true, 600, 800],
  ]) {
    const [name, entityId, entityType, priorityCadence, elapsedMs, followUpDelayMs] = sc;
    const h = createPartACadenceHarness({entityId, entityType, priorityCadence});
    let localBlocker = PART_A_LOCAL_BLOCKER;
    h.rb.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;
    try {
      await h.rb.checkRebalance();
      t.equal(h.getPlanned(), 1, `${name}: initial check arms deferral`);
      t.equal(isLocalMutationReadinessWakeArmed(h.rb), true);
      t.equal(h.rb.lastCheckAtMs, 100_344);
      h.scheduled.length = 0;

      h.setNow(100_344 + elapsedMs);
      localBlocker = null;
      h.cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
      await flushMicrotasks();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, `${name}: cleared wake planned promptly`);
      t.equal(h.rb.lastCheckAtMs, 100_344 + elapsedMs);
      t.equal(isLocalMutationReadinessWakeArmed(h.rb), false);

      h.scheduled.length = 0;
      h.setNow(h.getNow() + 200);
      h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, `${name}: follow-up periodic obeys cadence`);
      t.same(h.scheduled, [followUpDelayMs]);
    } finally {
      h.rb.shutdown();
    }
  }

  // Runtime deficit <-> steady dynamic cadence transition using real
  // usesPriorityRebalanceCadence() (healthyReplicaCount < targetReplicaCount).
  let healthyReplicas = [{node_id: 'n1', status: 'active'}];
  const cache = createListenableSystemTableCache((tableName, key) => (
    tableName === 'service_definitions' && key === 'svc-transition' ?
      {replica_count: 3, runtime_kind: 'native_js', service_id: 'svc-transition', status: 'active'} :
      undefined
  ));
  const h = createPartACadenceHarness({
    entityId: 'svc-transition', entityType: EntityType.RUNTIME_SERVICE, cache, nowMs: 200_000,
  });
  delete h.rb.usesPriorityRebalanceCadence;
  h.rb.getCurrentReplicas = () => healthyReplicas;
  h.rb.getHealthyReplicas = (rows) => rows;
  h.rb.getPolicy = async () => h.rb.getRuntimeServicePolicy();
  let localBlocker = PART_A_LOCAL_BLOCKER;
  h.rb.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;
  try {
    t.equal(h.rb.usesPriorityRebalanceCadence(), true, 'starts in 1s deficit mode');
    await h.rb.checkRebalance();
    healthyReplicas = [{node_id: 'n1', status: 'active'}, {node_id: 'n2', status: 'active'},
      {node_id: 'n3', status: 'active'}];
    t.equal(h.rb.usesPriorityRebalanceCadence(), false, 'switched to 5s steady mode');
    h.setNow(201_200);
    localBlocker = null;
    h.cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
    await flushMicrotasks();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 2, 'prompt wake after deficit->steady transition');
    h.scheduled.length = 0;
    h.setNow(201_500);
    h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
    await h.rb.awaitCurrentWorkIdle();
    t.same(h.scheduled, [4_700], 'obeys 5s cadence in steady mode');

    h.setNow(206_500);
    localBlocker = PART_A_LOCAL_BLOCKER;
    await h.rb.checkRebalance();
    healthyReplicas = [{node_id: 'n1', status: 'active'}];
    t.equal(h.rb.usesPriorityRebalanceCadence(), true, 'switched back to 1s deficit');
    h.setNow(207_000);
    localBlocker = null;
    h.cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
    await flushMicrotasks();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 4, 'prompt wake after steady->deficit transition');
    h.scheduled.length = 0;
    h.setNow(207_250);
    h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
    await h.rb.awaitCurrentWorkIdle();
    t.same(h.scheduled, [750], 'obeys 1s cadence in deficit mode');
  } finally {
    h.rb.shutdown();
  }
});

test('Part A: MESSAGE_GROUP stays parked on cleared wake and invalidates ' +
  'pending wake token without mutating lastCheckAtMs or scheduling', async (t) => {
  initializeTestEnvironment();
  const h = createPartACadenceHarness({
    entityId: 'mg-parked', entityType: EntityType.MESSAGE_GROUP,
  });
  let localBlocker = PART_A_LOCAL_BLOCKER;
  h.rb.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;
  try {
    h.rb.lastCheckAtMs = 100_344;
    armLocalWake(h.rb, localBlocker);
    h.setNow(101_530);
    localBlocker = null;
    h.cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
    await flushMicrotasks();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 0, 'parked MESSAGE_GROUP never enters planning');
    t.same(h.scheduled, [], 'parked MESSAGE_GROUP schedules zero timers');
    t.equal(h.rb.lastCheckAtMs, 100_344, 'lastCheckAtMs untouched while parked');
    t.equal(h.rb.pendingClearedWakeCadenceToken, null, 'token invalidated on park');
  } finally {
    h.rb.shutdown();
  }
});

test('Part A: missed wake admits Wave-2 ADD promptly with NO later caller ' +
  'and with a coincident caller (bounded count, zero double admission)',
async (t) => {
  initializeTestEnvironment();
  for (const withCoincidentCaller of [false, true]) {
    let checkCallsAfterClear = 0;
    let trackClear = false;
    const admittedOps = [];
    const cache = createListenableSystemTableCache((tableName, key) => (
      tableName === 'service_definitions' && key === 'svc-wave2' ?
        {replica_count: 3, runtime_kind: 'native_js', service_id: 'svc-wave2', status: 'active'} :
        undefined
    ));
    const h = createPartACadenceHarness({entityId: 'svc-wave2', cache});
    let inFlightOp = Object.freeze({
      inFlightReplicaOperationDetails: Object.freeze([Object.freeze({
        operationId: 'op-wave1-n4', partitionId: 'svc-wave2',
        targetNodeId: 'n4', type: 'ADD', workflowStep: 'CREATING',
      })]),
      inFlightReplicaOperations: 1,
      inFlightReplicaOperationsSource: 'authoritative',
      reason: 'topology_operations_in_flight',
    });
    h.rb.revalidateCriticalSystemTopologySettlingBlocker = async () => inFlightOp;
    h.rb.evaluateState = async () => admittedOps.length === 0;
    h.rb.rebalance = async () => {
      if (admittedOps.length === 0) {
        admittedOps.push({targetNodeId: 'n5', admittedAtMs: h.getNow()});
        return {success: true, moves: [{success: true, targetNodeId: 'n5', type: 'ADD'}]};
      }
      return {success: true, moves: []};
    };
    const origCheck = h.rb.checkRebalance.bind(h.rb);
    h.rb.checkRebalance = async (...args) => {
      if (trackClear) checkCallsAfterClear += 1;
      return origCheck(...args);
    };
    delete h.rb.advanceCheckCadence;
    try {
      await h.rb.checkRebalance();
      t.equal(isLocalMutationReadinessWakeArmed(h.rb), true);
      t.equal(admittedOps.length, 0);

      h.scheduled.length = 0;
      h.setNow(101_530);
      inFlightOp = null;
      trackClear = true;
      h.cache.emit('replica_operations', 'UPDATE', {
        entity_id: 'svc-wave2', operation_id: 'op-wave1-n4', type: 'ADD', workflow_step: 'ACTIVE',
      });
      await flushMicrotasks();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(checkCallsAfterClear, 1, `coincident=${withCoincidentCaller}: 1 check on clear`);
      t.equal(admittedOps.length, 1, `coincident=${withCoincidentCaller}: Wave-2 admitted`);
      t.equal(admittedOps[0].admittedAtMs, 101_530);
      t.ok(!h.scheduled.includes(3_814), 'did not bounce off stale 5s minInterval');

      if (withCoincidentCaller) {
        h.setNow(102_137);
        h.rb.enqueueRebalanceCheck(RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE);
        await h.rb.awaitCurrentWorkIdle();
        t.equal(admittedOps.length, 1, 'coincident caller causes zero double ADD');
      } else {
        h.scheduled.length = 0;
        h.setNow(101_600);
        h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
        await h.rb.awaitCurrentWorkIdle();
        t.same(h.scheduled, [4_930], 'unrelated check still obeys 5s minInterval');
      }
    } finally {
      h.rb.shutdown();
    }
  }
});

test('Part A: mixed/merged/repeated/spoofed reasons and direct checkRebalance ' +
  'preserve strict one-shot validation', async (t) => {
  initializeTestEnvironment();
  const h = createPartACadenceHarness({entityId: 'svc-reasons'});
  try {
    h.rb.lastCheckAtMs = 100_344;
    h.setNow(101_530);
    h.rb.enqueueRebalanceCheck(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 0, 'spoofed wake reason without token is rate-limited');
    t.same(h.scheduled, [3_814]);

    h.scheduled.length = 0;
    armLocalWake(h.rb);
    h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
    const mergedEnqueued = h.rb.resolveLocalMutationReadinessWake();
    t.equal(mergedEnqueued, false, 'merged into existing pending queue item');
    t.ok(h.rb.pendingClearedWakeCadenceToken > 0, 'token retained across merge');
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 1, 'merged [PERIODIC, WAKE] ran promptly once');
    t.equal(h.rb.pendingClearedWakeCadenceToken, null, 'token consumed');

    h.scheduled.length = 0;
    h.setNow(101_630);
    h.rb.enqueueRebalanceCheck(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 1, 'repeated wake reason cannot reuse spent token');
    t.same(h.scheduled, [4_900]);

    h.setNow(110_000);
    h.rb.lastCheckAtMs = 110_000;
    armLocalWake(h.rb);
    h.setNow(111_000);
    h.rb.resolveLocalMutationReadinessWake();
    h.scheduled.length = 0;
    const directCall = h.rb.checkRebalance();
    t.equal(h.getPlanned(), 1, 'direct checkRebalance() without reasons rate-limits');
    t.same(h.scheduled, [4_000]);
    t.ok(h.rb.pendingClearedWakeCadenceToken > 0, 'pending wake token preserved');
    await directCall;
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 2, 'queued cleared wake still runs promptly');
  } finally {
    h.rb.shutdown();
  }
});

test('Part A: disarm then re-arm before queue drain invalidates stale queued ' +
  'wake reason', async (t) => {
  initializeTestEnvironment();
  const h = createPartACadenceHarness({entityId: 'svc-rearm-before-drain'});
  try {
    h.rb.lastCheckAtMs = 100_344;
    armLocalWake(h.rb);
    h.setNow(101_530);
    h.rb.resolveLocalMutationReadinessWake();
    t.ok(h.rb.pendingClearedWakeCadenceToken > 0, 'token minted on clear');
    armLocalWake(h.rb, {failedDimensions: ['controlPlaneWritable'], reasonCodes: ['flap']});
    t.equal(h.rb.pendingClearedWakeCadenceToken, null, 're-arm invalidated token');
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 0, 'stale queued wake reason cannot bypass after re-arm');
    t.same(h.scheduled, [3_814], 'full ordinary cadence enforced');
  } finally {
    h.rb.shutdown();
  }
});

test('Part A: wake during an in-flight check preserves follow-up when ' +
  'unsettled and suppresses redundant bypass if in-flight check already cleared',
async (t) => {
  initializeTestEnvironment();
  // Subcase A: Check 1 arms wake and suspends -> wake clears mid-flight ->
  // queued follow-up runs promptly when Check 1 exits (zero lost wakeup).
  {
    let releaseTail;
    const tailGate = new Promise((r) => {
      releaseTail = r;
    });
    let markTailReached;
    const tailReached = new Promise((r) => {
      markTailReached = r;
    });
    const h = createPartACadenceHarness({entityId: 'svc-inflight-followup', nowMs: 100_000});
    let blockerActive = true;
    h.rb.getCheckRebalanceBlocker = async () => {
      if (!blockerActive) return null;
      armLocalWake(h.rb);
      markTailReached();
      await tailGate;
      return {decision: {gate: REBALANCE_PLANNING_GATE.LOCAL_MUTATION_READINESS}, apply: () => {}};
    };
    try {
      h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
      await tailReached;
      t.equal(h.getPlanned(), 1);
      h.setNow(100_036);
      blockerActive = false;
      h.rb.resolveLocalMutationReadinessWake();
      releaseTail();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, 'follow-up check ran promptly with zero lost wakeup');
      t.equal(h.rb.lastCheckAtMs, 100_036);
    } finally {
      h.rb.shutdown();
    }
  }
  // Subcase B: Wake clears mid-RPC, then Check 1 finishes seeing blocker===null
  // (calling sync(false) -> disarms) -> Check 2 obeys minInterval (no double run).
  {
    let releaseRpc;
    const rpcGate = new Promise((r) => {
      releaseRpc = r;
    });
    let markRpcEntered;
    const rpcEntered = new Promise((r) => {
      markRpcEntered = r;
    });
    const h = createPartACadenceHarness({entityId: 'svc-inflight-cleared', nowMs: 100_000});
    let firstRpc = true;
    h.rb.revalidateCriticalSystemTopologySettlingBlocker = async () => {
      if (firstRpc) {
        firstRpc = false;
        markRpcEntered();
        await rpcGate;
      }
      return null;
    };
    try {
      h.rb.syncLocalMutationReadinessWake(true, {
        blocker: {
          inFlightReplicaOperationDetails: [{operationId: 'op-mid'}],
          inFlightReplicaOperations: 1,
          reason: 'topology_operations_in_flight',
        },
        gate: REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING,
      });
      h.rb.enqueueRebalanceCheck(RECONCILE_REASON.PERIODIC_CHECK);
      await rpcEntered;
      h.setNow(100_010);
      h.cache.emit('replica_operations', 'UPDATE', {
        entity_id: 'svc-inflight-cleared', operation_id: 'op-mid',
        type: 'ADD', workflow_step: 'ACTIVE',
      });
      await flushMicrotasks();
      t.ok(h.rb.pendingClearedWakeCadenceToken > 0, 'mid-flight wake queued Check 2');
      releaseRpc();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 1, 'Check 2 did not run a redundant back-to-back pass');
      t.ok(h.scheduled.includes(4_990), 'Check 2 deferred cleanly via minInterval');
    } finally {
      h.rb.shutdown();
    }
  }
});

test('Part A: rejection during check and shutdown never leak tokens or spin',
  async (t) => {
    initializeTestEnvironment();
    const h = createPartACadenceHarness({entityId: 'svc-reject'});
    h.rb.getCheckRebalanceBlocker = async () => {
      const err = new Error('transient_unavailable');
      err.deferRetry = true;
      err.retryAfterMs = 2_000;
      throw err;
    };
    try {
      h.rb.lastCheckAtMs = 100_344;
      armLocalWake(h.rb);
      h.setNow(101_530);
      h.rb.resolveLocalMutationReadinessWake();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 1, 'retryable bypass ran once before throwing');
      t.equal(h.rb.pendingClearedWakeCadenceToken, null, 'token cleared before throw');
      t.same(h.scheduled, [2_000], 'bounded retry scheduled on retryable failure');

      h.scheduled.length = 0;
      h.setNow(101_600);
      h.rb.enqueueRebalanceCheck(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 1, 'post-rejection wake reason cannot bypass cadence');
      t.same(h.scheduled, [4_930]);

      // Non-retryable rejection also clears token and never bypasses on retry.
      h.setNow(110_000);
      h.rb.lastCheckAtMs = 110_000;
      h.rb.getCheckRebalanceBlocker = async () => {
        throw new Error('fatal_non_retryable');
      };
      armLocalWake(h.rb);
      h.setNow(111_000);
      h.rb.resolveLocalMutationReadinessWake();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, 'non-retryable check ran once before throwing');
      t.equal(h.rb.pendingClearedWakeCadenceToken, null);
      h.scheduled.length = 0;
      h.setNow(111_100);
      h.rb.enqueueRebalanceCheck(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, 'non-retryable follow-up obeys ordinary cadence');
      t.same(h.scheduled, [4_900]);
    } finally {
      h.rb.shutdown();
    }

    // Shutdown before queued wake drains -> zero planning, zero timers.
    const hs = createPartACadenceHarness({entityId: 'svc-shutdown'});
    hs.rb.lastCheckAtMs = 100_344;
    armLocalWake(hs.rb);
    hs.setNow(101_530);
    hs.rb.resolveLocalMutationReadinessWake();
    hs.rb.shutdown();
    await flushMicrotasks();
    t.equal(hs.getPlanned(), 0, 'shutdown cancels queued wake planning');
    t.same(hs.scheduled, [], 'shutdown schedules zero timers');
    t.equal(hs.rb.pendingClearedWakeCadenceToken, null, 'shutdown clears token');
    t.equal(hs.rb.lastClearedWakeCadenceBypassAtMs, null, 'shutdown clears cooldown');
  });

test('Part A: leadership transfer blocks cross-term wake cadence bypass',
  async (t) => {
    initializeTestEnvironment();
    const h = createPartACadenceHarness({entityId: 'svc-leadership-transfer'});
    try {
      h.rb.lastCheckAtMs = 100_344;
      armLocalWake(h.rb);
      h.setNow(101_530);
      h.rb.resolveLocalMutationReadinessWake();
      t.ok(h.rb.pendingClearedWakeCadenceToken > 0);
      h.rb.setLeader(false);
      t.equal(h.rb.pendingClearedWakeCadenceToken, null, 'demotion cleared token');
      h.rb.setLeader(true);
      h.scheduled.length = 0;
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 0, 'Term-1 queued wake cannot bypass Term-2 cadence');
      t.same(h.scheduled, [3_814], 'Term-2 enforces full ordinary cadence');
    } finally {
      h.rb.shutdown();
    }
  });

test('Part A: two tracked blockers clearing separately (both orders) ' +
  'wake promptly only when BOTH have cleared', async (t) => {
  initializeTestEnvironment();
  for (const clearOrder of ['topology-first', 'local-first']) {
    const planningListeners = new Set();
    const h = createPartACadenceHarness({
      entityId: `svc-dual-${clearOrder}`,
      readinessOwner: {
        subscribeReadinessPlanningSnapshots(listener) {
          planningListeners.add(listener);
          return () => planningListeners.delete(listener);
        },
      },
    });
    let topoBlocker = Object.freeze({
      inFlightReplicaOperationDetails: Object.freeze([Object.freeze({
        operationId: `op-${clearOrder}`, partitionId: `svc-dual-${clearOrder}`,
      })]),
      inFlightReplicaOperations: 1,
      reason: 'topology_operations_in_flight',
    });
    let localBlocker = PART_A_LOCAL_BLOCKER;
    h.rb.revalidateCriticalSystemTopologySettlingBlocker = async () => topoBlocker;
    h.rb.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;
    const clearTopo = () => {
      topoBlocker = null;
      h.cache.emit('replica_operations', 'UPDATE', {
        entity_id: `svc-dual-${clearOrder}`, operation_id: `op-${clearOrder}`,
        type: 'ADD', workflow_step: 'ACTIVE',
      });
    };
    const clearLocal = () => {
      localBlocker = null;
      for (const listener of [...planningListeners]) listener({nodeId: h.rb.nodeId});
    };
    try {
      await h.rb.checkRebalance();
      t.equal(h.rb.localMutationReadinessWakeGates?.size, 2);
      h.setNow(100_800);
      if (clearOrder === 'topology-first') clearTopo(); else clearLocal();
      await flushMicrotasks();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 1, `${clearOrder}: first blocker alone does not wake`);
      t.equal(isLocalMutationReadinessWakeArmed(h.rb), true);

      h.setNow(101_530);
      if (clearOrder === 'topology-first') clearLocal(); else clearTopo();
      await flushMicrotasks();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 2, `${clearOrder}: second clear plans promptly`);
      t.equal(h.rb.lastCheckAtMs, 101_530);
      t.equal(isLocalMutationReadinessWakeArmed(h.rb), false);
    } finally {
      h.rb.shutdown();
    }
  }
});

test('Part A: repeated readiness flaps stay bounded and real coordinator ' +
  'reuse/prior-term outcomes never refresh cooldown', async (t) => {
  initializeTestEnvironment();
  const h = createPartACadenceHarness({entityId: 'svc-flap-guard'});
  let localBlocker = PART_A_LOCAL_BLOCKER;
  h.rb.getLocalControlPlaneMutationReadinessBlocker = () => localBlocker;
  const nowReal = Date.now();
  const SERVICE_ID = 'svc-flap-guard';
  const PRIOR_OP_ID = 'prior-term-add-op-1';
  const makeNode = (id) => ({
    node_id: id, status: 'active', last_heartbeat: nowReal, lease_expires_at: nowReal + 60_000,
  });
  const coordinator = createTestCoordinator({
    nodeId: TEST_NODE_ID,
    cacheData: {
      nodes: [makeNode(TEST_NODE_ID), makeNode('node-d')],
      replicaOperations: [{
        operation_id: PRIOR_OP_ID, type: 'ADD', partition_id: SERVICE_ID,
        entity_type: EntityType.RUNTIME_SERVICE, entity_id: SERVICE_ID,
        source_node_id: 'node-prior-leader', target_node_id: 'node-d',
        replica_id: `${SERVICE_ID}-r4`, status: 'pending', workflow_step: WORKFLOW_STEP.PENDING,
        created_at: nowReal - 500, updated_at: nowReal - 500, completed_at: null,
        membership_publication_epoch: 1,
        steps_history: JSON.stringify([{step: WORKFLOW_STEP.PENDING, timestamp: nowReal - 500}]),
      }],
    },
  });
  let rearmCount = 0;
  const origRearm = coordinator.maybeRearmReusedPendingOperation.bind(coordinator);
  coordinator.maybeRearmReusedPendingOperation = async (op) => {
    rearmCount += 1;
    return origRearm(op);
  };
  coordinator.workflowOwner.isOperationDeferredRetryActive = () => true;
  coordinator.workflowOwner.hasActiveCreatedOperationHandoffRetry = () => false;
  coordinator.assertLocalControlPlaneMutationReady = () => {};
  coordinator.assertMembershipPublicationEpoch = () => {};
  try {
    await h.rb.checkRebalance();
    h.setNow(100_400); localBlocker = null; h.rb.resolveLocalMutationReadinessWake();
    h.setNow(100_402); localBlocker = PART_A_LOCAL_BLOCKER;
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 2, 'Flap #1 consumed single bypass and re-armed wake');
    t.equal(isLocalMutationReadinessWakeArmed(h.rb), true);

    h.scheduled.length = 0;
    for (let i = 0; i < 19; i += 1) {
      h.setNow(100_410 + (i * 10)); localBlocker = null;
      h.cache.emit('control_plane_publications', 'UPDATE', {status: 'PUBLISHED'});
      await flushMicrotasks(); await h.rb.awaitCurrentWorkIdle();
      localBlocker = PART_A_LOCAL_BLOCKER;
    }
    t.equal(h.getPlanned(), 2, '20-flap storm bounded to 1 bypass inside 5s window');
    t.same(h.scheduled, [4_992]); t.same(h.timerDelays.slice(-1), [4_992]);

    localBlocker = null; h.setNow(105_402);
    t.equal(await h.fireLatestTimer(), true, 'actual scheduled timer fired');
    t.equal(h.getPlanned(), 3, 'stabilized follow-up ran via timer with no later caller');

    // Term 2 observes prior-term PENDING op via real RebalanceCoordinator Path 3
    // (queryExistingInFlightOperation -> maybeRearmReusedPendingOperation), then Path 1
    // (recentOperationIntents hit), plus >64 unrelated SCHEDULED moves.
    h.rb.setLeader(false); h.rb.setLeader(true);
    delete h.rb.advanceCheckCadence;
    h.rb.rebalanceCoordinator = coordinator;
    h.rb.resolvePublishedMembershipPlanningEpoch = () => 1;
    h.rb.evaluateState = async () => true;
    const moveSpec = {
      type: 'add', nodeId: 'node-d', entityType: EntityType.RUNTIME_SERVICE,
      entityId: SERVICE_ID, partitionId: SERVICE_ID,
    };
    const seenMoves = [];
    h.rb.rebalance = async () => {
      const m = await h.rb.executeMoveViaCoordinator(moveSpec);
      seenMoves.push(m);
      return {success: true, moves: [m]};
    };
    h.setNow(110_000); h.rb.lastCheckAtMs = 110_000; armLocalWake(h.rb);
    h.setNow(111_000); h.rb.resolveLocalMutationReadinessWake();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 4, 'first Term-2 cleared wake ran promptly');
    t.equal(seenMoves[0].status, 'scheduled', 'coordinator reuse returns SCHEDULED shape');
    t.equal(seenMoves[0].operationId, PRIOR_OP_ID, 'Path 3 returned prior-term op');
    t.equal(rearmCount, 1, 'Path 3 exercised maybeRearmReusedPendingOperation');
    t.equal(h.rb.lastClearedWakeCadenceBypassAtMs, 111_000, 'Path 3 did NOT clear cooldown');

    h.scheduled.length = 0; h.timerDelays.length = 0;
    armLocalWake(h.rb); h.setNow(111_200); h.rb.resolveLocalMutationReadinessWake();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(h.getPlanned(), 4, 'repeated wake inside 5s throttled after prior-term reuse');
    t.same(h.scheduled, [4_800]); t.same(h.timerDelays, [4_800]);

    h.setNow(116_000);
    t.equal(await h.fireLatestTimer(), true, 'scheduled timer fired after 5s');
    t.equal(h.getPlanned(), 5, 'Path 1 cached-intent reuse ran on timer with no caller');
    t.equal(seenMoves[1].operationId, PRIOR_OP_ID, 'Path 1 returned cached prior-term op');
    t.equal(rearmCount, 2, 'Path 1 exercised maybeRearmReusedPendingOperation');

    h.setNow(120_000); h.rb.lastCheckAtMs = 120_000; armLocalWake(h.rb);
    h.setNow(120_500);
    h.rb.rebalance = async () => ({
      success: true,
      moves: Array.from({length: 65}, (_, i) => ({
        success: true, status: 'scheduled', operationId: `distinct-op-${i}`,
      })),
    });
    h.rb.resolveLocalMutationReadinessWake(); await h.rb.awaitCurrentWorkIdle();
    t.equal(h.rb.lastClearedWakeCadenceBypassAtMs, 120_500,
      'conservative cooldown never resets early on SCHEDULED moves or >64 ops');
  } finally {
    h.rb.shutdown();
    await coordinator.shutdown?.();
  }
});

test('Part A: real distinct-wave positive control — immediate Wave 2, bounded ' +
  'Wave 3 inside cooldown with timer liveness, immediate Wave 4 after expiry', async (t) => {
  initializeTestEnvironment();
  const h = createPartACadenceHarness({entityId: 'svc-distinct-waves'});
  delete h.rb.advanceCheckCadence;
  const admitted = [];
  let wave = 1;
  h.rb.evaluateState = async () => true;
  h.rb.rebalance = async () => {
    const id = `distinct-wave-${wave}`;
    wave += 1;
    admitted.push({id, atMs: h.getNow()});
    return {success: true, moves: [{success: true, status: 'scheduled', operationId: id}]};
  };
  try {
    h.setNow(100_010); await h.rb.checkRebalance();
    t.equal(admitted.length, 1, 'Wave 1 admitted normally');
    t.equal(h.rb.lastClearedWakeCadenceBypassAtMs ?? null, null,
      'normal pass sets no bypass cooldown');
    h.setNow(100_344); h.rb.lastCheckAtMs = 100_344; armLocalWake(h.rb);

    h.setNow(101_530); h.rb.resolveLocalMutationReadinessWake();
    await h.rb.awaitCurrentWorkIdle();
    t.same(admitted[1], {id: 'distinct-wave-2', atMs: 101_530},
      'Wave 2 admitted immediately on cleared wake (0ms cadence stall)');
    t.equal(h.rb.lastClearedWakeCadenceBypassAtMs, 101_530);

    // Explicit conservative tradeoff: Wave 3 behind a 2nd armed deferral <5s later waits out
    // remaining minInterval via real timer and succeeds with no later caller.
    h.setNow(101_800); h.rb.lastCheckAtMs = 101_800; armLocalWake(h.rb);
    h.scheduled.length = 0; h.timerDelays.length = 0;
    h.setNow(102_700); h.rb.resolveLocalMutationReadinessWake();
    await h.rb.awaitCurrentWorkIdle();
    t.equal(admitted.length, 2, 'Wave 3 inside 5s cooldown defers to bounded timer');
    t.same(h.scheduled, [4_100]); t.same(h.timerDelays, [4_100]);
    h.setNow(106_800);
    t.equal(await h.fireLatestTimer(), true, 'Wave 3 fallback timer fired');
    t.same(admitted[2], {id: 'distinct-wave-3', atMs: 106_800},
      'Wave 3 admitted via scheduled timer with no later caller');

    h.setNow(107_000); h.rb.lastCheckAtMs = 107_000; armLocalWake(h.rb);
    h.setNow(108_100); h.rb.resolveLocalMutationReadinessWake();
    await h.rb.awaitCurrentWorkIdle();
    t.same(admitted[3], {id: 'distinct-wave-4', atMs: 108_100},
      'Wave 4 admitted immediately after 5s cooldown expired');
  } finally {
    h.rb.shutdown();
  }
});

test('Part A: clock rollback and large backward jump preserve cooldown, bound ' +
  'actual setTimeoutFn delays at 1000ms floor / minInterval, and recover via ' +
  'scheduled timer with no later caller', async (t) => {
  initializeTestEnvironment();
  for (const [priorityCadence, minMs, req700, actual700] of [
    [false, 5_000, 4_800, 4_800],
    [true, 1_000, 800, 1_000],
  ]) {
    const baseMs = 10_000_344;
    const h = createPartACadenceHarness({
      entityId: `svc-rollback-${priorityCadence ? '1s' : '5s'}`,
      priorityCadence,
      nowMs: baseMs,
    });
    try {
      // Exact Codex Review 6 rollback sequence: [500, 700, 499, 498, 497]
      h.rb.lastCheckAtMs = baseMs;
      const counts = [];
      for (const offset of [500, 700, 499, 498, 497]) {
        h.setNow(baseMs + offset);
        armLocalWake(h.rb);
        h.rb.resolveLocalMutationReadinessWake();
        await h.rb.awaitCurrentWorkIdle();
        counts.push(h.getPlanned());
        if (offset === 500) {
          // Clear normal post-check periodic timer recorded after initial pass.
          h.scheduled.length = 0;
          h.timerDelays.length = 0;
        }
      }
      t.same(counts, [1, 1, 1, 1, 1],
        `priority=${priorityCadence}: backward steps grant zero extra exemptions`);
      t.same(h.scheduled, [req700, minMs, minMs, minMs],
        `priority=${priorityCadence}: requested override delays bounded at minInterval`);
      t.same(h.timerDelays, [actual700, minMs, minMs, minMs],
        `priority=${priorityCadence}: actual setTimeoutFn preserves 1,000ms floor`);

      // Forward recovery via ACTUAL scheduled timer with NO later caller!
      h.setNow(baseMs + 497 + minMs);
      t.equal(await h.fireLatestTimer(), true, 'actual timer fired on recovery');
      t.equal(h.getPlanned(), 2,
        `priority=${priorityCadence}: normal retry succeeds after forward recovery`);

      // Normal forward expiry -> new deferral + clear gets immediate wake again!
      h.setNow(h.getNow() + 500);
      armLocalWake(h.rb);
      h.rb.resolveLocalMutationReadinessWake();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 3,
        `priority=${priorityCadence}: immediate wake works after normal expiry`);

      // Large backward clock jump (-3,600,000ms = -1h): NEVER unbounded delay!
      h.scheduled.length = 0;
      h.timerDelays.length = 0;
      const jumpedNow = h.getNow() - 3_600_000;
      h.setNow(jumpedNow);
      armLocalWake(h.rb);
      h.rb.resolveLocalMutationReadinessWake();
      await h.rb.awaitCurrentWorkIdle();
      t.equal(h.getPlanned(), 3,
        `priority=${priorityCadence}: large backward jump grants zero bypass`);
      t.same(h.scheduled, [minMs],
        `priority=${priorityCadence}: large jump clamped to minInterval, not 1h`);
      t.same(h.timerDelays, [minMs],
        `priority=${priorityCadence}: actual timer delay bounded at ${minMs}ms`);

      // Advance +minMs after large rollback and invoke scheduled timer -> recovers!
      h.setNow(jumpedNow + minMs);
      t.equal(await h.fireLatestTimer(), true);
      t.equal(h.getPlanned(), 4,
        `priority=${priorityCadence}: recovers cleanly after large backward jump`);
    } finally {
      h.rb.shutdown();
    }
  }
});

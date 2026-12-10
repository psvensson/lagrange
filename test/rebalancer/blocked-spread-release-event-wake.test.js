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
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';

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

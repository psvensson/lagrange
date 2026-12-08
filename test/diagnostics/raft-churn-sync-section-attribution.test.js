// Deterministic proof for quest raft-churn-sync-section-attribution: the three
// formation sweep loops (control-plane rebind, raft-timing apply, replica
// registration) and the leader-activation path are wrapped with
// trackSyncSection so the event-loop gap watchdog attributes the synchronous
// churn burst to named sites (replacing 'unexplainedMs ~ gapMs'). These tests
// prove each new sync section is recorded into the shared registry, that the
// wrapped functions return/throw identically (instrumentation-only, no
// behavior change), and that exclusive nesting does not double-count.

import {performance} from 'node:perf_hooks';
import {test} from '../../src/test-helpers/tap.js';
import {
  getSharedSyncSectionRegistry,
  trackSyncSection,
} from '../../src/diagnostics/event-loop-gap-watchdog.js';

import {
  RAFT_CHURN_SYNC_SECTION,
} from '../../src/diagnostics/raft-churn-sync-sections.js';

const RECONCILE_NOW_MS = 1_700_000_000_000;

function siteSnapshot(site) {
  return getSharedSyncSectionRegistry().snapshot().sites[site];
}

test('RAFT_CHURN_SYNC_SECTION names follow the snake_case convention and ' +
  'are distinct', async (t) => {
  const names = Object.values(RAFT_CHURN_SYNC_SECTION);
  t.ok(names.length >= 4, 'at least four churn scopes are named');
  for (const name of names) {
    t.match(
      name,
      /^[a-z][a-z0-9_]*$/,
      `${name} is snake_case (matches cdc_update_row_fetch convention)`,
    );
  }
  t.equal(
    new Set(names).size,
    names.length,
    'site names are distinct (no accidental double-bucket)',
  );
  t.end();
});

test('control_plane_rebind_sweep section is recorded around the rebind ' +
  'sweep and the sweep behavior is unchanged', async (t) => {
  const {StartupRuntimeSurfaceOwner} = await import(
    '../../src/bootstrap/shared/startup-runtime-surface-owner.js'
  );
  const calls = [];
  const owner = new StartupRuntimeSurfaceOwner({
    delegates: {
      getTablePolicyService: () => ({id: 'policy'}),
      getRebalanceCoordinator: () => ({id: 'coordinator'}),
      getMessageGroupServices: () => new Map([
        ['mg-1', {
          setTablePolicyService: (v) => calls.push(['mg-policy', v.id]),
          setRebalanceCoordinator: (v) => calls.push(['mg-coord', v.id]),
        }],
      ]),
      getPartitionServices: () => new Map([
        ['p-1', {
          setTablePolicyService: (v) => calls.push(['p-policy', v.id]),
          setRebalanceCoordinator: (v) => calls.push(['p-coord', v.id]),
        }],
      ]),
    },
  });

  const before =
    siteSnapshot(RAFT_CHURN_SYNC_SECTION.CONTROL_PLANE_REBIND_SWEEP)?.count || 0;
  const result = owner.bindControlPlaneServices();
  const after =
    siteSnapshot(RAFT_CHURN_SYNC_SECTION.CONTROL_PLANE_REBIND_SWEEP)?.count || 0;

  t.ok(after > before, 'the rebind sweep entered its sync section');
  t.equal(
    calls.length,
    4,
    'all four delegate binds still ran (no behavior change)',
  );
  t.same(
    calls,
    [
      ['mg-policy', 'policy'],
      ['mg-coord', 'coordinator'],
      ['p-policy', 'policy'],
      ['p-coord', 'coordinator'],
    ],
    'bind order and arguments unchanged',
  );
  t.equal(
    result,
    undefined,
    'bindControlPlaneServices return value is unchanged (undefined)',
  );
  t.end();
});

test('replica_registration_sweep section is recorded and registration ' +
  'counts are unchanged', async (t) => {
  const {
    createBootstrapServiceReplicaHandlerRuntimeMethods,
  } = await import(
    '../../src/bootstrap/bootstrap-service-replica-registration-methods.js'
  );
  const registered = [];
  const replicaHandler = {
    registerExistingReplica: (info) => registered.push(info.replicaId),
  };
  const partitions = new Map([
    ['r-1', {partitionId: 'p-1', tableName: 'tables'}],
    ['r-2', {partitionId: 'p-2', tableName: 'tables'}],
  ]);
  // The registration methods are a plain-method bag bound to a host; supply
  // the minimal surface registerPartitionsWithReplicaHandler touches.
  const methods = createBootstrapServiceReplicaHandlerRuntimeMethods();
  const host = Object.assign(Object.create(methods), {
    config: {replicaRegistrationTraceEnabled: false},
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    nodeId: 'node-0',
  });

  const before =
    siteSnapshot(
      RAFT_CHURN_SYNC_SECTION.REPLICA_REGISTRATION_SWEEP,
    )?.count || 0;
  const result = host.registerPartitionsWithReplicaHandler(
    replicaHandler,
    partitions,
  );
  const after =
    siteSnapshot(
      RAFT_CHURN_SYNC_SECTION.REPLICA_REGISTRATION_SWEEP,
    )?.count || 0;

  t.ok(after > before, 'the registration sweep entered its sync section');
  t.equal(registered.length, 2, 'both replicas registered (no behavior change)');
  t.equal(result.registeredCount, 2, 'reported registeredCount unchanged');
  t.end();
});

test('exclusive nesting does not double-count a churn sweep wrapped around ' +
  'an inner tagged section', async (t) => {
  // Mirror the production shape: a sweep section wraps leaves that may
  // themselves be tagged (e.g. cdc_update_row_fetch inside a rebind-driven
  // CDC fetch). The exclusiveTaggedMs must be the union, not the sum.
  const outer = RAFT_CHURN_SYNC_SECTION.CONTROL_PLANE_REBIND_SWEEP;
  const inner = 'cdc_update_row_fetch';
  const spin = (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // busy-wait to accrue measurable exclusive time
    }
  };
  const registry = getSharedSyncSectionRegistry();
  const beforeExclusive = registry.snapshot().exclusiveTaggedMs;
  trackSyncSection(outer, () => {
    spin(5);
    trackSyncSection(inner, () => spin(5));
    spin(5);
  });
  const snapshot = registry.snapshot();
  const outerTotal = snapshot.sites[outer]?.totalMs || 0;
  const innerTotal = snapshot.sites[inner]?.totalMs || 0;
  const exclusiveDelta = snapshot.exclusiveTaggedMs - beforeExclusive;
  t.ok(
    outerTotal >= innerTotal,
    `outer inclusive (${outerTotal}ms) covers inner (${innerTotal}ms)`,
  );
  t.ok(
    exclusiveDelta <= outerTotal + 2,
    `exclusive delta (${exclusiveDelta}ms) is the union, not the sum of ` +
      `outer+inner (${outerTotal + innerTotal}ms)`,
  );
  t.end();
});

test('wrapped functions propagate thrown errors unchanged', async (t) => {
  const site = RAFT_CHURN_SYNC_SECTION.CONTROL_PLANE_REBIND_SWEEP;
  let thrown = null;
  try {
    trackSyncSection(site, () => {
      throw new Error('rebind-boom');
    });
  } catch (error) {
    thrown = error;
  }
  t.equal(thrown?.message, 'rebind-boom', 'exception propagated unchanged');
  t.end();
});

test('reservation reconcile sweep never holds a sync section across await ' +
  'and preserves expiry behavior',
async (t) => {
  const {applyRebalanceCoordinatorReservationLifecycleMethods} = await import(
    '../../src/rebalancer/rebalance-coordinator-reservation-lifecycle-methods.js'
  );
  const openDepthsDuringAwait = [];
  const openSectionCountsDuringAwait = [];
  class TestCoordinator {
    constructor() {
      this.logger = {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      };
      // First authoritative read (expired-active) returns one stale row; the
      // second (all-active) returns none, so the sweep expires exactly one.
      const reads = [
        {success: true, rows: [{reservation_id: 'res-1', operation_id: 'op-1'}]},
        {success: true, rows: []},
      ];
      this.readParams = [];
      this.controlPlaneSystemTableGateway = {
        readAuthoritativeRows: async (tableName, sql, params) => {
          this.readParams.push(params);
          await Promise.resolve();
          const registry = getSharedSyncSectionRegistry();
          openDepthsDuringAwait.push(registry.depth);
          openSectionCountsDuringAwait.push(
            registry.openSections(performance.now()).length,
          );
          return reads.shift();
        },
      };
      this.stats = {reservationsReconciled: 0};
      this.events = [];
      this.transitions = [];
      // The coordinator's own clock (the projection of its TimeSource): the
      // sweep reads and stamps every reservation from it, never ambient time.
      this.nowFn = () => RECONCILE_NOW_MS;
    }
    emit(eventName, payload) {
      this.events.push([eventName, payload]);
    }
    // The reservation sweep consults the operation's visibility contract
    // (rebalance-coordinator-reservation-lifecycle-methods.js:549). The
    // operation is authoritatively absent: the confirmed-absence outcome the
    // repository returns (replica-operation-repository-read-methods.js:399).
    get repository() {
      return {
        getOperationByIdVisibilityObservation: async () => {
          await Promise.resolve();
          const registry = getSharedSyncSectionRegistry();
          openDepthsDuringAwait.push(registry.depth);
          openSectionCountsDuringAwait.push(
            registry.openSections(performance.now()).length,
          );
          return Object.freeze({operation: null, deferredOutcome: null});
        },
      };
    }
  }
  applyRebalanceCoordinatorReservationLifecycleMethods(TestCoordinator);
  const coordinator = new TestCoordinator();
  coordinator.transitionActiveReservationById =
    async (reservationId, status, nowMs) => {
      coordinator.transitions.push([reservationId, status]);
      coordinator.transitionTimes.push(nowMs);
      return {success: true, changed: true};
    };
  coordinator.transitionTimes = [];

  const result = await coordinator.reconcileReservations();

  t.same(
    openDepthsDuringAwait,
    [0, 0, 0],
    'sync section registry depth stays 0 across every awaited RPC',
  );
  t.same(
    openSectionCountsDuringAwait,
    [0, 0, 0],
    'no sync section stays open across await during reservation reconcile',
  );
  t.same(
    result,
    {expired: 1, orphansReleased: 0},
    'reconcile result counts unchanged (one stale reservation expired)',
  );
  t.same(
    coordinator.transitions,
    [['res-1', 'expired']],
    'the stale reservation transitioned exactly as before',
  );
  t.same(
    coordinator.transitionTimes,
    [RECONCILE_NOW_MS],
    'the expiry transition is stamped from the coordinator clock',
  );
  t.ok(
    coordinator.readParams[0].includes(RECONCILE_NOW_MS),
    'the expired-active read is bounded by the coordinator clock',
  );
  t.equal(
    coordinator.stats.reservationsReconciled,
    1,
    'stats accumulation unchanged',
  );
  t.equal(
    coordinator.events.length,
    1,
    'reservationReconciled event still emitted',
  );
  t.end();
});

test('event-loop-gap-watchdog keeps sync section entry strictly synchronous',
  async (t) => {
    const watchdogModule = await import(
      '../../src/diagnostics/event-loop-gap-watchdog.js'
    );
    const raftChurnModule = await import(
      '../../src/diagnostics/raft-churn-sync-sections.js'
    );
    t.equal(
      watchdogModule.enterSyncSection,
      undefined,
      'raw enterSyncSection is not exported for async span misuse',
    );
    t.equal(
      watchdogModule.exitSyncSection,
      undefined,
      'raw exitSyncSection is not exported for async span misuse',
    );
    t.equal(
      raftChurnModule.trackStorageReservationReconcile,
      undefined,
      'async span wrapper trackStorageReservationReconcile is removed',
    );
    t.end();
  });

test('stuck_transaction_heal section is recorded around the current participant hold sweep', async (t) => {
  const {default: Database} = await import('better-sqlite3');
  const {PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS} =
    await import('../../src/partition/partition-service-participant-transaction-cadence-methods.js');
  const {openParticipantTransactionStore} =
    await import('../../src/partition/partition-participant-transaction-store.js');
  const db = new Database(':memory:');
  try {
    openParticipantTransactionStore(db);
    const service = Object.assign({
      db,
      partitionId: 'p-1',
      preparedStateHoldTimeoutMs: 1000,
      logger: {info: () => {}, warn: () => {}, error: () => {}, debug: () => {}},
    }, PARTITION_SERVICE_PARTICIPANT_TRANSACTION_CADENCE_METHODS);
    const site = RAFT_CHURN_SYNC_SECTION.STUCK_TRANSACTION_HEAL;
    const before = siteSnapshot(site)?.count || 0;
    const released = service.enforcePreparedStateHoldTimeouts(5000);
    t.equal(released, 0, 'the current sweep never releases PREPARED custody');
    t.equal(siteSnapshot(site)?.count || 0, before + 1,
      'the current participant sweep entered its sync section');
  } finally {
    db.close();
  }
  t.end();
});

test('reconcileReservations coalesces concurrent overlapping sweeps into one in-flight pass', async (t) => {
  const {RebalanceCoordinator} = await import('../../src/rebalancer/rebalance-coordinator.js');
  let sweepCalls = 0;
  let releaseSweep = null;
  const gate = new Promise((resolve) => {
    releaseSweep = resolve;
  });
  const coordinator = Object.create(RebalanceCoordinator.prototype);
  coordinator.reconcileReservationsInFlight = null;
  coordinator.runReservationReconcileSweep = async () => {
    sweepCalls += 1;
    await gate;
    return {expired: 0, orphansReleased: 0};
  };
  const first = coordinator.reconcileReservations();
  const second = coordinator.reconcileReservations();
  releaseSweep();
  const [res1, res2] = await Promise.all([first, second]);
  t.equal(sweepCalls, 1, 'concurrent callers share one single-flight reservation sweep');
  t.same(res1, res2);
  const third = await coordinator.reconcileReservations();
  t.equal(sweepCalls, 2, 'subsequent call after settle runs a fresh sweep');
  t.same(third, {expired: 0, orphansReleased: 0});
  t.end();
});

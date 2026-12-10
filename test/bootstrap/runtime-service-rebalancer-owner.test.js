/**
 * Unit tests for RuntimeServiceRebalancerOwner — discovery + leadership fan-out.
 *
 * Proves the owner's responsibility: while leader, maintain exactly one
 * rebalancer per ACTIVE runtime-service definition (excluding inactive and
 * non-runtime entities), constructed with the correct entityType/entityId, and
 * quiesce all when not leader so exactly one node plans cluster-wide.
 *
 * Scope note: this proves the owner's fan-out, not that 5432 opens. The
 * binding-observable proof (a RUNTIME_SERVICE ADD is actually planned) is the
 * already-green test/integration/pgwire-rebalance.integration.test.js — the
 * owner constructs that exact rebalancer config (entityType runtime_service,
 * entityId sys-postgres-wire) — plus the live placement check after wiring.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  RuntimeServiceRebalancerOwner,
  attachRuntimeServiceRebalancerOwner,
} from '../../src/bootstrap/shared/runtime-service-rebalancer-setup.js';
import {ConfigurationManager} from
  '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {RECONCILE_REASON} from
  '../../src/workflow/reconcile-queue-constants.js';

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function makeFakeRebalancer(record, opts) {
  const rebalancer = {
    opts,
    initialized: false,
    leaderCalls: [],
    shutdownCalls: 0,
    initialize() {
      this.initialized = true;
    },
    setLeader(value) {
      this.leaderCalls.push(value);
    },
    wakeReasons: [],
    enqueueRebalanceCheck(reason) {
      this.wakeReasons.push(reason);
      return true;
    },
    shutdown() {
      this.shutdownCalls += 1;
    },
  };
  record.push(rebalancer);
  return rebalancer;
}

function makeOwner(definitions, record) {
  const listeners = new Set();
  const cache = {
    filter: (table, predicate) => definitions.filter(predicate),
    onCacheChange: (listener) => listeners.add(listener),
    offCacheChange: (listener) => listeners.delete(listener),
    emitChange: (tableName, operation = 'INSERT', row = {}) => {
      for (const listener of listeners) {
        listener(tableName, operation, row);
      }
    },
    listeners,
  };
  const owner = new RuntimeServiceRebalancerOwner({
    nodeId: 'node-1',
    systemTableCache: cache,
    cdcIntegrationService: {sqlQueryEngine: {}},
    tablePolicyService: {},
    messageRouter: {},
    rebalanceCoordinator: {},
    serviceDefinitionsOwner: {reconcileRequestBinding: async () => {}},
    createRebalancer: (opts) => makeFakeRebalancer(record, opts),
  });
  owner.testCache = cache;
  return owner;
}

// Realistic serialized service_definitions rows: there is NO service_type column
// on this table (every row is a runtime service); the owner selects by status.
const PG = {
  service_id: 'sys-postgres-wire',
  status: 'active',
  runtime_kind: 'native_js',
  replica_count: 3,
};
const INACTIVE = {
  service_id: 'svc-off',
  status: 'inactive',
  runtime_kind: 'native_js',
  replica_count: 3,
};
const ANOTHER_ACTIVE = {
  service_id: 'sys-admin-meta',
  status: 'active',
  runtime_kind: 'native_js',
  replica_count: 3,
};

test('RuntimeServiceRebalancerOwner', async (t) => {
  t.beforeEach(initEnv);

  await t.test('constructs no rebalancers until leader', async (t) => {
    const record = [];
    makeOwner([PG], record);
    t.equal(record.length, 0, 'inert before leadership');
  });

  await t.test(
    'a started rebalancer is level-triggered on desired state at once',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG], record);
      owner.setLeader(true);
      t.same(
        record[0].wakeReasons,
        [RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE],
        'the owner does not wait out the generic leadership start delay',
      );
    },
  );

  await t.test(
    'a service_definitions change wakes every owned rebalancer while leader',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG, ANOTHER_ACTIVE], record);
      owner.setLeader(true);
      for (const rebalancer of record) rebalancer.wakeReasons.length = 0;

      owner.testCache.emitChange('service_definitions');
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons),
        [
          [RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE],
          [RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE],
        ],
        'replica_count or runtime_config edits reach the owned rebalancers',
      );

      owner.testCache.emitChange('services');
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [1, 1],
        'placement actuals are not desired-state wakes',
      );

      owner.setLeader(false);
      owner.testCache.emitChange('service_definitions');
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [1, 1],
        'a non-leader owns nothing and wakes nothing',
      );
    },
  );

  await t.test(
    'terminal runtime_service replica_operations and runtime_service services changes wake owned rebalancers',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG, ANOTHER_ACTIVE], record);
      owner.setLeader(true);
      for (const rebalancer of record) rebalancer.wakeReasons.length = 0;

      // Partition churn on replica_operations and services must not wake runtime-service rebalancers.
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'partition',
        type: 'ADD',
        workflow_step: 'ACTIVE',
      });
      owner.testCache.emitChange('services', 'UPSERT', {
        service_type: 'partition',
      });
      // Non-terminal runtime_service steps must not spuriously wake
      // (including REPLACE -> ACTIVE, which still occupies source-removal).
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'runtime_service',
        type: 'ADD',
        workflow_step: 'CREATING',
      });
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'runtime_service',
        type: 'REPLACE',
        workflow_step: 'ACTIVE',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [0, 0],
        'partition churn and non-terminal runtime ops (including REPLACE -> ACTIVE) ' +
          'do not wake runtime rebalancers',
      );

      // Terminal runtime_service ADD -> ACTIVE wakes owned rebalancers immediately.
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'runtime_service',
        type: 'ADD',
        workflow_step: 'ACTIVE',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [1, 1],
        'terminal runtime_service ADD -> ACTIVE wakes owned rebalancers',
      );

      // Terminal runtime_service ADD -> FAILED wakes owned rebalancers immediately.
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'runtime_service',
        type: 'ADD',
        workflow_step: 'FAILED',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [2, 2],
        'terminal runtime_service ADD -> FAILED wakes owned rebalancers',
      );

      // Terminal runtime_service REPLACE -> REMOVED wakes owned rebalancers immediately.
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_type: 'runtime_service',
        type: 'REPLACE',
        workflow_step: 'REMOVED',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [3, 3],
        'terminal runtime_service REPLACE -> REMOVED wakes owned rebalancers',
      );

      // REPLICA_OPERATIONS DELETE for runtime_service wakes owned rebalancers.
      owner.testCache.emitChange('replica_operations', 'DELETE', {
        entity_type: 'runtime_service',
        type: 'ADD',
        workflow_step: 'CREATING',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [4, 4],
        'runtime_service replica_operations DELETE wakes owned rebalancers',
      );

      // Batch/unavailable row on replica_operations wakes owned rebalancers.
      owner.testCache.emitChange('replica_operations', 'UPDATE', null);
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [5, 5],
        'unavailable/batch replica_operations change wakes owned rebalancers',
      );

      // runtime_service row change on services wakes ONLY the matching service.
      owner.testCache.emitChange('services', 'UPSERT', {
        service_type: 'runtime_service',
        service_id: 'sys-postgres-wire-r1',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [6, 5],
        'runtime_service services row change wakes only the matching service',
      );
      owner.shutdown();
    },
  );

  await t.test(
    'targeted CDC routing wakes only the affected serviceId and preserves ' +
      'broadcast when target id is absent',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG, ANOTHER_ACTIVE], record);
      owner.setLeader(true);
      for (const rebalancer of record) rebalancer.wakeReasons.length = 0;

      // CALL_ACTIVATION_LEASES targets only the named service_id.
      owner.testCache.emitChange('call_activation_leases', 'UPSERT', {
        lease_id: 'sys-postgres-wire@n2',
        node_id: 'n2',
        service_id: 'sys-postgres-wire',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [1, 0],
        'call_activation_leases wakes only sys-postgres-wire, not sibling sys-admin-meta',
      );

      // SERVICE_PARTITION_ACCESS targets only the named service_id.
      owner.testCache.emitChange('service_partition_access', 'UPSERT', {
        access_id: 'sys-admin-meta:n1',
        node_id: 'n1',
        service_id: 'sys-admin-meta',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [1, 1],
        'service_partition_access wakes only sys-admin-meta, not sibling sys-postgres-wire',
      );

      // SERVICE_DEFINITIONS with a concrete service_id targets only that service.
      owner.testCache.emitChange('service_definitions', 'UPDATE', {
        replica_count: 5,
        service_id: 'sys-postgres-wire',
        status: 'active',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [2, 1],
        'service_definitions with service_id wakes only the edited service',
      );

      // Unowned service_id wakes 0 owned rebalancers.
      owner.testCache.emitChange('call_activation_leases', 'UPSERT', {
        lease_id: 'unowned-svc@n2',
        node_id: 'n2',
        service_id: 'unowned-svc',
      });
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [2, 1],
        'unowned service_id does not wake any owned rebalancer',
      );

      // Bulk/null row without target id broadcasts to all owned rebalancers.
      owner.testCache.emitChange('call_activation_leases', 'UPSERT', null);
      t.same(
        record.map((rebalancer) => rebalancer.wakeReasons.length),
        [3, 2],
        'missing row/target id falls back to waking all owned rebalancers',
      );
      owner.shutdown();
    },
  );

  await t.test(
    'does not bypass an armed local-mutation-readiness or topology-settling ' +
      'deferral wake or reset backoff/lastCheckAtMs',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG, ANOTHER_ACTIVE], record);
      owner.setLeader(true);
      const pgRebalancer = record.find(
        (r) => r.opts.entityId === 'sys-postgres-wire',
      );
      const adminRebalancer = record.find(
        (r) => r.opts.entityId === 'sys-admin-meta',
      );
      for (const rebalancer of record) {
        rebalancer.wakeReasons.length = 0;
        rebalancer.periodicCheckIntervalMs = 5_000;
        rebalancer.currentInterval = 12_500;
        rebalancer.lastCheckAtMs = 999_000;
      }

      // Simulate an armed local-mutation-readiness / topology-settling wake on PG.
      pgRebalancer.localMutationReadinessWakeListener = () => {};

      owner.testCache.emitChange('call_activation_leases', 'UPSERT', {
        lease_id: 'sys-postgres-wire@n2',
        node_id: 'n2',
        service_id: 'sys-postgres-wire',
      });
      owner.testCache.emitChange('service_partition_access', 'UPSERT', {
        access_id: 'sys-postgres-wire:n1',
        node_id: 'n1',
        service_id: 'sys-postgres-wire',
      });
      owner.testCache.emitChange('service_definitions', 'UPDATE', {
        service_id: 'sys-postgres-wire',
      });
      owner.testCache.emitChange('services', 'UPSERT', {
        service_id: 'sys-postgres-wire-r1',
        service_type: 'runtime_service',
      });
      owner.testCache.emitChange('replica_operations', 'UPDATE', {
        entity_id: 'sys-admin-meta',
        entity_type: 'runtime_service',
        type: 'ADD',
        workflow_step: 'ACTIVE',
      });

      t.same(
        pgRebalancer.wakeReasons,
        [],
        'deferred PG rebalancer is never force-woken while readiness/settling wake is armed',
      );
      t.equal(
        pgRebalancer.currentInterval,
        12_500,
        'deferred PG rebalancer keeps its backed-off currentInterval intact',
      );
      t.equal(
        pgRebalancer.lastCheckAtMs,
        999_000,
        'deferred PG rebalancer keeps its lastCheckAtMs rate-limit floor intact',
      );
      t.same(
        adminRebalancer.wakeReasons,
        [RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE],
        'non-deferred sibling still wakes on terminal runtime_service replica_operations',
      );

      // Once PG disarms its deferral wake, subsequent targeted lease wakes immediately.
      pgRebalancer.localMutationReadinessWakeListener = null;
      owner.testCache.emitChange('call_activation_leases', 'UPSERT', {
        lease_id: 'sys-postgres-wire@n3',
        node_id: 'n3',
        service_id: 'sys-postgres-wire',
      });
      t.same(
        pgRebalancer.wakeReasons,
        [RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE],
        'after disarming deferral wake, targeted activation lease wakes PG immediately',
      );
      t.equal(pgRebalancer.currentInterval, 5_000);
      t.equal(pgRebalancer.lastCheckAtMs, 0);
      owner.shutdown();
    },
  );

  await t.test(
    'on leader: one rebalancer per ACTIVE definition (inactive excluded)',
    async (t) => {
      const record = [];
      const owner = makeOwner([PG, INACTIVE, ANOTHER_ACTIVE], record);
      owner.setLeader(true);
      t.equal(record.length, 2, 'two active services owned, inactive excluded');
      const entityIds = record.map((r) => r.opts.entityId).sort();
      t.same(entityIds, ['sys-admin-meta', 'sys-postgres-wire']);
      const pg = record.find((r) => r.opts.entityId === 'sys-postgres-wire');
      t.equal(pg.opts.entityType, 'runtime_service');
      t.equal(pg.opts.nodeId, 'node-1');
      t.ok(pg.initialized, 'initialize() called');
      t.same(pg.leaderCalls, [true], 'rebalancer set leader true');
    },
  );

  await t.test('losing leadership quiesces all', async (t) => {
    const record = [];
    const owner = makeOwner([PG], record);
    owner.setLeader(true);
    owner.setLeader(false);
    t.equal(record[0].shutdownCalls, 1, 'shutdown once on demotion');
    t.same(record[0].leaderCalls, [true, false], 'leader true then false');
    owner.setLeader(true);
    t.equal(record.length, 2, 'fresh rebalancer on re-lead');
  });

  await t.test(
    'refresh while leader adds new and drops removed services',
    async (t) => {
      const record = [];
      const definitions = [PG];
      const cache = {
        filter: (table, predicate) => definitions.filter(predicate),
      };
      const owner = new RuntimeServiceRebalancerOwner({
        nodeId: 'node-1',
        systemTableCache: cache,
        cdcIntegrationService: {sqlQueryEngine: {}},
        tablePolicyService: {},
        messageRouter: {},
        rebalanceCoordinator: {},
        serviceDefinitionsOwner: {reconcileRequestBinding: async () => {}},
        createRebalancer: (opts) => makeFakeRebalancer(record, opts),
      });
      owner.setLeader(true);
      t.equal(record.length, 1, 'pg owned');
      definitions.push({
        service_id: 'svc-2',
        service_type: 'runtime_service',
        status: 'active',
        replica_count: 3,
      });
      owner.refresh();
      t.equal(record.length, 2, 'newly-deployed service picked up');
      definitions.shift();
      owner.refresh();
      const pgRebalancer = record.find(
        (r) => r.opts.entityId === 'sys-postgres-wire',
      );
      t.equal(pgRebalancer.shutdownCalls, 1, 'removed service quiesced');
    },
  );

  await t.test(
    'a service deployed AFTER leadership attach gets an owner on the ' +
    'service_definitions cache change (no leadership move needed)',
    async (t) => {
      const record = [];
      const definitions = [PG];
      const owner = makeOwner(definitions, record);
      owner.setLeader(true);
      t.equal(record.length, 1, 'attach-time scan sees the built-in');

      definitions.push({
        service_id: 'svc-deployed-later',
        status: 'active',
        runtime_kind: 'native_js',
        replica_count: 3,
      });
      owner.testCache.emitChange('service_definitions');
      t.equal(record.length, 2,
        'the cache-change refresh starts a rebalancer for the new service');
      t.equal(record[1].opts.entityId, 'svc-deployed-later');

      owner.testCache.emitChange('nodes');
      t.equal(record.length, 2, 'other tables do not trigger a refresh');

      owner.shutdown();
      t.equal(owner.testCache.listeners.size, 0,
        'shutdown unsubscribes the cache listener');
    });

  await t.test('refresh is a no-op when not leader', async (t) => {
    const record = [];
    const owner = makeOwner([PG], record);
    owner.refresh();
    t.equal(record.length, 0, 'no rebalancers built off-leader');
  });

  await t.test('shutdown quiesces and blocks further leadership', async (t) => {
    const record = [];
    const owner = makeOwner([PG], record);
    owner.setLeader(true);
    owner.shutdown();
    t.equal(record[0].shutdownCalls, 1, 'shutdown on owner shutdown');
    owner.setLeader(true);
    t.equal(record.length, 1, 'no new rebalancer after shutdown');
  });

  await t.test(
    'a late-created service_definitions-p1 replica still gets the ' +
    'leadership sink wired (level-triggered, not attach-time-only)',
    async (t) => {
      const {attachRuntimeServiceRebalancerOwner} = await import(
        '../../src/bootstrap/shared/runtime-service-rebalancer-setup.js');
      const partitionServices = new Map();
      const record = [];
      const handle = attachRuntimeServiceRebalancerOwner({
        nodeId: 'node-late',
        systemTableCache: {
          filter: () => [PG],
          onCacheChange: () => {},
          offCacheChange: () => {},
        },
        cdcIntegrationService: {sqlQueryEngine: {}},
        tablePolicyService: {},
        messageRouter: {},
        rebalanceCoordinator: {},
        serviceDefinitionsOwner: {reconcileRequestBinding: async () => {}},
        createRebalancer: (opts) => makeFakeRebalancer(record, opts),
        partitionServices,
      });
      t.equal(handle.partitionService, null,
        'no local replica at attach time — sink not yet wired');

      let sink = null;
      partitionServices.set('service_definitions-p1-r2', {
        partitionId: 'service_definitions-p1',
        setRebalancerLeadershipSink: (s) => {
          sink = s;
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 5200));
      t.ok(handle.partitionService,
        'the retry wired the sink once the replica appeared');
      t.equal(sink, handle.owner,
        'the owner is the leadership sink');
      handle.detach();
      t.equal(sink, null, 'detach unwires the sink');
    });

  await t.test('missing required dependency throws', async (t) => {
    t.throws(
      () => new RuntimeServiceRebalancerOwner({nodeId: 'n'}),
      'throws on missing deps',
    );
  });

  await t.test('a throwing shutdown does not strand other teardowns', async (t) => {
    const record = [];
    const owner = makeOwner([PG, ANOTHER_ACTIVE], record);
    owner.setLeader(true);
    t.equal(record.length, 2);
    record[0].shutdown = () => {
      throw new Error('boom');
    };
    owner.shutdown();
    t.equal(record[1].shutdownCalls, 1, 'second rebalancer still torn down');
  });
});

test('attachRuntimeServiceRebalancerOwner', async (t) => {
  t.beforeEach(initEnv);

  function makeAttachOptions(partitionServices) {
    return {
      nodeId: 'node-1',
      systemTableCache: {filter: () => []},
      cdcIntegrationService: {sqlQueryEngine: {}},
      tablePolicyService: {},
      messageRouter: {},
      rebalanceCoordinator: {},
      serviceDefinitionsOwner: {reconcileRequestBinding: async () => {}},
      partitionServices,
      createRebalancer: () => ({
        initialize() {},
        setLeader() {},
        shutdown() {},
      }),
    };
  }

  await t.test('binds owner to service_definitions-p1 leadership', async (t) => {
    const partitionService = {
      partitionId: 'service_definitions-p1',
      sink: null,
      setRebalancerLeadershipSink(sink) {
        this.sink = sink;
      },
    };
    const partitionServices = new Map([
      ['service_definitions-p1-r1', partitionService],
    ]);
    const handle = attachRuntimeServiceRebalancerOwner(
      makeAttachOptions(partitionServices),
    );
    t.equal(partitionService.sink, handle.owner, 'owner attached as the sink');
    handle.detach();
    t.equal(partitionService.sink, null, 'detach clears the sink');
  });

  await t.test('inert (no throw) when the partition service is absent', async (t) => {
    const handle = attachRuntimeServiceRebalancerOwner(
      makeAttachOptions(new Map()),
    );
    t.ok(handle.owner, 'owner still constructed');
    t.equal(handle.partitionService, null, 'no partition service bound');
    handle.detach();
  });
});

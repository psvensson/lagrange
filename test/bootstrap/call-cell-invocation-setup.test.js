/**
 * Guard for the production call-cell invocation assembly
 * (src/bootstrap/shared/call-cell-invocation-setup.js): the attachment
 * composes a live CallCellInvoker from the engine + cache + router
 * providers and assigns it to the lifecycle command owner; every absent
 * dependency leaves the owner untouched (the typed DEPENDENCY_REQUIRED
 * refusal stays); an already-attached invoker is never overwritten; and
 * the reduce coordinator's SQL rides the engine's internal path against
 * the registered coordination system tables.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  attachCallCellInvoker,
  CALL_CELL_COORDINATION_SESSION,
} from '../../src/bootstrap/shared/call-cell-invocation-setup.js';
import {TABLES} from '../../src/constants/index.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {
  buildControlPlaneReadAuthority,
} from '../../src/control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_SCHEMAS,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {getSystemTableCdcPolicy} from
  '../../src/cache/cdc-table-policy.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';
import {createMockSystemCache} from '../query/sql-query-engine-test-support.js';
import {
  createCaughtUpLeaderReader,
} from '../test-helpers/artifact-payload-owner-fact-reader.js';

function makeEngineStub(executed, {omitReadWitness = false} = {}) {
  const caughtUpLeaderRead = createCaughtUpLeaderReader(async () => []);
  return {
    executeQuery: async (sql, params, options) => {
      executed.push({sql, options});
      if (/^\s*SELECT\b/iu.test(sql) &&
          sql.includes(TABLES.CALL_ACTIVATION_LEASES)) {
        if (omitReadWitness) {
          return {rows: [], success: true};
        }
        return caughtUpLeaderRead(
          TABLES.CALL_ACTIVATION_LEASES, sql, params, options,
        );
      }
      return {
        affectedRows: sql.startsWith('UPDATE') ? 1 : 0,
        rows: [],
        success: true,
      };
    },
    getTableInfo: () => null,
    getTablePartitions: () => [],
    isPartitionVisibleForRouting: () => true,
    parse: () => ({type: 'SELECT', from: {name: 'fixture'}}),
    partitionResolver: {resolvePartitions: () => []},
    resolveActivePartitionVersion: () => 1,
    queryExecutor: {
      buildSelectSQL: () => 'SELECT 1',
      executeOnPartitions: async () => [],
      getPartitionRecord: () => null,
      resolvePartitionServiceCandidates: () =>
        ({candidates: [], routingSnapshot: null}),
    },
  };
}

function makeAttachment(overrides = {}) {
  const executed = [];
  const owner = overrides.owner ?? {};
  const invoker = attachCallCellInvoker({
    serviceLifecycleCommandOwner: owner,
    sqlQueryEngine: makeEngineStub(executed, overrides.engineOptions),
    systemTableCacheProvider: () => ({get: () => null, getAll: () => []}),
    messageRouterProvider: () => ({deliver: async () => ({success: true})}),
    ...overrides.options,
  });
  return {executed, invoker, owner};
}

test('the attachment composes a live invoker onto the command owner',
  async (t) => {
    const {executed, invoker, owner} = makeAttachment();
    t.ok(invoker, 'an invoker is attached');
    t.equal(owner.callCellInvoker, invoker,
      'the owner dependency is satisfied in place');
    t.equal(invoker._callCellBudgets.nestedCallBudget, 64,
      'default nestedCallBudget aligns with CallCellInvoker and RequestCellCallBridge (64)');
    t.equal(typeof invoker.invoke, 'function');
    // Drive one coordinator write through the composed executeInternal to
    // prove the engine internal path and the registered system tables are
    // the backing store.
    await owner.callCellInvoker._reduceCoordinator.seedInvocation(
      'call-invocation-setup-guard', [1]);
    t.ok(executed.length >= 2,
      'seeding issued SQL through the engine internal path');
    t.ok(
      executed.every((entry) =>
        entry.options?.sessionId === CALL_CELL_COORDINATION_SESSION),
      'coordination SQL rides the dedicated session without ' +
        'issuingServiceId attribution',
    );
    t.ok(
      executed.some((entry) =>
        entry.sql.includes(TABLES.CALL_CELL_REDUCE_SLOTS)) &&
      executed.some((entry) =>
        entry.sql.includes(TABLES.CALL_CELL_REDUCE_RESULTS)),
      'the registered coordination system tables back the coordinator',
    );
    t.end();
  });

test('an already-attached invoker is never overwritten', (t) => {
  const existing = {invoke: async () => '"kept"'};
  const {invoker, owner} = makeAttachment({
    owner: {callCellInvoker: existing},
  });
  t.equal(invoker, existing);
  t.equal(owner.callCellInvoker, existing);
  t.end();
});

test('absent dependencies leave the owner fail-closed', (t) => {
  for (const missing of [
    'serviceLifecycleCommandOwner',
    'sqlQueryEngine',
    'systemTableCacheProvider',
    'messageRouterProvider',
  ]) {
    const owner = {};
    const executed = [];
    const invoker = attachCallCellInvoker({
      serviceLifecycleCommandOwner: owner,
      sqlQueryEngine: makeEngineStub(executed),
      systemTableCacheProvider: () => null,
      messageRouterProvider: () => null,
      [missing]: undefined,
    });
    if (missing === 'serviceLifecycleCommandOwner') {
      t.equal(invoker, null, `${missing} absent refuses attachment`);
      continue;
    }
    t.equal(invoker, null, `${missing} absent refuses attachment`);
    t.equal(owner.callCellInvoker, undefined,
      `${missing} absent leaves the owner untouched`);
  }
  t.end();
});

test('the coordination system tables are registered for bootstrap DDL ' +
  'and CDC-policied as control-no-propagation', (t) => {
  for (const tableName of [
    TABLES.CALL_CELL_REDUCE_SLOTS,
    TABLES.CALL_CELL_REDUCE_RESULTS,
  ]) {
    const schema = SYSTEM_TABLE_SCHEMAS.find(
      (entry) => entry.tableName === tableName);
    t.ok(schema, `${tableName} is in SYSTEM_TABLE_SCHEMAS`);
    const policy = getSystemTableCdcPolicy(tableName);
    t.equal(policy?.internalCachePropagation, false,
      `${tableName} does not propagate into the internal cache`);
    t.equal(policy?.externalCdcAllowed, false,
      `${tableName} never leaves through external CDC`);
  }
  t.end();
});

test('the SQL-runtime handoff boundary attaches the invoker on both the ' +
  'seed and join composition path', async (t) => {
  const {attachSqlRuntimeToStartupOwner} = await import(
    '../../src/bootstrap/shared/startup-sql-runtime-handoff.js');
  const executed = [];
  const commandOwner = {
    catalogOwner: {
      getGateway: () => ({setSqlQueryEngine() {}}),
    },
  };
  const owner = {
    serviceLifecycleCommandOwner: commandOwner,
  };
  const sqlQueryEngine = makeEngineStub(executed);
  attachSqlRuntimeToStartupOwner({
    messageRouter: {deliver: async () => ({success: true})},
    owner,
    sqlQueryEngine,
    systemTableCache: {get: () => null, getAll: () => []},
  });
  t.equal(typeof commandOwner.callCellInvoker?.invoke, 'function',
    'the handoff composed and attached the call-cell invoker, so a ' +
      'production CALL BINDING no longer fails closed DEPENDENCY_REQUIRED');
  t.equal(sqlQueryEngine.serviceLifecycleCommandOwner, commandOwner,
    'the same boundary still binds the owner to the engine');
  t.end();
});

test('W5.4: activation lease coordination SQL requires leader authority ' +
  'instead of preferLeader follower fallback', async (t) => {
  const {executed, owner} = makeAttachment();
  await owner.callCellInvoker._activationLeases.publishActivationLease(
    'svc-activation-wire',
    'node-activation-wire',
  );
  await owner.callCellInvoker._activationLeases.readLease(
    'svc-activation-wire',
    'node-activation-wire',
  );
  const leaseStatements = executed.filter((entry) =>
    entry.sql.includes(TABLES.CALL_ACTIVATION_LEASES));
  t.ok(leaseStatements.length >= 3,
    'activation lease publish and read issued INSERT, UPDATE, and SELECT SQL');
  t.ok(
    leaseStatements.every((entry) => entry.options?.requireLeader === true),
    'every activation lease SQL call enforces requireLeader: true',
  );
  t.ok(
    leaseStatements.every((entry) => entry.options?.preferLeader !== true),
    'activation lease SQL never uses preferLeader follower fallback',
  );
  const leaseSelects = leaseStatements.filter((entry) =>
    /^\s*SELECT\b/iu.test(entry.sql));
  t.ok(leaseSelects.length >= 1,
    'activation lease readback issued a SELECT statement');
  t.ok(
    leaseSelects.every((entry) =>
      entry.options?.readAuthority?.leaderMode ===
        CONTROL_PLANE_READ_LEADER_MODE.REQUIRED &&
      entry.options?.readAuthority?.authoritativeReadMode ===
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED &&
      entry.options?.ownerFactFloor?.partitionId ===
        INITIAL_PARTITION_IDS[TABLES.CALL_ACTIVATION_LEASES]),
    'activation lease SELECT rides readOwnerFact with REQUIRED leader readAuthority and floor',
  );
  t.ok(
    leaseStatements.every((entry) =>
      entry.options?.sessionId === CALL_CELL_COORDINATION_SESSION),
    'activation lease SQL rides the dedicated coordination session',
  );
  // Missing leader readAuthorityWitness on SELECT fails closed via readOwnerFact.
  const unwitnessed = makeAttachment({engineOptions: {omitReadWitness: true}});
  await t.rejects(
    unwitnessed.owner.callCellInvoker._activationLeases.readLease(
      'svc-activation-wire',
      'node-activation-wire',
    ),
    /not_leader/u,
    'readLease without a valid leader readAuthorityWitness fails closed',
  );
  t.end();
});

function createRoutedActivationLeaseFixture() {
  const leasePartitionId = INITIAL_PARTITION_IDS[TABLES.CALL_ACTIVATION_LEASES];
  const leaseReplicaId = `${leasePartitionId}-r1`;
  const leaseSchema = SYSTEM_TABLE_SCHEMAS.find(
    (entry) => entry.tableName === TABLES.CALL_ACTIVATION_LEASES,
  );
  const now = Date.now();
  const leaseRow = {
    service_id: 'svc-routed-f1',
    node_id: 'node-pin-a',
    expires_at_ms: now + 60_000,
    updated_at_ms: now,
  };
  const systemCache = createMockSystemCache(
    [{
      table_id: TABLES.CALL_ACTIVATION_LEASES,
      table_name: TABLES.CALL_ACTIVATION_LEASES,
      partition_key: 'service_id',
      partition_key_type: 'TEXT',
      schema_sql: leaseSchema.sql,
    }],
    [{
      partition_id: leasePartitionId,
      table_name: TABLES.CALL_ACTIVATION_LEASES,
      leader_node_id: 'node-leader-f1',
      partition_key_start: null,
      partition_key_end: null,
      state: 'NORMAL',
    }],
    [{
      service_id: leaseReplicaId,
      service_type: 'partition',
      partition_id: leasePartitionId,
      node_id: 'node-leader-f1',
      raft_role: 'leader',
      address: `node-leader-f1/partition/${leaseReplicaId}`,
      status: 'active',
    }],
    [{
      node_id: 'node-leader-f1',
      status: 'active',
      connection_state: 'ready',
      last_heartbeat: now,
      ready_lease_expires_at: now + 60_000,
    }],
  );
  const state = {includeValidWitness: true, wireDeliveries: []};
  const messageRouter = {
    deliver: async (address, message, deliveryOptions) => {
      state.wireDeliveries.push({address, deliveryOptions, message});
      const floor = message?.leaderRead?.floor;
      const witness = state.includeValidWitness && floor ? {
        appliedIndex: 7,
        commitIndex: 7,
        currentTermApplied: true,
        leaderRead: {floor: {...floor}, kind: message.leaderRead.kind},
        observedAtMs: now,
        partitionId: floor.partitionId,
        role: 'leader',
        servingNodeId: 'node-leader-f1',
        servingReplicaId: leaseReplicaId,
        state: 'observed',
        term: 3,
      } : undefined;
      return buildDeliveryEnvelope({acknowledged: true}, {
        rowSetComplete: true,
        rows: [leaseRow],
        success: true,
        ...(witness ? {readAuthorityWitness: witness} : {}),
      });
    },
  };
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter,
    nodeId: 'node-caller-f1',
    systemCache,
  });
  return {engine, leasePartitionId, messageRouter, state, systemCache};
}

test('F1: real SQLQueryEngine without cdcIntegrationService forwards ' +
  'ownerFactFloor over routed QUERY wire and enforces witness fail-closed', async (t) => {
  const {
    engine, leasePartitionId, messageRouter, state, systemCache,
  } = createRoutedActivationLeaseFixture();
  const owner = {};
  try {
    attachCallCellInvoker({
      messageRouterProvider: () => messageRouter,
      serviceLifecycleCommandOwner: owner,
      sqlQueryEngine: engine,
      systemTableCacheProvider: () => systemCache,
    });

    const lease = await owner.callCellInvoker._activationLeases.readLease(
      'svc-routed-f1',
      'node-pin-a',
    );
    t.equal(lease?.service_id, 'svc-routed-f1',
      'routed SELECT with valid owner_fact witness returns authoritative lease row');
    t.equal(lease?.node_id, 'node-pin-a');
    t.equal(state.wireDeliveries.length, 1, 'exactly one routed partition QUERY crossed the wire');
    const firstLeaderRead = state.wireDeliveries[0].message?.leaderRead;
    t.equal(firstLeaderRead?.kind, 'owner_fact',
      'routed wire QUERY carries leaderRead.kind === owner_fact');
    t.equal(firstLeaderRead?.floor?.partitionId, leasePartitionId,
      'routed wire QUERY carries exact ownerFactFloor.partitionId');

    // Ordered LIMIT SELECT exercises buildRangeStepExecOptions ownerFactFloor forwarding.
    const orderedResult = await engine.executeQuery(
      `SELECT service_id, node_id FROM ${TABLES.CALL_ACTIVATION_LEASES} ` +
        'ORDER BY service_id ASC LIMIT 5',
      [],
      {
        ownerFactFloor: {index: 0, partitionId: leasePartitionId, term: 0},
        readAuthority: buildControlPlaneReadAuthority({
          authoritativeReadMode: CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
          leaderMode: CONTROL_PLANE_READ_LEADER_MODE.REQUIRED,
          routingReadinessDimension:
            CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
        }),
        requireLeader: true,
        sessionId: CALL_CELL_COORDINATION_SESSION,
      },
    );
    t.equal(orderedResult.success, true, 'range-ordered LIMIT SELECT succeeds with floor');
    const lastLeaderRead = state.wireDeliveries.at(-1)?.message?.leaderRead;
    t.equal(lastLeaderRead?.kind, 'owner_fact',
      'range-ordered LIMIT SELECT forwards ownerFactFloor over the wire');
    t.equal(lastLeaderRead?.floor?.partitionId, leasePartitionId);

    // Without a valid readAuthorityWitness, routed readActivationLeaseOwnerFact fails closed.
    state.includeValidWitness = false;
    await t.rejects(
      owner.callCellInvoker._activationLeases.readLease('svc-routed-f1', 'node-pin-a'),
      /not_leader/u,
      'routed readLease fails closed when partition omits readAuthorityWitness',
    );
  } finally {
    await engine.shutdown();
  }
  t.end();
});

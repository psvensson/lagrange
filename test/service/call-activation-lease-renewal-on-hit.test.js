/**
 * Core regression witness for Fix 1: coalesced half-life activation lease
 * renewal on healthy shard hits.
 *
 * Proves:
 *   1. An initial HOST_CELL_UNAVAILABLE miss publishes [T0, T0 + 120s];
 *      subsequent healthy hits before half-life (T0 + 10s, T0 + 30s) emit 0
 *      writes; concurrent healthy hits past half-life (T0 + 65s) coalesce into
 *      exactly 1 renewal extending lease_expires_at to T0 + 185s; and
 *      liveActivationPinNodeIds() at T0 + 130s keeps the node pinned.
 *   2. Unleased base RF replicas emit 0 lease writes on healthy hits.
 *   3. Cross-node CDC renewal works when Node A publishes and Node B serves
 *      healthy hits via CallBindingRouteResolver's live SystemTableCache, with
 *      local high-water coalescing preventing storms during CDC lag.
 *   4. Idle nodes still reclaim cleanly after lease expiry, and background
 *      renewal errors never block healthy shard execution or poison retries.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {CDC_OPERATION} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  buildBindingDeployment,
  createRuntimeReplicaRow,
} from './call-binding-fixture-helper.js';
import {
  ACTIVATION_LEASE_RENEWAL_OUTCOME,
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
  liveActivationPinNodeIds,
} from '../../src/service/call-activation-lease-owner.js';
import {CallBindingRouteResolver} from
  '../../src/service/call-binding-route-resolver.js';
import {CallCellInvoker} from '../../src/service/call-cell-invoker.js';
import {
  CALL_CELL_PARTIAL_KEY_PREFIX,
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallRoutingFailure,
} from '../../src/service/call-cell-routing-contract.js';

const BASE_NOW_MS = 1_700_000_000_000;
const ACTIVATION_LEASE_MS = 120_000;
const TENANT_ID = 'tenant-lease-renewal';
const BINDING_NAME = 'score-accounts';
const DECLARED_STATEMENT = 'SELECT id, score FROM accounts';
const ARTIFACT_DIGEST = `sha256:${'a'.repeat(64)}`;
const PACKAGE_ID = `service-package-${'b'.repeat(64)}`;
const SECURITY_CONTEXT = Object.freeze({
  principal: 'app-user',
  roles: Object.freeze(['application']),
  tenantId: TENANT_ID,
});

function buildBindingFixture() {
  return buildBindingDeployment({
    artifactDigest: ARTIFACT_DIGEST,
    kind: 'call',
    name: BINDING_NAME,
    packageId: PACKAGE_ID,
    payloadLabel: 'lease-renewal-fixture',
    securityContext: SECURITY_CONTEXT,
    statement: DECLARED_STATEMENT,
  });
}

function seedSystemCache(fixture, readyNodes) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
    CDC_OPERATION.UPSERT,
    fixture.bindingRow,
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
    CDC_OPERATION.UPSERT,
    fixture.definition,
  );
  for (let i = 0; i < readyNodes.length; i += 1) {
    const nodeId = readyNodes[i];
    cache.applySystemTableChange(
      SYSTEM_TABLE_NAME.SERVICES,
      CDC_OPERATION.UPSERT,
      {
        ...createRuntimeReplicaRow(
          fixture.definition.service_id,
          `${fixture.definition.service_id}-r${i + 1}`,
          nodeId,
          ReplicaStatus.ACTIVE,
        ),
        created_at: BASE_NOW_MS,
        updated_at: BASE_NOW_MS,
      },
    );
  }
  return cache;
}

function createLeaseStore({
  caches = [],
  failNextWrite = false,
  propagateCdc = true,
  yieldBeforeCommit = false,
} = {}) {
  const rows = new Map();
  let writeCommits = 0;
  let shouldFailNext = failNextWrite;
  let pendingGate = null;

  function parseInsertValues(sql) {
    const match = /VALUES\s*\('([^']+)',\s*'([^']+)',\s*'([^']+)',\s*(\d+),\s*(\d+)\)/iu
      .exec(sql);
    if (!match) throw new Error(`unexpected INSERT sql: ${sql}`);
    return {
      lease_expires_at: Number(match[4]),
      lease_id: match[1],
      node_id: match[3],
      requested_at: Number(match[5]),
      service_id: match[2],
    };
  }

  function parseUpdateValues(sql) {
    const match = /lease_expires_at = (\d+),\s*requested_at = (\d+)\s+WHERE lease_id = '([^']+)'\s+AND lease_expires_at < (\d+)/iu
      .exec(sql);
    if (!match) throw new Error(`unexpected UPDATE sql: ${sql}`);
    return {
      guardExpiry: Number(match[4]),
      lease_expires_at: Number(match[1]),
      lease_id: match[3],
      requested_at: Number(match[2]),
    };
  }

  function syncRowToCaches(row) {
    if (!propagateCdc) return;
    for (const cache of caches) {
      cache.applySystemTableChange(
        SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES,
        CDC_OPERATION.UPSERT,
        {...row},
      );
    }
  }

  async function executeInternal(sql) {
    if (yieldBeforeCommit) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (pendingGate) {
      await pendingGate;
    }
    if (shouldFailNext) {
      shouldFailNext = false;
      return {
        error: 'leader_unavailable',
        failureCode: 'NOT_LEADER',
        rows: [],
        success: false,
      };
    }
    if (sql.startsWith('INSERT OR IGNORE')) {
      const row = parseInsertValues(sql);
      if (rows.has(row.lease_id)) {
        return {affectedRows: 0, rows: [], success: true};
      }
      rows.set(row.lease_id, row);
      writeCommits += 1;
      syncRowToCaches(row);
      return {affectedRows: 1, rows: [], success: true};
    }
    if (sql.startsWith('UPDATE')) {
      const update = parseUpdateValues(sql);
      const existing = rows.get(update.lease_id);
      if (!existing || existing.lease_expires_at >= update.guardExpiry) {
        return {affectedRows: 0, rows: [], success: true};
      }
      const next = {
        ...existing,
        lease_expires_at: update.lease_expires_at,
        requested_at: update.requested_at,
      };
      rows.set(update.lease_id, next);
      writeCommits += 1;
      syncRowToCaches(next);
      return {affectedRows: 1, rows: [], success: true};
    }
    if (sql.startsWith('SELECT')) {
      const match = /WHERE lease_id = '([^']+)'/iu.exec(sql);
      const row = match ? rows.get(match[1]) : null;
      return {rows: row ? [{...row}] : [], success: true};
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }

  return {
    executeInternal,
    getRow: (leaseId) => rows.get(leaseId) || null,
    getWriteCommits: () => writeCommits,
    setFailNextWrite: (flag) => {
      shouldFailNext = flag;
    },
    setPendingGate: (promise) => {
      pendingGate = promise;
    },
    setPropagateCdc: (flag) => {
      propagateCdc = flag;
    },
  };
}

function createStubCoordinator() {
  return {
    acquireReduceLease: async () => {},
    publishFinalSnapshot: async () => {},
    publishPartial: async () => {},
    releaseReduceLease: async () => {},
    resolveCompletePartialSet: async () => ({
      partials: [['k', 1]],
      witness: {slots: [1]},
    }),
    seedInvocation: async () => {},
  };
}

function makeInvokerHarness({
  activationLeases,
  cache,
  nowProvider,
  shardHostNodeId,
  coldUntilLeasePublished = false,
}) {
  const routeResolver = new CallBindingRouteResolver({
    systemTableCache: cache,
  });
  let shardAttempts = 0;
  const statementAdapter = {
    invoke: async (req) => {
      if (req.exportName === 'reduce') {
        return {
          componentResult: '{"ok":true}',
          replicaId: req.expectedReplicaId,
        };
      }
      shardAttempts += 1;
      if (coldUntilLeasePublished && shardAttempts === 1) {
        throw createCallRoutingFailure(
          CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
          `no ready Cell on host: ${req.hostNodeId}`,
          {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
        );
      }
      return {
        componentResult: '{"ok":true}',
        partials: [{key: `${CALL_CELL_PARTIAL_KEY_PREFIX}k`, partial: '1'}],
        replicaId: `rep-${req.hostNodeId}`,
      };
    },
  };
  const invoker = new CallCellInvoker({
    activationLeases,
    activationRetryIntervalMs: 1,
    activationWaitMs: 5_000,
    batchExecutor: {
      executeBatches: async () => [],
      planShards: () => ({
        shards: [{partitionId: 'accounts-p1'}],
        tableName: 'accounts',
      }),
    },
    batchRowBound: 64,
    emitBudget: 8,
    nestedCallBudget: 4,
    nowProvider,
    partialLimit: 64,
    partitionTopology: {
      resolveShardHost: (_table, partitionId) => Object.freeze({
        activePartitionVersion: 1,
        hostNodeId: shardHostNodeId(),
        partitionId,
        partitionVersion: 1,
      }),
    },
    reduceCoordinator: createStubCoordinator(),
    routeResolver,
    statementAdapter,
  });
  return {getShardAttempts: () => shardAttempts, invoker};
}

async function flushAsyncRenewals() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('initial miss publishes [T0, T0+120s], early hits emit 0 writes, concurrent ' +
  'hits past half-life coalesce into 1 renewal extending to T0+185s, and ' +
  'liveActivationPinNodeIds keeps the node pinned at T0+130s', async () => {
  const fixture = buildBindingFixture();
  const serviceId = fixture.definition.service_id;
  const cache = seedSystemCache(fixture, ['node-1', 'node-2', 'node-3', 'node-4']);
  const leaseStore = createLeaseStore({
    caches: [cache],
    yieldBeforeCommit: true,
  });
  let currentNowMs = BASE_NOW_MS;
  let targetHost = 'node-4';
  const activationLeases = createCallActivationLeaseOwner({
    executeInternal: leaseStore.executeInternal,
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider: () => currentNowMs,
  });
  const harness = makeInvokerHarness({
    activationLeases,
    cache,
    coldUntilLeasePublished: true,
    nowProvider: () => currentNowMs,
    shardHostNodeId: () => targetHost,
  });

  // 1. Initial miss on node-4 publishes lease [T0, T0 + 120s].
  const firstResult = await harness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(firstResult, '{"ok":true}');
  assert.equal(leaseStore.getWriteCommits(), 1, 'initial miss publishes 1 lease');
  const leaseId = buildActivationLeaseId(serviceId, 'node-4');
  assert.equal(
    leaseStore.getRow(leaseId)?.lease_expires_at,
    BASE_NOW_MS + ACTIVATION_LEASE_MS,
    'initial lease expires at T0 + 120s',
  );

  // 2. Healthy hits at T0 + 10s and T0 + 30s (before half-life) emit 0 writes.
  for (const offsetMs of [10_000, 30_000]) {
    currentNowMs = BASE_NOW_MS + offsetMs;
    await harness.invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    });
  }
  await flushAsyncRenewals();
  assert.equal(
    leaseStore.getWriteCommits(),
    1,
    'healthy hits before half-life emit 0 extra lease writes',
  );

  // 3. Unleased base RF replica (node-1) emits 0 writes even past T0 + 65s.
  targetHost = 'node-1';
  currentNowMs = BASE_NOW_MS + 65_000;
  await harness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  await flushAsyncRenewals();
  assert.equal(
    leaseStore.getWriteCommits(),
    1,
    'unleased base RF host emits 0 lease writes on healthy hit',
  );
  assert.equal(
    leaseStore.getRow(buildActivationLeaseId(serviceId, 'node-1')),
    null,
    'base RF host stays unleased',
  );

  // 4. 8 concurrent healthy hits on node-4 at T0 + 65s plus an advancing-clock
  //    hit while renewal is in flight coalesce into EXACTLY 1 renewal extending
  //    lease_expires_at to T0 + 185s.
  targetHost = 'node-4';
  currentNowMs = BASE_NOW_MS + 65_000;
  let releaseRenewalGate;
  leaseStore.setPendingGate(new Promise((resolve) => {
    releaseRenewalGate = resolve;
  }));
  const concurrentHits = Array.from({length: 8}, () =>
    harness.invoker.invoke({
      argumentsJson: '{}',
      name: BINDING_NAME,
      securityContext: SECURITY_CONTEXT,
    }));
  await Promise.all(concurrentHits);
  // While the single in-flight renewal is still paused on the gate, a later
  // hit at T0 + 65_005ms sees the in-flight target expiry and emits 0 follow-up!
  currentNowMs = BASE_NOW_MS + 65_005;
  await harness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  releaseRenewalGate();
  leaseStore.setPendingGate(null);
  await flushAsyncRenewals();

  assert.equal(
    leaseStore.getWriteCommits(),
    2,
    '8 concurrent healthy hits past half-life emit exactly 1 coalesced renewal',
  );
  assert.equal(
    leaseStore.getRow(leaseId)?.lease_expires_at,
    BASE_NOW_MS + 65_000 + ACTIVATION_LEASE_MS,
    'renewal extends lease_expires_at to T0 + 185s',
  );

  // 5. At T0 + 130s (past original 120s cliff), liveActivationPinNodeIds still
  //    pins node-4 -> 0 node_not_in_target evictions!
  assert.deepEqual(
    liveActivationPinNodeIds({
      nowMs: BASE_NOW_MS + 130_000,
      serviceId,
      systemTableCache: cache,
    }),
    ['node-4'],
    'node-4 stays pinned past original 120s cliff',
  );

  // 6. Idle reclaimability: without further traffic, node-4 expires cleanly
  //    after T0 + 185s.
  assert.deepEqual(
    liveActivationPinNodeIds({
      nowMs: BASE_NOW_MS + 190_000,
      serviceId,
      systemTableCache: cache,
    }),
    [],
    'idle node expires cleanly once traffic stops',
  );
});

test('cross-node CDC renewal works when Node A publishes and Node B serves ' +
  'healthy hits, without CDC-lag storms or blocking on renewal errors', async () => {
  const fixture = buildBindingFixture();
  const serviceId = fixture.definition.service_id;
  const nodeACache = seedSystemCache(fixture, ['node-1', 'node-4']);
  const nodeBCache = seedSystemCache(fixture, ['node-1', 'node-4']);
  const leaseStore = createLeaseStore({
    caches: [nodeACache, nodeBCache],
    yieldBeforeCommit: true,
  });
  let currentNowMs = BASE_NOW_MS;

  const ownerA = createCallActivationLeaseOwner({
    executeInternal: leaseStore.executeInternal,
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider: () => currentNowMs,
  });
  const ownerB = createCallActivationLeaseOwner({
    executeInternal: leaseStore.executeInternal,
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider: () => currentNowMs,
  });

  // Node A publishes initial lease; CDC replicates it to Node B's cache.
  await ownerA.publishActivationLease(serviceId, 'node-4');
  assert.equal(leaseStore.getWriteCommits(), 1);

  const nodeBHarness = makeInvokerHarness({
    activationLeases: ownerB,
    cache: nodeBCache,
    nowProvider: () => currentNowMs,
    shardHostNodeId: () => 'node-4',
  });

  // Healthy hit on Node B at T0 + 20s sees fresh CDC lease -> 0 writes.
  currentNowMs = BASE_NOW_MS + 20_000;
  await nodeBHarness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  await flushAsyncRenewals();
  assert.equal(leaseStore.getWriteCommits(), 1, 'Node B skips fresh CDC lease');

  // Transient renewal failure at T0 + 65s does not block healthy hit or poison
  // subsequent retry.
  currentNowMs = BASE_NOW_MS + 65_000;
  leaseStore.setFailNextWrite(true);
  const resDuringError = await nodeBHarness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(resDuringError, '{"ok":true}', 'healthy hit succeeds non-blocking');
  await flushAsyncRenewals();
  assert.equal(leaseStore.getWriteCommits(), 1, 'failed renewal did not commit');

  // Next hit at T0 + 66s retries renewal even while CDC propagation is paused;
  // immediate second hit at T0 + 66.1s sees local high-water mark -> 0 storm!
  leaseStore.setPropagateCdc(false);
  currentNowMs = BASE_NOW_MS + 66_000;
  await nodeBHarness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  await flushAsyncRenewals();
  assert.equal(leaseStore.getWriteCommits(), 2, 'retry renewal commits once');

  currentNowMs = BASE_NOW_MS + 66_100;
  const freshCheck = await ownerB.renewActivationLeaseIfApproachingExpiry(
    serviceId,
    'node-4',
    {systemTableCache: nodeBCache},
  );
  assert.equal(
    freshCheck.outcome,
    ACTIVATION_LEASE_RENEWAL_OUTCOME.FRESH,
    'local high-water mark suppresses writes during CDC propagation lag',
  );
  assert.equal(leaseStore.getWriteCommits(), 2);
});

test('expired activation leases in cache or local high-water map return ' +
  'NOT_LEASED with 0 SQL writes and never resurrect on healthy hits', async () => {
  const fixture = buildBindingFixture();
  const serviceId = fixture.definition.service_id;
  const node4LeaseId = buildActivationLeaseId(serviceId, 'node-4');
  const expiredAtMs = BASE_NOW_MS + ACTIVATION_LEASE_MS;

  // 1. Expired lease row in systemTableCache (empty local high-water map) at
  //    exact boundary (nowMs === lease_expires_at) and past expiry returns
  //    NOT_LEASED with 0 SQL writes.
  const cacheWithExpiredRow = seedSystemCache(fixture, ['node-1', 'node-4']);
  cacheWithExpiredRow.applySystemTableChange(
    SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES,
    CDC_OPERATION.UPSERT,
    {
      lease_expires_at: expiredAtMs,
      lease_id: node4LeaseId,
      node_id: 'node-4',
      requested_at: BASE_NOW_MS,
      service_id: serviceId,
    },
  );
  let sqlCalls = 0;
  let currentNowMs = expiredAtMs;
  const cacheOnlyOwner = createCallActivationLeaseOwner({
    executeInternal: async () => {
      sqlCalls += 1;
      throw new Error('expired lease must emit 0 SQL writes');
    },
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider: () => currentNowMs,
  });

  const boundaryOutcome = await cacheOnlyOwner.renewActivationLeaseIfApproachingExpiry(
    serviceId,
    'node-4',
    {systemTableCache: cacheWithExpiredRow},
  );
  assert.deepEqual(boundaryOutcome, {
    leaseId: node4LeaseId,
    outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.NOT_LEASED,
  });
  currentNowMs = expiredAtMs + 30_000;
  const pastExpiryOutcome = await cacheOnlyOwner.renewActivationLeaseIfApproachingExpiry(
    serviceId,
    'node-4',
    {systemTableCache: cacheWithExpiredRow},
  );
  assert.deepEqual(pastExpiryOutcome, {
    leaseId: node4LeaseId,
    outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.NOT_LEASED,
  });
  assert.equal(sqlCalls, 0, 'expired cache row emits 0 SQL calls');

  // 2. Expired entry in knownLeaseExpiryByLeaseId (both with empty cache and
  //    through a live healthy CallCellInvoker hit on an unpinned base RF host)
  //    returns NOT_LEASED with 0 writes and never resurrects into a live pin.
  const liveCache = seedSystemCache(fixture, ['node-1', 'node-4']);
  const leaseStore = createLeaseStore({caches: [liveCache]});
  let invokerNowMs = BASE_NOW_MS;
  const owner = createCallActivationLeaseOwner({
    executeInternal: leaseStore.executeInternal,
    leaseMs: ACTIVATION_LEASE_MS,
    nowProvider: () => invokerNowMs,
  });

  await owner.publishActivationLease(serviceId, 'node-4');
  assert.equal(leaseStore.getWriteCommits(), 1);

  // Exact expiry boundary with empty systemTableCache tests knownLeaseExpiryByLeaseId alone.
  invokerNowMs = expiredAtMs;
  const knownOnlyOutcome = await owner.renewActivationLeaseIfApproachingExpiry(
    serviceId,
    'node-4',
    {systemTableCache: new SystemTableCache()},
  );
  assert.deepEqual(knownOnlyOutcome, {
    leaseId: node4LeaseId,
    outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.NOT_LEASED,
  });
  assert.equal(leaseStore.getWriteCommits(), 1, 'expired local known entry emits 0 writes');

  // Healthy CallCellInvoker hits past expiry on node-1 (whose prior lease expired)
  // never resurrect the expired lease into a live activation pin.
  await owner.publishActivationLease(serviceId, 'node-1');
  assert.equal(leaseStore.getWriteCommits(), 2);
  const node1ExpiredAt = invokerNowMs + ACTIVATION_LEASE_MS;
  invokerNowMs = node1ExpiredAt + 5_000;
  const harness = makeInvokerHarness({
    activationLeases: owner,
    cache: liveCache,
    nowProvider: () => invokerNowMs,
    shardHostNodeId: () => 'node-1',
  });
  const healthyRes = await harness.invoker.invoke({
    argumentsJson: '{}',
    name: BINDING_NAME,
    securityContext: SECURITY_CONTEXT,
  });
  assert.equal(healthyRes, '{"ok":true}');
  await flushAsyncRenewals();
  assert.equal(
    leaseStore.getWriteCommits(),
    2,
    'healthy hit against expired unpinned base RF replica emits 0 writes',
  );
  assert.deepEqual(
    liveActivationPinNodeIds({
      nowMs: invokerNowMs,
      serviceId,
      systemTableCache: liveCache,
    }),
    [],
    'expired lease is never resurrected into a live pin',
  );
});

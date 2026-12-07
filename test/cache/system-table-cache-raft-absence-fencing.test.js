import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {SystemTableCache, CDC_OPERATIONS}
  from '../../src/cache/system-table-cache.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {hydrateCdcPropagatedTablesFromAuthority} from
  '../../src/cdc/cdc-integration-service-authoritative-catchup.js';
import {repairDeletedRowVisibility} from
  '../../src/cdc/cdc-cache-deletion-visibility.js';
import {applyCommittedPartitionCdcEventToCache} from
  '../../src/control-plane/control-plane-system-table-gateway-cache-reconciliation.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_SCOPE,
  ControlPlaneSystemTableGateway,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {CONTROL_PLANE_CACHE_RECONCILE_DELETE_POLICY} from
  '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {resolveServiceDefinitionOutcomeForCreate} from
  '../../src/node/runtime-service-definition-resolution.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {CDCHandler} from '../../src/message-group/cdc-handler.js';
import {SYSTEM_TABLE_CACHE_MUTATION_MODE} from
  '../../src/cache/cache-constants.js';
import {AUTHORITATIVE_READ_SOURCE} from
  '../../src/cdc/cdc-integration-service-shared-constants.js';
import {TABLES} from '../../src/constants/index.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {createMockMessageRouter} from '../query/sql-query-engine-test-support.js';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node-3'}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('committed CDC INSERT at sourceLogIndex > leader appliedIndex is not fenced by proposal-vs-read wall-clock race and unblocks awaitProjectionAt', async (t) => {
  const cache = new SystemTableCache();
  const proposalHlc =
    '1796683375481-0-replace-replica-ddf9f18ea85b866a14afe0787b793d18';
  const readObservedAtMs = 1796683375500;
  const merchantsRow = {
    table_id: 'tbl-d76443ca7bbb7acc03d48f935b80e344',
    table_name: 'merchants',
    partition_key: 'merchant_id',
    schema_definition: '{}',
    table_policies: '{}',
    partition_count: 1,
    active_partition_version: 1,
    created_at: 1796683374572,
    updated_at: 1796683374572,
    updated_at_hlc: proposalHlc,
  };

  const cdcService = new CDCIntegrationService({
    nodeId: '00000000-0000-4000-8000-000000000003',
    systemTableCache: cache,
  });
  cdcService.executeAuthoritativeSystemTableRead = async () => ({
    success: true,
    source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
    rows: [],
    readAuthorityWitness: {
      state: 'observed',
      partitionId: 'tables-p1',
      role: 'leader',
      term: 2,
      appliedIndex: 60,
      commitIndex: 60,
      servingNodeId: '00000000-0000-4000-8000-000000000002',
      servingReplicaId: 'replace-replica-ddf9f18ea85b866a14afe0787b793d18',
      observedAtMs: readObservedAtMs,
    },
  });

  // Catch-up hydration observes tables-p1 at appliedIndex 60 with observedAtMs >
  // proposalHlc.physical (the exact in-flight Raft proposal race).
  const hydration = await hydrateCdcPropagatedTablesFromAuthority(cdcService, {
    tables: [TABLES.TABLES],
    now: () => readObservedAtMs - 10,
  });
  t.equal(hydration.tablesHydrated, 1, 'tables catch-up hydration completed');
  t.equal(cache.getLastAuthoritativeObservedAtMs(TABLES.TABLES), readObservedAtMs);

  const waitPromise = cdcService.awaitProjectionAt({
    tableName: TABLES.TABLES,
    key: merchantsRow.table_id,
    originHlc: proposalHlc,
  }, {statement: 'CREATE TABLE'});

  // Deliver the committed Raft log index 61 CDC event through the message-group
  // CDCHandler path (as node 3 receives from mg-3).
  const handler = new CDCHandler(cache);
  handler.initialize();
  handler.subscribe(TABLES.TABLES);
  handler.applyImmediate({
    tableName: TABLES.TABLES,
    operation: CDC_OPERATIONS.INSERT,
    data: merchantsRow,
    timestamp: proposalHlc,
    sourcePartition: 'tables-p1',
    sourceReplica: 'replace-replica-ddf9f18ea85b866a14afe0787b793d18',
    sourceLogIndex: 61,
    sourceOrdinal: 0,
    eventKey: 'entry:dwrite-participant-18129b4e74031f14',
    entryId: 'dwrite-participant-18129b4e74031f14',
  });

  const outcome = await waitPromise;
  t.equal(outcome.outcome, 'reached', 'awaitProjectionAt resolves immediately');
  t.equal(
    cache.get(TABLES.TABLES, merchantsRow.table_id)?.updated_at_hlc,
    proposalHlc,
    'cached row carries the committed origin HLC',
  );
  t.equal(
    cache.getTableRevisionWatermark(TABLES.TABLES)?.lastSourceLogIndex,
    61,
    'table revision watermark advances to committed sourceLogIndex 61',
  );

  // Also verify direct local replica applyCommittedPartitionCdcEventToCache path.
  const cache2 = new SystemTableCache();
  cache2.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: readObservedAtMs,
    appliedIndex: 60,
    partitionId: 'tables-p1',
    causeId: 'cdc-authoritative-catchup',
  });
  applyCommittedPartitionCdcEventToCache(cache2, {
    tableName: TABLES.TABLES,
    operation: CDC_OPERATIONS.INSERT,
    data: merchantsRow,
    timestamp: proposalHlc,
    sourcePartition: 'tables-p1',
    sourceLogIndex: 61,
    sourceOrdinal: 0,
  }, readObservedAtMs + 5);
  t.equal(
    cache2.get(TABLES.TABLES, merchantsRow.table_id)?.updated_at_hlc,
    proposalHlc,
    'local partition CDC apply also admits sourceLogIndex > appliedIndex',
  );
});

test('stale pre-observation CDC replay at sourceLogIndex <= appliedIndex stays fenced even with skewed future HLC', (t) => {
  const cache = new SystemTableCache();
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 1500,
    appliedIndex: 60,
    partitionId: 'tables-p1',
    causeId: 'cdc-authoritative-catchup',
  });

  for (const staleLogIndex of [58, 60]) {
    const applied = cache.applySystemTableChange(
      TABLES.TABLES,
      CDC_OPERATIONS.INSERT,
      {
        table_id: `stale-${staleLogIndex}`,
        table_name: `stale_${staleLogIndex}`,
        updated_at: 999999,
        updated_at_hlc: '999999-0-skewed-node',
      },
      {
        sourcePartition: 'tables-p1',
        sourceLogIndex: staleLogIndex,
      },
    );
    t.equal(applied, false, `sourceLogIndex ${staleLogIndex} <= 60 is fenced`);
    t.equal(cache.has(TABLES.TABLES, `stale-${staleLogIndex}`), false);
  }
  t.end();
});

test('mismatched sourcePartition cannot bypass authoritative table absence frontier', (t) => {
  const cache = new SystemTableCache();
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 2000,
    appliedIndex: 60,
    partitionId: 'tables-p1',
    causeId: 'cdc-authoritative-catchup',
  });

  const applied = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.INSERT,
    {
      table_id: 'wrong-partition-row',
      table_name: 'wrong_partition_row',
      updated_at: 1500,
      updated_at_hlc: '1500-0-node',
    },
    {
      sourcePartition: 'other-p1',
      sourceLogIndex: 99,
    },
  );
  t.equal(applied, false, 'other-p1 log index cannot outrank tables-p1 frontier');
  t.equal(cache.has(TABLES.TABLES, 'wrong-partition-row'), false);
  t.end();
});

test('strictly newer observation without appliedIndex clears stale Raft frontier while equal-ms enrichment installs it', (t) => {
  const cache = new SystemTableCache();
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 1000,
    causeId: 'sweep-without-index',
  });
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 1000,
    appliedIndex: 50,
    partitionId: 'tables-p1',
    causeId: 'same-ms-enrichment',
  });
  const admittedAtSameMs = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.INSERT,
    {
      table_id: 'admitted-51',
      table_name: 'admitted_51',
      updated_at: 900,
      updated_at_hlc: '950-0-node',
    },
    {sourcePartition: 'tables-p1', sourceLogIndex: 51},
  );
  t.equal(admittedAtSameMs, true, 'same-ms enrichment admits sourceLogIndex 51 > 50');

  // Strictly newer observation without appliedIndex must NOT inherit stale 50.
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 2000,
    causeId: 'newer-without-index',
  });
  const fencedAfterNewer = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.INSERT,
    {
      table_id: 'must-fence-55',
      table_name: 'must_fence_55',
      updated_at: 1500,
      updated_at_hlc: '1500-0-node',
    },
    {sourcePartition: 'tables-p1', sourceLogIndex: 55},
  );
  t.equal(
    fencedAfterNewer,
    false,
    'newer observation without appliedIndex falls back to wall-clock fencing',
  );
  t.equal(cache.has(TABLES.TABLES, 'must-fence-55'), false);
  t.end();
});

test('per-key authoritative absence tombstone uses same-partition Raft order to fence old replays and admit newer recreates', (t) => {
  const cache = new SystemTableCache();
  const row = {
    service_id: 'svc-recreate',
    status: 'active',
    updated_at: 1000,
    updated_at_hlc: '1000-0-leader',
  };
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 49,
  });

  const snapshot = cache.captureTableMutationSnapshot(TABLES.SERVICES);
  const sweep = cache.reconcileAgainstAuthoritativeTruth(
    {[TABLES.SERVICES]: []},
    {
      authoritativeObservedAtMs: 2000,
      authoritativeAppliedIndex: 55,
      authoritativePartitionId: 'services-p1',
      mutationSnapshots: {[TABLES.SERVICES]: snapshot},
    },
  );
  t.equal(sweep.removed.length, 1, 'old row swept at appliedIndex 55');

  const staleReplay = cache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.UPDATE,
    {...row, updated_at: 9999, updated_at_hlc: '9999-0-skewed'},
    {sourcePartition: 'services-p1', sourceLogIndex: 54},
  );
  t.equal(staleReplay, false, 'sourceLogIndex 54 <= 55 stays fenced');

  const freshRecreate = cache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.INSERT,
    {
      ...row,
      status: 'starting',
      updated_at: 1900,
      updated_at_hlc: '1990-0-leader',
    },
    {sourcePartition: 'services-p1', sourceLogIndex: 56},
  );
  t.equal(
    freshRecreate,
    true,
    'sourceLogIndex 56 > 55 supersedes absence tombstone despite hlc <= observedAtMs',
  );
  t.equal(cache.get(TABLES.SERVICES, 'svc-recreate')?.status, 'starting');
  t.end();
});

test('sweep preserves a cached row whose committed sourceLogIndex exceeds authoritative appliedIndex', (t) => {
  const cache = new SystemTableCache();
  const row = {
    table_id: 'tbl-newer-than-sweep',
    table_name: 'newer_than_sweep',
    updated_at: 1000,
    updated_at_hlc: '1000-0-leader',
  };
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 61,
  });
  const snapshot = cache.captureTableMutationSnapshot(TABLES.TABLES);

  const sweep = cache.reconcileAgainstAuthoritativeTruth(
    {[TABLES.TABLES]: []},
    {
      evictOlderThanMs: 5000,
      authoritativeObservedAtMs: 5000,
      authoritativeAppliedIndex: 60,
      authoritativePartitionId: 'tables-p1',
      mutationSnapshots: {[TABLES.TABLES]: snapshot},
    },
  );
  t.same(sweep.removed, [], 'sourceLogIndex 61 > appliedIndex 60 is preserved');
  t.ok(cache.has(TABLES.TABLES, row.table_id));
  t.end();
});

test('complete authoritative observation and previewRowAfterEachChange follow same-partition Raft order', (t) => {
  const cache = new SystemTableCache();
  const row = {
    service_id: 'svc-complete-raft',
    status: 'active',
    updated_at: 100,
    updated_at_hlc: '100-0-leader',
  };
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 48,
  });
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.DELETE, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 50,
  });

  // Read started before delete (readStartedAtMs=1), observed at appliedIndex 49
  // (before delete at 50) -> must stay fenced.
  const fenced = cache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.UPSERT,
    row,
    {
      mutationMode:
        SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_OBSERVATION_RECONCILIATION,
      authoritativeObservedAtMs: 500,
      authoritativeReadStartedAtMs: 1,
      readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 49},
    },
  );
  t.equal(fenced, false, 'complete read at appliedIndex 49 <= 50 is fenced');
  t.equal(cache.has(TABLES.SERVICES, row.service_id), false);

  // Read at appliedIndex 51 (> delete at 50) proves recreate -> must admit.
  const admitted = cache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.UPSERT,
    {...row, status: 'recreated'},
    {
      mutationMode:
        SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_OBSERVATION_RECONCILIATION,
      authoritativeObservedAtMs: 501,
      authoritativeReadStartedAtMs: 1,
      readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 51},
    },
  );
  t.equal(admitted, true, 'complete read at appliedIndex 51 > 50 supersedes delete');
  t.equal(cache.get(TABLES.SERVICES, row.service_id)?.status, 'recreated');

  // previewRowAfterEachChange matches live applySystemTableChange for Raft frontier.
  const previewCache = new SystemTableCache();
  previewCache.recordAuthoritativeObservation(TABLES.NODES, {
    observedAtMs: 2000,
    appliedIndex: 60,
    partitionId: 'nodes-p1',
    causeId: 'preview-frontier',
  });
  const preview = previewCache.previewRowAfterEachChange(
    TABLES.NODES,
    'node-x',
    [
      {
        operation: CDC_OPERATIONS.INSERT,
        data: {node_id: 'node-x', status: 'stale', updated_at_hlc: '9999-0-n'},
        sourcePartition: 'nodes-p1',
        sourceLogIndex: 59,
      },
      {
        operation: CDC_OPERATIONS.INSERT,
        data: {node_id: 'node-x', status: 'live', updated_at_hlc: '1990-0-n'},
        sourcePartition: 'nodes-p1',
        sourceLogIndex: 61,
      },
    ],
  );
  t.equal(preview[0], null, 'preview fences sourceLogIndex 59 <= 60');
  t.equal(preview[1]?.status, 'live', 'preview admits sourceLogIndex 61 > 60');
  t.end();
});

test('same-partition Raft order takes precedence over clock-skewed wall-clock observedAtMs in all fencing predicates', (t) => {
  // 1a. authoritativeWriteSupersedesTombstone: stale read at appliedIndex 55 <= 60
  // with higher observedAtMs 1600 > 1500 must NOT resurrect the deleted row.
  const cache1 = new SystemTableCache();
  const row = {
    service_id: 'svc-skew-tombstone',
    status: 'active',
    updated_at: 1000,
    updated_at_hlc: '1000-0-leader',
  };
  cache1.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 50,
  });
  cache1.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.DELETE, row, {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
    authoritativeObservedAtMs: 1500,
    readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 60, observedAtMs: 1500},
  });
  const resurrected1 = cache1.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.UPSERT,
    row,
    {
      authoritativeObservedAtMs: 1600,
      readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 55, observedAtMs: 1600},
    },
  );
  t.equal(resurrected1, false, 'stale read appliedIndex 55 <= 60 cannot override absence tombstone via higher observedAtMs');
  t.equal(cache1.has(TABLES.SERVICES, row.service_id), false);

  // 1b. writeSupersedesTombstone (ordinary CDC DELETE tombstone): stale read at
  // appliedIndex 55 < 60 with observedAtMs > deletedAtMs must NOT resurrect.
  const cache2 = new SystemTableCache();
  cache2.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 50,
  });
  cache2.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.DELETE, row, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 60,
  });
  const futureObserved = Date.now() + 60_000;
  const resurrected2 = cache2.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.UPSERT,
    row,
    {
      authoritativeObservedAtMs: futureObserved,
      readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 55, observedAtMs: futureObserved},
    },
  );
  t.equal(resurrected2, false, 'stale read appliedIndex 55 < CDC DELETE 60 cannot resurrect via observedAtMs > deletedAtMs');
  t.equal(cache2.has(TABLES.SERVICES, row.service_id), false);

  // 1c. writeIsFencedByAuthoritativeTableAbsence: stale read at appliedIndex 55 < 60
  // with observedAtMs 2500 >= 2000 must stay fenced.
  const cache3 = new SystemTableCache();
  cache3.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 2000,
    appliedIndex: 60,
    partitionId: 'tables-p1',
    causeId: 'leader-read-60',
  });
  const resurrected3 = cache3.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.UPSERT,
    {table_id: 'tbl-stale-read', table_name: 'stale_read', updated_at: 2500},
    {
      authoritativeObservedAtMs: 2500,
      readAuthorityWitness: {partitionId: 'tables-p1', appliedIndex: 55, observedAtMs: 2500},
    },
  );
  t.equal(resurrected3, false, 'stale read appliedIndex 55 < table frontier 60 cannot bypass absence frontier via observedAtMs');
  t.equal(cache3.has(TABLES.TABLES, 'tbl-stale-read'), false);
  t.end();
});

test('direct DELETE in applySystemTableChange protects live row from stale same-partition Raft absence or CDC DELETE', (t) => {
  const cache = new SystemTableCache();
  const row = {
    table_id: 'tbl-live-61',
    table_name: 'live_61',
    updated_at: 1000,
    updated_at_hlc: '1000-0-leader',
  };
  cache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.INSERT, row, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 61,
  });

  // Stale authoritative absence eviction at appliedIndex 60 must NOT delete live idx 61.
  const staleAbsenceDelete = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.DELETE,
    row,
    {
      mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
      authoritativeObservedAtMs: 2000,
      readAuthorityWitness: {partitionId: 'tables-p1', appliedIndex: 60, observedAtMs: 2000},
    },
  );
  t.equal(staleAbsenceDelete, false, 'stale absence DELETE at appliedIndex 60 is ignored');
  t.ok(cache.has(TABLES.TABLES, 'tbl-live-61'), 'live idx 61 row survives stale absence DELETE');

  // Stale reordered CDC DELETE at sourceLogIndex 59 must NOT delete live idx 61.
  const staleCdcDelete = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.DELETE,
    {table_id: 'tbl-live-61'},
    {sourcePartition: 'tables-p1', sourceLogIndex: 59},
  );
  t.equal(staleCdcDelete, false, 'stale CDC DELETE at sourceLogIndex 59 is ignored');
  t.ok(cache.has(TABLES.TABLES, 'tbl-live-61'));

  // Newer authoritative absence eviction at appliedIndex 62 DOES evict and fence.
  const validDelete = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.DELETE,
    row,
    {
      mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
      authoritativeObservedAtMs: 2100,
      readAuthorityWitness: {partitionId: 'tables-p1', appliedIndex: 62, observedAtMs: 2100},
    },
  );
  t.equal(validDelete, true, 'valid absence DELETE at appliedIndex 62 evicts row');
  t.equal(cache.has(TABLES.TABLES, 'tbl-live-61'), false);
  t.end();
});

test('clock-skewed failover cannot regress same-partition appliedIndex on table or tombstone frontiers', (t) => {
  const cache = new SystemTableCache();
  cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 2000,
    appliedIndex: 60,
    partitionId: 'tables-p1',
    causeId: 'new-leader-60',
  });
  // Delayed read from clock-ahead prior leader at appliedIndex 58, observedAtMs 2050.
  const recordedMs = cache.recordAuthoritativeObservation(TABLES.TABLES, {
    observedAtMs: 2050,
    appliedIndex: 58,
    partitionId: 'tables-p1',
    causeId: 'prior-leader-58',
  });
  t.equal(recordedMs, 2000, 'stale lower appliedIndex does not advance observedAtMs');
  const replay59 = cache.applySystemTableChange(
    TABLES.TABLES,
    CDC_OPERATIONS.INSERT,
    {table_id: 'tbl-replay-59', table_name: 'replay_59', updated_at: 9999, updated_at_hlc: '9999-0-n'},
    {sourcePartition: 'tables-p1', sourceLogIndex: 59},
  );
  t.equal(replay59, false, 'frontier remained at appliedIndex 60 and still fences index 59');

  // Same invariant on per-key tombstone frontier upgrade.
  const svcRow = {service_id: 'svc-failover', status: 'active', updated_at: 1000};
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.DELETE, svcRow, {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
    authoritativeObservedAtMs: 2000,
    readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 60, observedAtMs: 2000},
  });
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.DELETE, svcRow, {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
    authoritativeObservedAtMs: 2050,
    readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 58, observedAtMs: 2050},
  });
  const svcReplay59 = cache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.INSERT,
    {...svcRow, updated_at: 9999, updated_at_hlc: '9999-0-n'},
    {sourcePartition: 'services-p1', sourceLogIndex: 59},
  );
  t.equal(svcReplay59, false, 'tombstone frontier remained at appliedIndex 60 and fences index 59');
  t.end();
});

test('cross-owner callers propagate readAuthorityWitness / appliedIndex through deletion repair, gateway reconciliation, service-definition resolution, and catalog eviction', async (t) => {
  // 4a. repairDeletedRowVisibility threads readAuthorityWitness to absence tombstone.
  const delCache = new SystemTableCache();
  const cdcSvc = new CDCIntegrationService({
    nodeId: 'node-3',
    systemTableCache: delCache,
  });
  const svcRow = {service_id: 'svc-del-vis', status: 'active', updated_at: 1000};
  delCache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATIONS.INSERT, svcRow, {
    sourcePartition: 'services-p1',
    sourceLogIndex: 50,
  });
  const snapBeforeDelVis = delCache.captureRecordMutationSnapshot(
    TABLES.SERVICES,
    'svc-del-vis',
  );
  repairDeletedRowVisibility(cdcSvc, {
    tableName: TABLES.SERVICES,
    key: 'svc-del-vis',
    primaryKeyField: 'service_id',
    expectedFields: {},
    rows: [],
    phase: 'steady_state',
    authoritativeObservedAtMs: 2000,
    readAuthorityWitness: {partitionId: 'services-p1', appliedIndex: 60, observedAtMs: 2000},
    projectionBeforeRead: snapBeforeDelVis,
    projectionAfterRead: snapBeforeDelVis,
  });
  t.equal(delCache.has(TABLES.SERVICES, 'svc-del-vis'), false);
  const recreatedAfterDelVis = delCache.applySystemTableChange(
    TABLES.SERVICES,
    CDC_OPERATIONS.INSERT,
    {...svcRow, status: 'starting', updated_at: 1990, updated_at_hlc: '1990-0-leader'},
    {sourcePartition: 'services-p1', sourceLogIndex: 61},
  );
  t.equal(
    recreatedAfterDelVis,
    true,
    'recreate at sourceLogIndex 61 > 60 supersedes repairDeletedRowVisibility tombstone despite hlc <= observedAtMs',
  );

  // 4b. ControlPlaneSystemTableGateway.reconcileAuthoritativeCacheRows threads
  // appliedIndex/partitionId into both AUTHORITATIVE_OBSERVATION_RECONCILIATION
  // upserts and DELETE_MISSING deletes.
  const gwCache = new SystemTableCache();
  const liveRow61 = {table_id: 'tbl-gw-61', table_name: 'gw_61', updated_at: 1000};
  const recreatedRow51 = {table_id: 'tbl-gw-51', table_name: 'gw_51', updated_at: 100};
  gwCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.INSERT, liveRow61, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 61,
  });
  gwCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.INSERT, recreatedRow51, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 48,
  });
  gwCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.DELETE, recreatedRow51, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 50,
  });
  const gateway = new ControlPlaneSystemTableGateway({
    nodeId: 'node-3',
    systemTableCache: gwCache,
    now: () => 500,
    cdcIntegrationService: {
      async executeAuthoritativeSystemTableRead() {
        return {
          success: true,
          rows: [recreatedRow51],
          rowSetComplete: true,
          readAuthorityWitness: {
            state: 'observed',
            partitionId: 'tables-p1',
            role: 'leader',
            term: 2,
            appliedIndex: 55,
            commitIndex: 55,
            servingNodeId: 'node-2',
            servingReplicaId: 'tables-p1-r2',
            observedAtMs: 500,
          },
        };
      },
    },
  });
  const readRes = await gateway.readAuthoritativeRows(
    TABLES.TABLES,
    'SELECT * FROM tables',
    [],
    {
      authoritativeObservationScope:
        CONTROL_PLANE_AUTHORITATIVE_OBSERVATION_SCOPE.COMPLETE_TABLE,
      authoritativeReadStartedAtMs: 1,
      sessionId: 'gw-raft-reconcile',
    },
  );
  await gateway.reconcileAuthoritativeCacheRows(TABLES.TABLES, readRes.rows, {
    authoritativeObservation: readRes.authoritativeObservation,
    cachedRows: gwCache.getAll(TABLES.TABLES),
    deleteMissingPolicy: CONTROL_PLANE_CACHE_RECONCILE_DELETE_POLICY.DELETE_MISSING,
  });
  t.ok(
    gwCache.has(TABLES.TABLES, 'tbl-gw-51'),
    'complete gateway upsert at appliedIndex 55 > delete 50 restores row despite readStartedAtMs < deletedAtMs',
  );
  t.ok(
    gwCache.has(TABLES.TABLES, 'tbl-gw-61'),
    'gateway DELETE_MISSING at appliedIndex 55 preserves live sourceLogIndex 61 row',
  );

  // 4c. resolveServiceDefinitionOutcomeForCreate forwards readAuthorityWitness on absence.
  const defCache = new SystemTableCache();
  const defGateway = {
    async readAuthoritativeRows() {
      return {
        success: true,
        rows: [],
        readAuthorityWitness: {
          partitionId: 'service_definitions-p1',
          role: 'leader',
          appliedIndex: 60,
          observedAtMs: 2000,
        },
      };
    },
  };
  await resolveServiceDefinitionOutcomeForCreate(
    {
      nodeId: 'node-3',
      systemTableCache: defCache,
      controlPlaneSystemTableGateway: defGateway,
      logger: {warn() {}},
    },
    'svc-def-1',
  );
  const defAdmitted = defCache.applySystemTableChange(
    TABLES.SERVICE_DEFINITIONS,
    CDC_OPERATIONS.INSERT,
    {service_id: 'svc-def-1', updated_at: 1990, updated_at_hlc: '1990-0-leader'},
    {sourcePartition: 'service_definitions-p1', sourceLogIndex: 61},
  );
  t.equal(
    defAdmitted,
    true,
    'service_definitions create at sourceLogIndex 61 > 60 supersedes absence tombstone despite hlc <= observedAtMs',
  );

  // 4d. evictAbsentCatalogRows refuses unvalidated follower partition witness.
  const catCache = new SystemTableCache();
  catCache.applySystemTableChange(TABLES.TABLES, CDC_OPERATIONS.INSERT, {
    table_id: 'orders',
    table_name: 'orders',
    partition_key: 'id',
    updated_at: 1000,
  }, {sourcePartition: 'tables-p1', sourceLogIndex: 50});
  catCache.applySystemTableChange(TABLES.PARTITIONS, CDC_OPERATIONS.INSERT, {
    partition_id: 'orders-p1',
    table_id: 'orders',
    table_name: 'orders',
    updated_at: 1000,
  }, {sourcePartition: 'partitions-p1', sourceLogIndex: 50});
  const engine = new SQLQueryEngine({
    nodeId: 'node-a',
    systemCache: catCache,
    controlPlaneSystemTableGateway: {
      async readAuthoritativeRows(tableName) {
        if (tableName === TABLES.TABLES) {
          return {
            success: true,
            rows: [],
            rowSetComplete: true,
            readAuthorityWitness: {
              state: 'observed',
              partitionId: 'tables-p1',
              role: 'leader',
              servingNodeId: 'node-a',
              servingReplicaId: 'tables-p1-r1',
              appliedIndex: 60,
              observedAtMs: 2000,
            },
          };
        }
        return {
          success: true,
          rows: [],
          rowSetComplete: true,
          readAuthorityWitness: {
            state: 'observed',
            partitionId: 'partitions-p1',
            role: 'follower',
            servingNodeId: 'node-b',
            servingReplicaId: 'partitions-p1-r2',
            appliedIndex: 999,
            observedAtMs: 2000,
          },
        };
      },
      async readRows(...args) {
        return this.readAuthoritativeRows(...args);
      },
      async submitMutation() {
        return {success: true};
      },
    },
    messageRouter: createMockMessageRouter(),
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
  });
  await engine.refreshTableRoutingMetadataFromAuthority('orders');
  const partAdmitted = catCache.applySystemTableChange(
    TABLES.PARTITIONS,
    CDC_OPERATIONS.INSERT,
    {
      partition_id: 'orders-p1',
      table_id: 'orders',
      table_name: 'orders',
      updated_at: 2500,
      updated_at_hlc: '2500-0-leader',
    },
    {sourcePartition: 'partitions-p1', sourceLogIndex: 61},
  );
  t.equal(
    partAdmitted,
    true,
    'unvalidated follower partitions-p1 witness (appliedIndex 999) was not recorded onto tombstone',
  );
});

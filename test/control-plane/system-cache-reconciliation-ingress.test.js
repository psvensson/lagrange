import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CDC_OPERATION, TABLES} from '../../src/constants/index.js';
import {SYSTEM_TABLE_CACHE_MUTATION_MODE} from '../../src/cache/cache-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {getTableRevisionWatermarkSnapshot} from
  '../../src/cache/system-table-cache-cdc-observation.js';
import {createReadOnlyCache} from '../../src/cache/read-only-system-table-cache.js';
import {ControlPlaneSystemTableGateway} from
  '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  applyAuthoritativeSystemTableRowsToCache,
  applyCommittedPartitionCdcEventToCache,
  evictAuthoritativeAbsentSystemTableRowsFromCache,
} from '../../src/control-plane/control-plane-system-table-gateway-cache-reconciliation.js';
import {buildMembershipPublicationActiveSnapshot} from
  '../../src/control-plane/active-node-publication-snapshots.js';
import {CDCHandler} from '../../src/message-group/cdc-handler.js';

const ROW = Object.freeze({node_id: 'n1', status: 'active', updated_at: 1000});

function capturePort() {
  const calls = [];
  return {calls, port: {applySystemTableChange(...args) {
    calls.push(args);
  }}};
}

test('owned ingress preserves row identity, operation and source metadata', () => {
  const {port, calls} = capturePort();
  const gateway = new ControlPlaneSystemTableGateway({systemTableCache: port});
  gateway.applySystemTableRowsToCache = () => {
    throw new Error('retired gateway mutation method must not run');
  };
  assert.equal(applyAuthoritativeSystemTableRowsToCache(gateway, port, TABLES.NODES, [ROW]), true);
  assert.equal(calls[0][2], ROW);
  assert.deepEqual(calls[0], [TABLES.NODES, CDC_OPERATION.UPSERT, ROW, undefined]);
  assert.equal(
    evictAuthoritativeAbsentSystemTableRowsFromCache(gateway, port, TABLES.NODES, [ROW]), true);
  assert.deepEqual(calls[1], [TABLES.NODES, CDC_OPERATION.DELETE, ROW, {
    mutationMode: SYSTEM_TABLE_CACHE_MUTATION_MODE.AUTHORITATIVE_ABSENCE_RECONCILIATION,
  }]);
  for (const operation of [CDC_OPERATION.INSERT, CDC_OPERATION.UPDATE, CDC_OPERATION.DELETE]) {
    applyCommittedPartitionCdcEventToCache(port, {
      tableName: TABLES.NODES, operation, data: ROW, causeId: 'committed-cause',
    }, 0);
    assert.deepEqual(calls.at(-1), [TABLES.NODES, operation, ROW, {
      causeId: 'committed-cause', cdcObservedAtMs: 0,
    }]);
    assert.equal(calls.at(-1)[2], ROW);
  }
  assert.equal(calls.length, 5);
});

test('read-only views use only the gateway-owned writable target', () => {
  const cache = new SystemTableCache();
  const view = createReadOnlyCache(cache);
  const gateway = new ControlPlaneSystemTableGateway({
    systemTableCache: view,
    cdcIntegrationService: {cacheMutationTarget: cache},
  });
  assert.equal(applyAuthoritativeSystemTableRowsToCache(gateway, view, TABLES.NODES, [ROW]), true,
    'true means a usable owned target accepted the batch');
  assert.equal(view.get(TABLES.NODES, ROW.node_id).status, ROW.status);
  assert.equal(cache.getLastAuthoritativeObservedAtMs(TABLES.NODES), null,
    'a subset repair cannot publish a complete observation');
  const unavailable = new ControlPlaneSystemTableGateway({systemTableCache: view});
  assert.equal(
    applyAuthoritativeSystemTableRowsToCache(unavailable, view, TABLES.NODES, [ROW]), false);
  assert.equal(
    evictAuthoritativeAbsentSystemTableRowsFromCache(unavailable, view, TABLES.NODES, [ROW]),
    false,
  );
  assert.equal(applyAuthoritativeSystemTableRowsToCache(null, null, TABLES.NODES, [ROW]), false);
  assert.ok(view.get(TABLES.NODES, ROW.node_id), 'missing capability did not evict');
});

test('subset failures are contained per row; committed and full-reconcile failures propagate', async () => {
  const failure = new Error('controlled mutation refusal');
  const attempts = [];
  const port = {applySystemTableChange(...args) {
    attempts.push(args);
    throw failure;
  }};
  const logs = [];
  const cache = new SystemTableCache();
  const gateway = new ControlPlaneSystemTableGateway({systemTableCache: cache});
  gateway.logger = {debug: (...args) => logs.push(args)};
  const second = {...ROW, node_id: 'n2'};
  for (const apply of [applyAuthoritativeSystemTableRowsToCache,
    evictAuthoritativeAbsentSystemTableRowsFromCache]) {
    assert.equal(apply(gateway, port, TABLES.NODES, [ROW, null, second]), true);
  }
  assert.equal(attempts.length, 4, 'each valid row is attempted despite prior refusal');
  assert.equal(logs.length, 4);
  assert.ok(logs.every((entry) => entry[1].error === failure.message));
  assert.throws(() => applyCommittedPartitionCdcEventToCache(port, {
    tableName: TABLES.NODES, operation: CDC_OPERATION.INSERT, data: ROW,
  }, 0), (error) => error === failure);
  await assert.rejects(gateway.reconcileAuthoritativeCacheRows(TABLES.NODES, [ROW], {
    cacheMutationTarget: port, systemTableCache: cache,
  }), (error) => error === failure);
  assert.equal(logs.length, 4, 'stronger ingress failures were not swallowed');
  assert.equal(cache.getLastAuthoritativeObservedAtMs(TABLES.NODES), null);
});

test('real-cache CDC provenance and authoritative-absence fencing stay distinct', () => {
  const cache = new SystemTableCache();
  const row = {...ROW, updated_at_hlc: '1000:0:origin'};
  applyCommittedPartitionCdcEventToCache(cache, {
    tableName: TABLES.NODES, operation: CDC_OPERATION.INSERT, data: row,
    causeId: 'cdc-row',
  }, 0);
  assert.deepEqual(cache.getLastCdcObservation(TABLES.NODES, ROW.node_id), {
    observedAtMs: 0, originHlc: row.updated_at_hlc,
  });
  assert.equal(cache.getLastAppliedCauseId(TABLES.NODES), 'cdc-row');
  assert.equal(
    evictAuthoritativeAbsentSystemTableRowsFromCache(null, cache, TABLES.NODES, [row]), true);
  assert.equal(cache.get(TABLES.NODES, ROW.node_id), undefined);
  assert.equal(cache.getLastCdcObservation(TABLES.NODES, ROW.node_id), null);
  applyAuthoritativeSystemTableRowsToCache(null, cache, TABLES.NODES, [row]);
  assert.equal(cache.get(TABLES.NODES, ROW.node_id), undefined,
    'the old row cannot undo the owner tombstone');
  assert.equal(cache.getLastAuthoritativeObservedAtMs(TABLES.NODES), null,
    'neither committed row delivery nor subset absence claims a complete table');
});

test('committed partition CDC apply forwards provenance and deduplicates co-located CDCHandler replay', () => {
  const cache = new SystemTableCache();
  const cdcHandler = new CDCHandler(cache);
  cdcHandler.subscribe(TABLES.SERVICES);
  const applyEvents = [];
  cache.onCacheApplyChange((tableName, operation, row) => {
    applyEvents.push({tableName, operation, serviceId: row.service_id, status: row.status});
  });

  const firstEvent = {
    tableName: TABLES.SERVICES,
    operation: CDC_OPERATION.INSERT,
    data: {service_id: 'svc-1', partition_id: 'p1', node_id: 'n1', status: 'creating'},
    timestamp: '1700000000000:0:n1',
    sourcePartition: 'services-p1',
    sourceReplica: 'services-p1-r1',
    sourceLogIndex: 12,
    sourceOrdinal: 0,
    eventKey: 'ev-12',
    entryId: 'entry-12',
    causeId: 'cause-12',
  };
  applyCommittedPartitionCdcEventToCache(cache, firstEvent, 5000);
  assert.equal(applyEvents.length, 1, 'local committed partition apply fires cache listener once');
  assert.equal(cache.getAppliedSchemaVersion(TABLES.SERVICES), firstEvent.timestamp);
  assert.equal(
    getTableRevisionWatermarkSnapshot(cache, TABLES.SERVICES).lastSourceLogIndex, 12);
  assert.equal(
    getTableRevisionWatermarkSnapshot(cache, TABLES.SERVICES).lastSourcePartition,
    'services-p1');

  // Co-located MG CDCHandler receiving the exact same committed event is deduplicated.
  const reapplied = cdcHandler.applyImmediate(firstEvent, {skipSubscriptionCheck: true});
  assert.equal(reapplied, false, 'co-located CDCHandler skips already-applied committed CDC event');
  assert.equal(applyEvents.length, 1, 'no duplicate onCacheApplyChange notification');

  // A subsequent update with a newer timestamp on the same key is NOT suppressed.
  const nextEvent = {
    ...firstEvent,
    operation: CDC_OPERATION.UPDATE,
    data: {...firstEvent.data, status: 'active'},
    timestamp: '1700000000010:0:n1',
    sourceLogIndex: 13,
  };
  assert.equal(cdcHandler.applyImmediate(nextEvent, {skipSubscriptionCheck: true}), true);
  assert.equal(applyEvents.length, 2);
  assert.equal(cache.get(TABLES.SERVICES, 'svc-1').status, 'active');

  // A fenced/rejected local apply does not poison sharedCdcProcessedEventIds.
  const deletedRow = {
    service_id: 'svc-del', partition_id: 'p1', node_id: 'n1', status: 'removed',
    updated_at: 2000, updated_at_hlc: '2000:0:n1',
  };
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.INSERT, deletedRow);
  cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.DELETE, deletedRow);
  const fencedEvent = {
    tableName: TABLES.SERVICES,
    operation: CDC_OPERATION.INSERT,
    data: {...deletedRow, updated_at: 1500, updated_at_hlc: '1500:0:n1'},
    timestamp: '1500:0:n1',
    causeId: 'fenced-cause',
  };
  applyCommittedPartitionCdcEventToCache(cache, fencedEvent, 6000);
  assert.equal(
    cache.sharedCdcProcessedEventIds.has('services:INSERT:svc-del:1500:0:n1'),
    false,
    'fenced/rejected apply is not recorded as processed',
  );
});

test('committed partition CDC apply canonicalizes control_plane_publications rows before caching and dedupes co-located CDCHandler replay', () => {
  const cache = new SystemTableCache();
  const cdcHandler = new CDCHandler(cache);
  cdcHandler.subscribe(TABLES.CONTROL_PLANE_PUBLICATIONS);
  const applyEvents = [];
  cache.onCacheApplyChange((tableName, operation, row) => {
    applyEvents.push({tableName, operation, row});
  });

  const sqlitePublicationEvent = {
    tableName: TABLES.CONTROL_PLANE_PUBLICATIONS,
    operation: CDC_OPERATION.INSERT,
    data: {
      publication_id: 'pub-epoch-7',
      publication_kind: 'MEMBERSHIP_EPOCH',
      publication_epoch: 7,
      publisher_node_id: 'n1',
      source_topology_epoch: 3,
      source_snapshot_version: 9,
      published_active_node_ids: '["n1","n2","n3"]',
      required_ack_node_ids: '["n1","n2","n3"]',
      acknowledged_node_ids: '["n1","n2"]',
      priority_partition_summary: '{"satisfied":true,"total":6}',
      membership_lifecycle_summary: '{"active":3}',
      status: 'PUBLISHED',
      reason_code: 'READY',
      created_at: 1000,
      updated_at: 2000,
      published_at: 2000,
      closed_at: null,
      transition_history: '[{"status":"PUBLISHED","at":2000}]',
      updated_at_hlc: '1700000001000:0:n1',
    },
    timestamp: '1700000001000:0:n1',
    sourcePartition: 'control_plane_publications-p1',
    sourceReplica: 'control_plane_publications-p1-r1',
    sourceLogIndex: 19,
    sourceOrdinal: 0,
    causeId: 'pub-cause-7',
  };

  applyCommittedPartitionCdcEventToCache(cache, sqlitePublicationEvent, 7000);
  const reapplied = cdcHandler.applyImmediate(
    sqlitePublicationEvent, {skipSubscriptionCheck: true},
  );
  assert.equal(reapplied, false, 'co-located CDCHandler skips duplicate publication event');
  assert.equal(applyEvents.length, 1, 'publication cache apply listener fires exactly once');

  const cached = cache.get(TABLES.CONTROL_PLANE_PUBLICATIONS, 'pub-epoch-7');
  assert.deepEqual(cached.published_active_node_ids, ['n1', 'n2', 'n3']);
  assert.deepEqual(cached.required_ack_node_ids, ['n1', 'n2', 'n3']);
  assert.deepEqual(cached.acknowledged_node_ids, ['n1', 'n2']);
  assert.deepEqual(cached.priority_partition_summary, {satisfied: true, total: 6});
  assert.deepEqual(cached.membership_lifecycle_summary, {active: 3});
  assert.deepEqual(cached.transition_history, [{status: 'PUBLISHED', at: 2000}]);

  const snapshot = buildMembershipPublicationActiveSnapshot(cached);
  assert.deepEqual(snapshot.publishedActiveNodeIds, ['n1', 'n2', 'n3']);
  assert.equal(snapshot.pendingAckEvidenceState, 'required_ack_node_list');
});

/**
 * Wiring tests for CDC confirmation in PartitionService write methods.
 * Verifies that insertData, updateData, upsertData, deleteData correctly
 * attach cdcConfirmation when awaitCDCConfirmation is set, and that the
 * confirmation resolves when the cache event fires.
 * Requirements: 1.1, 1.3, 1.4
 */

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {CDCConfirmationTracker} from
  '../../src/cdc/cdc-confirmation-tracker.js';
import {ConfigurationManager} from
  '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  CDC_CONFIRMATION_ERROR_TYPE,
} from '../../src/constants/cdc-lifecycle-constants.js';
import {
  getSchemaByTableName,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';

const SCHEMA = getSchemaByTableName('nodes');

function buildNodeRow(nodeId, status = 'ACTIVE') {
  return {
    node_id: nodeId,
    node_address: `${nodeId}:9000`,
    cpu_cores: 4,
    memory_mb: 1024,
    disk_gb: 10,
    status,
    last_heartbeat: 1,
    created_at: 1,
  };
}

const SHORT_TIMEOUT_MS = 100;

/**
 * Minimal SystemTableCache stub supporting onCacheChange/offCacheChange.
 */
function createCacheStub() {
  const listeners = new Set();
  return {
    onCacheChange(listener) {
      listeners.add(listener);
    },
    offCacheChange(listener) {
      listeners.delete(listener);
    },
    fire(tableName, operation, record, metadata) {
      for (const l of listeners) {
        l(tableName, operation, record, metadata);
      }
    },
  };
}

/**
 * Create a single-replica PartitionService with a CDCConfirmationTracker.
 */
async function createWiredPartition(cache) {
  const tracker = new CDCConfirmationTracker({
    systemTableCache: cache,
    timeoutMs: SHORT_TIMEOUT_MS,
  });

  const partition = new PartitionService(withFoundingStamp({
    partitionId: 'wiring-p1',
    tableId: 'nodes',
    tableName: 'nodes',
    replicaId: 'wiring-p1-r1',
    replicaIds: ['wiring-p1-r1'],
    nodeId: 'test-node',
    dbPath: ':memory:',
    schema: SCHEMA,
    cdcConfirmationTracker: tracker,
  }));

  await partition.initialize();
  await Promise.resolve();

  return {partition, tracker};
}

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  const config = ConfigurationManager.getInstance();
  config.initialize({node: {id: 'test-node'}});
  const logger = LoggingService.getInstance();
  logger.initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('CDC wiring — insertData attaches cdcConfirmation that resolves',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const result = await partition.insertData(
      'nodes',
      buildNodeRow('n1', 'ACTIVE'),
      {awaitCDCConfirmation: true},
    );

    t.ok(result.cdcConfirmation instanceof Promise,
      'cdcConfirmation is a Promise');

    cache.fire('nodes', 'INSERT', {
      ...buildNodeRow('n1', 'ACTIVE'),
      updated_at_hlc: result.originHlc,
    });
    await result.cdcConfirmation;

    t.pass('insertData confirmation resolved');
    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — updateData attaches cdcConfirmation that resolves',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    await partition.insertData('nodes', buildNodeRow('n2', 'INIT'));

    const result = await partition.updateData(
      'nodes',
      {node_id: 'n2'},
      {status: 'ACTIVE'},
      {awaitCDCConfirmation: true},
    );

    t.ok(result.cdcConfirmation instanceof Promise,
      'cdcConfirmation is a Promise');

    cache.fire('nodes', 'UPDATE', {
      node_id: 'n2',
      status: 'ACTIVE',
      updated_at_hlc: result.originHlc,
    });
    await result.cdcConfirmation;

    t.pass('updateData confirmation resolved');
    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — upsertData attaches cdcConfirmation that resolves',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const result = await partition.upsertData(
      'nodes',
      buildNodeRow('n3', 'READY'),
      {awaitCDCConfirmation: true},
    );

    t.ok(result.cdcConfirmation instanceof Promise,
      'cdcConfirmation is a Promise');

    cache.fire('nodes', 'UPSERT', {
      ...buildNodeRow('n3', 'READY'),
      updated_at_hlc: result.originHlc,
    });
    await result.cdcConfirmation;

    t.pass('upsertData confirmation resolved');
    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — deleteData attaches cdcConfirmation that resolves',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    await partition.insertData('nodes', buildNodeRow('n4', 'ACTIVE'));

    const result = await partition.deleteData(
      'nodes',
      {node_id: 'n4'},
      {awaitCDCConfirmation: true},
    );

    t.ok(result.cdcConfirmation instanceof Promise,
      'cdcConfirmation is a Promise');

    cache.fire(
      'nodes',
      'DELETE',
      {node_id: 'n4'},
      {originHlc: result.originHlc},
    );
    await result.cdcConfirmation;

    t.pass('deleteData confirmation resolved');
    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — no cdcConfirmation without awaitCDCConfirmation flag',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const result = await partition.insertData(
      'nodes',
      buildNodeRow('n5', 'ACTIVE'),
    );

    t.equal(result.cdcConfirmation, undefined,
      'no cdcConfirmation on default path');

    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — shutdown rejects pending wired confirmations',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const result = await partition.insertData(
      'nodes',
      buildNodeRow('n6', 'ACTIVE'),
      {awaitCDCConfirmation: true},
    );

    t.ok(result.cdcConfirmation instanceof Promise);

    tracker.shutdown();

    try {
      await result.cdcConfirmation;
      t.fail('should have rejected');
    } catch (err) {
      t.equal(err.name, CDC_CONFIRMATION_ERROR_TYPE.SHUTDOWN);
    }

    await partition.shutdown();
    t.end();
  });

test('CDC wiring — two concurrent writes to the same key both retain and resolve their confirmations',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const r1 = await partition.insertData(
      'nodes',
      buildNodeRow('dup-1', 'INIT'),
      {awaitCDCConfirmation: true},
    );

    const r2 = await partition.upsertData(
      'nodes',
      buildNodeRow('dup-1', 'ACTIVE'),
      {awaitCDCConfirmation: true},
    );

    t.ok(r1.cdcConfirmation instanceof Promise);
    t.ok(r2.cdcConfirmation instanceof Promise);

    cache.fire('nodes', 'INSERT', {
      ...buildNodeRow('dup-1', 'INIT'),
      updated_at_hlc: r1.originHlc,
    });
    await r1.cdcConfirmation;

    cache.fire('nodes', 'UPSERT', {
      ...buildNodeRow('dup-1', 'ACTIVE'),
      updated_at_hlc: r2.originHlc,
    });
    await r2.cdcConfirmation;

    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

test('CDC wiring — rejects events missing causal HLC and resolves when CDC event arrives before waiter registration',
  async (t) => {
    const cache = createCacheStub();
    const {partition, tracker} = await createWiredPartition(cache);

    const r1 = await partition.insertData(
      'nodes',
      buildNodeRow('causal-1', 'INIT'),
      {awaitCDCConfirmation: true},
    );

    let r1Resolved = false;
    void r1.cdcConfirmation.then(() => {
      r1Resolved = true;
    });

    // Event without updated_at_hlc must not satisfy wired causal confirmation
    cache.fire('nodes', 'INSERT', buildNodeRow('causal-1', 'INIT'));
    await Promise.resolve();
    t.equal(r1Resolved, false, 'event without updated_at_hlc must not resolve wired confirmation');

    cache.fire('nodes', 'INSERT', {
      ...buildNodeRow('causal-1', 'INIT'),
      updated_at_hlc: r1.originHlc,
    });
    await r1.cdcConfirmation;
    t.equal(r1Resolved, true, 'event with matching updated_at_hlc resolves wired confirmation');

    // Simulate CDC event arriving at SystemTableCache BEFORE _attachCdcConfirmation runs
    const originalApplyWrite = partition.applyWrite.bind(partition);
    partition.applyWrite = async (entry, phaseTimings) => {
      const res = await originalApplyWrite(entry, phaseTimings);
      cache.fire('nodes', 'UPDATE', {
        node_id: 'causal-1',
        status: 'ACTIVE',
        updated_at_hlc: entry.timestamp,
      });
      return res;
    };

    const r2 = await partition.updateData(
      'nodes',
      {node_id: 'causal-1'},
      {status: 'ACTIVE'},
      {awaitCDCConfirmation: true},
    );
    await r2.cdcConfirmation;
    t.pass('wired confirmation resolves even when cache event fires before _attachCdcConfirmation');

    tracker.shutdown();
    await partition.shutdown();
    t.end();
  });

/**
 * Unit tests for PartitionSplitMergeManager.
 * Tests partition splitting and merging operations.
 * Requirements: 3.6, 3.7, 3.8, 3.9, 3.10, 3.11, 20.4, 20.8, 20.9
 */

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {
  PartitionSplitMergeManager,
  OperationState,
  DEFAULT_SPLIT_STORAGE_THRESHOLD,
  DEFAULT_SPLIT_TRAFFIC_THRESHOLD,
  DEFAULT_MERGE_STORAGE_THRESHOLD,
  DEFAULT_MERGE_TRAFFIC_THRESHOLD,
  DEFAULT_MAX_AUTO_EXECUTE_SPLITS_PER_EVALUATION,
} from '../../src/partition/partition-split-merge-manager.js';
import {KeyRange, KeyRangeManager} from '../../src/partition/key-range-manager.js';
import {
  SPLIT_MERGE_LOG_MSG,
  SPLIT_MERGE_REASON,
} from '../../src/partition/partition-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {PRESSURE_WORK_CLASS} from '../../src/control-plane/pressure-governor.js';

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

test('PartitionSplitMergeManager - constructor initializes with defaults', async (t) => {
  const manager = new PartitionSplitMergeManager();

  t.equal(manager.getState(), OperationState.IDLE);
  const thresholds = manager.getThresholds();
  t.equal(thresholds.splitStorageThreshold, DEFAULT_SPLIT_STORAGE_THRESHOLD);
  t.equal(thresholds.splitTrafficThreshold, DEFAULT_SPLIT_TRAFFIC_THRESHOLD);
  t.equal(thresholds.mergeStorageThreshold, DEFAULT_MERGE_STORAGE_THRESHOLD);
  t.equal(thresholds.mergeTrafficThreshold, DEFAULT_MERGE_TRAFFIC_THRESHOLD);
  t.equal(
    thresholds.maxAutoExecuteSplitsPerEvaluation,
    DEFAULT_MAX_AUTO_EXECUTE_SPLITS_PER_EVALUATION,
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateSplitCriteria returns true when storage exceeds ' +
    'threshold', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const metrics = {
    sizeBytes: 11 * 1024 * 1024 * 1024, // 11GB > 10GB threshold
    queriesPerMinute: 100,
  };

  const shouldSplit = manager.evaluateSplitCriteria('partition-1', metrics);
  t.equal(shouldSplit, true);

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateSplitCriteria returns true when traffic exceeds ' +
    'threshold', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const metrics = {
    sizeBytes: 1 * 1024 * 1024 * 1024, // 1GB < 10GB threshold
    queriesPerMinute: 1500, // > 1000 threshold
  };

  const shouldSplit = manager.evaluateSplitCriteria('partition-1', metrics);
  t.equal(shouldSplit, true);

  manager.shutdown();
});


test('PartitionSplitMergeManager - evaluateSplitCriteria returns false when below ' +
    'thresholds', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const metrics = {
    sizeBytes: 5 * 1024 * 1024 * 1024, // 5GB < 10GB threshold
    queriesPerMinute: 500, // < 1000 threshold
  };

  const shouldSplit = manager.evaluateSplitCriteria('partition-1', metrics);
  t.equal(shouldSplit, false);

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateSplitCriteria uses custom policy ' +
    'thresholds', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const metrics = {
    sizeBytes: 3 * 1024 * 1024 * 1024, // 3GB
    queriesPerMinute: 100,
  };

  const policy = {
    splitStorageThreshold: 2 * 1024 * 1024 * 1024, // 2GB custom threshold
  };

  const shouldSplit = manager.evaluateSplitCriteria('partition-1', metrics, policy);
  t.equal(shouldSplit, true); // 3GB > 2GB custom threshold

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateMergeCriteria returns true when both below ' +
    'thresholds', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const leftMetrics = {
    sizeBytes: 500 * 1024 * 1024, // 500MB
    queriesPerMinute: 50,
  };

  const rightMetrics = {
    sizeBytes: 500 * 1024 * 1024, // 500MB
    queriesPerMinute: 50,
  };

  // Combined: 1GB storage, 100 qpm - both below thresholds
  const shouldMerge = manager.evaluateMergeCriteria(
    'partition-1', 'partition-2', leftMetrics, rightMetrics,
  );
  t.equal(shouldMerge, true);

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateMergeCriteria returns false when storage exceeds ' +
    'threshold', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const leftMetrics = {
    sizeBytes: 1.5 * 1024 * 1024 * 1024, // 1.5GB
    queriesPerMinute: 50,
  };

  const rightMetrics = {
    sizeBytes: 1 * 1024 * 1024 * 1024, // 1GB
    queriesPerMinute: 50,
  };

  // Combined: 2.5GB storage > 2GB threshold
  const shouldMerge = manager.evaluateMergeCriteria(
    'partition-1', 'partition-2', leftMetrics, rightMetrics,
  );
  t.equal(shouldMerge, false);

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluateMergeCriteria returns false when traffic exceeds ' +
    'threshold', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const leftMetrics = {
    sizeBytes: 500 * 1024 * 1024, // 500MB
    queriesPerMinute: 150,
  };

  const rightMetrics = {
    sizeBytes: 500 * 1024 * 1024, // 500MB
    queriesPerMinute: 100,
  };

  // Combined: 1GB storage (OK), 250 qpm > 200 threshold
  const shouldMerge = manager.evaluateMergeCriteria(
    'partition-1', 'partition-2', leftMetrics, rightMetrics,
  );
  t.equal(shouldMerge, false);

  manager.shutdown();
});

test('PartitionSplitMergeManager - splitPartition creates two adjacent partitions', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', KeyRange.fullRange());

  // Mock partition service
  const mockPartitionService = {
    executeQuery: async (sql) => {
      if (sql.includes('COUNT')) {
        return {rows: [{total: 100}]};
      }
      // Return median key
      return {rows: [{id: 50}]};
    },
    getKeyRange: () => ({start: null, end: null}),
  };

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  const result = await manager.splitPartition({
    partitionId: 'partition-1',
    partitionService: mockPartitionService,
    tableName: 'test_table',
    tableId: 'test-table',
    primaryKeyColumn: 'id',
  });

  t.equal(result.success, true);
  t.equal(result.originalPartitionId, 'partition-1');
  t.equal(result.medianKey, 50);
  t.ok(result.leftPartition.partitionId);
  t.ok(result.rightPartition.partitionId);
  t.equal(result.leftPartition.keyRange.start, null);
  t.equal(result.leftPartition.keyRange.end, 50);
  t.equal(result.rightPartition.keyRange.start, 50);
  t.equal(result.rightPartition.keyRange.end, null);

  // Verify key range manager was updated
  t.equal(keyRangeManager.getPartitionCount(), 2);
  t.equal(keyRangeManager.getRange('partition-1'), null);

  manager.shutdown();
});

test('PartitionSplitMergeManager - splitPartition normalizes undefined unbounded ' +
  'range edges', async (t) => {
  const mockPartitionService = {
    executeQuery: async (sql) => {
      if (sql.includes('COUNT')) {
        return {rows: [{total: 100}]};
      }
      return {rows: [{id: 50}]};
    },
    getKeyRange: () => ({start: undefined, end: undefined}),
  };

  const manager = new PartitionSplitMergeManager({
  });

  const result = await manager.splitPartition({
    partitionId: 'partition-1',
    partitionService: mockPartitionService,
    tableName: 'test_table',
    tableId: 'test-table',
    primaryKeyColumn: 'id',
  });

  t.equal(result.success, true);
  t.equal(result.leftPartition.keyRange.start, null);
  t.equal(result.rightPartition.keyRange.end, null);

  manager.shutdown();
});


test('PartitionSplitMergeManager - mergePartitions combines adjacent partitions', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', new KeyRange(null, 50));
  keyRangeManager.addPartition('partition-2', new KeyRange(50, null));

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  const result = await manager.mergePartitions({
    leftPartitionId: 'partition-1',
    rightPartitionId: 'partition-2',
    tableId: 'test-table',
  });

  t.equal(result.success, true);
  t.equal(result.leftPartitionId, 'partition-1');
  t.equal(result.rightPartitionId, 'partition-2');
  t.ok(result.mergedPartition.partitionId);
  t.equal(result.mergedPartition.keyRange.start, null);
  t.equal(result.mergedPartition.keyRange.end, null);

  // Verify key range manager was updated
  t.equal(keyRangeManager.getPartitionCount(), 1);
  t.equal(keyRangeManager.getRange('partition-1'), null);
  t.equal(keyRangeManager.getRange('partition-2'), null);

  manager.shutdown();
});

test('PartitionSplitMergeManager - mergePartitions rejects non-adjacent partitions', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', new KeyRange(null, 30));
  keyRangeManager.addPartition('partition-2', new KeyRange(30, 60));
  keyRangeManager.addPartition('partition-3', new KeyRange(60, null));

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  // Try to merge non-adjacent partitions
  await t.rejects(
    manager.mergePartitions({
      leftPartitionId: 'partition-1',
      rightPartitionId: 'partition-3', // Not adjacent to partition-1
      tableId: 'test-table',
    }),
    /not adjacent/,
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - thresholds have a single owner and no mutator', async (t) => {
  const manager = new PartitionSplitMergeManager();

  // Threshold state is owned by construction-time configuration
  // (ConfigurationManager / SPLIT_MERGE_DEFAULT); the manager exposes no
  // threshold mutator that could bypass that authority (F24).
  t.equal(
    typeof manager.setThresholds,
    'undefined',
    'manager exposes no setThresholds mutator',
  );
  t.equal(
    typeof PartitionSplitMergeManager.prototype.setThresholds,
    'undefined',
    'prototype exposes no setThresholds mutator',
  );

  // Scan the full public surface: no function whose name mutates threshold
  // state may exist under any name.
  const thresholdMutators = [
    ...Object.getOwnPropertyNames(PartitionSplitMergeManager.prototype),
    ...Object.keys(manager),
  ].filter(
    (name) =>
      /threshold/i.test(name) &&
      !/^get/i.test(name) &&
      typeof manager[name] === 'function',
  );
  t.same(
    thresholdMutators,
    [],
    'public surface carries no threshold mutator of any name',
  );

  const thresholds = manager.getThresholds();
  t.equal(thresholds.splitStorageThreshold, DEFAULT_SPLIT_STORAGE_THRESHOLD);
  t.equal(thresholds.splitTrafficThreshold, DEFAULT_SPLIT_TRAFFIC_THRESHOLD);
  t.equal(thresholds.mergeStorageThreshold, DEFAULT_MERGE_STORAGE_THRESHOLD);
  t.equal(thresholds.mergeTrafficThreshold, DEFAULT_MERGE_TRAFFIC_THRESHOLD);

  manager.shutdown();
});

test('PartitionSplitMergeManager - validateRangeIntegrity catches violations', async (t) => {
  const manager = new PartitionSplitMergeManager();

  const originalRange = new KeyRange(null, null);
  const leftRange = new KeyRange(null, 50);
  const rightRange = new KeyRange(50, null);

  // Valid split - should not throw
  manager.validateRangeIntegrity(leftRange, rightRange, originalRange);
  t.pass('Valid split passed validation');

  // Invalid: left start doesn't match original start
  const badLeftRange = new KeyRange(10, 50);
  t.throws(() => {
    manager.validateRangeIntegrity(badLeftRange, rightRange, originalRange);
  }, /left start/);

  // Invalid: right end doesn't match original end
  const badRightRange = new KeyRange(50, 100);
  t.throws(() => {
    manager.validateRangeIntegrity(leftRange, badRightRange, originalRange);
  }, /right end/);

  manager.shutdown();
});

test('PartitionSplitMergeManager - splitPartition fails with insufficient rows', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', KeyRange.fullRange());

  const mockPartitionService = {
    executeQuery: async (sql) => {
      if (sql.includes('COUNT')) {
        return {rows: [{total: 1}]}; // Only 1 row
      }
      return {rows: []};
    },
    getKeyRange: () => ({start: null, end: null}),
  };

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  await t.rejects(
    manager.splitPartition({
      partitionId: 'partition-1',
      partitionService: mockPartitionService,
      tableName: 'test_table',
      tableId: 'test-table',
      primaryKeyColumn: 'id',
    }),
    /insufficient rows/,
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - emits events during split', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', KeyRange.fullRange());

  const mockPartitionService = {
    executeQuery: async (sql) => {
      if (sql.includes('COUNT')) {
        return {rows: [{total: 100}]};
      }
      return {rows: [{id: 50}]};
    },
    getKeyRange: () => ({start: null, end: null}),
  };

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  const events = [];
  manager.on('splitStarted', (data) => events.push({type: 'started', data}));
  manager.on('splitCompleted', (data) => events.push({type: 'completed', data}));

  const planResult = await manager.splitPartition({
    partitionId: 'partition-1',
    partitionService: mockPartitionService,
    tableName: 'test_table',
    tableId: 'test-table',
    primaryKeyColumn: 'id',
  });

  // SPLIT_COMPLETED is a terminal signal, emitted by the workflow owner
  // after the durable transition clears — never at plan time.
  t.equal(events.length, 1);
  t.equal(events[0].type, 'started');
  t.equal(events[0].data.partitionId, 'partition-1');
  t.equal(planResult.success, true);

  manager.shutdown();
});

test('PartitionSplitMergeManager - emits events during merge', async (t) => {
  const keyRangeManager = new KeyRangeManager('test-table');
  keyRangeManager.addPartition('partition-1', new KeyRange(null, 50));
  keyRangeManager.addPartition('partition-2', new KeyRange(50, null));

  const manager = new PartitionSplitMergeManager({
    keyRangeManager,
  });

  const events = [];
  manager.on('mergeStarted', (data) => events.push({type: 'started', data}));
  manager.on('mergeCompleted', (data) => events.push({type: 'completed', data}));

  await manager.mergePartitions({
    leftPartitionId: 'partition-1',
    rightPartitionId: 'partition-2',
    tableId: 'test-table',
  });

  t.equal(events.length, 2);
  t.equal(events[0].type, 'started');
  t.equal(events[1].type, 'completed');
  t.equal(events[1].data.success, true);

  manager.shutdown();
});

test('PartitionSplitMergeManager - evaluates managed cache-backed partitions and executes splits',
  async (t) => {
    const executedPartitionIds = [];
    const manager = new PartitionSplitMergeManager({
      listPartitions: async () => ([
        {
          partition_id: 'users-p1',
          table_id: 'tbl-users',
          partition_key_start: null,
          partition_key_end: null,
          size_bytes: 128,
        },
      ]),
      getPartitionMetrics: async (_partitionId, partition) => ({
        sizeBytes: partition.size_bytes,
      }),
      executeSplitCandidate: async (partitionId) => {
        executedPartitionIds.push(partitionId);
        return {success: true, partitionId};
      },
      tablePolicyService: {
        async getPolicyForPartition() {
          return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
        },
      },
    });

    const results = await manager.evaluateAllPartitions();

    t.equal(results.partitionsEvaluated, 1);
    t.same(results.splitCandidates, ['users-p1']);
    t.same(executedPartitionIds, ['users-p1']);
    t.equal(results.executedSplits.length, 1);

    manager.shutdown();
  });

test('PartitionSplitMergeManager - allows managed execution callback to invoke split ' +
  'during evaluation', async (t) => {
  const keyRangeManager = new KeyRangeManager('tbl-users');
  keyRangeManager.addPartition('users-p1', KeyRange.fullRange());

  const mockPartitionService = {
    executeQuery: async (sql) => {
      if (sql.includes('COUNT')) {
        return {rows: [{total: 100}]};
      }
      return {rows: [{id: 50}]};
    },
    getKeyRange: () => ({start: null, end: null}),
  };

  let manager = null;
  manager = new PartitionSplitMergeManager({
    keyRangeManager,
    listPartitions: async () => ([
      {
        partition_id: 'users-p1',
        table_id: 'tbl-users',
        partition_key_start: null,
        partition_key_end: null,
        size_bytes: 128,
      },
    ]),
    getPartitionMetrics: async (_partitionId, partition) => ({
      sizeBytes: partition.size_bytes,
    }),
    executeSplitCandidate: async (partitionId) => manager.splitPartition({
      partitionId,
      partitionService: mockPartitionService,
      tableName: 'users',
      tableId: 'tbl-users',
      primaryKeyColumn: 'id',
    }),
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });

  const results = await manager.evaluateAllPartitions();

  t.same(results.splitErrors, []);
  t.equal(results.executedSplits.length, 1);
  t.equal(results.executedSplits[0].success, true);
  t.equal(keyRangeManager.getPartitionCount(), 2);
  t.equal(manager.getState(), OperationState.IDLE);

  manager.shutdown();
});

test('PartitionSplitMergeManager - records unsuccessful managed split executions as errors',
  async (t) => {
    const manager = new PartitionSplitMergeManager({
      listPartitions: async () => ([
        {
          partition_id: 'users-p1',
          table_id: 'tbl-users',
          partition_key_start: null,
          partition_key_end: null,
          size_bytes: 128,
        },
      ]),
      getPartitionMetrics: async (_partitionId, partition) => ({
        sizeBytes: partition.size_bytes,
      }),
      executeSplitCandidate: async (partitionId) => ({
        success: false,
        partitionId,
        error: 'timed out waiting for split quorum',
      }),
      tablePolicyService: {
        async getPolicyForPartition() {
          return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
        },
      },
    });

    const results = await manager.evaluateAllPartitions();

    t.equal(
      results.executedSplits.length,
      0,
      'unsuccessful managed execution should not be reported as completed split',
    );
    t.equal(results.splitErrors.length, 1);
    t.equal(results.splitErrors[0]?.partitionId, 'users-p1');
    t.match(results.splitErrors[0]?.error || '', /timed out/);

    manager.shutdown();
  });

test('PartitionSplitMergeManager - records deferred managed split executions as deferred',
  async (t) => {
    const manager = new PartitionSplitMergeManager({
      listPartitions: async () => ([
        {
          partition_id: 'users-p1',
          table_id: 'tbl-users',
          partition_key_start: null,
          partition_key_end: null,
          size_bytes: 128,
        },
      ]),
      getPartitionMetrics: async (_partitionId, partition) => ({
        sizeBytes: partition.size_bytes,
      }),
      executeSplitCandidate: async (partitionId) => ({
        success: false,
        partitionId,
        state: 'deferred',
        workflowId: 'split-tbl-users-users-p1-v2',
      }),
      tablePolicyService: {
        async getPolicyForPartition() {
          return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
        },
      },
    });

    const results = await manager.evaluateAllPartitions();

    t.equal(results.executedSplits.length, 0);
    t.equal(results.splitErrors.length, 0);
    t.equal(results.splitDeferred.length, 1);
    t.equal(results.splitDeferred[0]?.partitionId, 'users-p1');
    t.equal(results.splitDeferred[0]?.reason, 'deferred');

    manager.shutdown();
  });

test('PartitionSplitMergeManager - schedules deferred managed split retries ' +
  'from persisted retry windows', async (t) => {
  let executionCalls = 0;
  let evaluationCalls = 0;
  const retryDueAt = new Date(Date.now() + 15).toISOString();

  const manager = new PartitionSplitMergeManager({
    reactiveEvaluationDebounceMs: 0,
    listPartitions: async () => ([
      {
        partition_id: 'users-p1',
        table_id: 'tbl-users',
        partition_key_start: null,
        partition_key_end: null,
        size_bytes: 128,
      },
    ]),
    getPartitionMetrics: async (_partitionId, partition) => ({
      sizeBytes: partition.size_bytes,
    }),
    executeSplitCandidate: async (partitionId) => {
      executionCalls += 1;
      if (executionCalls === 1) {
        return {
          success: false,
          partitionId,
          state: 'deferred',
          retryScheduled: true,
          nextAttemptAt: retryDueAt,
        };
      }
      return {
        success: true,
        partitionId,
      };
    },
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });
  const evaluateAllPartitions = manager.evaluateAllPartitions.bind(manager);
  manager.evaluateAllPartitions = async (...args) => {
    evaluationCalls += 1;
    return evaluateAllPartitions(...args);
  };

  const firstPass = await manager.evaluateAllPartitions();
  t.equal(firstPass.splitDeferred.length, 1);
  t.equal(firstPass.executedSplits.length, 0);

  await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(executionCalls, 2, 'retry window should trigger one follow-up split attempt');
  t.ok(evaluationCalls >= 2, 'retry window should trigger a reactive re-evaluation');
  const diagnostics = manager.getEvaluationDiagnostics();
  t.equal(diagnostics.deferredRetryEvaluationPending, false);

  manager.shutdown();
});

test('PartitionSplitMergeManager - limits automatic split execution per ' +
  'evaluation to preserve one control-plane execution lane', async (t) => {
  const executedPartitionIds = [];
  const manager = new PartitionSplitMergeManager({
    listPartitions: async () => ([
      {
        partition_id: 'users-p1',
        table_id: 'tbl-users',
        partition_key_start: null,
        partition_key_end: 100,
        size_bytes: 128,
      },
      {
        partition_id: 'users-p2',
        table_id: 'tbl-users',
        partition_key_start: 100,
        partition_key_end: null,
        size_bytes: 128,
      },
    ]),
    getPartitionMetrics: async (_partitionId, partition) => ({
      sizeBytes: partition.size_bytes,
    }),
    maxAutoExecuteSplitsPerEvaluation: 1,
    executeSplitCandidate: async (partitionId) => {
      executedPartitionIds.push(partitionId);
      return {
        success: true,
        partitionId,
        workflowId: `wf-${partitionId}`,
      };
    },
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });

  const results = await manager.evaluateAllPartitions();

  t.same(
    executedPartitionIds,
    ['users-p1'],
    'only the first candidate should be auto-executed in the current evaluation pass',
  );
  t.equal(results.executedSplits.length, 1);
  t.equal(results.splitDeferred.length, 1);
  t.equal(
    results.splitDeferred[0]?.partitionId,
    'users-p2',
    'overflow split candidates should be deferred rather than executed immediately',
  );
  t.equal(
    results.splitDeferred[0]?.reason,
    'control_plane_backpressure',
    'overflow split candidates should carry the stable control-plane backpressure reason',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - coalesces reactive evaluation requests',
  async (t) => {
    let evaluateCalls = 0;
    const manager = new PartitionSplitMergeManager({
      reactiveEvaluationDebounceMs: 0,
    });
    manager.evaluateAllPartitions = async () => {
      evaluateCalls += 1;
      return {evaluated: true};
    };

    manager.requestEvaluation({
      reasonCode: 'partition_size_changed',
      partitionId: 'users-p1',
    });
    manager.requestEvaluation({
      reasonCode: 'table_policy_changed',
      partitionId: 'users-p2',
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setImmediate(resolve));

    t.equal(
      evaluateCalls,
      1,
      'bursty cache triggers should collapse into one evaluation',
    );

    manager.shutdown();
  });

test('PartitionSplitMergeManager - retries reactive evaluation once busy ' +
  'state clears', async (t) => {
  let evaluateCalls = 0;
  const manager = new PartitionSplitMergeManager({
    reactiveEvaluationDebounceMs: 0,
  });
  manager.evaluateAllPartitions = async () => {
    evaluateCalls += 1;
    return {evaluated: true};
  };

  manager.state = OperationState.EVALUATING;
  manager.requestEvaluation({
    reasonCode: 'partition_size_changed',
    partitionId: 'users-p1',
  });

  await new Promise((resolve) => setTimeout(resolve, 0));
  manager.state = OperationState.IDLE;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(
    evaluateCalls,
    1,
    'requested evaluation should run once the manager returns to idle',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - defers reactive evaluation timers while ' +
  'the local node is backpressured', async (t) => {
  let evaluateCalls = 0;
  const manager = new PartitionSplitMergeManager({
    reactiveEvaluationDebounceMs: 0,
    pressureGovernor: {
      evaluate() {
        return {
          action: 'defer',
          retryAfterMs: 30,
          summary: {backpressured: true},
        };
      },
    },
  });
  manager.evaluateAllPartitions = async () => {
    evaluateCalls += 1;
    return {evaluated: true};
  };

  manager.requestEvaluation({
    reasonCode: 'write_activity',
    partitionId: 'users-p1',
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  t.equal(
    evaluateCalls,
    0,
    'reactive evaluation should not run immediately while pressure defers background work',
  );

  await new Promise((resolve) => setTimeout(resolve, 40));
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(
    evaluateCalls,
    1,
    'reactive evaluation should resume after the deferred retry window',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - defers split evaluation under local ' +
  'control-plane pressure before executing candidates', async (t) => {
  let executeCalls = 0;
  const manager = new PartitionSplitMergeManager({
    pressureGovernor: {
      evaluate() {
        return {
          action: 'defer',
          retryAfterMs: 25,
          summary: {backpressured: true},
        };
      },
    },
    listPartitions: async () => [{
      partition_id: 'users-p1',
      size_bytes: 256,
    }],
    getPartitionMetrics: async () => ({
      sizeBytes: 256,
      queriesPerMinute: 0,
    }),
    executeSplitCandidate: async () => {
      executeCalls += 1;
      return {
        success: true,
      };
    },
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });

  const results = await manager.evaluateAllPartitions();

  t.equal(results.evaluated, false);
  t.equal(
    results.reason,
    SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE,
    'evaluation should report the canonical control-plane pressure reason',
  );
  t.equal(
    executeCalls,
    0,
    'manager must not start managed split execution while the node is hot',
  );
  t.equal(
    manager.getEvaluationDiagnostics().requestedEvaluationPending,
    true,
    'manager should keep one deferred evaluation queued for retry',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - never bypasses control-plane pressure or ' +
  'escalates reactive write_activity/size_growth splits to CRITICAL, while ' +
  'continuing already-started durable splits under READINESS', async (t) => {
  const REACTIVE_TRIGGER = 'reactive_request';
  const pressureCalls = [];
  const executionCalls = [];
  let allowReadiness = false;
  let allowBackground = false;
  let outstandingProposals = [];

  const manager = new PartitionSplitMergeManager({
    pressureGovernor: {
      evaluate(request) {
        pressureCalls.push(request?.workClass || null);
        if (request?.workClass === PRESSURE_WORK_CLASS.BACKGROUND) {
          return allowBackground ?
            {action: 'allow', retryAfterMs: 0, summary: {backpressured: false}} :
            {action: 'defer', retryAfterMs: 25, summary: {backpressured: true}};
        }
        if (request?.workClass === PRESSURE_WORK_CLASS.READINESS) {
          return allowReadiness ?
            {action: 'allow', retryAfterMs: 0, summary: {backpressured: false}} :
            {action: 'defer', retryAfterMs: 25, summary: {backpressured: true}};
        }
        return {action: 'allow', retryAfterMs: 0, summary: {backpressured: false}};
      },
    },
    listPartitions: async () => [{
      partition_id: 'users-p1',
      size_bytes: 256,
    }, {
      partition_id: 'orders-p1',
      size_bytes: 256,
    }],
    listOutstandingSplitProposals: async () => outstandingProposals,
    getPartitionMetrics: async () => ({
      sizeBytes: 256,
      queriesPerMinute: 0,
    }),
    executeSplitCandidate: async (partitionId, executionOptions) => {
      executionCalls.push({partitionId, executionOptions});
      return {
        success: true,
        partitionId,
      };
    },
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });

  // 1. Ordinary write_activity, size_growth, and coalesced reasons all obey
  // control-plane backpressure and never escalate to CRITICAL.
  for (const reasonCodes of [
    ['write_activity'],
    ['size_growth'],
    ['size_growth', 'write_activity'],
  ]) {
    const deferred = await manager.evaluateAllPartitions({
      triggerReason: REACTIVE_TRIGGER,
      reasonCodes,
      partitionIds: ['users-p1'],
    });
    t.equal(deferred.evaluated, false,
      `reasons=${reasonCodes.join('+')} must defer under control-plane pressure`);
    t.equal(deferred.reason, 'control_plane_backpressure');
  }
  t.equal(executionCalls.length, 0,
    'no new split candidate may start while BACKGROUND is deferred');
  t.equal(
    pressureCalls.includes(PRESSURE_WORK_CLASS.CRITICAL),
    false,
    'reactive split evaluation must never request CRITICAL priority',
  );

  // 2. When BACKGROUND is shed but READINESS reserve is available, already-started
  // durable splits continue safely under READINESS without starting new splits.
  allowReadiness = true;
  outstandingProposals = [{
    partitionId: 'users-p1',
    tableId: 'users',
    workflowId: 'split-users-users-p1-v2',
    state: 'DEFERRED',
    attemptCount: 1,
    nextAttemptAt: null,
    localLeader: true,
    retryDue: true,
    hasPersistedSplitPlan: true,
    blockingReasons: [],
  }];
  const continuation = await manager.evaluateAllPartitions({
    triggerReason: REACTIVE_TRIGGER,
    reasonCodes: ['write_activity'],
    partitionIds: ['orders-p1'],
  });
  t.equal(continuation.evaluated, true,
    'already-started durable split proposal continues under READINESS');
  t.same(continuation.splitCandidates, ['users-p1'],
    'only already-started durable splits run while BACKGROUND is deferred');
  t.same(executionCalls, [{
    partitionId: 'users-p1',
    executionOptions: {workClass: PRESSURE_WORK_CLASS.READINESS},
  }]);
  t.equal(
    pressureCalls.includes(PRESSURE_WORK_CLASS.CRITICAL),
    false,
    'split continuation must use READINESS, never CRITICAL heartbeat reserve',
  );

  // 3. Once control-plane pressure clears, new splits execute at BACKGROUND.
  outstandingProposals = [];
  allowBackground = true;
  const resumed = await manager.evaluateAllPartitions({
    triggerReason: REACTIVE_TRIGGER,
    reasonCodes: ['size_growth', 'write_activity'],
    partitionIds: ['orders-p1'],
  });
  t.equal(resumed.evaluated, true);
  t.equal(resumed.executedSplits.length, 1);
  t.same(
    executionCalls[1]?.executionOptions,
    {workClass: PRESSURE_WORK_CLASS.BACKGROUND},
    'new split initiation must execute at BACKGROUND work class',
  );
  t.equal(
    pressureCalls.includes(PRESSURE_WORK_CLASS.CRITICAL),
    false,
    'split evaluation must never request CRITICAL work class',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - does not slide deferred write-activity ' +
  'reactive evaluation later under repeated pressure-deferred requests and ' +
  'resumes once control-plane pressure clears',
async (t) => {
  const WRITE_ACTIVITY_REASON_CODE = 'write_activity';
  const RETRY_AFTER_MS = 50;
  let backpressured = true;
  const executionOptionsSeen = [];
  const manager = new PartitionSplitMergeManager({
    reactiveEvaluationDebounceMs: 0,
    pressureGovernor: {
      evaluate() {
        return backpressured ?
          {
            action: 'defer',
            retryAfterMs: RETRY_AFTER_MS,
            summary: {backpressured: true},
          } :
          {
            action: 'allow',
            retryAfterMs: 0,
            summary: {backpressured: false},
          };
      },
    },
    listPartitions: async () => [{
      partition_id: 'users-p1',
      size_bytes: 256,
    }],
    getPartitionMetrics: async () => ({
      sizeBytes: 256,
      queriesPerMinute: 0,
    }),
    executeSplitCandidate: async (partitionId, executionOptions) => {
      executionOptionsSeen.push(executionOptions);
      return {
        success: true,
        partitionId,
      };
    },
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3, splitStorageThreshold: 64};
      },
    },
  });

  manager.requestEvaluation({
    reasonCode: WRITE_ACTIVITY_REASON_CODE,
    partitionId: 'users-p1',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  manager.requestEvaluation({
    reasonCode: WRITE_ACTIVITY_REASON_CODE,
    partitionId: 'users-p1',
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  manager.requestEvaluation({
    reasonCode: WRITE_ACTIVITY_REASON_CODE,
    partitionId: 'users-p1',
  });
  t.equal(
    executionOptionsSeen.length,
    0,
    'repeated pressure-deferred write triggers must not execute early while backpressured',
  );
  // Clear control-plane pressure right before the original 50ms retry window fires.
  backpressured = false;
  await new Promise((resolve) => setTimeout(resolve, 35));
  await new Promise((resolve) => setImmediate(resolve));

  t.equal(
    executionOptionsSeen.length,
    1,
    'the earliest deferred retry window should fire without sliding once pressure clears',
  );
  t.same(
    executionOptionsSeen[0],
    {workClass: PRESSURE_WORK_CLASS.BACKGROUND},
    'resumed split execution must run at BACKGROUND priority',
  );
  t.equal(
    manager.getEvaluationDiagnostics().requestedEvaluationPending,
    false,
    'the queued reactive evaluation should be drained once the first retry window executes',
  );

  manager.shutdown();
});

test('PartitionSplitMergeManager - exposes split evaluation diagnostics',
  async (t) => {
    const manager = new PartitionSplitMergeManager({
      reactiveEvaluationDebounceMs: 0,
      listPartitions: async () => [],
    });

    manager.requestEvaluation({
      reasonCode: 'write_activity',
      partitionId: 'users-p1',
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setImmediate(resolve));

    const diagnostics = manager.getEvaluationDiagnostics();
    t.equal(diagnostics.lastTrigger, 'reactive_request');
    t.equal(diagnostics.inFlight, false);
    t.equal(diagnostics.requestedEvaluationPending, false);
    t.equal(diagnostics.lastSummary.evaluated, true);
    t.equal(diagnostics.lastSummary.partitionsEvaluated, 0);
    t.equal(diagnostics.lastSummary.splitCandidateCount, 0);
    t.equal(diagnostics.lastSummary.executedSplitCount, 0);
    t.equal(diagnostics.lastSummary.splitDeferredCount, 0);
    t.equal(diagnostics.lastSummary.mergeCandidateCount, 0);
    t.same(diagnostics.requestedReasonCodes, []);
    t.same(diagnostics.requestedPartitionIds, []);

    manager.shutdown();
  });

test('PartitionSplitMergeManager - loadEvaluationPartitions requires canonical ' +
  'listPartitions provider and descriptor shape', async (t) => {
  const keyRangeManager = new KeyRangeManager('tbl-users');
  keyRangeManager.addPartition('users-p1', KeyRange.fullRange());

  const missingProviderManager = new PartitionSplitMergeManager({
    keyRangeManager,
  });
  await t.rejects(
    missingProviderManager.evaluateAllPartitions(),
    /requires a canonical listPartitions provider/,
    'must reject missing listPartitions instead of falling back to KeyRangeManager',
  );
  missingProviderManager.shutdown();

  const stringIdManager = new PartitionSplitMergeManager({
    listPartitions: async () => ['users-p1'],
  });
  await t.rejects(
    stringIdManager.evaluateAllPartitions(),
    /canonical partition descriptor objects/,
    'must reject string-only partition IDs',
  );
  stringIdManager.shutdown();

  const camelAliasManager = new PartitionSplitMergeManager({
    listPartitions: async () => [{partitionId: 'users-p1', tableId: 'tbl-users'}],
  });
  await t.rejects(
    camelAliasManager.evaluateAllPartitions(),
    /canonical partition descriptor objects/,
    'must reject non-canonical camelCase partitionId aliases',
  );
  camelAliasManager.shutdown();
});

// Receipt w-redrive-system-record-custody (Quest system-partition-split-
// refused-at-owner). An outstanding durable split record of a system-table
// partition (only a direct call before the split owner refused such a source
// can have written one) is never selected by the re-drive: it is reported
// once per workflow and stays listed, unwritten and outside the split budget,
// so an over-threshold user partition is split in the first round. At
// cfc0daf6f the record was re-driven every evaluation and took the one-split
// budget (users-p1 deferred).
test('PartitionSplitMergeManager - w-redrive-system-record-custody: a durable split ' +
  'record of a system partition is held and reported, never re-driven', async (t) => {
  const systemSource = 'schema_migrations-p1';
  const record = Object.freeze({partitionId: systemSource, tableId: 'schema_migrations',
    workflowId: 'split-schema_migrations-schema_migrations-p1-v2', state: 'split_preparing',
    attemptCount: 1, nextAttemptAt: null, retryDue: true, hasPersistedSplitPlan: true,
    blockingReasons: [], localLeader: true});
  const listed = [];
  const executed = [];
  const scheduled = [];
  const reports = [];
  const manager = new PartitionSplitMergeManager({
    executeSplitCandidate: async (partitionId) => {
      executed.push(partitionId);
      return {partitionId, success: true};
    },
    getPartitionMetrics: async (_partitionId, partition) => ({sizeBytes: partition.size_bytes}),
    listPartitions: async () => [systemSource, 'users-p1'].map((partitionId) => ({
      partition_id: partitionId, partition_key_end: null, partition_key_start: null,
      size_bytes: Number.MAX_SAFE_INTEGER, table_id: partitionId.replace(/-p1$/u, '')})),
    listOutstandingSplitProposals: async () => {
      listed.push(record);
      return [record];
    },
    tablePolicyService: {getPolicyForPartition: async () =>
      ({minReplicaCount: 3, splitStorageThreshold: 1000, targetReplicaCount: 3})},
  });
  manager.logger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map((level) =>
    [level, (message, meta) => {
      if (meta?.partitionId === systemSource || meta?.scope?.partitionId === systemSource) {
        reports.push({level, message, workflowId: meta?.workflowId ?? null});
      }
    }]));
  const scheduleDeferred = manager.scheduleDeferredManagedSplitRetry.bind(manager);
  manager.scheduleDeferredManagedSplitRetry = (partitionId, execution) => {
    scheduled.push(partitionId);
    return scheduleDeferred(partitionId, execution);
  };
  const rounds = [];
  for (let round = 0; round < 2; round++) {
    const before = executed.length;
    const results = await manager.evaluateAllPartitions();
    rounds.push({candidates: results.splitCandidates, executed: executed.slice(before),
      deferred: results.splitDeferred});
  }
  manager.shutdown();
  t.comment(`MEASURED rounds ${JSON.stringify(rounds)} reports ${JSON.stringify(reports)}`);
  t.notOk(executed.includes(systemSource), 'the system record is never re-driven');
  t.same(rounds[0].executed, ['users-p1'],
    'the over-threshold user partition is split in round 1 (the record takes no budget)');
  t.same(scheduled.filter((partitionId) => partitionId === systemSource), [],
    'no retry of the system record is scheduled');
  t.same(reports.filter((report) => report.level !== 'debug'), [{level: 'warn',
    message: SPLIT_MERGE_LOG_MSG.OUTSTANDING_SPLIT_REFUSED, workflowId: record.workflowId}],
  'the record is reported once per workflow over two evaluations');
  t.equal(listed.length, 2, 'the record is listed in both evaluations');
  t.ok(listed.every((entry) => entry === record), 'the listed record is unchanged');
});

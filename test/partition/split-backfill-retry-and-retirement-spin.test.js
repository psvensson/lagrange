/**
 * Regression suite for 1 GiB split backfill stability and retirement-spin fixes:
 *  1. RecordProjectedWorkflowCoordinator allows repeated FAILED transitions across
 *     distinct retry attempts (no unscoped committedTransitions Set poisoning).
 *  2. GroupRetirementRedrive ignores NODE_READY heartbeats for REMOVAL_IN_PROGRESS
 *     members (while honoring NODE_DEPARTED and services MEMBER_ROW_CHANGED) and
 *     arms backoff instead of 0ms FAILED_ACK when all unacknowledged members are
 *     REMOVAL_IN_PROGRESS.
 *  3. compactAdmissionResult strips bulky readinessSnapshots while preserving
 *     tiny nodeSummary diagnostics on ineligibleNodes.
 *  4. routeSplitSnapshotBatch dispatches left & right child partitions
 *     concurrently, retries server-typed partition_write_outcome_unknown with the
 *     exact same deterministic entryId, fails immediately on SQLITE_* errors, and
 *     aborts when leadership/active state is lost.
 *  5. canReuseDirectGlobalProjection reuses global projection on non-priority
 *     partitions.size_bytes updates while invalidating on priority system rows.
 */
import {sourceReadyCheckpoint} from './source-mirror-reservation-fixture.js';
import {test} from '../../src/test-helpers/tap.js';
import {
  CDC_OPERATION,
  TABLES,
} from '../../src/constants/index.js';
import {
  PARTITION_SPLIT_MIRROR_ORIGIN,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  createGroupRetirementRedrive,
} from '../../src/partition/group-retirement-redrive.js';
import {
  SNAPSHOT_BATCH_IDENTITY_INVALID_CODE,
  SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
  SNAPSHOT_BATCH_STALE_EPOCH_CODE,
  SNAPSHOT_FAMILY,
  buildSnapshotBatchEntryId,
  computeSnapshotBatchPayloadDigest,
} from '../../src/partition/partition-snapshot-backfill-retry.js';
import {
  replicateSourceMirrorRetentionCustody,
} from '../../src/partition/partition-mirror-effect-retention.js';
import {
  routeSplitSnapshotBatch,
} from '../../src/partition/partition-split-routing.js';
import {
  createDefaultPartitionRequestBuilder,
} from '../../src/query/query-executor-partition-request-builders.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {
  canReuseDirectGlobalProjection,
} from '../../src/control-plane/readiness-planning-table-impact-classification.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  outcomeRows,
  withPartition,
} from './committed-statement-outcome-fixture.js';
import {
  openRecordStore,
  openView,
  parsePartitionTransition,
} from './workflow-record-sqlite-world.js';

const QUIET = Object.freeze({debug() {}, info() {}, warn() {}, error() {}});
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});

test('RecordProjectedWorkflowCoordinator does not poison later retry attempts with prior FAILED transitions',
  async (t) => {
    const store = openRecordStore();
    const view = openView(store);
    const clock = {now: 10_000};
    const {workflow} = buildWorkflow({
      workflowOwnerId: 'owner-1',
      cdcIntegrationService: store.cdcFor('owner-1'),
      getTableInfo: () => view.row(),
      listTableInfos: () => view.list(),
      logger: QUIET,
      now: () => clock.now,
      parsePartitionTransition,
      topologyAdapter: null,
      groupRetirementScheduler: NO_TIMERS,
      groupRetirementLeaseScheduler: NO_TIMERS,
    });

    const tableId = store.tablesRow().table_id;
    const workflowId = 'wf-retry-fail-1';
    const seedAttempt = (attempt, fenceToken) => {
      const metadata = {
        workflowId,
        workflowAttempt: attempt,
        sourcePartitionId: 'users-p1',
        targetPartitionIds: ['users-p-left', 'users-p-right'],
        splitIssuedChildren: ['users-p-left', 'users-p-right'],
        splitIssuedSiblings: [],
        targetPartitionVersion: 2,
        siblingPartitionIds: [],
      };
      const record = {
        workflowId,
        ownerKey: tableId,
        tableId,
        status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
        step: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
        workflowOwnerId: 'owner-1',
        fenceToken,
        leaseExpiresAt: clock.now + 60_000,
        createdAt: clock.now,
        updatedAt: clock.now,
        metadata,
        participants: new Map(),
      };
      const encoded = workflow.encodeWorkflowRecord(record).data;
      const cols = Object.keys(encoded);
      store.db.prepare(
        `UPDATE tables SET ${cols.map((c) => `${c} = ?`).join(', ')}, ` +
        'partition_transition_generation = partition_transition_generation + 1 ' +
        'WHERE table_id = ?',
      ).run(...cols.map((c) => encoded[c]), tableId);
      workflow.workflowCoordinator.adoptWorkflowProjection(record);
    };

    const toFailed = (current) => ({
      ...current,
      status: PARTITION_TRANSITION_STATE.FAILED,
    });

    // Attempt 1 transitions to FAILED.
    seedAttempt(1, 1);
    await workflow.workflowCoordinator.transitionStep(workflowId, {
      nextStep: PARTITION_TRANSITION_STATE.FAILED,
      reason: 'attempt_1_aborted',
      fenceToken: 1,
      ownerId: 'owner-1',
    }, toFailed);
    t.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED,
      'attempt 1 FAILED transition landed durably');

    // Attempt 1 clears, then attempt 2 starts in SPLIT_BACKFILLING with the
    // same workflowId (the exact sequence that previously left
    // `${workflowId}:failed` poisoned in committedTransitions).
    workflow.workflowCoordinator.removeWorkflow(workflowId);
    seedAttempt(2, 2);
    const afterAttempt2 = await workflow.workflowCoordinator.transitionStep(workflowId, {
      nextStep: PARTITION_TRANSITION_STATE.FAILED,
      reason: 'attempt_2_aborted',
      fenceToken: 2,
      ownerId: 'owner-1',
    }, toFailed);
    t.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED,
      'attempt 2 FAILED transition must NOT be skipped by stale committedTransitions');
    t.equal(afterAttempt2.status, PARTITION_TRANSITION_STATE.FAILED,
      'attempt 2 projection reaches FAILED');
    t.end();
  });

test('GroupRetirementRedrive suppresses NODE_READY heartbeat spin for REMOVAL_IN_PROGRESS and arms backoff on attempt 1',
  async (t) => {
    const driveCalls = [];
    const scheduled = [];
    let rowListener = null;
    const owner = {
      nodeId: 'node-1',
      workflowOwnerId: 'owner-1',
      workflowLeaseMs: 60_000,
      logger: {info() {}, warn() {}, error() {}, debug() {}},
      observeSystemRows: (listener) => {
        rowListener = listener;
        return () => {
          rowListener = null;
        };
      },
      workflowCoordinator: {
        getWorkflowById: () => ({
          workflowId: 'wf-retire-1',
          workflowOwnerId: 'owner-1',
          leaseExpiresAt: 60_000,
          fenceToken: 5,
          metadata: {workflowAttempt: 3},
        }),
      },
    };

    const redrive = createGroupRetirementRedrive(owner, {
      groupRetirementScheduler: {
        setTimeout: (fn, delayMs) => {
          const handle = {fn, delayMs, cancelled: false};
          scheduled.push(handle);
          return handle;
        },
        clearTimeout: (handle) => {
          if (handle) handle.cancelled = true;
        },
      },
      groupRetirementLeaseScheduler: {
        setTimeout: () => ({}),
        clearTimeout: () => {},
      },
    });

    redrive.report({
      workflowId: 'wf-retire-1',
      attempt: 3,
      partitionId: 'device_events-p2',
      unacknowledged: [
        {
          replicaId: 'device_events-p2-r2',
          nodeId: 'node-2',
          refusal: 'group-retirement-removal-in-progress',
        },
      ],
      redrive: async () => {
        driveCalls.push(true);
      },
    });

    // Attempt 1 with only REMOVAL_IN_PROGRESS must NOT trigger immediate 0ms
    // FAILED_ACK re-drive; it must arm a scheduled backoff timer instead.
    t.equal(driveCalls.length, 0,
      'no immediate 0ms FAILED_ACK re-drive when all unacknowledged are REMOVAL_IN_PROGRESS');
    t.equal(scheduled.length, 1, 'fallback backoff timer armed');
    t.ok(typeof rowListener === 'function', 'subscribed to system row observation');

    // A routine NODE_READY heartbeat for node-2 must NOT trigger a re-drive.
    rowListener('nodes', 'UPDATE', {
      node_id: 'node-2',
      status: 'active',
      connection_state: 'ready',
      last_heartbeat: 10_000,
      ready_lease_expires_at: 25_000,
    });
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(driveCalls.length, 0,
      'NODE_READY heartbeat for REMOVAL_IN_PROGRESS member does not trigger re-drive');

    // A services row DELETE for the retiring replica MUST still trigger re-drive.
    rowListener('services', 'DELETE', {
      node_id: 'node-2',
      partition_id: 'device_events-p2',
      replica_id: 'device_events-p2-r2',
      service_id: 'device_events-p2-r2',
    });
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(driveCalls.length, 1,
      'services row deletion for the retiring partition triggers immediate re-drive');

    // A NODE_DEPARTED update for node-2 MUST still trigger re-drive.
    rowListener('nodes', 'UPDATE', {
      node_id: 'node-2',
      status: 'inactive',
      connection_state: 'disconnected',
      last_heartbeat: 10_000,
      ready_lease_expires_at: 0,
    });
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(driveCalls.length, 2,
      'NODE_DEPARTED update for REMOVAL_IN_PROGRESS member still triggers re-drive');

    redrive.shutdown();
    t.end();
  });

test('compactAdmissionResult strips readinessSnapshots bloat while retaining ineligible nodeSummary',
  (t) => {
    const {workflow} = buildWorkflow();
    const compact = workflow.compactAdmissionResult(
      {
        allowed: false,
        decisionType: 'blocked',
        decision: 'deny',
        reason: 'insufficient_capacity',
        operationType: 'partition_split',
        requiredReplicaCount: 3,
        eligibleNodeIds: ['node-1'],
        blockingReasons: ['insufficient_placement_eligible_nodes'],
        decisionTimestamp: '2026-12-08T00:00:00.000Z',
        readinessSnapshots: {
          'node-1': {hugeBlob: 'x'.repeat(10_000)},
          'node-2': {hugeBlob: 'y'.repeat(10_000)},
        },
        ineligibleNodes: [
          {
            nodeId: 'node-2',
            failedDimensions: ['storage'],
            reasonCodes: ['storage_critical'],
            projectedUtilization: {projectedUtilizationPercent: 98.5},
            nodeSummary: {storageBudgetBytes: 1000},
            readinessSnapshot: {hugeBlob: 'z'.repeat(10_000)},
          },
        ],
      },
      {
        minimumRoutableSourceCount: 2,
        isCriticalSystemPartition: false,
        discoveredTargetNodeIds: ['node-1', 'node-2'],
        candidateTargetNodeIds: ['node-1', 'node-2'],
        sourceRoutableNodeIds: ['node-1', 'node-2'],
        estimatedBytes: 4096,
      },
    );

    t.equal('readinessSnapshots' in compact, false,
      'bulk readinessSnapshots map is omitted from durable transition metadata');
    t.equal('readinessSnapshot' in compact.ineligibleNodes[0], false,
      'per-node readinessSnapshot is omitted from ineligibleNodes');
    t.equal(compact.ineligibleNodes[0].nodeSummary.storageBudgetBytes, 1000,
      'compact nodeSummary budget context is preserved');
    t.end();
  });

test('routeSplitSnapshotBatch dispatches children concurrently, retries transient errors with same entryId, and fails closed on SQLITE_* or demotion',
  async (t) => {
    const metadata = {
      workflowId: 'wf-split-snap-1',
      workflowAttempt: 4,
      sourcePartitionId: 'events-p1',
      primaryKeyColumn: 'id',
      splitKey: 50,
      targetPartitionIds: ['events-left', 'events-right'],
    };
    const rows = [
      {id: 10, val: 'left-1'},
      {id: 20, val: 'left-2'},
      {id: 60, val: 'right-1'},
      {id: 70, val: 'right-2'},
    ];

    // 1. Concurrent left/right dispatch + retry on partition_write_outcome_unknown
    //    using the exact same deterministic entryId.
    const inFlight = new Set();
    let maxConcurrency = 0;
    const leftEntryIds = [];
    let leftAttempts = 0;
    const sleepDelays = [];

    await routeSplitSnapshotBatch(rows, ['id', 'val'], metadata, {
      tableName: 'events',
      batchSequence: 7,
      retrySleep: async (ms) => {
        sleepDelays.push(ms);
      },
      queryExecutor: {
        async executeOnPartition(partitionId, _sql, _params, _r, _l, _g, opts) {
          inFlight.add(partitionId);
          maxConcurrency = Math.max(maxConcurrency, inFlight.size);
          await new Promise((resolve) => setImmediate(resolve));
          inFlight.delete(partitionId);
          if (partitionId === 'events-left') {
            leftEntryIds.push(opts.entryId);
            leftAttempts += 1;
            if (leftAttempts === 1) {
              return {
                success: false,
                failureCode: 'partition_write_outcome_unknown',
                error: 'ambiguous write outcome',
              };
            }
          }
          return {success: true};
        },
      },
    });

    t.equal(maxConcurrency, 2, 'left and right child batches dispatch concurrently');
    t.equal(leftAttempts, 2, 'transient partition_write_outcome_unknown retried once');
    const expectedLeftDigest = computeSnapshotBatchPayloadDigest(
      'INSERT OR REPLACE INTO events (id, val) VALUES (?, ?), (?, ?)',
      [10, 'left-1', 20, 'left-2'],
    );
    t.equal(
      leftEntryIds[0],
      `split-snap:wf-split-snap-1:4:events-p1:events-left:7:0:${expectedLeftDigest}`,
      'deterministic provenance-and-content-bound split snapshot entryId minted',
    );
    t.equal(leftEntryIds[1], leftEntryIds[0],
      'retry reuses the exact same idempotent entryId');
    t.equal(sleepDelays.length, 1, 'backoff sleep invoked once before retry');

    // 2. Non-retryable SQLITE_CONSTRAINT fails closed immediately without retry.
    let sqliteAttempts = 0;
    await t.rejects(
      routeSplitSnapshotBatch([{id: 10, val: 'a'}], ['id', 'val'], metadata, {
        tableName: 'events',
        batchSequence: 8,
        retrySleep: async () => {},
        queryExecutor: {
          async executeOnPartition() {
            sqliteAttempts += 1;
            return {
              success: false,
              errorCode: 'SQLITE_CONSTRAINT',
              deferRetry: true,
              error: 'UNIQUE constraint failed',
            };
          },
        },
      }),
      /UNIQUE constraint failed/,
      'SQLITE_* error fails closed without retry',
    );
    t.equal(sqliteAttempts, 1, 'SQLITE_* error is never retried');

    // 2b. Participant SQLITE_CONSTRAINT overrides top-level deferRetry: true.
    let participantSqliteAttempts = 0;
    await t.rejects(
      routeSplitSnapshotBatch([{id: 10, val: 'a'}], ['id', 'val'], metadata, {
        tableName: 'events',
        batchSequence: 8,
        retrySleep: async () => {},
        queryExecutor: {
          async executeOnPartition() {
            participantSqliteAttempts += 1;
            return {
              success: false,
              deferRetry: true,
              error: 'participant constraint failure',
              participantFailures: [
                {errorCode: 'SQLITE_CONSTRAINT', deferRetry: true},
              ],
            };
          },
        },
      }),
      /participant constraint failure/,
      'participant SQLITE_* fails closed even when top-level deferRetry is true',
    );
    t.equal(participantSqliteAttempts, 1,
      'participant SQLITE_* error is never retried');

    // 3. Leadership/active loss aborts immediately before retry dispatch.
    let active = true;
    let activeCheckAttempts = 0;
    await t.rejects(
      routeSplitSnapshotBatch([{id: 10, val: 'a'}], ['id', 'val'], metadata, {
        tableName: 'events',
        batchSequence: 9,
        assertStillActive: () => {
          if (!active) throw new Error('leader stepped down');
        },
        retrySleep: async () => {
          active = false;
        },
        queryExecutor: {
          async executeOnPartition() {
            activeCheckAttempts += 1;
            return {
              success: false,
              failureCode: 'partition_write_outcome_unknown',
              error: 'timeout',
            };
          },
        },
      }),
      /leader stepped down/,
      'stepping down before retry stops snapshot backfill immediately',
    );
    t.equal(activeCheckAttempts, 1, 'no second write sent after assertStillActive throws');
    t.end();
  });

test('canReuseDirectGlobalProjection reuses projection for non-priority partition size_bytes updates only',
  (t) => {
    const userPrev = {
      partition_id: 'device_events-p1',
      table_id: 'tbl-device-events',
      table_name: 'device_events',
      size_bytes: 10_000,
      leader_node_id: 'node-1',
    };
    const userNext = {...userPrev, size_bytes: 20_000};
    t.equal(
      canReuseDirectGlobalProjection(
        TABLES.PARTITIONS,
        CDC_OPERATION.UPDATE,
        userPrev,
        userNext,
        new Map(),
        {},
      ),
      true,
      'user-table partition size_bytes update reuses direct global projection',
    );

    const priorityPrev = {
      partition_id: 'control_plane_publications-p1',
      table_id: TABLES.CONTROL_PLANE_PUBLICATIONS,
      table_name: TABLES.CONTROL_PLANE_PUBLICATIONS,
      size_bytes: 10_000,
      leader_node_id: 'node-1',
    };
    const priorityNext = {...priorityPrev, leader_node_id: 'node-2'};
    t.equal(
      canReuseDirectGlobalProjection(
        TABLES.PARTITIONS,
        CDC_OPERATION.UPDATE,
        priorityPrev,
        priorityNext,
        new Map(),
        {},
      ),
      false,
      'priority system-table partition update invalidates global projection',
    );
    t.end();
  });

test('snapshot batch identity validation, options.entryId derivation, carriesEntryId enforcement, and retryAfterMs propagation',
  async (t) => {
    const sampleSql = 'INSERT OR REPLACE INTO events (id, val) VALUES (?, ?)';
    const sampleParams = [10, 'a'];

    // 1. Absent workflowId returns null; present workflowId with missing/invalid
    //    workflowAttempt or sourcePartitionId throws fail-closed.
    t.equal(
      buildSnapshotBatchEntryId({
        family: SNAPSHOT_FAMILY.SPLIT,
        metadata: {},
        sourcePartitionId: 'events-p1',
        targetPartitionId: 'events-left',
        batchSequence: 0,
        sql: sampleSql,
        params: sampleParams,
      }),
      null,
      'absent workflowId produces null entryId',
    );
    for (const badAttempt of [undefined, null, -1, '1', 1.5]) {
      t.throws(
        () => buildSnapshotBatchEntryId({
          family: SNAPSHOT_FAMILY.SPLIT,
          metadata: {workflowId: 'wf-1', workflowAttempt: badAttempt},
          sourcePartitionId: 'events-p1',
          targetPartitionId: 'events-left',
          batchSequence: 0,
          sql: sampleSql,
          params: sampleParams,
        }),
        {code: SNAPSHOT_BATCH_IDENTITY_INVALID_CODE},
        `workflowAttempt=${String(badAttempt)} fails closed when workflowId is present`,
      );
    }
    t.throws(
      () => buildSnapshotBatchEntryId({
        family: SNAPSHOT_FAMILY.MERGE,
        metadata: {workflowId: 'wf-1', workflowAttempt: 1},
        sourcePartitionId: '',
        targetPartitionId: 'events-merged',
        batchSequence: 0,
        sql: sampleSql,
        params: sampleParams,
      }),
      {code: SNAPSHOT_BATCH_IDENTITY_INVALID_CODE},
      'empty sourcePartitionId fails closed',
    );

    // 2. options.entryId never collapses across partitions or bind-split chunks.
    const wideCols = ['id', ...Array.from({length: 511}, (_, i) => `c_${i}`)];
    const makeWideRow = (id) => Object.fromEntries(
      wideCols.map((col, idx) => [col, idx === 0 ? id : idx]),
    );
    const wideRows = [
      ...Array.from({length: 64}, (_, i) => makeWideRow(i + 1)),
      ...Array.from({length: 64}, (_, i) => makeWideRow(100 + i)),
    ];
    const derivedIds = [];
    await routeSplitSnapshotBatch(
      wideRows,
      wideCols,
      {
        primaryKeyColumn: 'id',
        splitKey: 80,
        targetPartitionIds: ['events-left', 'events-right'],
      },
      {
        tableName: 'events',
        entryId: 'caller-custom-id',
        queryExecutor: {
          async executeOnPartition(partitionId, _sql, _params, _r, _l, _g, opts) {
            derivedIds.push({partitionId, entryId: opts.entryId});
            return {success: true};
          },
        },
      },
    );
    t.equal(derivedIds.length, 4, '4 bind-split chunks (2 per child) across 2 child partitions');
    t.equal(
      new Set(derivedIds.map((entry) => entry.entryId)).size,
      4,
      'options.entryId derives distinct partition+offset+digest IDs for every chunk',
    );
    t.ok(
      derivedIds.every((entry) =>
        entry.entryId.startsWith(`caller-custom-id:${entry.partitionId}:`)),
      'derived options.entryId binds caller prefix and target partitionId',
    );

    // 3. carriesEntryId: false blocks partition_write_outcome_unknown retries.
    let unknownAttempts = 0;
    await t.rejects(
      routeSplitSnapshotBatch(
        [{id: 10, val: 'a'}],
        ['id', 'val'],
        {
          primaryKeyColumn: 'id',
          splitKey: 50,
          targetPartitionIds: ['events-left', 'events-right'],
        },
        {
          tableName: 'events',
          retrySleep: async () => {},
          queryExecutor: {
            async executeOnPartition() {
              unknownAttempts += 1;
              return {
                success: false,
                failureCode: 'partition_write_outcome_unknown',
                deferRetry: true,
                error: 'outcome unknown without entryId',
              };
            },
          },
        },
      ),
      /outcome unknown without entryId/,
      'OUTCOME_UNKNOWN without entryId fails closed immediately',
    );
    t.equal(unknownAttempts, 1,
      'OUTCOME_UNKNOWN is never retried when carriesEntryId is false');

    // 4. partition_write_not_leader retries with aggregated fractional participant/consensus retryAfterMs.
    const backoffDelays = [];
    let transientAttempt = 0;
    const validMeta = {
      workflowId: 'wf-retry-matrix',
      workflowAttempt: 2,
      sourcePartitionId: 'events-p1',
      primaryKeyColumn: 'id',
      splitKey: 50,
      targetPartitionIds: ['events-left', 'events-right'],
    };
    await routeSplitSnapshotBatch([{id: 10, val: 'a'}], ['id', 'val'], validMeta, {
      tableName: 'events',
      batchSequence: 0,
      retrySleep: async (ms) => {
        backoffDelays.push(ms);
      },
      queryExecutor: {
        async executeOnPartition() {
          transientAttempt += 1;
          if (transientAttempt === 1) {
            return {
              success: false,
              errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
              error: 'not leader',
              participantFailures: [
                {failureCode: 'partition_write_not_leader', retryAfterMs: 310.2},
                {errorCode: 'ROUTER_MESSAGE_TIMEOUT', consensus: {retryAfterMs: 412.1}},
              ],
            };
          }
          return {success: true};
        },
      },
    });
    t.equal(transientAttempt, 2, 'partition_write_not_leader retried and succeeded');
    t.same(backoffDelays, [413],
      'retry backoff honors max rounded participant/consensus retryAfterMs');

    // 5. Committed failureCode SQLITE_CONSTRAINT_PRIMARYKEY (errorCode: null, deferRetry: true) fails closed.
    let committedSqliteAttempts = 0;
    await t.rejects(
      routeSplitSnapshotBatch([{id: 10, val: 'a'}], ['id', 'val'], validMeta, {
        tableName: 'events',
        batchSequence: 1,
        retrySleep: async () => {},
        queryExecutor: {
          async executeOnPartition() {
            committedSqliteAttempts += 1;
            return {
              success: false,
              errorCode: null,
              failureCode: 'SQLITE_CONSTRAINT_PRIMARYKEY',
              committed: true,
              outcome: 'statement_failed',
              deferRetry: true,
              retryAfterMs: 500,
              error: 'UNIQUE constraint failed: events.id',
            };
          },
        },
      }),
      /UNIQUE constraint failed/,
      'committed failureCode SQLITE_CONSTRAINT_PRIMARYKEY fails closed',
    );
    t.equal(committedSqliteAttempts, 1,
      'committed SQLITE_CONSTRAINT_PRIMARYKEY is never retried even with deferRetry: true');
    t.end();
  });

test('receiving PartitionService enforces snapshot digest binding across all paths and fences stale post-cutover snapshots',
  async (t) => {
    const targetPartitionId = 'typed-events-left';
    const targetVersion = 2;
    const schema = Object.freeze({
      tableName: 'typed_events',
      columns: [
        {name: 'id', type: 'INTEGER', primaryKey: true},
        {name: 'raw_blob', type: 'BLOB'},
        {name: 'label', type: 'TEXT'},
        {name: 'metric', type: 'REAL'},
      ],
    });
    const metadata = {
      workflowId: 'wf-split-recv-1',
      workflowAttempt: 3,
      sourcePartitionId: 'typed-events-p1',
      targetPartitionVersion: targetVersion,
    };

    await withPartition(targetPartitionId, async ({dbPath, open}) => {
      const target = await open();

      const sendSnapshotBatch = (sql, params, batchSequence, overrides = {}) => {
        const entryId = overrides.entryId ?? buildSnapshotBatchEntryId({
          family: SNAPSHOT_FAMILY.SPLIT,
          metadata,
          sourcePartitionId: metadata.sourcePartitionId,
          targetPartitionId,
          batchSequence,
          offset: 0,
          sql,
          params,
        });
        const payload = createDefaultPartitionRequestBuilder({
          executionOptions: {
            entryId,
            splitMirrorOrigin:
              overrides.splitMirrorOrigin ?? PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
            snapshotTargetPartitionVersion:
              overrides.snapshotTargetPartitionVersion ?? targetVersion,
          },
          forRead: false,
          params,
          partitionId: targetPartitionId,
          sql,
        })();
        return {entryId, payload};
      };

      const batch1Sql =
        'INSERT OR REPLACE INTO typed_events (id, raw_blob, label) VALUES (?, ?, ?)';
      const batch1Params = [10n, Buffer.from([0xde, 0xad, 0xbe, 0xef]), 'snap-v1'];
      const batch1 = sendSnapshotBatch(batch1Sql, batch1Params, 0);

      // 0. Cold SystemTableCache (no tables row hydrated yet) MUST defer fail-closed,
      //    never fail open and commit a potentially post-cutover delayed snapshot.
      const coldCacheResult = await target.handleRemoteQuery(batch1.payload);
      t.equal(coldCacheResult.success, false,
        'cold SystemTableCache refuses snapshot batch instead of failing open');
      t.equal(coldCacheResult.errorCode, QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED,
        'cold SystemTableCache reports PARTITION_EPOCH_EVIDENCE_DEFERRED');
      t.equal(coldCacheResult.deferRetry, true,
        'cold SystemTableCache marks epoch evidence gap deferRetry: true');
      t.equal(outcomeRows(dbPath).length, 0,
        'cold SystemTableCache never commits the deferred snapshot batch');

      target.systemTableCache.applySystemTableChange(TABLES.TABLES, 'INSERT', {
        table_id: 'tbl-typed-events',
        table_name: 'typed_events',
        active_partition_version: 1,
        pending_partition_version: targetVersion,
        partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      });

      // 1. Canonical snapshot batch with BigInt + Buffer params commits cleanly.
      const firstResult = await target.handleRemoteQuery(batch1.payload);
      t.equal(firstResult.success, true, 'valid digest-bound snapshot batch commits');
      t.equal(outcomeRows(dbPath).length, 1, 'recorded 1 committed outcome row');

      // 1b. IEEE-754 special REALs (Infinity, -Infinity, -0) survive wire -> Raft -> apply
      //     via typedParams without JSON.stringify corruption or bricking the target group.
      const ieeeSql =
        'INSERT OR REPLACE INTO typed_events (id, label, metric) ' +
        'VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)';
      const ieeeBatch = sendSnapshotBatch(
        ieeeSql,
        [101n, 'pos-inf', Infinity, 102n, 'neg-inf', -Infinity, 103n, 'neg-zero', -0],
        1,
      );
      const ieeeResult = await target.handleRemoteQuery(ieeeBatch.payload);
      t.equal(ieeeResult.success, true,
        'snapshot batch with Infinity, -Infinity, and -0 commits through real Raft');
      const ieeeRows = target.db.prepare(
        'SELECT id, metric FROM typed_events WHERE id IN (101, 102, 103) ORDER BY id',
      ).all();
      t.equal(ieeeRows[0].metric, Infinity, 'Infinity persisted cleanly');
      t.equal(ieeeRows[1].metric, -Infinity, '-Infinity persisted cleanly');
      t.equal(ieeeRows[2].metric, 0, '-0 persisted cleanly without bricking apply');
      const followUpWrite = await target.executeQuery(
        'INSERT OR REPLACE INTO typed_events (id, label, metric) VALUES (?, ?, ?)',
        [104n, 'after-ieee', 42.5],
        {entryId: 'post-ieee-health-check'},
      );
      t.equal(followUpWrite.success, true,
        'target Raft group remains healthy for subsequent writes after IEEE-754 snapshot');

      // 2. Genuine OUTCOME_UNKNOWN retry of exact same snapshot batch replays settled outcome.
      const outcomesBeforeRetry = outcomeRows(dbPath).length;
      const retryResult = await target.handleRemoteQuery(batch1.payload);
      t.equal(retryResult.success, true, 'genuine retry settles via _partition_statement_outcomes');
      t.equal(outcomeRows(dbPath).length, outcomesBeforeRetry,
        'settled replay does not add another outcome row');

      // 3. Changed contents / batch boundary produces distinct digest-bound entryId and is NOT suppressed.
      const batch1Changed = sendSnapshotBatch(
        batch1Sql, [10n, Buffer.from([0xca, 0xfe]), 'snap-v2'], 0,
      );
      t.not(batch1Changed.entryId, batch1.entryId,
        'changed payload produces distinct digest-bound entryId even at same batchSequence');
      const changedResult = await target.handleRemoteQuery(batch1Changed.payload);
      t.equal(changedResult.success, true, 'changed batch commits without suppression');
      t.equal(outcomeRows(dbPath).length, outcomesBeforeRetry + 1,
        'changed batch creates its own outcome row');
      t.equal(
        target.db.prepare('SELECT label FROM typed_events WHERE id = 10').get().label,
        'snap-v2',
        'changed snapshot payload updated the row',
      );

      // 4. Tampered/spoofed entryId (reusing already-settled batch1.entryId with different params)
      //    MUST fail closed BEFORE settled replay on handleRemoteQuery, executeQuery, applyWrite,
      //    and applyCommittedEntry.
      const spoofedParams = [10n, Buffer.from([0x00]), 'spoofed-row'];
      const spoofed = sendSnapshotBatch(batch1Sql, spoofedParams, 0, {
        entryId: batch1.entryId,
      });

      const remoteSpoof = await target.handleRemoteQuery(spoofed.payload);
      t.equal(remoteSpoof.success, false, 'handleRemoteQuery refuses mismatched digest');
      t.equal(remoteSpoof.failureCode, SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
        'handleRemoteQuery surfaces snapshot_batch_identity_mismatch before settled replay');
      t.equal(remoteSpoof.retryable, false, 'identity mismatch is non-retryable');

      const querySpoof = await target.executeQuery(batch1Sql, spoofedParams, {
        entryId: batch1.entryId,
        splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
        snapshotTargetPartitionVersion: targetVersion,
      });
      t.equal(querySpoof.success, false, 'executeQuery refuses mismatched digest');
      t.equal(querySpoof.failureCode, SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
        'executeQuery refuses before isSettledRedelivery');

      const applySpoof = await target.applyWrite({
        type: PARTITION_SERVICE_OPERATION.INSERT,
        sql: batch1Sql,
        params: spoofedParams,
        entryId: batch1.entryId,
        splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
      });
      t.equal(applySpoof.success, false, 'applyWrite refuses mismatched digest');
      t.equal(applySpoof.failureCode, SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
        'applyWrite refuses before pending/settled outcome join');

      t.throws(
        () => target.applyCommittedEntry({
          command: {
            type: PARTITION_SERVICE_OPERATION.INSERT,
            sql: batch1Sql,
            params: spoofedParams,
            entryId: batch1.entryId,
            splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
          },
          index: 999,
          term: 1,
          effects: {afterCommit: [], afterRollback: []},
        }),
        {code: SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE},
        'applyCommittedEntry fails closed on mismatched snapshot digest',
      );
      t.equal(
        target.db.prepare('SELECT label FROM typed_events WHERE id = 10').get().label,
        'snap-v2',
        'tampered snapshot writes never modified target DB state',
      );

      // 5. Cutover activates (active_partition_version >= snapshotTargetPartitionVersion)
      //    and a newer post-cutover live write lands.
      target.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', {
        table_id: 'tbl-typed-events',
        table_name: 'typed_events',
        active_partition_version: targetVersion,
        pending_partition_version: null,
        partition_transition_state: PARTITION_TRANSITION_STATE.NONE,
      });
      const liveWrite = await target.executeQuery(
        'UPDATE typed_events SET label = ? WHERE id = ?',
        ['post-cutover-live', 10n],
        {entryId: 'live-write-after-cutover'},
      );
      t.equal(liveWrite.success, true, 'post-cutover live write commits');

      // Delayed stale snapshot batch arrives post-cutover -> refused fail-closed!
      const staleSnapshot = sendSnapshotBatch(
        batch1Sql, [10n, Buffer.from([0x11]), 'stale-overwrite'], 9,
      );
      const staleRemote = await target.handleRemoteQuery(staleSnapshot.payload);
      t.equal(staleRemote.success, false, 'stale post-cutover snapshot refused on handleRemoteQuery');
      t.equal(staleRemote.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
        'stale post-cutover snapshot reports STALE_PARTITION_EPOCH');
      t.equal(staleRemote.failureCode, SNAPSHOT_BATCH_STALE_EPOCH_CODE,
        'stale post-cutover snapshot reports snapshot_batch_stale_epoch');
      t.equal(staleRemote.retryable, false, 'stale snapshot refusal is non-retryable');

      const staleDirect = await target.executeQuery(
        batch1Sql, [10n, Buffer.from([0x11]), 'stale-overwrite'], {
          entryId: staleSnapshot.entryId,
          splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
          snapshotTargetPartitionVersion: targetVersion,
        },
      );
      t.equal(staleDirect.success, false, 'stale post-cutover snapshot refused on executeQuery');
      t.equal(staleDirect.failureCode, SNAPSHOT_BATCH_STALE_EPOCH_CODE,
        'executeQuery enforces pre-cutover epoch fence');

      t.equal(
        target.db.prepare('SELECT label FROM typed_events WHERE id = 10').get().label,
        'post-cutover-live',
        'delayed stale snapshot batch NEVER overwrote post-cutover live write',
      );

      // Already-settled pre-cutover snapshot retry STILL answers from _partition_statement_outcomes!
      const settledPostCutover = await target.handleRemoteQuery(batch1.payload);
      t.equal(settledPostCutover.success, true,
        'retry of already-settled snapshot entryId still settles after cutover');

      // Failed transition state also refuses un-settled snapshot writes pre-cutover.
      target.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', {
        table_id: 'tbl-typed-events',
        table_name: 'typed_events',
        active_partition_version: 1,
        pending_partition_version: targetVersion,
        partition_transition_state: PARTITION_TRANSITION_STATE.FAILED,
      });
      const failedStateSnap = sendSnapshotBatch(
        batch1Sql, [20n, Buffer.from([0x22]), 'after-fail'], 10,
      );
      const failedStateRefusal = await target.handleRemoteQuery(failedStateSnap.payload);
      t.equal(failedStateRefusal.success, false, 'failed transition refuses snapshot write');
      t.equal(failedStateRefusal.failureCode, SNAPSHOT_BATCH_STALE_EPOCH_CODE,
        'failed transition surfaces snapshot_batch_stale_epoch');
    }, {
      tableId: 'tbl-typed-events',
      tableName: 'typed_events',
      schema,
    });
  });

test('leader failover or restart mid-SPLIT_BACKFILLING / mid-MERGE_BACKFILLING enforces single authoritative custody owner across resume and RPC start paths',
  async (t) => {
    const schema = Object.freeze({
      tableName: 'failover_items',
      columns: [
        {name: 'id', type: 'TEXT', primaryKey: true},
        {name: 'v', type: 'INTEGER'},
      ],
    });

    await withPartition('failover-split-p1', async ({open}) => {
      const source = await open();
      const splitCustody = {
        workflowId: 'wf-split-failover-1',
        workflowAttempt: 2,
        workflowFenceToken: 2,
        targetPartitionVersion: 2,
        family: WORKFLOW_FAMILY.SPLIT,
      };
      const {pinIndex} = await replicateSourceMirrorRetentionCustody(source, splitCustody, {
        family: WORKFLOW_FAMILY.SPLIT,
        barrierIndex: 1,
      });

      const emittedSplitAcks = [];
      const launchedPhases = [];
      source.emitSplitSourceAck = async (meta, status) => {
        emittedSplitAcks.push({workflowId: meta.workflowId, status});
        return {result: 'accepted'};
      };
      source.runSplitReplicationWorkflow = async () => {
        launchedPhases.push({
          phase: source.splitReplication?.phase,
          watermark: source.splitReplication?.replayWatermarkIndex,
        });
      };
      const baseSplitMeta = {
        workflowId: splitCustody.workflowId,
        workflowAttempt: splitCustody.workflowAttempt,
        workflowFenceToken: splitCustody.workflowFenceToken,
        sourcePartitionId: source.partitionId,
        targetPartitionIds: ['failover-split-left', 'failover-split-right'],
        targetPartitionVersion: 2,
        primaryKeyColumn: 'id',
        splitKey: 'm',
        mirrorCustodyGrants: [{
          partitionId: source.partitionId,
          fence: splitCustody.workflowFenceToken,
          release: false,
        }],
      };
      const makeSplitRow = (state, metaOverrides = {}) => ({
        table_id: 'tbl-failover-items',
        table_name: 'failover_items',
        active_partition_version: 1,
        pending_partition_version: 2,
        partition_transition_state: state,
        partition_transition_metadata: JSON.stringify({
          ...baseSplitMeta,
          ...metaOverrides,
        }),
      });
      const startedRow = makeSplitRow(PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING, {
        participants: {
          [SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]: {
            status: SPLIT_ACK_STATUS.SNAPSHOT_STARTED,
            fenceToken: splitCustody.workflowFenceToken,
          },
        },
      });
      const checkpoint = sourceReadyCheckpoint(
        source, baseSplitMeta, WORKFLOW_FAMILY.SPLIT, pinIndex);
      const catchupReadyRow = makeSplitRow(PARTITION_TRANSITION_STATE.SPLIT_CATCHUP, {
        sourceCheckpoint: checkpoint,
        participants: {
          [SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]: {
            status: SPLIT_ACK_STATUS.CATCHUP_READY,
            fenceToken: splitCustody.workflowFenceToken,
            checkpoint,
          },
        },
      });

      // Case 1a: Missing workflow owner fails closed (DEFER) when durable custody exists.
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'INSERT', startedRow);
      source.sqlQueryEngine = null;
      t.equal(await source.startOrResumeSplitReplicationFromDurable(), false,
        'missing owner defers fail-closed instead of failing open');
      t.same(launchedPhases, [], 'missing owner launches no backfill');
      t.same(emittedSplitAcks, [], 'missing owner emits no false ack');

      // Wire authoritative workflow owner.
      let authoritativeRow = startedRow;
      source.sqlQueryEngine = {
        managedSplitWorkflow: {
          async readAuthoritativeWorkflowRecord() {
            return authoritativeRow;
          },
          async reserveSourceMirrorCustody() {
            return true;
          },
          async confirmSplitReplicationStart() {
            return true;
          },
        },
      };

      // Case 1b: Authoritative SPLIT_BACKFILLING + SNAPSHOT_STARTED aborts on BOTH
      //          durable resume AND inbound handleStartSplitReplication RPC!
      t.equal(await source.startOrResumeSplitReplicationFromDurable(), false,
        'mid-SPLIT_BACKFILLING failover aborts dirty re-backfill');
      t.same(launchedPhases, [], 'resume never launches dirty split backfill');
      t.same(emittedSplitAcks, [{
        workflowId: splitCustody.workflowId,
        status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
      }], 'mid-SPLIT_BACKFILLING resume emits BACKFILL_FAILED');

      emittedSplitAcks.length = 0;
      const rpcRes = await source.handleStartSplitReplication({
        tableId: 'tbl-failover-items',
        tableName: 'failover_items',
        transitionMetadata: baseSplitMeta,
      });
      t.equal(rpcRes.success, false,
        'inbound handleStartSplitReplication RPC refuses same-fence dirty re-backfill');
      t.same(launchedPhases, [], 'inbound RPC never launches dirty split backfill');
      t.same(emittedSplitAcks, [{
        workflowId: splitCustody.workflowId,
        status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
      }], 'inbound RPC emits BACKFILL_FAILED when custody + SNAPSHOT_STARTED exist');

      // Case 1c: Stale cache shows SPLIT_BACKFILLING + SNAPSHOT_STARTED while authoritative
      //          record is ALREADY SPLIT_CATCHUP + CATCHUP_READY -> resumes SPLIT_CATCHUP!
      emittedSplitAcks.length = 0;
      authoritativeRow = catchupReadyRow;
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', startedRow);
      t.equal(await source.startOrResumeSplitReplicationFromDurable(), true,
        'stale cache snapshot_started never falsely aborts authoritative SPLIT_CATCHUP');
      t.same(launchedPhases, [
        {phase: PARTITION_TRANSITION_STATE.SPLIT_CATCHUP, watermark: pinIndex},
      ],
      'stale cache upgrades from the authoritative record at the certified watermark');
      t.equal(
        emittedSplitAcks.some((ack) => ack.status === SPLIT_ACK_STATUS.BACKFILL_FAILED),
        false,
        'stale cache catchup resume emits NO spurious BACKFILL_FAILED',
      );
      await source.splitReplicationRun;
      source.splitReplication = null;

      // Case 1d: Lagging cache omits participants (SPLIT_BACKFILLING, no watermark) while
      //          authoritative record holds SPLIT_CATCHUP -> resumes SPLIT_CATCHUP!
      launchedPhases.length = 0;
      emittedSplitAcks.length = 0;
      source.systemTableCache.applySystemTableChange(
        TABLES.TABLES, 'UPDATE', makeSplitRow(PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING),
      );
      t.equal(await source.startOrResumeSplitReplicationFromDurable(), true,
        'lagging cache without participants resumes from authoritative SPLIT_CATCHUP');
      t.same(launchedPhases, [
        {phase: PARTITION_TRANSITION_STATE.SPLIT_CATCHUP, watermark: pinIndex},
      ],
      'lagging cache resumes authoritative SPLIT_CATCHUP instead of stale SPLIT_BACKFILLING');
      await source.splitReplicationRun;
    }, {
      tableId: 'tbl-failover-items',
      tableName: 'failover_items',
      schema,
    });
  });

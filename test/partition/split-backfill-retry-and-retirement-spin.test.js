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
import {test} from '../../src/test-helpers/tap.js';
import {
  CDC_OPERATION,
  TABLES,
} from '../../src/constants/index.js';
import {
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  createGroupRetirementRedrive,
} from '../../src/partition/group-retirement-redrive.js';
import {
  routeSplitSnapshotBatch,
} from '../../src/partition/partition-split-routing.js';
import {
  canReuseDirectGlobalProjection,
} from '../../src/control-plane/readiness-planning-table-impact-classification.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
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
    t.equal(leftEntryIds[0], 'split-snap:wf-split-snap-1:4:events-left:7:0',
      'deterministic split snapshot entryId minted');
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

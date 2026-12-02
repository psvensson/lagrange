/**
 * Executable red/green reproducer for the Attempt 3 failure chain:
 *
 * 1. Transient WAL + internal Raft/CDC churn on a small file-backed SQLite
 *    table (like Scenario B's 1,024-row dimension tables) must NOT inflate
 *    split sizing (`getSplitDataSize()` / persisted `size_bytes`) or trigger
 *    spurious splits, even while `getSize()` tracks total physical DB+WAL
 *    footprint for storage accounting.
 * 2. Real persistent user-table data growth above the storage threshold MUST
 *    register through `getSplitDataSize()` + `createManagedSplitMetricsProvider`
 *    and trigger splitting organically.
 * 3. Ordinary `write_activity`, `size_growth`, and coalesced split triggers
 *    must NEVER bypass `PressureGovernor` or escalate to `CRITICAL` priority.
 * 4. Under concurrent multi-table loading, active splits, and control-plane
 *    saturation, new splits defer cleanly, already-started durable splits
 *    continue safely under `READINESS` (deferring when `READINESS` reserve is
 *    exhausted), `CRITICAL` readiness heartbeats remain bounded below lease
 *    expiry, and deferred splits resume via the non-sliding retry window once
 *    control-plane pressure clears.
 * 5. `CREATE TABLE ... WITH (split_storage_threshold = ..., split_traffic_threshold = ...)`
 *    parses and validates both storage and traffic split policies cleanly.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {monitorEventLoopDelay, performance} from 'node:perf_hooks';
import {test} from 'tap';
import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  COLUMN,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {
  PRESSURE_GOVERNOR_ACTION,
  PRESSURE_WORK_CLASS,
  PressureGovernor,
} from '../../src/control-plane/pressure-governor.js';
import {createManagedSplitMetricsProvider} from '../../src/partition/managed-split-metrics-provider.js';
import {
  CDCOperation,
  PartitionService,
  RaftRole,
} from '../../src/partition/partition-service.js';
import {PartitionSplitMergeManager} from '../../src/partition/partition-split-merge-manager.js';
import {assertValidTablePolicy} from '../../src/policy/table-policy-validation.js';
import {AST_TYPE, SQLParser} from '../../src/query/sql-parser.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {withFoundingStamp} from './partition-founding-stamp.js';

const ONE_MIB = 1024 * 1024;
const HEARTBEAT_LEASE_TTL_MS = 300;
const HEARTBEAT_INTERVAL_MS = 20;

async function createFileBackedPartition({
  tmpDir,
  partitionId,
  tableName,
  schema,
  persistedSizes,
}) {
  const dbPath = path.join(tmpDir, `${partitionId}.db`);
  const systemTableCache = new SystemTableCache();
  const partitionsPartitionId = INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.PARTITIONS];
  systemTableCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, {
    [COLUMN.PARTITION_ID]: partitionsPartitionId,
    [COLUMN.TABLE_ID]: SYSTEM_TABLE_NAME.PARTITIONS,
    [COLUMN.LEADER_NODE_ID]: 'seed-node',
  });
  systemTableCache.applySystemTableChange(TABLES.SERVICES, CDCOperation.INSERT, {
    [COLUMN.SERVICE_ID]: 'partitions-leader',
    [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
    [COLUMN.PARTITION_ID]: partitionsPartitionId,
    [COLUMN.NODE_ID]: 'seed-node',
    [COLUMN.RAFT_ROLE]: RaftRole.LEADER,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.ADDRESS]: 'seed-node/partition/partitions-leader',
  });
  systemTableCache.applySystemTableChange(TABLES.PARTITIONS, CDCOperation.INSERT, {
    [COLUMN.PARTITION_ID]: partitionId,
    [COLUMN.TABLE_ID]: tableName,
    size_bytes: 0,
  });
  const partition = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: `${partitionId}-r1`,
    replicaIds: [`${partitionId}-r1`],
    schema,
    dbPath,
    systemTableCache,
    cdcIntegrationService: {
      async updateSystemTableRow(sysTable, whereClause, data) {
        if (sysTable === TABLES.PARTITIONS && whereClause?.partition_id) {
          persistedSizes.set(whereClause.partition_id, data.size_bytes);
        }
        return {success: true};
      },
    },
  }));
  await partition.initialize();
  partition.isLeader = true;
  return partition;
}

test('WAL and internal Raft/CDC churn on a small dimension table causes ' +
  'zero spurious splits while persistent user-table growth still splits',
async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-wal-iso-'));
  const persistedSizes = new Map();
  let accountsPartition = null;
  let eventsPartition = null;
  let manager = null;

  try {
    accountsPartition = await createFileBackedPartition({
      tmpDir,
      partitionId: 'accounts-p1',
      tableName: 'accounts',
      persistedSizes,
      schema: {
        columns: [
          {name: 'account_id', type: 'TEXT', primaryKey: true},
          {name: 'risk_tier', type: 'TEXT'},
          {name: 'created_day', type: 'INTEGER'},
        ],
      },
    });
    eventsPartition = await createFileBackedPartition({
      tmpDir,
      partitionId: 'account_events-p1',
      tableName: 'account_events',
      persistedSizes,
      schema: {
        columns: [
          {name: 'account_id', type: 'TEXT'},
          {name: 'event_id', type: 'TEXT'},
          {name: 'payload', type: 'TEXT'},
        ],
        primaryKey: ['account_id', 'event_id'],
      },
    });

    // Load 1,024 compact Scenario B dimension rows into accounts, then bloat
    // WAL + internal sqlite tables (raft_log / cdc_events) well past 1 MiB.
    accountsPartition.db.exec('BEGIN');
    const insertAccount = accountsPartition.db.prepare(
      'INSERT INTO accounts (account_id, risk_tier, created_day) VALUES (?, ?, ?)',
    );
    for (let i = 0; i < 1024; i += 1) {
      insertAccount.run(`acc-${String(i).padStart(6, '0')}`, 'standard', i % 365);
    }
    accountsPartition.db.exec('COMMIT');

    // Generate > 1.5 MiB of uncheckpointed WAL + internal table churn on accounts.
    accountsPartition.db.pragma('wal_autocheckpoint = 0');
    accountsPartition.db.exec(`
      CREATE TABLE IF NOT EXISTS _internal_churn_probe (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        blob TEXT NOT NULL
      );
    `);
    accountsPartition.db.exec('BEGIN');
    const insertChurn = accountsPartition.db.prepare(
      'INSERT INTO _internal_churn_probe (blob) VALUES (?)',
    );
    const chunk = 'w'.repeat(4096);
    for (let i = 0; i < 420; i += 1) {
      insertChurn.run(chunk);
    }
    accountsPartition.db.exec('COMMIT');
    await accountsPartition.updatePartitionSize();

    // Load > 1.5 MiB of actual persistent user-table data into account_events.
    eventsPartition.db.exec('BEGIN');
    const insertEvent = eventsPartition.db.prepare(
      'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
    );
    const eventPayload = 'e'.repeat(1024);
    for (let i = 0; i < 1600; i += 1) {
      insertEvent.run(
        `acc-${String(i % 64).padStart(6, '0')}`,
        `evt-${String(i).padStart(6, '0')}`,
        eventPayload,
      );
    }
    eventsPartition.db.exec('COMMIT');
    await eventsPartition.updatePartitionSize();

    const accountsPhysicalBytes = accountsPartition.getSize();
    const accountsLogicalBytes = accountsPartition.getSplitDataSize();
    const eventsLogicalBytes = eventsPartition.getSplitDataSize();

    t.ok(
      accountsPhysicalBytes > ONE_MIB,
      `physical DB+WAL footprint (${accountsPhysicalBytes} B) exceeds 1 MiB threshold`,
    );
    t.ok(
      accountsLogicalBytes > 0 && accountsLogicalBytes < 256 * 1024,
      `logical user-table split size (${accountsLogicalBytes} B) stays well below 1 MiB`,
    );
    t.ok(
      eventsLogicalBytes > ONE_MIB,
      `event table logical user-table split size (${eventsLogicalBytes} B) exceeds 1 MiB`,
    );
    t.equal(
      persistedSizes.get('accounts-p1'),
      accountsPhysicalBytes,
      'persisted partitions.size_bytes preserves physical DB+WAL footprint for storage admission/capacity',
    );
    t.equal(
      persistedSizes.get('account_events-p1'),
      eventsPartition.getSize(),
      'persisted partitions.size_bytes reflects physical event-table footprint',
    );
    const sizeGrowthNotifications = [];
    accountsPartition.sqlQueryEngine = {
      partitionSplitMergeManager: {
        requestEvaluation(payload) {
          sizeGrowthNotifications.push(payload);
        },
      },
    };
    // Additional WAL-only churn without user-table row growth must NOT trigger
    // any SIZE_GROWTH split evaluation even though physical size_bytes grows.
    accountsPartition.db.exec('BEGIN');
    for (let i = 0; i < 64; i += 1) {
      insertChurn.run(chunk);
    }
    accountsPartition.db.exec('COMMIT');
    await accountsPartition.updatePartitionSize();
    t.equal(
      sizeGrowthNotifications.length,
      0,
      'WAL-only growth without logical user-table B-tree growth emits zero SIZE_GROWTH split evaluations',
    );

    const partitionServices = new Map([
      ['accounts-p1-r1', accountsPartition],
      ['account_events-p1-r1', eventsPartition],
    ]);
    const getPartitionMetrics = createManagedSplitMetricsProvider({
      partitionServices,
    });
    const accountsMetrics = getPartitionMetrics('accounts-p1', {
      partition_id: 'accounts-p1',
      size_bytes: accountsPhysicalBytes,
    });
    const eventsMetrics = getPartitionMetrics('account_events-p1', {
      partition_id: 'account_events-p1',
      size_bytes: 0,
    });
    t.equal(accountsMetrics.sizeBytes, accountsLogicalBytes);
    t.equal(eventsMetrics.sizeBytes, eventsLogicalBytes);

    const splitExecutions = [];
    manager = new PartitionSplitMergeManager({
      listPartitions: async () => [
        {partition_id: 'accounts-p1', table_id: 'accounts', size_bytes: accountsLogicalBytes},
        {partition_id: 'account_events-p1', table_id: 'account_events', size_bytes: eventsLogicalBytes},
      ],
      getPartitionMetrics,
      tablePolicyService: {
        async getPolicyForPartition() {
          return {
            targetReplicaCount: 3,
            minReplicaCount: 3,
            splitStorageThreshold: ONE_MIB,
            splitTrafficThreshold: 1_000_000,
          };
        },
      },
      executeSplitCandidate: async (partitionId, executionOptions) => {
        splitExecutions.push({partitionId, executionOptions});
        return {success: true, partitionId};
      },
    });

    const evalResult = await manager.evaluateAllPartitions({
      triggerReason: 'reactive_request',
      reasonCodes: ['size_growth', 'write_activity'],
      partitionIds: ['accounts-p1', 'account_events-p1'],
    });
    t.same(
      evalResult.splitCandidates,
      ['account_events-p1'],
      'only persistent user-table growth triggers a split; WAL-bloated dimension table triggers 0 splits',
    );
    t.same(splitExecutions, [{
      partitionId: 'account_events-p1',
      executionOptions: {workClass: PRESSURE_WORK_CLASS.BACKGROUND},
    }]);
  } finally {
    manager?.shutdown();
    if (accountsPartition) {
      await accountsPartition.shutdown();
    }
    if (eventsPartition) {
      await eventsPartition.shutdown();
    }
    fs.rmSync(tmpDir, {recursive: true, force: true});
  }
});

test('Concurrent load + splits obey real PressureGovernor isolation: ' +
  'heartbeats stay within lease TTL, foreground query load does not starve ' +
  'splits, control-plane backpressure defers new splits, continuations use ' +
  'READINESS, and deferred splits resume once pressure clears',
async (t) => {
  const elDelay = monitorEventLoopDelay({resolution: 10});
  elDelay.enable();
  const eluStart = performance.eventLoopUtilization();

  const queueState = {
    pending: 0,
    maxPending: 64,
    pendingBackground: 0,
    backgroundPendingLimit: 16,
    pendingCritical: 0,
    criticalReserve: 16,
    pendingReadiness: 0,
    readinessReserve: 8,
  };
  const telemetry = {
    heartbeatsSucceeded: 0,
    heartbeatsDeferred: 0,
    maxHeartbeatLeaseAgeMs: 0,
    metadataWrites: 0,
    maxControlPlaneQueueDepth: 0,
    pressureWorkClassesRequested: [],
    splitExecutions: [],
  };

  const messageRouter = {
    getAdmissionPressureFacts() {
      return {
        outboundQueues: {
          'node-peer-1': {...queueState},
        },
      };
    },
  };
  const realGovernor = new PressureGovernor({
    nodeId: 'lab-repro-node-1',
    messageRouter,
  });
  const observingGovernor = {
    evaluate(request) {
      telemetry.pressureWorkClassesRequested.push(request?.workClass || null);
      telemetry.maxControlPlaneQueueDepth = Math.max(
        telemetry.maxControlPlaneQueueDepth,
        queueState.pending,
      );
      return realGovernor.evaluate(request);
    },
  };

  let outstandingProposals = [];
  const manager = new PartitionSplitMergeManager({
    reactiveEvaluationDebounceMs: 0,
    pressureGovernor: observingGovernor,
    listPartitions: async () => [
      {partition_id: 'account_events-p1', size_bytes: 2 * ONE_MIB},
      {partition_id: 'device_events-p1', size_bytes: 512 * 1024},
      {partition_id: 'merchant_events-p1', size_bytes: 2 * ONE_MIB},
    ],
    listOutstandingSplitProposals: async () => outstandingProposals,
    getPartitionMetrics: async (_partitionId, partition) => ({
      sizeBytes: partition?.size_bytes ?? 0,
      queriesPerMinute: 0,
    }),
    tablePolicyService: {
      async getPolicyForPartition() {
        return {
          targetReplicaCount: 3,
          minReplicaCount: 3,
          splitStorageThreshold: ONE_MIB,
          splitTrafficThreshold: 1_000_000,
        };
      },
    },
    executeSplitCandidate: async (partitionId, executionOptions) => {
      telemetry.metadataWrites += 1;
      telemetry.splitExecutions.push({partitionId, executionOptions});
      return {success: true, partitionId};
    },
  });

  // Periodic readiness heartbeat loop guarded by real PressureGovernor at CRITICAL.
  let lastHeartbeatAtMs = Date.now();
  const heartbeatTimer = setInterval(() => {
    const decision = realGovernor.evaluate({
      workClass: PRESSURE_WORK_CLASS.CRITICAL,
      resourceKeys: ['control-plane:write'],
    });
    const nowMs = Date.now();
    telemetry.maxHeartbeatLeaseAgeMs = Math.max(
      telemetry.maxHeartbeatLeaseAgeMs,
      nowMs - lastHeartbeatAtMs,
    );
    if (decision.action === PRESSURE_GOVERNOR_ACTION.ALLOW) {
      telemetry.heartbeatsSucceeded += 1;
      lastHeartbeatAtMs = nowMs;
    } else {
      telemetry.heartbeatsDeferred += 1;
    }
  }, HEARTBEAT_INTERVAL_MS);

  try {
    // Phase 1: Heavy foreground query-plane load (backgroundPendingLimit full,
    // control-plane healthy) must NOT starve splitting even with zero bypass.
    queueState.pending = 18;
    queueState.pendingBackground = 16;
    queueState.pendingCritical = 1;
    queueState.pendingReadiness = 0;

    const phase1 = await manager.evaluateAllPartitions({
      triggerReason: 'reactive_request',
      reasonCodes: ['write_activity', 'size_growth'],
      partitionIds: ['account_events-p1'],
    });
    t.equal(phase1.evaluated, true, 'healthy control plane allows splits during foreground query load');
    t.equal(phase1.executedSplits.length, 1);
    t.same(
      telemetry.splitExecutions[0],
      {
        partitionId: 'account_events-p1',
        executionOptions: {workClass: PRESSURE_WORK_CLASS.BACKGROUND},
      },
      'new splits under healthy control plane execute at BACKGROUND',
    );

    // Phase 2: Control-plane saturated (pending == maxPending), READINESS
    // reserve still open -> new/pre-plan policy splits MUST defer while an
    // already-started policy-originated split with a persisted split plan
    // continues safely under READINESS.
    queueState.pending = 64;
    queueState.pendingCritical = 2;
    queueState.pendingReadiness = 2;
    outstandingProposals = [{
      partitionId: 'account_events-p1',
      tableId: 'account_events',
      workflowId: 'split-account_events-account_events-p1-v2',
      state: 'DEFERRED',
      attemptCount: 1,
      nextAttemptAt: null,
      localLeader: true,
      retryDue: true,
      hasPersistedSplitPlan: true,
      blockingReasons: [],
    }, {
      partitionId: 'merchant_events-p1',
      tableId: 'merchant_events',
      workflowId: 'split-merchant_events-merchant_events-p1-v2',
      state: 'BLOCKED',
      attemptCount: 1,
      nextAttemptAt: null,
      localLeader: true,
      retryDue: true,
      hasPersistedSplitPlan: false,
      blockingReasons: [],
    }];

    const phase2 = await manager.evaluateAllPartitions({
      triggerReason: 'reactive_request',
      reasonCodes: ['write_activity', 'size_growth'],
      partitionIds: ['merchant_events-p1'],
    });
    t.equal(phase2.evaluated, true, 'already-started policy split with persisted plan continues while READINESS reserve is open');
    t.same(phase2.splitCandidates, ['account_events-p1'],
      'pre-plan merchant_events-p1 split is NOT started during control-plane backpressure');
    t.same(
      telemetry.splitExecutions[1],
      {
        partitionId: 'account_events-p1',
        executionOptions: {workClass: PRESSURE_WORK_CLASS.READINESS},
      },
      'already-started policy split continuation runs at READINESS, never CRITICAL',
    );

    // Phase 2b: Even after policySplitSources is cleared (e.g. restart or
    // leadership change), a pre-plan BLOCKED/DEFERRED proposal without a
    // persisted split plan MUST NOT escalate to READINESS under backpressure.
    manager.policySplitSources.clear();
    outstandingProposals = [{
      partitionId: 'merchant_events-p1',
      tableId: 'merchant_events',
      workflowId: 'split-merchant_events-merchant_events-p1-v2',
      state: 'BLOCKED',
      attemptCount: 1,
      nextAttemptAt: null,
      localLeader: true,
      retryDue: true,
      hasPersistedSplitPlan: false,
      blockingReasons: [],
    }];
    const phase2b = await manager.evaluateAllPartitions({
      triggerReason: 'reactive_request',
      reasonCodes: ['size_growth'],
      partitionIds: ['merchant_events-p1'],
    });
    t.equal(phase2b.evaluated, false,
      'pre-plan proposal never escalates to READINESS even when policySplitSources is empty');
    t.equal(telemetry.splitExecutions.length, 2,
      'zero split executions for pre-plan proposal under background backpressure');

    // Phase 3: Severe control-plane saturation (READINESS reserve exhausted,
    // CRITICAL heartbeat reserve still open) -> both new splits AND
    // continuations defer cleanly while heartbeats keep succeeding.
    queueState.pending = 64;
    queueState.pendingReadiness = 8;
    queueState.pendingCritical = 3;

    const phase3 = await manager.evaluateAllPartitions({
      triggerReason: 'reactive_request',
      reasonCodes: ['write_activity'],
      partitionIds: ['merchant_events-p1'],
    });
    t.equal(phase3.evaluated, false, 'severe pressure defers even continuations before stealing CRITICAL');
    t.equal(phase3.reason, 'control_plane_backpressure');
    t.equal(telemetry.splitExecutions.length, 2, 'zero split executions during severe backpressure');

    await new Promise((resolve) => setTimeout(resolve, 75));

    // Phase 4: Control-plane pressure clears -> deferred evaluation resumes
    // automatically via the non-sliding retry window at BACKGROUND.
    outstandingProposals = [];
    queueState.pending = 4;
    queueState.pendingBackground = 0;
    queueState.pendingReadiness = 0;
    queueState.pendingCritical = 1;

    const deadlineMs = Date.now() + 500;
    while (telemetry.splitExecutions.length < 3 && Date.now() < deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    t.ok(
      telemetry.splitExecutions.length >= 3,
      'deferred split resumed automatically after control-plane pressure cleared',
    );
    t.same(
      telemetry.splitExecutions[2]?.executionOptions,
      {workClass: PRESSURE_WORK_CLASS.BACKGROUND},
      'resumed new split executes at BACKGROUND',
    );
    t.equal(
      telemetry.pressureWorkClassesRequested.includes(PRESSURE_WORK_CLASS.CRITICAL),
      false,
      'PartitionSplitMergeManager must NEVER request CRITICAL work class',
    );
    t.ok(telemetry.heartbeatsSucceeded >= 3, 'readiness heartbeats made steady progress');
    t.equal(telemetry.heartbeatsDeferred, 0, 'zero readiness heartbeats starved');
    t.ok(
      telemetry.maxHeartbeatLeaseAgeMs < HEARTBEAT_LEASE_TTL_MS,
      `max heartbeat lease age (${telemetry.maxHeartbeatLeaseAgeMs} ms) stayed below lease TTL`,
    );

    const elu = performance.eventLoopUtilization(eluStart);
    const p99DelayMs = elDelay.percentile(99) / 1e6;
    t.ok(Number.isFinite(elu.utilization), `captured real ELU (${elu.utilization.toFixed(3)})`);
    t.ok(Number.isFinite(p99DelayMs), `captured real event-loop delay p99 (${p99DelayMs.toFixed(2)} ms)`);
    t.ok(telemetry.metadataWrites >= 3, 'observed split metadata write count');
    t.equal(telemetry.maxControlPlaneQueueDepth, 64, 'observed peak control-plane queue depth');
  } finally {
    clearInterval(heartbeatTimer);
    elDelay.disable();
    manager.shutdown();
  }
});

test('CREATE TABLE WITH parses and validates both storage and traffic split ' +
  'thresholds for reproducible partition policy', async (t) => {
  const ddl = `CREATE TABLE account_events (
    account_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_id, event_id)
  ) WITH (split_storage_threshold = 6343884, split_traffic_threshold = 1000000)`;

  const ast = new SQLParser(ddl).parse();
  t.equal(ast.type, AST_TYPE.CREATE_TABLE);
  t.equal(ast.tableName, 'account_events');
  t.same(ast.options?.tablePolicy, {
    splitStorageThreshold: 6343884,
    splitTrafficThreshold: 1000000,
  });
  t.doesNotThrow(
    () => assertValidTablePolicy(ast.options.tablePolicy),
    'parsed storage + traffic tablePolicy passes canonical policy validation',
  );
  t.throws(
    () => new SQLParser(
      'CREATE TABLE dup_t (id TEXT PRIMARY KEY) ' +
      'WITH (split_storage_threshold = 1048576, split_storage_threshold = 2097152)',
    ).parse(),
    'duplicate WITH policy keys are rejected instead of silently overwritten',
  );
});

test('ManagedSplitWorkflow.evaluatePressure promotes already-planned split ' +
  'continuations to READINESS even when caller passes BACKGROUND, while ' +
  'deferring fresh splits and deferring continuations when READINESS reserve ' +
  'is exhausted', async (t) => {
  const queueState = {
    pending: 64,
    maxPending: 64,
    pendingBackground: 16,
    backgroundPendingLimit: 16,
    pendingCritical: 2,
    criticalReserve: 16,
    pendingReadiness: 2,
    readinessReserve: 8,
  };
  const messageRouter = {
    getAdmissionPressureFacts: () => ({
      outboundQueues: {'node-peer-1': {...queueState}},
    }),
  };
  const realGovernor = new PressureGovernor({
    nodeId: 'lab-repro-wf-node',
    messageRouter,
  });
  const {workflow} = buildWorkflow({
    pressureGovernor: realGovernor,
  });
  workflow.messageRouter = messageRouter;

  // Fresh split under control-plane backpressure -> deferred at BACKGROUND.
  const freshDecision = workflow.evaluatePressure({
    isContinuation: false,
    workClass: PRESSURE_WORK_CLASS.BACKGROUND,
  });
  t.equal(freshDecision.action, PRESSURE_GOVERNOR_ACTION.DEFER);

  // Persisted-plan continuation even with caller workClass: BACKGROUND ->
  // promoted to READINESS and allowed while READINESS reserve is open.
  const continuationDecision = workflow.evaluatePressure({
    isContinuation: true,
    workClass: PRESSURE_WORK_CLASS.BACKGROUND,
  });
  t.equal(continuationDecision.action, PRESSURE_GOVERNOR_ACTION.ALLOW);
  t.equal(continuationDecision.reason, 'readiness_bypass');

  // Severe control-plane saturation (READINESS reserve exhausted) ->
  // continuation defers cleanly without stealing CRITICAL reserve.
  queueState.pendingReadiness = 8;
  const severeDecision = workflow.evaluatePressure({
    isContinuation: true,
    workClass: PRESSURE_WORK_CLASS.BACKGROUND,
  });
  t.equal(severeDecision.action, PRESSURE_GOVERNOR_ACTION.DEFER);
  t.equal(severeDecision.reason, 'readiness_reserve_exhausted');
});

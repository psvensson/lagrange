import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {LogsTableService} from '../../src/logging/logs-table-service.js';
import {HeartbeatService} from '../../src/control-plane/heartbeat-service.js';
import {
  applyNodeTerminalTransition,
  NODE_TERMINAL_TRANSITION_OUTCOME,
} from '../../src/control-plane/node-terminal-transition-fence.js';
import {
  CDCRoutedMutationReadiness,
} from '../../src/cdc/cdc-routed-mutation-readiness.js';
import {
  startPartitionRaftWriteCommit,
} from '../../src/partition/partition-service-raft-write-commit.js';
import {
  awaitBoundedReplicaAdmission,
} from '../../src/node/replica-handler-voter-readiness-methods.js';
import {
  completeParticipantRelease,
} from '../../src/node/participant-release-client.js';
import {
  executePermanentMemberLossRecovery,
} from '../../src/node/replica-handler-membership-recovery.js';
import {
  ensureMembershipRecoveryTables,
} from '../../src/partition/partition-membership-recovery-store.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
  PARTITION_MEMBERSHIP_RECOVERY_SQL,
} from '../../src/partition/partition-membership-recovery-constants.js';
import {
  RAFT_RS_PEER_IDENTITY_SQL,
} from '../../src/raft/raft-rs-peer-identity-constants.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {
  registerPeerIdentityReservationOwner,
} from '../../src/raft/raft-rs-membership-administration.js';
import {
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {settledTurn} from '../../src/raft/raft-rs-turn-answer.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  committedStampFor,
} from '../node/replica-handler-bootstrap-stamps.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME,
  PARTICIPANT_RELEASE_TRIGGER,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {
  runRetryableControlPlaneWrite,
} from '../../src/bootstrap/shared/retryable-control-plane-write.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {JoinCleanupHandler} from '../../src/bootstrap/join-cleanup-handler.js';
import {SeedCleanupHandler} from
  '../../src/bootstrap/phases/seed-cleanup-handler.js';
import {LatencyGroupManager} from
  '../../src/topology/latency-group-manager.js';
import {
  COLUMN,
  SERVICE_STATUS,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {
  TEST_BOOT_INCARNATION,
} from '../test-helpers/boot-incarnation-fixture.js';

const SILENT_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
  log() {},
});

function initRuntimeSingletons(nodeId = 'shutdown-regression-node') {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  LogsTableService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: nodeId},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
}

function resetRuntimeSingletons() {
  LogsTableService.resetInstance();
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function createReplicaHandlerFixture() {
  return new ReplicaHandler({
    nodeId: 'joiner-shutdown-node',
    dataDir: '/tmp/lagrange-shutdown-regression-unused',
    systemTableCache: {
      get: () => null,
      getAll: () => [],
      filter: () => [],
    },
    cdcIntegrationService: {
      registerHostedReplicaOwner() {},
    },
    createPartitionService: () => {
      throw new Error('unexpected physical factory call');
    },
    messageRouter: {
      deliver: async () => new Promise(() => {}),
      unregister() {},
    },
  });
}

test('ReplicaHandler.shutdown aborts in-flight admission, release, and status-retry waits immediately',
  async (t) => {
    initRuntimeSingletons('replica-handler-shutdown-abort');
    t.teardown(resetRuntimeSingletons);

    const handler = createReplicaHandlerFixture();
    handler.timeSource = Object.freeze({
      now: Date.now,
      setTimeout: (cb, delay) => {
        const handle = setTimeout(cb, delay);
        handle.unref?.();
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle),
    });
    const farDeadline = Date.now() + 60_000;

    // 1. awaitBoundedReplicaAdmission must wake immediately on shutdown
    // and never emit unhandledRejection if work() rejects after abort.
    let rejectAdmissionWork = null;
    const admissionPromise = awaitBoundedReplicaAdmission(
      handler,
      () => new Promise((_resolve, reject) => {
        rejectAdmissionWork = reject;
      }),
      farDeadline,
    );

    // 2. completeParticipantRelease must forward shutdown signal to deliver()
    // and break out instead of hanging until deadlineAtMs.
    let observedDeliverSignal = null;
    handler.messageRouter = {
      unregister() {},
      deliver(_addr, _msg, options = {}) {
        observedDeliverSignal = options.signal || null;
        return new Promise((resolve, reject) => {
          if (!options.signal) {
            return;
          }
          if (options.signal.aborted) {
            reject(options.signal.reason || new Error('aborted'));
            return;
          }
          options.signal.addEventListener('abort', () => {
            reject(options.signal.reason || new Error('aborted'));
          }, {once: true});
        });
      },
    };
    const releasePromise = completeParticipantRelease(handler, {
      partitionId: 'artifact_payloads-p1',
      targetBuildDigest: 'digest-1',
      trigger: PARTICIPANT_RELEASE_TRIGGER.FRESH_CREATE,
      deadlineAtMs: farDeadline,
    }, {
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    });

    // 3. runRetryableControlPlaneWrite (using real defaultSleep) must clear
    // its timer and stop retrying immediately on shutdown signal.
    const retryPromise = runRetryableControlPlaneWrite(
      async () => {
        const err = new Error('temporary quorum loss');
        err.deferRetry = true;
        err.retryAfterMs = 10_000;
        throw err;
      },
      {
        timeoutMs: 30_000,
        signal: handler.shutdownAbortController?.signal,
      },
    ).catch((error) => ({abortedError: error}));

    const startedAt = Date.now();
    await handler.shutdown();
    rejectAdmissionWork?.(new Error('late admission failure after abort'));

    let watchdog = null;
    const [admissionSettled, releaseSettled, retrySettled] = await Promise.race([
      Promise.all([admissionPromise, releasePromise, retryPromise]),
      new Promise((_, reject) => {
        watchdog = setTimeout(
          () => reject(new Error('ReplicaHandler shutdown waits hung past 500ms')),
          500,
        );
      }),
    ]).finally(() => {
      if (watchdog) clearTimeout(watchdog);
    });
    const elapsedMs = Date.now() - startedAt;

    t.ok(elapsedMs < 500,
      `ReplicaHandler shutdown settled in-flight waits in ${elapsedMs}ms (< 500ms)`);
    t.equal(admissionSettled, false,
      'awaitBoundedReplicaAdmission resolves false immediately on shutdown');
    t.ok(observedDeliverSignal !== null,
      'askParticipantRelease forwards handler shutdown AbortSignal to messageRouter.deliver');
    t.equal(releaseSettled.completed, false,
      'completeParticipantRelease reports incomplete on shutdown');
    t.equal(releaseSettled.outcome, PARTICIPANT_CUTOVER_OUTCOME.UNAVAILABLE,
      'completeParticipantRelease returns typed UNAVAILABLE on shutdown');
    t.ok(retrySettled?.abortedError instanceof Error,
      'runRetryableControlPlaneWrite aborts retry sleep immediately on shutdown signal');
  });

test('applyNodeTerminalTransition and reportNodeShutdown share one bounded timeout budget across write and readback',
  async (t) => {
    initRuntimeSingletons('node-terminal-budget');
    t.teardown(resetRuntimeSingletons);

    let nowMs = 10_000;
    let capturedWriteOptions = null;
    let capturedReadOptions = null;
    const gateway = {
      async updateSystemTableRow(_tableName, _whereClause, _data, options) {
        capturedWriteOptions = options;
        nowMs += 1500;
        throw new Error('quorum unavailable during concurrent shutdown');
      },
      async readAuthoritativeRows(_tableName, _sql, _params, options) {
        capturedReadOptions = options;
        return {success: false, rows: []};
      },
    };

    const transition = await applyNodeTerminalTransition({
      gateway,
      nodeId: 'node-budget-1',
      bootIncarnation: TEST_BOOT_INCARNATION,
      destination: {
        status: SERVICE_STATUS.STOPPED,
        connection_state: STATE.DISCONNECTED,
      },
      timeoutMs: 3000,
      now: () => nowMs,
      write: (whereClause, writeBudget) => gateway.updateSystemTableRow(
        TABLES.NODES,
        whereClause,
        {status: SERVICE_STATUS.STOPPED},
        {queryTimeoutMs: writeBudget?.writeTimeoutMs},
      ),
    });

    t.equal(
      transition.outcome,
      NODE_TERMINAL_TRANSITION_OUTCOME.AUTHORITY_UNAVAILABLE,
      'unavailable authoritative readback preserves typed AUTHORITY_UNAVAILABLE',
    );
    t.ok(
      Number.isFinite(capturedWriteOptions?.queryTimeoutMs) &&
        capturedWriteOptions.queryTimeoutMs > 0 &&
        capturedWriteOptions.queryTimeoutMs <= 2000,
      `write phase receives bounded share of total budget (got ${capturedWriteOptions?.queryTimeoutMs})`,
    );
    t.ok(
      Number.isFinite(capturedReadOptions?.timeoutMs) &&
        capturedReadOptions.timeoutMs > 0 &&
        capturedReadOptions.timeoutMs <= 1500,
      `authoritative readback receives remaining shared budget (got ${capturedReadOptions?.timeoutMs})`,
    );

    // Verify HeartbeatService.reportNodeShutdown uses bounded total budget (<= 3000ms)
    // across write and readback instead of 5000ms + 5000ms = 10000ms.
    let shutdownWriteTimeoutMs = null;
    let shutdownReadTimeoutMs = null;
    let hbNowMs = 50_000;
    const hbGateway = {
      async updateSystemTableRow(_tableName, _whereClause, _data, options) {
        shutdownWriteTimeoutMs = options?.queryTimeoutMs ?? null;
        hbNowMs += 1800;
        throw new Error('quorum lost');
      },
      async readAuthoritativeRows(_tableName, _sql, _params, options) {
        shutdownReadTimeoutMs = options?.timeoutMs ?? null;
        return {success: false, rows: []};
      },
    };
    const heartbeat = new HeartbeatService({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'node-hb-budget',
      nodeAddress: '127.0.0.1:8080',
      controlPlaneSystemTableGateway: hbGateway,
      systemTableCache: {
        get: () => ({
          node_id: 'node-hb-budget',
          node_address: '127.0.0.1:8080',
          status: SERVICE_STATUS.ACTIVE,
          connection_state: STATE.READY,
          boot_incarnation: TEST_BOOT_INCARNATION,
        }),
      },
      now: () => hbNowMs,
    });
    await t.rejects(heartbeat.reportNodeShutdown(), /quorum lost/u);
    t.ok(
      Number.isFinite(shutdownWriteTimeoutMs) && shutdownWriteTimeoutMs <= 2500,
      `reportNodeShutdown bounds write queryTimeoutMs (got ${shutdownWriteTimeoutMs})`,
    );
    t.ok(
      Number.isFinite(shutdownReadTimeoutMs) &&
        shutdownWriteTimeoutMs + shutdownReadTimeoutMs <= 3500,
      `reportNodeShutdown shares bounded budget with readback (write=${shutdownWriteTimeoutMs}, read=${shutdownReadTimeoutMs})`,
    );
  });

test('local-leader system-table writes propagate timeoutMs to PartitionService.waitForCommittedWrite',
  async (t) => {
    let forwardedExecuteQueryOptions = null;
    const fakeCdc = {
      extractTableNameFromSQL:
        CDCRoutedMutationReadiness.prototype.extractTableNameFromSQL,
      hasActiveSystemTableWriteMirror: () => false,
      sqlQueryEngine: null,
      isShuttingDown: false,
      resolveLocalSystemTableServices: () => [{
        partitionId: 'nodes-p1',
        keyRange: null,
        async executeQuery(_sql, _params, options) {
          forwardedExecuteQueryOptions = options;
          return {success: true, changes: 1};
        },
      }],
      normalizeLocalSystemTableWriteResult: (result) => result,
      isLocalSystemTableWriteRoutedOn: () => false,
      isTransientCdcError: () => false,
    };

    const localResult = await CDCRoutedMutationReadiness.prototype
      .tryExecuteLocalSystemTableWrite.call(
        fakeCdc,
        'UPDATE nodes SET status = ? WHERE node_id = ?',
        ['stopped', 'node-leader-1'],
        'idem-key-1',
        {timeoutMs: 1750},
      );

    t.equal(localResult.handled, true, 'local-leader write handled');
    t.equal(
      forwardedExecuteQueryOptions?.timeoutMs,
      1750,
      'tryExecuteLocalSystemTableWrite forwards timeoutMs to partitionService.executeQuery',
    );

    // Verify startPartitionRaftWriteCommit forwards timeoutMs into waitForCommittedWrite
    let capturedWaitOptions = null;
    const fakePartitionService = {
      partitionId: 'nodes-p1',
      leadershipTenure: 1,
      logger: SILENT_LOGGER,
      timeSource: {now: () => 1000},
      setPendingCommittedWriteOutcome() {},
      waitForCommittedWrite(_entryId, options) {
        capturedWaitOptions = options;
        return Promise.resolve({success: true, changes: 1});
      },
      pendingCommittedWriteOf() {
        return {entryId: 'entry-1'};
      },
      markCommittedWriteProposal() {
        return true;
      },
      raft: {
        propose: async () => ({outcome: 'accepted'}),
      },
      recordWritePhaseDuration() {},
      async applyWriteSideEffectPlan() {},
    };

    await startPartitionRaftWriteCommit(fakePartitionService, {
      entry: {entryId: 'entry-1', sql: 'UPDATE nodes SET status = ?', params: []},
      phaseTimings: {},
      applyStartMs: 1000,
      timeoutMs: 1750,
    });

    t.equal(
      capturedWaitOptions?.timeoutMs,
      1750,
      'executeHandedOffWriteCommit forwards caller timeoutMs to waitForCommittedWrite',
    );
  });

test('LogsTableService.shutdown uses a bounded shutdown queryTimeoutMs and stops draining on failure',
  async (t) => {
    initRuntimeSingletons('logs-shutdown-bounded');
    t.teardown(resetRuntimeSingletons);

    const seenTimeouts = [];
    let upsertCalls = 0;
    const service = LogsTableService.getInstance({
      operationBudgetMs: 10_000,
      flushChunkSize: 2,
      maxRetries: 3,
    });
    service.initialize({
      logsOwner: {
        async upsertLogs(_rows, options) {
          upsertCalls += 1;
          seenTimeouts.push(options?.queryTimeoutMs ?? null);
          throw new Error('shutdown control-plane write failed');
        },
      },
    });
    for (let i = 0; i < 6; i += 1) {
      service.pendingWrites.push({
        logId: `log-${i}`,
        timestamp: Date.now(),
        level: 'info',
        nodeId: 'logs-shutdown-bounded',
        message: `msg-${i}`,
      });
    }

    await service.shutdown();

    t.equal(upsertCalls, 1,
      'LogsTableService.shutdown stops after first failed batch instead of looping remaining chunks');
    t.equal(service.pendingWrites.length, 0,
      'LogsTableService.shutdown drops undeliverable backlog after failure');
    t.ok(
      Number.isFinite(seenTimeouts[0]) && seenTimeouts[0] > 0 && seenTimeouts[0] <= 2000,
      `LogsTableService.shutdown bounds queryTimeoutMs below 10s operationBudgetMs (got ${seenTimeouts[0]})`,
    );
  });

test('JoinCleanupHandler and SeedCleanupHandler signal CDC and QueryExecutor shutdown before quiescing background owners',
  async (t) => {
    const noop = () => {};
    const nullFn = () => null;
    const joinEvents = [];
    const joinSqlEngine = {
      queryExecutor: {markShuttingDown: () => joinEvents.push('queryExecutor.markShuttingDown')},
      shutdown: async () => joinEvents.push('sqlQueryEngine.shutdown'),
    };
    const joinCdc = {
      sqlQueryEngine: joinSqlEngine,
      markShuttingDown: () => joinEvents.push('cdc.markShuttingDown'),
      removeAllListeners: noop,
    };
    const joinHandler = new JoinCleanupHandler({
      nodeId: 'join-order-node',
      delegates: {
        getLogger: () => SILENT_LOGGER,
        getMessageGroupServices: () => new Map(),
        getPartitionServices: () => new Map(),
        stopJoiningLifecycleOwners: () => joinEvents.push('stopJoiningLifecycleOwners'),
        getRebalanceCoordinator: () => ({shutdown: async () => joinEvents.push('rebalanceCoordinator.shutdown')}),
        setRebalanceCoordinator: noop,
        getLatencyTopology: () => ({latencyGroupManager: {stop: async () => joinEvents.push('latencyGroupManager.stop')}}),
        setLatencyTopology: noop,
        getMessageRouter: () => ({shutdown: async () => joinEvents.push('messageRouter.shutdown')}),
        setMessageRouter: noop,
        getTransport: nullFn,
        setTransport: noop,
        releaseReplicaLifecycleOwner: nullFn,
        getReplicaHandler: () => ({
          unregisterFromRouter: noop,
          async shutdown() {
            t.equal(joinCdc.sqlQueryEngine, joinSqlEngine,
              'join cleanup retains sqlQueryEngine reference during replicaHandler.shutdown');
            joinEvents.push('replicaHandler.shutdown');
          },
        }),
        setReplicaHandler: noop,
        getReplicaStateMachine: nullFn,
        setReplicaStateMachine: noop,
        getRpcClient: nullFn,
        setRpcClient: noop,
        getCdcIntegrationService: () => joinCdc,
        setCdcIntegrationService: noop,
        getSqlQueryEngine: () => joinSqlEngine,
        getHeartbeatService: () => ({stop: () => joinEvents.push('heartbeatService.stop')}),
        setHeartbeatService: noop,
        getLeaseService: nullFn,
        setLeaseService: noop,
        getEndpointService: nullFn,
        setEndpointService: noop,
        getDispatchService: nullFn,
        setDispatchService: noop,
        setControlPlaneSystemTableGateway: noop,
      },
    });
    await joinHandler.cleanup();

    t.ok(
      joinEvents.indexOf('cdc.markShuttingDown') >= 0 &&
        joinEvents.indexOf('cdc.markShuttingDown') < joinEvents.indexOf('rebalanceCoordinator.shutdown'),
      'JoinCleanupHandler marks CDC shutting down before waiting on RebalanceCoordinator',
    );
    t.ok(
      joinEvents.indexOf('queryExecutor.markShuttingDown') >= 0 &&
        joinEvents.indexOf('queryExecutor.markShuttingDown') < joinEvents.indexOf('rebalanceCoordinator.shutdown'),
      'JoinCleanupHandler marks QueryExecutor shutting down before waiting on RebalanceCoordinator',
    );
    t.ok(
      joinEvents.indexOf('heartbeatService.stop') >= 0 &&
        joinEvents.indexOf('heartbeatService.stop') < joinEvents.indexOf('replicaHandler.shutdown'),
      'JoinCleanupHandler stops periodic HeartbeatService before waiting on ReplicaHandler',
    );
    t.ok(
      joinEvents.indexOf('replicaHandler.shutdown') < joinEvents.indexOf('sqlQueryEngine.shutdown'),
      'JoinCleanupHandler preserves sqlQueryEngine.shutdown after replicaHandler.shutdown',
    );

    const seedEvents = [];
    const seedSqlEngine = {
      queryExecutor: {markShuttingDown: () => seedEvents.push('queryExecutor.markShuttingDown')},
      shutdown: async () => seedEvents.push('sqlQueryEngine.shutdown'),
    };
    const seedCdc = {
      sqlQueryEngine: seedSqlEngine,
      markShuttingDown: () => seedEvents.push('cdc.markShuttingDown'),
    };
    const asyncNoop = async () => {};
    const seedHandler = new SeedCleanupHandler({
      delegates: {
        getNodeId: () => 'seed-order-node',
        getLogger: () => SILENT_LOGGER,
        setIsShuttingDown: noop,
        settleInfrastructureAcquisitions: asyncNoop,
        getMessageGroupServices: () => new Map(),
        getPartitionServices: () => new Map(),
        clearNodeReadyRebalanceState: noop,
        stopUnifiedLifecycleOwners: noop,
        getRebalanceCoordinator: () => ({shutdown: async () => seedEvents.push('rebalanceCoordinator.shutdown')}),
        clearRebalanceCoordinator: noop,
        getLatencyTopology: nullFn,
        setLatencyTopology: noop,
        getServiceRuntimeLifecycle: nullFn,
        clearRuntimeServiceHandler: asyncNoop,
        stopAndClearControlPlaneServices: noop,
        clearRpcClient: asyncNoop,
        getCdcIntegrationService: () => seedCdc,
        getSqlQueryEngine: () => seedSqlEngine,
        releaseSqlQueryEngine: noop,
        clearReplicaStateMachine: asyncNoop,
        getSystemTableWriter: nullFn,
        setSystemTableWriter: noop,
        clearEpochManager: noop,
        clearReplicaHandler: asyncNoop,
        getMessageRouter: nullFn,
        resetPartitionReplicas: noop,
        resetMessageGroupReplicas: noop,
        getTransport: nullFn,
        setTransport: noop,
        setMessageRouter: noop,
        closeOriginalSeedAttempt: noop,
      },
    });
    await seedHandler.cleanup();

    t.ok(
      seedEvents.indexOf('cdc.markShuttingDown') >= 0 &&
        seedEvents.indexOf('cdc.markShuttingDown') < seedEvents.indexOf('rebalanceCoordinator.shutdown'),
      'SeedCleanupHandler marks CDC shutting down before quiescing rebalancers',
    );
    t.ok(
      seedEvents.indexOf('queryExecutor.markShuttingDown') >= 0 &&
        seedEvents.indexOf('queryExecutor.markShuttingDown') < seedEvents.indexOf('rebalanceCoordinator.shutdown'),
      'SeedCleanupHandler marks QueryExecutor shutting down before quiescing rebalancers',
    );
  });

test('LatencyGroupManager bounds control-plane mutations through real ControlPlaneSystemTableGateway and short-circuits on stop()',
  async (t) => {
    initRuntimeSingletons('latency-shutdown-node');
    t.teardown(resetRuntimeSingletons);

    const cdcCalls = [];
    let releaseFirstUpsert = null;
    const cdcIntegrationService = {
      async upsertSystemTableRow(tableName, _row, options) {
        cdcCalls.push({op: 'upsert', tableName, options});
        return new Promise((resolve) => {
          releaseFirstUpsert = () => resolve({success: true, changes: 1});
        });
      },
      async updateSystemTableRow(tableName, _where, _data, options) {
        cdcCalls.push({op: 'update', tableName, options});
        return {success: true, changes: 1};
      },
    };
    let leadershipCalls = 0;
    const manager = new LatencyGroupManager({
      nodeId: 'latency-shutdown-node',
      cdcIntegrationService,
      systemTableCache: {
        get: (table, id) => (table === TABLES.NODES && id === 'latency-shutdown-node' ? {
          [COLUMN.NODE_ID]: 'latency-shutdown-node',
          [COLUMN.LATENCY_GROUP_ID]: null,
        } : null),
        getAll: (table) => (table === TABLES.NODES ? [{
          [COLUMN.NODE_ID]: 'latency-shutdown-node',
          [COLUMN.LATENCY_GROUP_ID]: null,
        }] : []),
      },
      latencyMeasurementService: {
        measureNodeLatency: async () => null,
      },
      groupSelectionService: {
        applyGroupLeadership: async () => {
          leadershipCalls += 1;
        },
      },
    });
    manager.initialize();
    manager.start({runImmediately: true});
    await new Promise((resolve) => setImmediate(resolve));

    const stopPromise = manager.stop();
    releaseFirstUpsert?.();
    await stopPromise;

    t.equal(cdcCalls.length, 1,
      'LatencyGroupManager short-circuits remaining steps after stop()');
    t.equal(leadershipCalls, 0,
      'LatencyGroupManager skips group leadership reconciliation after stop()');
    t.ok(
      Number.isFinite(cdcCalls[0]?.options?.queryTimeoutMs) &&
        cdcCalls[0].options.queryTimeoutMs > 0 &&
        cdcCalls[0].options.queryTimeoutMs <= 5000,
      `real ControlPlaneSystemTableGateway forwards bounded queryTimeoutMs (got ${cdcCalls[0]?.options?.queryTimeoutMs})`,
    );
    t.equal(cdcCalls[0]?.options?.signal, undefined,
      'LatencyGroupManager does not pass an unwired signal option to ControlPlaneSystemTableGateway');
    t.equal(manager.getStats().cycleFailureCount, 0,
      'LatencyGroupManager does not record a cycle failure on graceful stop');
  });

function createMemberLossRecoveryShutdownFixture(t, deliverHandler) {
  const partitionId = 'recovery-stop-p1';
  const leaderId = 'recovery-stop-p1-r1';
  const sourceId = 'recovery-stop-p1-r2';
  const peerId = 'recovery-stop-p1-r3';
  const targetId = 'recovery-stop-p1-r4';
  const decisionId = 'recovery-stop-decision-1';
  const voters = [leaderId, sourceId, peerId];
  const learners = [targetId];
  const stamp = {
    ...committedStampFor(voters, {appliedIndex: 5, learners}),
    membershipGenerationIndex: 1,
  };
  const db = new Database(':memory:');
  db.exec(RAFT_RS_PEER_IDENTITY_SQL.CREATE_TABLE);
  ensureMembershipRecoveryTables(db);
  db.prepare(PARTITION_MEMBERSHIP_RECOVERY_SQL.INSERT_RECOVERY).run(
    decisionId, decisionId, partitionId, stamp.configurationKey, 0,
    String(deriveRaftRsPeerId(sourceId)), sourceId, 10, 'dead-node', 1,
    String(deriveRaftRsPeerId(targetId)), targetId, 20, 'remote-target-node', 1, 3, 1,
  );
  const releaseReservation = registerPeerIdentityReservationOwner({
    groupId: partitionId,
    localReplicaIdentity: leaderId,
    reserve: (replicaId) => String(deriveRaftRsPeerId(replicaId)),
  });
  t.teardown(() => {
    releaseReservation();
    db.close();
  });
  const leader = {
    partitionId, replicaId: leaderId, tableId: 't1', tableName: 't1',
    schema: null, keyRange: null, db, isShutdown: false, logger: SILENT_LOGGER,
    systemTableCache: {getAll: () => [], get: () => null, filter: () => []},
    raft: {
      readStatus: () => ({
        outcome: RAFT_OPERATION_OUTCOME.CORE_OK, role: RAFT_ROLE.LEADER, term: 1,
        leaderId, commitIndex: 5, appliedIndex: 5,
        configurationKey: stamp.configurationKey,
        membershipGenerationIndex: 1, confChangePending: false, peers: [],
      }),
      readCommittedMembership: async () => stamp,
      proposeConfChange: (change) => settledTurn(
        change.type === RAFT_MEMBERSHIP_OPERATION.LEARNER_CAUGHT_UP ?
          {outcome: RAFT_OPERATION_OUTCOME.CORE_OK, caughtUp: false} :
          {outcome: RAFT_OPERATION_OUTCOME.CORE_OK},
      ),
    },
    reassertDurableLeaderNodeId() {},
    reassertDurableRaftRole() {},
  };
  const localServices = new Map([[leaderId, leader]]);
  const shutdownAbortController = new AbortController();
  const handler = {
    nodeId: 'leader-node', shuttingDown: false, shutdownAbortController,
    localServices, membershipRecoveryInFlight: new Map(),
    timeSource: {now: () => 1000}, logger: SILENT_LOGGER,
    systemTableCache: leader.systemTableCache,
    controlPlaneSystemTableGateway: {},
    getTrackedService: (id) => localServices.get(id) ?? null,
    messageRouter: {deliver: deliverHandler},
  };
  return {
    handler,
    request: {
      partitionId, leaderReplicaId: leaderId, decisionId,
      reconstructOnly: true, deadlineAtMs: 21_000,
    },
  };
}

test('membership recovery catch-up exits immediately without spinning and catches delivery aborts cleanly on shutdown',
  async (t) => {
    // Case 1: shuttingDown during catch-up exits loop immediately (no 20s CPU spin).
    let spinDeliverCalls = 0;
    const spinCase = createMemberLossRecoveryShutdownFixture(t, async () => {
      spinDeliverCalls += 1;
      spinCase.handler.shuttingDown = true;
      spinCase.handler.shutdownAbortController.abort();
      return {transport: {deliveryState: 'undelivered'}, answer: null};
    });
    const spinStartedAt = Date.now();
    const spinAnswer = await executePermanentMemberLossRecovery(
      spinCase.handler, spinCase.request,
    );
    const spinElapsedMs = Date.now() - spinStartedAt;
    t.ok(spinElapsedMs < 500,
      `awaitRecoveryLearnerCatchUp exited immediately on shutdown in ${spinElapsedMs}ms`);
    t.equal(spinDeliverCalls, 1,
      'awaitRecoveryLearnerCatchUp did not spin after shuttingDown was set');
    t.equal(spinAnswer.failureCode,
      PARTITION_MEMBERSHIP_RECOVERY_ERROR.TARGET_CATCHUP_INCOMPLETE,
      'shutdown catch-up returns typed TARGET_CATCHUP_INCOMPLETE refusal');

    // Case 2: real abort rejection from messageRouter.deliver settles cleanly as null (no rejection).
    let abortSignalSeen = null;
    const abortCase = createMemberLossRecoveryShutdownFixture(t, (_addr, _msg, options) => {
      abortSignalSeen = options?.signal || null;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          reject(options.signal.reason || new Error('delivery aborted'));
        }, {once: true});
        setImmediate(() => {
          abortCase.handler.shuttingDown = true;
          abortCase.handler.shutdownAbortController.abort();
        });
      });
    });
    const abortStartedAt = Date.now();
    const abortAnswer = await executePermanentMemberLossRecovery(
      abortCase.handler, abortCase.request,
    );
    const abortElapsedMs = Date.now() - abortStartedAt;
    t.ok(abortSignalSeen !== null,
      'deliverRecoveryHandlerMessage forwards shutdown AbortSignal to messageRouter.deliver');
    t.ok(abortElapsedMs < 500,
      `aborting messageRouter.deliver settled recovery in ${abortElapsedMs}ms`);
    t.equal(abortAnswer.failureCode,
      PARTITION_MEMBERSHIP_RECOVERY_ERROR.TARGET_CATCHUP_INCOMPLETE,
      'aborting recovery delivery settles cleanly as refusal without throwing');
  });

import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {
  attachAuthoritativeRoutingOverlayCacheApplyListener,
  detachAuthoritativeRoutingOverlayCacheApplyListener,
  initializeSqlQueryEngineInstance,
} from './sql-query-engine-instance-initializer.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  RuntimeReplicaStateProjectionOwner,
} from './runtime-replica-state-projection-owner.js';
import {clearTransactionMemoryReservations} from
  '../partition/partition-locking-read-reservation.js';

const LOCAL_STR_FUNCTION = 'function';
const PROJECTION_OWNER_SUBMIT_REQUIRED_ERROR =
  'SQLQueryEngine requires RuntimeReplicaStateProjectionOwner with submit()';
const RUNTIME_ACCESS_POLICY_DENIED_STATUS = 'denied';
const RUNTIME_ACCESS_POLICY_OWNER_UNAVAILABLE =
  'policy_owner_unavailable';

const {
  CONTROL_PLANE_READINESS_DIMENSION,
  LoggingService,
  MigrationCoordinator,
  MigrationPipeline,
  QUERY_LOG_MSG,
  QUERY_SUBSYSTEM,
} = SQL_QUERY_ENGINE_SHARED;

function resumeDurableProvisioningWork(engine) {
  void engine.tableCreationService.resumeDurableProvisioningJobs?.()
    .catch((error) => engine.logger.warn(
      QUERY_LOG_MSG.SCHEMA_PROVISIONING_RECOVERY_DEFERRED,
      {error: error.message},
    ));
}

async function drainPendingTransactionRecordWorkOnShutdown(coordinator) {
  await coordinator?.awaitAllPendingTransactionRecordWork?.();
}

function rebindSystemCacheRoutingOverlayListener(engine, cache) {
  if (engine.systemCache === cache) {
    return;
  }
  detachAuthoritativeRoutingOverlayCacheApplyListener(engine);
  engine.authoritativeRoutingOverlayEntries.clear();
  engine.systemCache = cache;
  if (!engine.isShutDown) {
    attachAuthoritativeRoutingOverlayCacheApplyListener(engine, cache);
  }
}

function resetRoutingOverlaysOnShutdown(engine) {
  engine.isShutDown = true;
  detachAuthoritativeRoutingOverlayCacheApplyListener(engine);
  engine.authoritativeRoutingOverlayEntries.clear();
  engine.bootstrapRoutingOverlayEntries.clear();
}

class SQLQueryEngineLifecycleAndCallbackDispatch {
  constructor(options = {}) {
    initializeSqlQueryEngineInstance(this, options);
  }

  /**
   * Initialize logger.
   * @return {Object} Logger instance.
   * @private
   */
  initLogger() {
    try {
      const loggingService = LoggingService.getInstance();
      if (loggingService.isInitialized()) {
        return loggingService.forSubsystem(QUERY_SUBSYSTEM.SQL_QUERY_ENGINE);
      }
    } catch (logErr) {
      console.warn(QUERY_LOG_MSG.INIT_LOGGER_FAILED, logErr);
    }
    return console;
  }

  /**
   * Set the system cache.
   * @param {Object} cache - System table cache.
   */
  setSystemCache(cache) {
    rebindSystemCacheRoutingOverlayListener(this, cache);
    this.partitionResolver.setSystemCache(cache);
    this.tableCreationService.setSystemCache(cache);
    this.queryExecutor.setSystemCache(cache);
    if (this.migrationCoordinator) {
      this.migrationCoordinator.systemTableCache = cache;
    } else if (cache && this.migrationAutoWireEnabled) {
      this.migrationCoordinator = new MigrationCoordinator({
        sqlCore: this,
        systemTableCache: cache,
        logger: this.logger,
        now: this.nowFn,
      });
      if (!this.migrationPipeline) {
        this.migrationPipeline = new MigrationPipeline({
          migrationCoordinator: this.migrationCoordinator,
          logger: this.logger,
        });
      }
    }
  }

  /**
   * Activate distributed transaction recovery: start the periodic sweep, run
   * its first discovery pass (the node's own replicas of sql_transactions,
   * through the sweep's own refusal handling, so a failing row never leaves
   * the node without a sweep) and replay what it found. Joining nodes use
   * this to defer replay until the READY cutover completes.
   *
   * @return {Promise<Object>} Replay summary of this first pass.
   */
  activateDistributedTransactionRecovery() {
    this.distributedTransactionRecoveryActivated = true;
    let firstDiscovery = null;
    if (typeof this.transactionCoordinator.startRecoverySweep === LOCAL_STR_FUNCTION) {
      firstDiscovery = this.transactionCoordinator.startRecoverySweep();
    }
    const replayPromise = Promise.resolve(firstDiscovery)
      .then(() => this.resumeRecoveredDistributedTransactions());
    this.transactionRecoveryActivationReplay = replayPromise;
    resumeDurableProvisioningWork(this);
    return replayPromise;
  }

  /**
   * Set the message router for query routing.
   * @param {Object} router - Message router instance.
   */
  setMessageRouter(router) {
    this.messageRouter = router;
    this.queryExecutor.setMessageRouter(router);
  }

  /**
   * Set canonical readiness owner used for serve-routing decisions.
   * @param {Object|null} readinessService
   */
  setControlPlaneReadinessService(readinessService) {
    this.controlPlaneReadinessService = readinessService || null;
    this.queryExecutor.setControlPlaneReadinessService(
      this.controlPlaneReadinessService,
    );
  }

  /**
   * Set the default readiness dimension used for routed partition work.
   * @param {string} readinessDimension
   */
  setDefaultRoutingReadinessDimension(readinessDimension) {
    this.defaultRoutingReadinessDimension =
      readinessDimension || CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE;
    this.queryExecutor.setDefaultRoutingReadinessDimension(
      this.defaultRoutingReadinessDimension,
    );
  }

  /**
   * Set the CDC integration service.
   * @param {Object} service - CDC integration service.
   */
  setCDCIntegrationService(service) {
    this.cdcIntegrationService = service;
    this.tableCreationService.setCDCIntegrationService(service);
  }

  /**
   * Set the sole runtime table-authorization owner.
   * @param {Object|null} owner
   */
  setRuntimeAccessPolicyOwner(owner) {
    this.runtimeAccessPolicyOwner = owner || null;
  }

  getControlPlaneSystemTableGateway() {
    return this.controlPlaneSystemTableGateway;
  }

  /**
   * Set rebalance coordinator used for table partition provisioning.
   * @param {Object} coordinator - RebalanceCoordinator instance.
   */
  setRebalanceCoordinator(coordinator) {
    this.rebalanceCoordinator = coordinator || null;
    if (this.rebalanceCoordinator?.controlPlaneReadinessService) {
      this.setControlPlaneReadinessService(
        this.rebalanceCoordinator.controlPlaneReadinessService,
      );
    }
  }

  /**
   * Set initial table partition provisioner callback.
   * @param {Function} provisioner - Provisioning callback.
   */
  setTablePartitionProvisioner(provisioner) {
    this.tableCreationService.setPartitionProvisioner(provisioner);
  }

  /**
   * Set partition split/merge manager integration owner.
   * @param {Object} manager - PartitionSplitMergeManager instance.
   */
  setPartitionSplitMergeManager(manager) {
    this.partitionSplitMergeManager = manager || null;
    this.tableCreationService.setPartitionSplitMergeManager(manager);
  }

  /**
   * Set schema migration pipeline.
   * @param {Object|null} pipeline - Migration pipeline adapter.
   */
  setMigrationPipeline(pipeline) {
    this.migrationPipeline = pipeline || null;
  }

  /**
   * Set schema migration coordinator owner.
   * @param {Object|null} coordinator - Migration coordinator owner.
   */
  setMigrationCoordinator(coordinator) {
    this.migrationCoordinator = coordinator || null;
    if (
      !this.migrationPipeline &&
      this.migrationAutoWireEnabled &&
      this.migrationCoordinator
    ) {
      this.migrationPipeline = new MigrationPipeline({
        migrationCoordinator: this.migrationCoordinator,
        logger: this.logger,
      });
    }
  }

  /**
   * Clear process-local gateway reservation bookkeeping on shutdown.
   * Durable participant reservations remain under canonical participant
   * settlement and recovery and are never deleted out-of-log here.
   */
  releasePendingReservations() {
    const transactions = this.transactionCoordinator?.transactionsBySession;
    if (!transactions) return;
    for (const tx of transactions.values()) {
      clearTransactionMemoryReservations(tx.transactionId);
    }
  }

  /**
   * Signal early shutdown to non-disposing SQL background owners before full
   * engine shutdown (workflow teardown, transaction drain, overlay disposal).
   * Idempotent: stopBackgroundWorkflowOwners() reuses it as a backstop.
   */
  markShuttingDown() {
    this.queryExecutor?.markShuttingDown?.();
    this.partitionSplitMergeManager?.stopAutomaticEvaluation?.();
  }

  stopBackgroundWorkflowOwners() {
    this.markShuttingDown();
    this.servicePartitionAccessPublisher?.stop?.();
    this.managedSplitWorkflow?.shutdown?.();
    this.managedMergeWorkflow?.shutdown?.();
    this.transactionCoordinator?.stopRecoverySweep?.();
  }

  /**
   * Shutdown lifecycle-owned query services.
   * @return {Promise<void>}
   */
  async shutdown() {
    resetRoutingOverlaysOnShutdown(this);
    // Abort in-flight query retry loops so they stop re-arming backoff timers
    // (otherwise a query retrying a torn-down cluster keeps the loop alive).
    this.stopBackgroundWorkflowOwners();
    await drainPendingTransactionRecordWorkOnShutdown(this.transactionCoordinator);
    this.releasePendingReservations();
    await this.tableCreationService?.shutdown?.();
    await this.indexService?.shutdown?.();
    this.runtimeReplicaStateProjectionOwner?.shutdown?.();
  }

  /**
   * Set runtime driver registry.
   * @param {Object} registry - Runtime driver registry.
   */
  setRuntimeDriverRegistry(registry) {
    this.runtimeDriverRegistry = registry;
  }

  /**
   * Set unified runtime lifecycle owner.
   * @param {Object} lifecycle - Service runtime lifecycle.
   */
  setServiceRuntimeLifecycle(lifecycle) {
    this.serviceRuntimeLifecycle = lifecycle;
    this._wireQueryExecutorFactory(lifecycle);
    this._wireStateProjectionWriter(lifecycle);
  }

  /**
   * Wire the runtime replica state projection into the lifecycle
   * owner so placed replicas become visible as authoritative
   * services-table rows (the rebalancer's currentReplicas view and
   * every observer read that table). Create-once-then-update
   * discipline: the first projection for a replica INSERTs the row
   * with its identity columns; every later transition UPDATEs the
   * existing row primary-key addressed (never INSERT OR REPLACE).
   *
   * @param {Object} lifecycle - Service runtime lifecycle.
   * @private
   */
  _wireStateProjectionWriter(lifecycle) {
    if (
      !lifecycle ||
      typeof lifecycle.setStateProjectionWriter !== LOCAL_STR_FUNCTION
    ) {
      return;
    }
    const retainedProjectionOwner =
      this.runtimeReplicaStateProjectionOwner;
    if (!(retainedProjectionOwner instanceof RuntimeReplicaStateProjectionOwner)) {
      throw new Error(PROJECTION_OWNER_SUBMIT_REQUIRED_ERROR);
    }
    lifecycle.setStateProjectionWriter(
      (serviceId, stateRow, context) => (
        stateRow?.status === ReplicaStatus.REMOVING ?
          retainedProjectionOwner.submitAndWait(serviceId, stateRow, context) :
          retainedProjectionOwner.submit(serviceId, stateRow, context)
      ),
    );
  }

  /**
   * Wire a service-scoped query executor factory into the
   * lifecycle owner so service replicas can query tables
   * through the standard SQL execution path.
   *
   * The factory produces closures that call executeQuery
   * with a session scoped to the service identity.
   *
   * @param {Object} lifecycle - Service runtime lifecycle.
   * @private
   */
  _wireQueryExecutorFactory(lifecycle) {
    if (!lifecycle || typeof lifecycle.setQueryExecutorFactory !== LOCAL_STR_FUNCTION) {
      return;
    }
    lifecycle.setQueryExecutorFactory((serviceId) => {
      const queryExecutor = async (sql, params) =>
        this.executeQuery(sql, params, {
          sessionId: serviceId,
          issuingServiceId: serviceId,
        });
      // Runtime-internal coordination must not distort the service's
      // data-affinity matrix. It shares the normal SQL path and session
      // but deliberately omits issuingServiceId attribution.
      queryExecutor.executeInternal = (sql, params, options = {}) =>
        this.executeQuery(sql, params, {
          ...options,
          sessionId: serviceId,
        });
      queryExecutor.executeRequest = (request) =>
        this.executeRequest(request, {issuingServiceId: serviceId});
      queryExecutor.getRuntimeAccessPolicy = () =>
        this.runtimeAccessPolicyOwner?.getRuntimePolicy(serviceId) ||
        Promise.resolve(Object.freeze({
          status: RUNTIME_ACCESS_POLICY_DENIED_STATUS,
          reason: RUNTIME_ACCESS_POLICY_OWNER_UNAVAILABLE,
        }));
      return queryExecutor;
    });
  }

  /**
   * Set debug session resolver for callback trace gating.
   * @param {Object} resolver
   */
  setDebugSessionResolver(resolver) {
    this.debugSessionResolver = resolver;
  }

  /**
   * Set trace collector for callback trace streaming.
   * @param {Object} collector
   */
  setTraceCollector(collector) {
    this.traceCollector = collector;
  }

  /**
   * Set wasm executor.
   * @param {Object} wasmExecutor - WasmExecutor instance.
   */
  setWasmExecutor(wasmExecutor) {
    this.wasmExecutor = wasmExecutor || null;
  }
}

export {SQLQueryEngineLifecycleAndCallbackDispatch};

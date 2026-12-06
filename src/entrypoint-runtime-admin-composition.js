import {readStateField} from './utils/state-field-read.js';
import {AdminWebSocketAPI} from './admin/admin-websocket-api.js';
import {ADMIN_DEFAULT} from './admin/admin-constants.js';
import {createTransactionTelemetryAnswerBuilder} from
  './admin/admin-transaction-telemetry-answer.js';
import {createCallCellTelemetryAnswerBuilder} from
  './admin/admin-call-cell-telemetry-answer.js';
import {ConfigurationManager} from './config/configuration-manager.js';
import {CONFIG_KEY} from './config/config-key-constants.js';
import {LifecycleController} from './bootstrap/lifecycle-controller.js';
import {READINESS_EVENT} from
  './bootstrap/bootstrap-readiness-state-constants.js';
import {ResourceDiagnosticsSampler} from
  './diagnostics/resource-diagnostics-sampler.js';
import {createLiveQueryStartupWiring} from
  './live-query/live-query-startup-wiring.js';
import {wireMigrationWorkflowOwners} from './migration/migration-composition.js';
import {wireMigrationRecoveryOnLeaderElection} from
  './migration/migration-recovery-trigger.js';
import {createManagedSplitMetricsProvider} from
  './partition/managed-split-metrics-provider.js';
import {ManagedMergeTopologyAdapter} from
  './partition/managed-merge-topology-adapter.js';
import {ManagedMergeWorkflow} from './partition/managed-merge-workflow.js';
import {SPLIT_MERGE_EVENT} from './partition/partition-constants.js';
import {STABILIZATION_RESET_TRIGGER} from
  './rebalancer/rebalancer-constants.js';
import {assertCritical} from './utils/assert.js';
import {submitLocalNodeDrainIntent} from './node/local-node-drain.js';
import {ModuleMirror} from './wasm-service/module-mirror.js';
import {WasmExecutor} from './wasm-service/wasm-executor.js';
import {replicaConsensusEventsOf} from './node/replica-handler-membership-relay.js';
import {createBoundApplicationDatabaseRuntime} from
  './query/application-database.js';
import {
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
} from './query/application-database-constants.js';
import {createApplicationDatabaseError} from
  './query/application-database-error.js';
import {
  ENTRYPOINT_ERROR_MSG,
  ENTRYPOINT_LOG_MSG,
} from './constants/entrypoint.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_STARTUP = 'startup';
const LOCAL_STR_STARTUPRECOVERYCOORDINATOR = 'startupRecoveryCoordinator';
const SQL_RUNTIME_CLEANUP_FAILURE =
  'SQL runtime partial-acquisition cleanup failed';

// A still-joining (or still-bootstrapping) node builds a cache-backed SQL engine
// for the EARLY admin runtime (the `onLocalAdminRuntimeReady` surface that
// previously came up with `sqlQueryEngine: null`), so admin SQL reads answer from
// the node's hydrated cache instead of failing `QUERY_ENGINE_UNAVAILABLE` for the
// whole readiness budget. The early engine is provisional: the authoritative
// engine built after join/bootstrap replaces it on the admin runtime
// (attachSqlEngineToAdminRuntime), after which the early one is shut down.
//
// Promoted unconditional (gate stat-gate-20260624T051927Z): the gate eliminated
// the dominant 30s `QUERY_ENGINE_UNAVAILABLE` visibility-query failure (0
// occurrences across 3 runs, was the binding blocker in
// stat-gate-20260623T183833Z), produced the campaign's first scenario-PASS (run2),
// and stayed SAFE 3/3 (0 corrupt/breach/exit/blind); the residual failures peeled
// to honest `operation_drain_stalled` surplus-drain blockers, not this mode.

/**
 * Resolve the live control-plane readiness service from a startup owner.
 * @param {Object|null} owner
 * @return {Object|null}
 */
function resolveOwnerControlPlaneReadinessService(owner) {
  return owner?.controlPlaneReadinessService ||
    owner?.rebalanceCoordinator?.controlPlaneReadinessService ||
    null;
}

/**
 * Create runtime-owned wasm executor for SQL callback execution.
 * @return {WasmExecutor}
 */
function createSqlCallbackWasmExecutor() {
  return new WasmExecutor({
    moduleMirror: new ModuleMirror(),
  });
}

/**
 * Find a partition service by partition ID from the partitionServices map.
 * @param {Map} partitionServices
 * @param {string} partitionId
 * @return {Object|null}
 */
function resolvePartitionServiceByPartitionId(partitionServices, partitionId) {
  if (
    !partitionServices ||
    !partitionId ||
    typeof partitionServices.values !== LOCAL_STR_FUNCTION
  ) {
    return null;
  }
  for (const service of partitionServices.values()) {
    if (service && service.partitionId === partitionId) {
      return service;
    }
  }
  return null;
}

function readOptionalDiagnosticsReport(component) {
  return component?.getDiagnosticsReport ? component.getDiagnosticsReport() : null;
}

function readOptionalCdcSubscriptionStatus(owner) {
  return owner?.getCdcSubscriptionStatus ?
    owner.getCdcSubscriptionStatus() :
    null;
}

/**
 * Create a diagnostics provider for unified lifecycle owners.
 * @param {Object} owner
 * @return {Function}
 */
function createServiceDiagnosticsProvider(owner) {
  const resourceDiagnosticsSampler = new ResourceDiagnosticsSampler({
    nodeId: owner?.nodeId || null,
    owner,
  });

  return () => {
    const lifecycleManager = owner?.serviceLifecycleManager || null;
    const reconciler = owner?.serviceReconciler || null;
    const lifecycleDiagnostics = readOptionalDiagnosticsReport(lifecycleManager);
    const reconcilerDiagnostics = readOptionalDiagnosticsReport(reconciler);
    const resourceDiagnostics = resourceDiagnosticsSampler.getReport();
    const cdcSubscriptionStatus = readOptionalCdcSubscriptionStatus(owner);

    if (
      !lifecycleDiagnostics &&
      !reconcilerDiagnostics &&
      !resourceDiagnostics &&
      !cdcSubscriptionStatus
    ) {
      return null;
    }

    return {
      lifecycle: lifecycleDiagnostics,
      reconciler: reconcilerDiagnostics,
      resources: resourceDiagnostics,
      lastPlacementDecision: owner?.rebalanceCoordinator?.replicaPlacementOwner
        ?.lastPlacementDecision ?? null,
      cdcSubscriptionStatus,
    };
  };
}

/**
 * Create admin API and startup-owned live query wiring.
 * @param {Object} options
 * @return {{adminAPI: AdminWebSocketAPI, liveQueryWiring: Object}}
 */
function createAdminAPIWithLiveQuery(options) {
  const liveQueryWiring = createLiveQueryStartupWiring({
    nodeId: options.nodeId,
    systemTableCache: options.systemTableCache,
    sqlQueryEngine: options.sqlQueryEngine || null,
    partitionServicesProvider: options.partitionServicesProvider,
    messageRouter: options.messageRouter,
  });
  const liveQueryManager = assertCritical(
    liveQueryWiring.liveQueryManager,
    ENTRYPOINT_ERROR_MSG.LIVE_QUERY_MANAGER_REQUIRED,
  );

  const adminAPI = new AdminWebSocketAPI({
    nodeId: options.nodeId,
    systemTableCache: options.systemTableCache,
    cacheMutationTarget: options.cacheMutationTarget || null,
    sqlQueryEngine: options.sqlQueryEngine || null,
    cdcIntegrationService: options.cdcIntegrationService || null,
    messageRouter: options.messageRouter || null,
    serviceDiagnosticsProvider: options.serviceDiagnosticsProvider || null,
    transactionTelemetryAnswerBuilder: options.transactionTelemetryAnswerBuilder,
    callCellTelemetryAnswerBuilder: options.callCellTelemetryAnswerBuilder,
    controlPlaneReadinessService:
      options.controlPlaneReadinessService || null,
    heartbeatService: options.heartbeatService || null,
    startupRecoveryCoordinator: options.startupRecoveryCoordinator || null,
    bootstrapReadinessState: options.bootstrapReadinessState || null,
    partitionServicesProvider:
      typeof options.partitionServicesProvider === 'function' ?
        options.partitionServicesProvider :
        null,
    adminOwnerProviders: options.adminOwnerProviders,
    liveQueryManager,
  });

  return {
    adminAPI,
    liveQueryWiring,
  };
}

/**
 * Wire readiness transition diagnostics for one startup branch.
 * @param {Object} readinessState
 * @param {Object} logger
 * @param {string} nodeId
 */
function wireReadinessStateDiagnostics(readinessState, logger, nodeId) {
  readinessState.on(READINESS_EVENT.TRANSITION, (transition) => {
    logger.info(ENTRYPOINT_LOG_MSG.READINESS_TRANSITION, {
      nodeId,
      previousState: transition.previousState,
      previousReady: transition.previousReady,
      state: transition.state,
      ready: transition.ready,
      reasons: transition.reasons,
      timestamp: transition.timestamp,
    });
  });
  readinessState.on(READINESS_EVENT.BLOCKED_DURATION, (event) => {
    logger.info(ENTRYPOINT_LOG_MSG.READINESS_BLOCKED_DURATION, {
      nodeId,
      reason: event.reason,
      durationMs: event.durationMs,
      totalDurationMs: event.totalDurationMs,
      timestamp: event.timestamp,
    });
  });
}

/**
 * Create a readiness owner with shared entrypoint diagnostics wiring.
 * @param {Object} logger
 * @param {string} nodeId
 * @return {LifecycleController}
 */
function createReadinessStateWithDiagnostics(logger, nodeId) {
  const readinessState = new LifecycleController();
  wireReadinessStateDiagnostics(readinessState, logger, nodeId);
  return readinessState;
}

/**
 * Emit one runtime handoff snapshot after bootstrap or join startup.
 * @param {Object} options
 */
function reportStartupRuntimeHandoff(options) {
  if (!options?.logger || typeof options.logger.info !== LOCAL_STR_FUNCTION) {
    return;
  }
  options.logger.info(ENTRYPOINT_LOG_MSG.STARTUP_RUNTIME_HANDOFF, {
    nodeId: options.nodeId,
    startupBranch: options.startupBranch,
    // The startup branch's owner (nodeJoiningService or bootstrapService,
    // lagrange-runtime-startup.js) owns the phase; no owner is STATE_ABSENT.
    startupPhase: readStateField(options.startupOwner?.phase),
    bootstrapApiHasSqlQueryEngine:
      Boolean(options.bootstrapAPI?.sqlQueryEngine),
    bootstrapApiHasMessageRouter:
      Boolean(options.bootstrapAPI?.messageRouter),
    bootstrapApiHasStartupRecoveryCoordinator:
      Boolean(options.bootstrapAPI?.startupRecoveryCoordinator),
    adminRuntimeStarted: Boolean(options.adminRuntime?.adminAPI),
    adminPort: options.adminRuntime?.adminPort ?? null,
  });
}

/**
 * Hydrate runtime-owned service references into an initialized BootstrapAPI.
 * @param {Object} options
 */
function hydrateBootstrapApiRuntime(options) {
  options.bootstrapAPI.systemTableCache = options.systemTableCache;
  options.bootstrapAPI.messageGroupServices = options.messageGroupServices;
  options.bootstrapAPI.partitionServices = options.partitionServices;
  options.bootstrapAPI.replicaHandler = options.replicaHandler;
  options.bootstrapAPI.epochManager = options.epochManager;
  options.bootstrapAPI.messageRouter = options.messageRouter;
  if (options.cdcIntegrationService) {
    options.bootstrapAPI.setCdcIntegrationService(
      options.cdcIntegrationService,
    );
  }
  if (options.controlPlaneReadinessService) {
    options.bootstrapAPI.controlPlaneReadinessService =
      options.controlPlaneReadinessService;
  }
  if (Object.hasOwn(options, LOCAL_STR_STARTUPRECOVERYCOORDINATOR)) {
    options.bootstrapAPI.startupRecoveryCoordinator =
      options.startupRecoveryCoordinator || null;
  }
}

/**
 * Resolve read/write system cache handles from one message-group map.
 * @param {Map} messageGroupServices
 * @return {{systemTableCache: Object|null, cacheMutationTarget: Object|null}}
 */
function resolveSystemCacheHandles(messageGroupServices) {
  let systemTableCache = null;
  let cacheMutationTarget = null;
  if (
    !messageGroupServices ||
    typeof messageGroupServices.values !== LOCAL_STR_FUNCTION
  ) {
    return {systemTableCache, cacheMutationTarget};
  }

  for (const messageGroupService of messageGroupServices.values()) {
    if (messageGroupService.getReadOnlyCache) {
      systemTableCache = messageGroupService.getReadOnlyCache();
    } else if (messageGroupService.systemTableCache) {
      systemTableCache = messageGroupService.systemTableCache;
    }
    if (messageGroupService.getWritableCache) {
      cacheMutationTarget = messageGroupService.getWritableCache();
    } else if (messageGroupService.systemTableCache) {
      cacheMutationTarget = messageGroupService.systemTableCache;
    }
    break;
  }

  return {systemTableCache, cacheMutationTarget};
}

/**
 * Attach split-completion stabilization reset wiring for child partitions.
 * @param {Object} options
 */
function wireSplitCompletionStabilizationReset(options) {
  options.partitionSplitMergeManager.on(
    SPLIT_MERGE_EVENT.SPLIT_COMPLETED,
    (result) => {
      const childPartitionIds = [
        result?.leftPartition?.partitionId,
        result?.rightPartition?.partitionId,
      ].filter(Boolean);
      for (const childPartitionId of childPartitionIds) {
        const partitionService =
          resolvePartitionServiceByPartitionId(
            options.partitionServices,
            childPartitionId,
          );
        if (!partitionService?.rebalancer) {
          continue;
        }
        partitionService.rebalancer.recordStateChange(
          STABILIZATION_RESET_TRIGGER.SPLIT_COMPLETED,
        );
      }
    },
  );
}

/**
 * Create SQL query engine plus split manager composition.
 * @param {Object} options
 * @return {Promise<{sqlQueryEngine: Object|null, detachMigrationRecovery: Function}>}
 */
async function createSqlRuntimeComposition(options) {
  if (!options.messageRouter) {
    throw createApplicationDatabaseError(
      APPLICATION_DATABASE_ERROR_CODE.SQL_CORE_UNAVAILABLE,
      APPLICATION_DATABASE_ERROR_MSG.SQL_CORE_UNAVAILABLE,
      {operation: LOCAL_STR_STARTUP},
    );
  }

  let sqlQueryEngine = null;
  let detachMigrationRecovery = () => {};
  try {
  // Literal specifier so esbuild bundles this into the SEA build; a
    // const-variable specifier is left as a runtime lookup that cannot resolve
    // inside the single executable (see src/sea-entry.js).
    const {SQLQueryEngine} = await import('./query/sql-query-engine.js');
    const wasmExecutor = createSqlCallbackWasmExecutor();
    sqlQueryEngine = new SQLQueryEngine({
      systemCache: options.systemTableCache,
      messageRouter: options.messageRouter,
      cdcIntegrationService: options.owner.cdcIntegrationService,
      nodeId: options.nodeId,
      dataDir: options.dataDir || null,
      rebalanceCoordinator: options.owner.rebalanceCoordinator,
      controlPlaneReadinessService:
      resolveOwnerControlPlaneReadinessService(options.owner),
      partitionServicesProvider: () => options.partitionServices,
      runtimeDriverRegistry: options.owner.runtimeDriverRegistry,
      serviceRuntimeLifecycle: options.owner.serviceRuntimeLifecycle,
      wasmExecutor,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });

    wireMigrationWorkflowOwners({
      sqlCore: sqlQueryEngine,
      systemTableCache: options.systemTableCache,
      logger: options.logger,
      now: () => Date.now(),
    });

    // Literal specifier so esbuild bundles this into the SEA build (see above).
    const {PartitionSplitMergeManager} =
    await import('./partition/partition-split-merge-manager.js');
    const managedMergeWorkflow = new ManagedMergeWorkflow({
      nodeId: options.nodeId,
      topologyAdapter: new ManagedMergeTopologyAdapter({
        sqlQueryEngine,
      }),
    });
    // Source-partition merge executors reach the workflow owner through the
    // engine handle, mirroring engine.managedSplitWorkflow.
    sqlQueryEngine.managedMergeWorkflow = managedMergeWorkflow;
    const partitionSplitMergeManager = new PartitionSplitMergeManager({
      nodeId: options.nodeId,
      messageRouter: options.messageRouter,
      tablePolicyService: options.owner.tablePolicyService,
      listPartitions: () => sqlQueryEngine.listManagedSplitPartitions(),
      listOutstandingSplitProposals: () =>
        sqlQueryEngine.listOutstandingManagedSplitProposals(),
      getPartitionMetrics: createManagedSplitMetricsProvider({
        partitionServices: options.partitionServices,
        trafficWindowMs: ConfigurationManager.getInstance().get(
          CONFIG_KEY.PARTITION_TRAFFIC_WINDOW_MS,
        ),
        evaluationIntervalMs: ConfigurationManager.getInstance().get(
          CONFIG_KEY.PARTITION_EVALUATION_INTERVAL_MS,
        ),
      }),
      executeSplitCandidate: (partitionId, executionOptions) =>
        sqlQueryEngine.executeManagedSplit(partitionId, executionOptions),
      executeMergeCandidate: (candidate, executionOptions) =>
        managedMergeWorkflow.execute(candidate, executionOptions),
      storageAdmissionService:
      options.owner.rebalanceCoordinator?.storageAdmissionService ||
      null,
      storageAccountingService:
      options.owner.rebalanceCoordinator?.storageAccountingService ||
      null,
    });
    sqlQueryEngine.setPartitionSplitMergeManager(partitionSplitMergeManager);
    // SPLIT_COMPLETED is a terminal signal: the workflow owner emits it
    // after the durable transition clears, and the manager re-emits it so
    // the stabilization reset (and any other listener) observes exactly
    // one completion per landed split.
    if (sqlQueryEngine.managedSplitWorkflow) {
      sqlQueryEngine.managedSplitWorkflow.splitCompletionListener =
      (result) => {
        partitionSplitMergeManager.emit(
          SPLIT_MERGE_EVENT.SPLIT_COMPLETED,
          result,
        );
      };
    }
    wireSplitCompletionStabilizationReset({
      partitionSplitMergeManager,
      partitionServices: options.partitionServices,
    });

    detachMigrationRecovery = wireMigrationRecoveryOnLeaderElection({
      sqlQueryEngine,
      replicaConsensusEvents: replicaConsensusEventsOf(options.owner.replicaHandler),
      logger: options.logger,
    });
    const applicationDatabaseRuntime =
    createBoundApplicationDatabaseRuntime(sqlQueryEngine);

    return {
      applicationDatabaseRuntime,
      sqlQueryEngine,
      detachMigrationRecovery,
    };
  } catch (error) {
    const cleanupErrors = [];
    try {
      detachMigrationRecovery();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    try {
      await sqlQueryEngine?.shutdown?.();
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError);
    }
    if (cleanupErrors.length > 0) {
      options.logger?.warn?.(SQL_RUNTIME_CLEANUP_FAILURE, {
        acquisitionError: error.message,
        cleanupErrors: cleanupErrors.map((cleanupError) =>
          cleanupError.message),
      });
    }
    throw error;
  }
}

/**
 * The provisional early-admin SQL surface is retired: full admin must not
 * exist until canonical startup authority, infrastructure join, and
 * transaction recovery have all completed. Retained as a trivial accessor
 * for the runtime barrel re-export and external callers that probed the
 * former lever.
 * @return {boolean}
 */
function isEarlyAdminSqlEngineEnabled() {
  return false;
}

/**
 * Build a provisional SQL engine for the EARLY admin runtime from the join/
 * bootstrap surface handed to `onLocalAdminRuntimeReady`. Returns null (no
 * engine) when the runtime cannot yet support an engine, preserving the existing
 * `sqlQueryEngine: null` behaviour exactly in that case.
 *
 * The engine's inputs (messageRouter / systemTableCache / partitionServices /
 * owner sub-services) are the node's stable single instances, already wired by
 * `initializeJoinInfrastructure()` before this surface fires, so the engine
 * reads the same cache the rest of the runtime later observes. It is built with
 * the same inert flags as the authoritative path (no migration auto-wire, no
 * auto-started distributed-transaction recovery). Its only background work is
 * the per-engine migration-recovery trigger (`wireMigrationRecoveryOnLeaderElection`,
 * a leader-election handler + empty-on-a-fresh-joiner recovery pass) and its own
 * query/transaction sub-services — all per-engine and all released by
 * `shutdownEarlyAdminSqlRuntime` (detach + `engine.shutdown()`), so none of it
 * outlives the early engine or touches the authoritative engine's shared state.
 *
 * @param {Object|null} runtime - The onLocalAdminRuntimeReady surface.
 * @return {Promise<{sqlQueryEngine: Object|null,
 *   detachMigrationRecovery: Function}|null>}
 */
async function startEarlyAdminSqlRuntime(runtime) {
  if (isEarlyAdminSqlEngineEnabled() !== true) {
    return null;
  }
  if (!runtime || !runtime.messageRouter || !runtime.owner) {
    return null;
  }
  return createSqlRuntimeComposition({
    nodeId: runtime.nodeId,
    systemTableCache: runtime.systemTableCache,
    messageRouter: runtime.messageRouter,
    owner: runtime.owner,
    partitionServices: runtime.partitionServices,
    logger: runtime.owner?.logger || null,
  });
}

/**
 * Dispose a provisional early-admin SQL runtime once the authoritative engine
 * has replaced it on the admin runtime. Only the early engine's own per-engine
 * sub-services are torn down (`shutdown()` touches queryExecutor /
 * transactionCoordinator / tableCreationService only) — the shared cache,
 * router, and owner services are left intact for the authoritative engine.
 *
 * @param {{sqlQueryEngine: Object|null,
 *   detachMigrationRecovery: Function}|null} earlyRuntime
 * @return {Promise<void>}
 */
async function shutdownEarlyAdminSqlRuntime(earlyRuntime) {
  if (!earlyRuntime) {
    return;
  }
  if (typeof earlyRuntime.detachMigrationRecovery === LOCAL_STR_FUNCTION) {
    try {
      earlyRuntime.detachMigrationRecovery();
    } catch {
      // best-effort detach; a missing/late owner must not block startup
    }
  }
  const engine = earlyRuntime.sqlQueryEngine;
  if (engine && typeof engine.shutdown === LOCAL_STR_FUNCTION) {
    try {
      await engine.shutdown();
    } catch {
      // best-effort shutdown; the authoritative engine already owns admin
    }
  }
}

/**
 * The authoritative owners the admin owner operations invoke, resolved at
 * call time: several are created after the admin API starts.
 * @param {Object} options - Admin runtime composition options.
 * @return {Object} Owner providers.
 */
function buildAdminOwnerProviders(options) {
  return {
    getDynamicConfigService: () =>
      options.dynamicConfigWiring?.dynamicConfigService || null,
    getTablePolicyService: () => options.owner?.tablePolicyService || null,
    getNodesOwner: () =>
      options.owner?.systemMetadataOwners?.nodesOwner || null,
    getServiceDefinitionsOwner: () =>
      options.owner?.systemMetadataOwners?.serviceDefinitionsOwner || null,
    getLogsOwner: () => options.owner?.systemMetadataOwners?.logsOwner || null,
    submitLocalDrainIntent: (drainOptions) => submitLocalNodeDrainIntent({
      membershipLifecycleController:
        options.membershipLifecycleController || null,
      bootstrapAPI: options.bootstrapAPI,
    }, drainOptions),
  };
}

/**
 * Start admin plus live query startup composition.
 * @param {Object} options
 * @return {Promise<{adminAPI: Object, liveQueryWiring: Object, adminPort: number}>}
 */
async function startAdminRuntimeComposition(options) {
  const adminStartup = createAdminAPIWithLiveQuery({
    nodeId: options.nodeId,
    systemTableCache: options.systemTableCache,
    cacheMutationTarget:
      options.cacheMutationTarget || options.systemTableCache,
    sqlQueryEngine: options.sqlQueryEngine || null,
    cdcIntegrationService: options.owner.cdcIntegrationService,
    messageRouter: options.messageRouter,
    serviceDiagnosticsProvider:
      createServiceDiagnosticsProvider(options.owner),
    // The boot incarnation comes from its durable owner, the startup's
    // reservation; never from a cached nodes row.
    transactionTelemetryAnswerBuilder: createTransactionTelemetryAnswerBuilder({
      nodeId: options.nodeId,
      bootIncarnation: options.bootIncarnation,
    }),
    callCellTelemetryAnswerBuilder: createCallCellTelemetryAnswerBuilder({
      nodeId: options.nodeId,
      bootIncarnation: options.bootIncarnation,
    }),
    controlPlaneReadinessService:
      resolveOwnerControlPlaneReadinessService(options.owner),
    heartbeatService: options.owner.heartbeatService,
    startupRecoveryCoordinator:
      options.owner.rebalanceCoordinator?.startupRecoveryCoordinator || null,
    bootstrapReadinessState:
      options.owner.bootstrapReadinessState || null,
    partitionServicesProvider: () => options.partitionServices,
    adminOwnerProviders: buildAdminOwnerProviders(options),
  });
  const adminAPI = adminStartup.adminAPI;
  const liveQueryWiring = adminStartup.liveQueryWiring;
  const configurationManager = ConfigurationManager.getInstance();
  const adminPort =
    configurationManager.get(CONFIG_KEY.ADMIN_WEBSOCKET_PORT) ??
    ADMIN_DEFAULT.WEBSOCKET_PORT;
  const adminHost =
    configurationManager.get(CONFIG_KEY.ADMIN_WEBSOCKET_HOST) ??
    ADMIN_DEFAULT.HOST;
  const allowInsecureExternalBind =
    configurationManager.get(CONFIG_KEY.ADMIN_ALLOW_INSECURE_EXTERNAL_BIND) ===
    true;
  try {
    await adminAPI.initialize(adminPort, {
      host: adminHost,
      allowInsecureExternalBind,
    });
  } catch (error) {
    await shutdownAdminRuntimeComposition({adminAPI, liveQueryWiring})
      .catch(() => undefined);
    throw error;
  }
  const logger = options.owner?.logger;
  if (logger && typeof logger.info === LOCAL_STR_FUNCTION) {
    logger.info(ENTRYPOINT_LOG_MSG.ADMIN_RUNTIME_STARTED, {
      nodeId: options.nodeId,
      adminPort,
      hasSqlQueryEngine: Boolean(options.sqlQueryEngine),
      hasMessageRouter: Boolean(options.messageRouter),
      partitionServiceCount: Number.isFinite(options.partitionServices?.size) ?
        options.partitionServices.size :
        null,
    });
  }
  return {
    nodeId: options.nodeId,
    adminAPI,
    liveQueryWiring,
    adminPort,
  };
}

/**
 * Shut down admin plus live query startup composition.
 * @param {Object|null} adminRuntime
 * @return {Promise<void>}
 */
async function shutdownAdminRuntimeComposition(adminRuntime) {
  if (!adminRuntime) {
    return;
  }
  if (typeof adminRuntime.adminAPI?.shutdown === LOCAL_STR_FUNCTION) {
    await adminRuntime.adminAPI.shutdown();
  }
  if (typeof adminRuntime.liveQueryWiring?.shutdown === LOCAL_STR_FUNCTION) {
    await adminRuntime.liveQueryWiring.shutdown();
  }
}

export {
  createServiceDiagnosticsProvider,
  createReadinessStateWithDiagnostics,
  createSqlRuntimeComposition,
  hydrateBootstrapApiRuntime,
  isEarlyAdminSqlEngineEnabled,
  resolveSystemCacheHandles,
  reportStartupRuntimeHandoff,
  shutdownAdminRuntimeComposition,
  shutdownEarlyAdminSqlRuntime,
  startAdminRuntimeComposition,
  startEarlyAdminSqlRuntime,
};

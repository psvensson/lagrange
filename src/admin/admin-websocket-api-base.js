import {ADMIN_WEBSOCKET_API_SHARED} from './admin-websocket-api-shared.js';
import {
  ADMIN_WEBSOCKET_TEST_RUN_ROUTE_METHODS,
} from './admin-websocket-test-run-route-methods.js';
import {
  ADMIN_WEBSOCKET_LIFECYCLE_STATE,
} from './admin-websocket-lifecycle-state.js';
import {
  AdminOwnerOperations,
  registerAdminOwnerOperationRoutes,
} from './admin-owner-operations.js';
import {
  normalizeKnownNodeBootIncarnation,
} from '../control-plane/control-plane-error-classification.js';

const LOCAL_STR_SYSTEM_TABLE_CACHE_NOT_INITIALIZED = 'System table cache not initialized';

const {
  ADMIN_CACHE_DUMP,
  ADMIN_CLIENT,
  ADMIN_CONFIG_KEY,
  ADMIN_DEFAULT,
  ADMIN_ERROR_MESSAGE,
  ADMIN_LOCAL_DISPATCH,
  ADMIN_LOG_MSG,
  ADMIN_LOOPBACK_HOSTS,
  ADMIN_ROUTE,
  ADMIN_SERVICE_OPERATION,
  ADMIN_STATUS,
  ADMIN_STREAM_LANE_DEFAULT,
  ADMIN_STREAM_LANE_LOAD,
  ADMIN_STREAM_LANE_PROBE,
  ADMIN_STREAM_LANE_SNAPSHOT,
  ADMIN_SUBSYSTEM,
  AdminControlSnapshot,
  AdminDebugHandlers,
  AdminPreflightSnapshot,
  AdminServiceDiscovery,
  AdminTestRunService,
  CACHE_DUMP_TABLES,
  CONTROL_PLANE_WORKLOAD_CLASS,
  ConfigurationManager,
  ControlPlaneSnapshotOwner,
  DebugMetadataStore,
  ERRNO,
  ErrorCode,
  Fastify,
  LOAD_LANE_QUERY_TIMEOUT_CAP_MS,
  LOAD_LANE_READINESS_CACHE_MAX_AGE_MS,
  LOAD_LANE_TABLE_ADMISSION_CACHE_MAX_AGE_MS,
  LoggingService,
  META_SERVICE_ID,
  MessageType,
  PressureGovernor,
  TRANSPORT_EVENT,
  TraceCollector,
  WASM_SERVICE_PROTOCOL,
  buildControlPlaneWorkloadProfile,
  createAdminOperationError,
  getRegisteredControlPlaneSystemTableGateway,
  resolveSqlEngineControlPlaneReadinessService,
  websocket,
} = ADMIN_WEBSOCKET_API_SHARED;

const ADMIN_FIELD = Object.freeze({
  LOCAL_DUMP_HANDLER: 'executeLocalCacheDumpEnvelope',
  LIVE_MAP: 'liveQueryMap',
  MUTATION_TARGET: 'cacheMutationTarget',
  NOTIFICATION_LISTENER: 'cacheChangeListener',
  PREFLIGHT_FRESHNESS: 'buildPreflightCacheFreshnessSummary',
  READINESS_LIMIT_MS: 'loadLaneReadinessCacheMaxAgeMs',
  REPAIR_HOOK: 'ensureAuthoritativeDiscoveryCacheRepair',
  REQUEST_CONTEXT: 'query',
  STORAGE_VIEW: 'systemTableCache',
  SUBSCRIBE_CHANGES: 'subscribeToCacheNotifications',
  TABLE_ADMISSION_LIMIT_MS: 'loadLaneTableAdmissionCacheMaxAgeMs',
  TABLE_ADMISSION_VIEW: 'loadLaneTableAdmissionCache',
});
const ADMIN_LOAD_LANE_READINESS_LIMIT_MS =
  LOAD_LANE_READINESS_CACHE_MAX_AGE_MS;
const ADMIN_LOAD_LANE_TABLE_ADMISSION_LIMIT_MS =
  LOAD_LANE_TABLE_ADMISSION_CACHE_MAX_AGE_MS;

function assertAdminBindAllowed(shouldListen, listenHost, options) {
  if (
    shouldListen &&
    !ADMIN_LOOPBACK_HOSTS.has(listenHost) &&
    options.allowInsecureExternalBind !== true
  ) {
    throw new Error(
      ADMIN_ERROR_MESSAGE.EXTERNAL_BIND_REQUIRES_EXPLICIT_TRUST,
    );
  }
}

async function startAdminListener(api, shouldListen, listenPort, listenHost) {
  if (!shouldListen) {
    await api.fastify.ready();
    api.listening = false;
    return;
  }
  try {
    await api.fastify.listen({port: listenPort, host: listenHost});
    api.listening = true;
  } catch (error) {
    if (
      error &&
      (error.code === ERRNO.EPERM || error.code === ERRNO.EACCES)
    ) {
      await api.fastify.ready();
      api.listening = false;
      return;
    }
    if (error?.code === ERRNO.EADDRINUSE) {
      // Startup join retry treats a still-draining prior listener as transient.
      error.retryable = true;
    }
    throw error;
  }
}
const ADMIN_SERVICE_ENVELOPE_HANDLER = Object.freeze({
  [ADMIN_SERVICE_OPERATION.EXECUTE_QUERY]: async (api, payload, context) => ({
    queryResult: await api.executeLocalQueryEnvelope(payload, context),
  }),
  [ADMIN_SERVICE_OPERATION.GET_CACHE_DUMP]: (api) => ({
    cacheDump: api[ADMIN_FIELD.LOCAL_DUMP_HANDLER](),
  }),
});

class AdminWebSocketAPIBase {
  constructor(options = {}) {
    this[ADMIN_FIELD.STORAGE_VIEW] =
      options[ADMIN_FIELD.STORAGE_VIEW] || null;
    this[ADMIN_FIELD.MUTATION_TARGET] =
      options[ADMIN_FIELD.MUTATION_TARGET] || null;
    this.sqlQueryEngine = options.sqlQueryEngine || null;
    this.controlPlaneSystemTableGateway =
      options.controlPlaneSystemTableGateway ||
      getRegisteredControlPlaneSystemTableGateway() ||
      null;
    this.messageRouter = options.messageRouter || null;
    this.nodeId = options.nodeId || ADMIN_DEFAULT.NODE_ID;
    this.bootIncarnation =
      normalizeKnownNodeBootIncarnation(options.bootIncarnation);
    this.ingressServiceId =
      typeof options.ingressServiceId === 'string' &&
      options.ingressServiceId.length > 0 ?
        options.ingressServiceId :
        META_SERVICE_ID.ADMIN_META;
    this.ingressProtocol =
      typeof options.ingressProtocol === 'string' &&
      options.ingressProtocol.length > 0 ?
        options.ingressProtocol :
        WASM_SERVICE_PROTOCOL.WEBSOCKET;
    this.enforcementMode =
      options.enforcementMode || ADMIN_DEFAULT.ENFORCEMENT_MODE;
    this.nowFn = options.nowFn || (() => Date.now());
    this.testRunService = options.testRunService || new AdminTestRunService();
    this.debugMetadataStore =
      options.debugMetadataStore ||
      new DebugMetadataStore({
        getControlPlaneSystemTableGateway: () =>
          this.resolveControlPlaneSystemTableGateway(),
      });
    this.ownerOperations = new AdminOwnerOperations(
      options.adminOwnerProviders, this.nodeId);
    this.debugDapRouter = options.debugDapRouter || null;
    this.traceCollector = options.traceCollector || new TraceCollector();
    this.serviceDispatcher =
      options.serviceDispatcher || this.createLocalServiceDispatcher();
    this.serviceDiagnosticsProvider =
      options.serviceDiagnosticsProvider || null;
    // Bound by the composition with the durable boot incarnation
    // (admin-transaction-telemetry-answer.js, admin-call-cell-telemetry-answer.js).
    this.transactionTelemetryAnswerBuilder = options.transactionTelemetryAnswerBuilder;
    this.callCellTelemetryAnswerBuilder = options.callCellTelemetryAnswerBuilder;
    this.partitionServicesProvider =
      typeof options.partitionServicesProvider === 'function' ?
        options.partitionServicesProvider :
        null;
    this.partitionServices =
      options.partitionServices instanceof Map ?
        options.partitionServices :
        null;
    this.liveQueryManager = options.liveQueryManager || null;
    this.cdcIntegrationService = options.cdcIntegrationService || null;
    this.controlPlaneReadinessService =
      options.controlPlaneReadinessService ||
      resolveSqlEngineControlPlaneReadinessService(this.sqlQueryEngine) ||
      null;
    this.heartbeatService = options.heartbeatService || null;
    this[ADMIN_FIELD.READINESS_LIMIT_MS] =
      Number.isFinite(options[ADMIN_FIELD.READINESS_LIMIT_MS]) &&
      options[ADMIN_FIELD.READINESS_LIMIT_MS] > 0 ?
        Math.floor(options[ADMIN_FIELD.READINESS_LIMIT_MS]) :
        ADMIN_LOAD_LANE_READINESS_LIMIT_MS;
    this[ADMIN_FIELD.TABLE_ADMISSION_LIMIT_MS] =
      Number.isFinite(options[ADMIN_FIELD.TABLE_ADMISSION_LIMIT_MS]) &&
      options[ADMIN_FIELD.TABLE_ADMISSION_LIMIT_MS] > 0 ?
        Math.floor(options[ADMIN_FIELD.TABLE_ADMISSION_LIMIT_MS]) :
        Math.min(
          this[ADMIN_FIELD.READINESS_LIMIT_MS],
          ADMIN_LOAD_LANE_TABLE_ADMISSION_LIMIT_MS,
        );
    this.loadLaneQueryTimeoutCapMs =
      Number.isFinite(options.loadLaneQueryTimeoutCapMs) &&
      options.loadLaneQueryTimeoutCapMs > 0 ?
        Math.floor(options.loadLaneQueryTimeoutCapMs) :
        LOAD_LANE_QUERY_TIMEOUT_CAP_MS;
    this[ADMIN_FIELD.TABLE_ADMISSION_VIEW] = new Map();
    this.enableAdminStream = options.enableAdminStream !== false;
    const config = ConfigurationManager.getInstance();
    this.port = ADMIN_DEFAULT.WEBSOCKET_PORT;
    this.queryTimeoutMs =
      config.get(ADMIN_CONFIG_KEY.QUERY_TIMEOUT_MS) ||
      ADMIN_DEFAULT.QUERY_TIMEOUT_MS;
    this.logger = this.initLogger();
    this.fastify = null;
    this.initialized = false;
    this.listening = false;
    this.lifecycleState = ADMIN_WEBSOCKET_LIFECYCLE_STATE.CREATED;
    this.lifecycleTransitionTail = Promise.resolve();
    this.clients = new Set();
    this[ADMIN_FIELD.NOTIFICATION_LISTENER] =
      (tableName, operation, record) => {
        this.broadcastCDCEvent(tableName, operation, record);
      };
    this.controlSnapshot = new AdminControlSnapshot({
      [ADMIN_FIELD.STORAGE_VIEW]: this[ADMIN_FIELD.STORAGE_VIEW],
      nodeId: this.nodeId,
      logger: this.logger,
      [ADMIN_FIELD.MUTATION_TARGET]: this[ADMIN_FIELD.MUTATION_TARGET],
      sqlQueryEngine: this.sqlQueryEngine,
      messageRouter: this.messageRouter,
      cdcIntegrationService: this.cdcIntegrationService,
      controlPlaneSystemTableGateway: this.controlPlaneSystemTableGateway,
      controlPlaneReadinessService: this.controlPlaneReadinessService,
      startupRecoveryCoordinator: options.startupRecoveryCoordinator || null,
      bootstrapReadinessState: options.bootstrapReadinessState || null,
      heartbeatService: this.heartbeatService,
      [ADMIN_FIELD.REPAIR_HOOK]: (opts) =>
        this.serviceDiscovery?.[ADMIN_FIELD.REPAIR_HOOK](opts),
      resolveLocalPartitionServices: () =>
        this.serviceDiscovery.resolveLocalPartitionServices(),
      nowFn: this.nowFn,
    });
    this.preflightSnapshot = new AdminPreflightSnapshot({
      [ADMIN_FIELD.STORAGE_VIEW]: this[ADMIN_FIELD.STORAGE_VIEW],
      nodeId: this.nodeId,
      logger: this.logger,
      messageRouter: this.messageRouter,
      [ADMIN_FIELD.MUTATION_TARGET]: this[ADMIN_FIELD.MUTATION_TARGET],
      sqlQueryEngine: this.sqlQueryEngine,
      buildLocalServiceDiscoverySnapshot: (opts) =>
        this.serviceDiscovery.buildLocalServiceDiscoverySnapshot(opts),
      [ADMIN_FIELD.REPAIR_HOOK]: (opts) =>
        this.serviceDiscovery[ADMIN_FIELD.REPAIR_HOOK](opts),
      buildControlPlaneDiagnosticsSnapshot: () =>
        this.controlSnapshot.buildControlPlaneDiagnosticsSnapshot(),
    });
    this.serviceDiscovery = new AdminServiceDiscovery({
      [ADMIN_FIELD.STORAGE_VIEW]: this[ADMIN_FIELD.STORAGE_VIEW],
      nodeId: this.nodeId,
      logger: this.logger,
      [ADMIN_FIELD.MUTATION_TARGET]: this[ADMIN_FIELD.MUTATION_TARGET],
      controlPlaneSystemTableGateway: this.controlPlaneSystemTableGateway,
      cdcIntegrationService: this.cdcIntegrationService,
      partitionServicesProvider: this.partitionServicesProvider,
      partitionServices: this.partitionServices,
      sqlQueryEngine: this.sqlQueryEngine,
      [ADMIN_FIELD.PREFLIGHT_FRESHNESS]: (opts) =>
        this.preflightSnapshot[ADMIN_FIELD.PREFLIGHT_FRESHNESS](opts),
      buildControlSnapshotReplicaOperationSummary: (rows, opts) =>
        this.controlSnapshot.buildControlSnapshotReplicaOperationSummary(
          rows,
          opts,
        ),
      executeSqlRequestWithTimeout: (req, timeout) =>
        this.executeSqlRequestWithTimeout(req, timeout),
      nowFn: this.nowFn,
    });

    this.controlPlaneSnapshotOwner = new ControlPlaneSnapshotOwner({
      controlSnapshot: this.controlSnapshot,
      serviceDiscovery: this.serviceDiscovery,
    });
    this.controlSnapshot.controlPlaneSnapshotOwner =
      this.controlPlaneSnapshotOwner;
    this.serviceDiscovery.controlPlaneSnapshotOwner =
      this.controlPlaneSnapshotOwner;
    this.debugHandlers = new AdminDebugHandlers({
      debugMetadataStore: this.debugMetadataStore,
      debugDapRouter: this.debugDapRouter,
      traceCollector: this.traceCollector,
      logger: this.logger,
      testRunService: this.testRunService,
    });

    this[ADMIN_FIELD.SUBSCRIBE_CHANGES]();
  }
  /**
   * The control-plane system-table gateway, resolved at call time: the
   * registered gateway may appear after the admin API starts.
   * @return {Object|null}
   */
  resolveControlPlaneSystemTableGateway() {
    this.controlPlaneSystemTableGateway =
      this.controlPlaneSystemTableGateway ||
      getRegisteredControlPlaneSystemTableGateway() ||
      this.sqlQueryEngine?.controlPlaneSystemTableGateway ||
      null;
    return this.controlPlaneSystemTableGateway;
  }
  subscribeToCacheNotifications() {
    if (
      this.lifecycleState !== ADMIN_WEBSOCKET_LIFECYCLE_STATE.STOPPING &&
      this.lifecycleState !== ADMIN_WEBSOCKET_LIFECYCLE_STATE.STOPPED &&
      this.systemTableCache &&
      typeof this.systemTableCache.onCacheChange === 'function'
    ) {
      this.systemTableCache.onCacheChange(
        this[ADMIN_FIELD.NOTIFICATION_LISTENER],
      );
    }
  }
  unsubscribeFromCacheNotifications() {
    if (
      this.systemTableCache &&
      typeof this.systemTableCache.offCacheChange === 'function'
    ) {
      this.systemTableCache.offCacheChange(
        this[ADMIN_FIELD.NOTIFICATION_LISTENER],
      );
    }
  }
  initLogger() {
    try {
      const loggingService = LoggingService.getInstance();
      if (loggingService.isInitialized()) {
        return loggingService.forSubsystem(ADMIN_SUBSYSTEM.WEBSOCKET_API);
      }
    } catch (_logErr) {
      // Logging service unavailable during early boot; fall back to console below.
    }
    return console;
  }
  initialize(port, options = {}) {
    const transition = this.lifecycleTransitionTail.then(() =>
      this.initializeAdminServer(port, options),
    );
    this.lifecycleTransitionTail = transition.catch(() => undefined);
    return transition;
  }
  async initializeAdminServer(port, options = {}) {
    if (this.initialized) {
      return;
    }

    this.lifecycleState = ADMIN_WEBSOCKET_LIFECYCLE_STATE.STARTING;
    this[ADMIN_FIELD.SUBSCRIBE_CHANGES]();

    const listenPort = port !== undefined ? port : this.port;
    const shouldListen = options.listen !== false;
    const listenHost = options.host || ADMIN_DEFAULT.HOST;
    try {
      assertAdminBindAllowed(shouldListen, listenHost, options);
      this.fastify = Fastify({
        logger: false,
      });
      await this.fastify.register(websocket);
      this.registerRoutes();

      await startAdminListener(this, shouldListen, listenPort, listenHost);

      this.initialized = true;
      this.lifecycleState = ADMIN_WEBSOCKET_LIFECYCLE_STATE.RUNNING;

      this.logger.info(ADMIN_LOG_MSG.STARTED, {
        port: this.listening ? listenPort : null,
        listen: this.listening,
        nodeId: this.nodeId,
      });
    } catch (error) {
      const failedFastify = this.fastify;
      this.fastify = null;
      this.initialized = false;
      this.listening = false;
      this.lifecycleState = ADMIN_WEBSOCKET_LIFECYCLE_STATE.STOPPED;
      this.unsubscribeFromCacheNotifications();
      try {
        await failedFastify?.close();
      } catch (closeError) {
        this.logger.warn(ADMIN_LOG_MSG.INITIALIZATION_CLEANUP_ERROR, {
          nodeId: this.nodeId,
          error: closeError.message,
        });
      }
      throw error;
    }
  }
  registerRoutes() {
    this.fastify.get(ADMIN_ROUTE.ROOT, async (_request, reply) => {
      return this.handleDashboardPage(reply);
    });
    this.fastify.get(ADMIN_ROUTE.TEST_DASHBOARD, async (_request, reply) => {
      return this.handleDashboardPage(reply);
    });
    this.fastify.get(ADMIN_ROUTE.HEALTH, async (_request, _reply) => {
      return {
        status: ADMIN_STATUS.HEALTHY,
        nodeId: this.nodeId,
        connectedClients: this.clients.size,
      };
    });
    this.fastify.get(
      ADMIN_ROUTE.SERVICE_DIAGNOSTICS,
      async (_request, reply) => {
        return this.handleServiceDiagnostics(reply);
      },
    );
    this.fastify.get(ADMIN_ROUTE.CDC_DIAGNOSTICS, async (_request, reply) => {
      return this.handleCdcDiagnostics(reply);
    });
    this.fastify.get(
      ADMIN_ROUTE.PARTITION_DIAGNOSTICS,
      async (request, reply) => {
        return this.handlePartitionDiagnostics(request, reply);
      },
    );
    this.fastify.get(ADMIN_ROUTE.SQL_DIAGNOSTICS, async (_request, reply) => {
      return this.handleSqlDiagnostics(reply);
    });
    this.fastify.get(ADMIN_ROUTE.TRANSACTION_DIAGNOSTICS, async (request, reply) => {
      return this.handleTransactionDiagnostics(request, reply);
    });
    this.fastify.get(ADMIN_ROUTE.CALL_CELL_DIAGNOSTICS, async (_request, reply) => {
      return this.handleCallCellDiagnostics(reply);
    });
    this.fastify.get(
      ADMIN_ROUTE.PREFLIGHT_CRITICAL_PATH_SNAPSHOT,
      async (_request, reply) => {
        return this.handlePreflightCriticalPathSnapshot(reply);
      },
    );
    this.fastify.get(ADMIN_ROUTE.CONTROL_SNAPSHOT, async (request, reply) => {
      return this.handleControlSnapshot(request, reply);
    });
    this.fastify.get(ADMIN_ROUTE.SERVICE_DISCOVERY, async (request, reply) => {
      return this.handleServiceDiscovery(request, reply);
    });
    this.fastify.get(ADMIN_ROUTE.TESTS, async (_request, reply) => {
      return this.handleListTests(reply);
    });
    this.fastify.get(ADMIN_ROUTE.TEST_RUNS, async (_request, reply) => {
      return this.handleListRuns(reply);
    });
    this.fastify.get(ADMIN_ROUTE.TEST_RUN_BY_ID, async (request, reply) => {
      return this.handleGetRun(request, reply);
    });
    this.fastify.delete(ADMIN_ROUTE.TEST_RUN_BY_ID, async (request, reply) => {
      return this.handleDeleteRun(request, reply);
    });
    this.fastify.post(ADMIN_ROUTE.TEST_RUNS, async (request, reply) => {
      return this.handleStartRun(request, reply);
    });
    this.fastify.post(ADMIN_ROUTE.TEST_RUN_STOP, async (request, reply) => {
      return this.handleStopRun(request, reply);
    });
    this.fastify.get(ADMIN_ROUTE.TEST_RUN_STREAM, async (request, reply) => {
      return this.handleRunStream(request, reply);
    });
    this.fastify.post(ADMIN_ROUTE.DEBUG_SESSIONS, async (request, reply) => {
      return this.debugHandlers.handleCreateDebugSession(request, reply);
    });
    this.fastify.get(
      ADMIN_ROUTE.DEBUG_SESSION_BY_ID,
      async (request, reply) => {
        return this.debugHandlers.handleGetDebugSession(request, reply);
      },
    );
    this.fastify.patch(
      ADMIN_ROUTE.DEBUG_SESSION_BY_ID,
      async (request, reply) => {
        return this.debugHandlers.handleUpdateDebugSession(request, reply);
      },
    );
    this.fastify.post(
      ADMIN_ROUTE.DEBUG_SESSION_ATTACH,
      async (request, reply) => {
        return this.debugHandlers.handleAttachDebugSession(request, reply);
      },
    );
    this.fastify.post(
      ADMIN_ROUTE.DEBUG_SESSION_BREAKPOINTS,
      async (request, reply) => {
        return this.debugHandlers.handleWriteDebugBreakpoints(request, reply);
      },
    );
    this.fastify.get(
      ADMIN_ROUTE.DEBUG_SESSION_BREAKPOINTS,
      async (request, reply) => {
        return this.debugHandlers.handleListDebugBreakpoints(request, reply);
      },
    );
    this.fastify.post(
      ADMIN_ROUTE.DEBUG_SESSION_SNAPSHOTS,
      async (request, reply) => {
        return this.debugHandlers.handleWriteDebugSnapshot(request, reply);
      },
    );
    this.fastify.get(
      ADMIN_ROUTE.DEBUG_SESSION_SNAPSHOTS,
      async (request, reply) => {
        return this.debugHandlers.handleListDebugSnapshots(request, reply);
      },
    );
    this.fastify.get(
      ADMIN_ROUTE.DEBUG_SNAPSHOT_BY_ID,
      async (request, reply) => {
        return this.debugHandlers.handleGetDebugSnapshot(request, reply);
      },
    );
    this.fastify.post(ADMIN_ROUTE.DEBUG_DAP_REQUEST, async (request, reply) => {
      return this.debugHandlers.handleDebugDapRequest(request, reply);
    });
    registerAdminOwnerOperationRoutes(this.fastify, this.ownerOperations);

    this.fastify.get(ADMIN_ROUTE.PLAYBACK_VIEWER, async (_request, reply) => {
      return this.debugHandlers.handlePlaybackViewerPage(reply);
    });
    this.fastify.get(ADMIN_ROUTE.OUTPUT_FILES, async (request, reply) => {
      return this.debugHandlers.handleOutputFile(request, reply);
    });

    if (this.enableAdminStream) {
      this.fastify.register(async (fastify) => {
        fastify.get(ADMIN_ROUTE.STREAM, {websocket: true}, (socket, req) => {
          this.handleConnection(socket, req);
        });
        fastify.get(
          ADMIN_ROUTE.DEBUG_TRACE_STREAM,
          {websocket: true},
          (socket, request) => {
            this.debugHandlers.handleDebugTraceConnection(socket, request);
          },
        );
      });
    }
  }
  resolveAdminClientLane(lane) {
    if (typeof lane !== 'string') {
      return ADMIN_STREAM_LANE_DEFAULT;
    }
    const normalized = lane.trim().toLowerCase();
    if (normalized.length === 0) {
      return ADMIN_STREAM_LANE_DEFAULT;
    }
    return normalized;
  }
  handleConnection(socket, request = null) {
    const lane =
      this.resolveAdminClientLane(request?.[ADMIN_FIELD.REQUEST_CONTEXT]?.lane);
    const clientId =
      `${ADMIN_CLIENT.PREFIX}${Date.now()}-` +
      `${Math.random()
        .toString(ADMIN_CLIENT.RANDOM_BASE)
        .substr(ADMIN_CLIENT.RANDOM_START, ADMIN_CLIENT.RANDOM_LENGTH)}`;

    this.logger.info(ADMIN_LOG_MSG.CLIENT_CONNECTED, {
      clientId,
      lane,
      totalClients: this.clients.size + 1,
    });
    const clientInfo = {
      id: clientId,
      lane,
      socket,
      connectedAt: Date.now(),
      [ADMIN_FIELD.LIVE_MAP]: new Map(),
    };
    this.clients.add(clientInfo);
    this.sendCacheDump(clientInfo);
    socket.on(TRANSPORT_EVENT.MESSAGE, (data) => {
      this.handleMessage(clientInfo, data);
    });
    socket.on(TRANSPORT_EVENT.CLOSE, () => {
      this.handleDisconnection(clientInfo);
    });
    socket.on(TRANSPORT_EVENT.ERROR, (error) => {
      this.logger.error(ADMIN_LOG_MSG.SOCKET_ERROR, {
        clientId,
        error: error.message,
      });
      try {
        socket.terminate();
      } catch (_err) {
        // Best-effort terminate: socket may already be destroyed.
      }
    });
  }
  handleDisconnection(clientInfo) {
    this.clients.delete(clientInfo);

    if (clientInfo.socket) {
      try {
        clientInfo.socket.terminate();
      } catch (_err) {
        // Best-effort terminate: socket may already be destroyed.
      }
    }

    if (this.liveQueryManager) {
      this.liveQueryManager.handleClientDisconnection(clientInfo.id);
    }

    this.logger.info(ADMIN_LOG_MSG.CLIENT_DISCONNECTED, {
      clientId: clientInfo.id,
      lane: this.resolveAdminClientLane(clientInfo?.lane),
      totalClients: this.clients.size,
    });
  }
  sendCacheDump(clientInfo, tables) {
    const cacheDump = this.buildValidatedCacheDump(tables);
    this.sendCacheDumpPayload(clientInfo, cacheDump);
  }
  buildValidatedCacheDump(tables) {
    const cacheDump = this.buildCacheDump(tables);
    const isEmpty = Object.values(cacheDump).every(
      (rows) => Array.isArray(rows) && rows.length === 0,
    );
    if (isEmpty) {
      throw createAdminOperationError(
        ErrorCode.INTERNAL_ERROR,
        ADMIN_ERROR_MESSAGE.SYSTEM_CACHE_EMPTY,
      );
    }
    return cacheDump;
  }
  sendCacheDumpPayload(clientInfo, cacheDump) {
    this.sendToClient(clientInfo, {
      type: MessageType.CACHE_DUMP,
      timestamp: Date.now(),
      nodeId: this.nodeId,
      data: cacheDump,
    });

    this.logger.debug(ADMIN_LOG_MSG.CACHE_DUMP_SENT, {
      clientId: clientInfo.id,
      tableCount: Object.keys(cacheDump).length,
    });
  }
  buildCacheDump(tables) {
    const targetTables = tables || CACHE_DUMP_TABLES;
    const dump = {};

    if (
      !this.systemTableCache ||
      typeof this.systemTableCache.getAll !== 'function'
    ) {
      throw new Error(LOCAL_STR_SYSTEM_TABLE_CACHE_NOT_INITIALIZED);
    }

    for (const tableName of targetTables) {
      try {
        dump[tableName] = this.systemTableCache.getAll(tableName);
      } catch (_cacheErr) {
        dump[tableName] = ADMIN_CACHE_DUMP.EMPTY;
      }
    }

    return dump;
  }
  createLocalServiceDispatcher() {
    return {
      dispatch: async (envelope, context = {}) => {
        const payload = await this.executeLocalServiceEnvelope(
          envelope,
          context,
        );
        return {
          envelope,
          target: {
            targetAddress: ADMIN_LOCAL_DISPATCH.TARGET_ADDRESS,
            targetNodeId: this.nodeId,
          },
          answer: {payload},
        };
      },
    };
  }
  async executeLocalServiceEnvelope(envelope, context = {}) {
    const operation = envelope?.operation;
    const payload = envelope?.payload || {};
    const handler = ADMIN_SERVICE_ENVELOPE_HANDLER[operation];

    if (handler) {
      return handler(this, payload, context);
    }

    throw createAdminOperationError(
      ErrorCode.INTERNAL_ERROR,
      `${ADMIN_ERROR_MESSAGE.SERVICE_DISPATCH_OPERATION_UNSUPPORTED}: ${operation}`,
    );
  }
  isLoadLaneExecution(executionContext = {}) {
    const lane = this.resolveAdminClientLane(
      executionContext?.clientInfo?.lane,
    );
    return lane === ADMIN_STREAM_LANE_LOAD;
  }
  isLocalObservationLaneExecution(executionContext = {}) {
    const lane = this.resolveAdminClientLane(
      executionContext?.clientInfo?.lane,
    );
    return (
      lane === ADMIN_STREAM_LANE_PROBE || lane === ADMIN_STREAM_LANE_SNAPSHOT
    );
  }
  evaluateLocalObservationPressure() {
    if (!this.messageRouter) {
      return null;
    }
    const workloadProfile = buildControlPlaneWorkloadProfile(
      CONTROL_PLANE_WORKLOAD_CLASS.ADMIN_DIAGNOSTIC_READ,
      {
        additionalResourceKeys: ['control-plane:admin-local-observation'],
      },
    );
    return PressureGovernor.getShared({
      nodeId: this.nodeId,
      messageRouter: this.messageRouter,
      now: this.nowFn,
    }).evaluate({
      workClass: workloadProfile.workClass,
      resourceKeys: workloadProfile.resourceKeys,
    });
  }
  resolveLocalObservationExecutionPolicy(_executionContext = {}, options = {}) {
    const forceAuthoritativeRepair = options.forceAuthoritativeRepair === true;
    if (forceAuthoritativeRepair) {
      return {
        allowAuthoritativeRepair: true,
        allowAuthoritativeReadinessRefresh: false,
        allowStaleReadinessOnCacheChange: true,
        allowAuthoritativePublishedMembershipRecovery: true,
      };
    }

    return {
      allowAuthoritativeRepair: false,
      allowAuthoritativeReadinessRefresh: false,
      allowStaleReadinessOnCacheChange: true,
      allowAuthoritativePublishedMembershipRecovery: false,
    };
  }
}

Object.assign(
  AdminWebSocketAPIBase.prototype,
  ADMIN_WEBSOCKET_TEST_RUN_ROUTE_METHODS,
);

export {AdminWebSocketAPIBase};

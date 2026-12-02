import {
  CONTROL_SNAPSHOT_RETRY_DECISION,
  CONTROL_SNAPSHOT_RETRY_DELAY_MS,
  evaluateControlSnapshotRetryDecision,
} from './admin-control-snapshot-retry-decision.js';
import {
  createTimeoutBudget,
  getRemainingBudgetMs,
} from '../control-plane/timeout-budget.js';
import {resolveControlSnapshotQueryResult} from './admin-control-snapshot-query-result-helper.js';
import {
  awaitSnapshotWithRequestLifecycle,
  runSingleFlightLocalSnapshot,
} from './admin-control-snapshot-serve-lane.js';
import {ADMIN_WEBSOCKET_API_SHARED} from './admin-websocket-api-shared.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {parseTransactionTelemetryCursor} from './admin-transaction-telemetry-answer.js';

const SNAPSHOT_RETRY_LOG_MSG =
  'Snapshot query encountered pressure or timeout. Retrying after stale socket cleanup...';
const LOCAL_NESTED_OPERATION_ADMIN_CONTROL_SNAPSHOT =
  'admin_control_snapshot_query';
const CONTROL_SNAPSHOT_SINGLE_FLIGHT_KEY_FULL_DEFAULT = 'full:default';
const CONTROL_SNAPSHOT_RETRY_BUDGET_MODE = Object.freeze({
  CALLER_DEADLINE: 'caller_deadline',
  DEFAULT: 'default',
});
const CONTROL_SNAPSHOT_ATTEMPT_STATE = Object.freeze({
  DEADLINE_EXHAUSTED: 'deadline_exhausted',
  READY: 'ready',
});
const NO_CONTROL_SNAPSHOT_RETRY_RESULT = Symbol('noControlSnapshotRetryResult');
const CONTROL_SNAPSHOT_RETRY_WAIT = Object.freeze({
  wait: 'control_snapshot_query_timeout',
  awaited: 'a pressure-free control snapshot within the caller deadline',
  noAttemptOutcome: 'no_attempt_completed',
  resultOutcome: 'pressure_result',
});

const {
  ADMIN_CONTENT_TYPE,
  ADMIN_CONTROL_SNAPSHOT,
  ADMIN_PARTITION_DIAGNOSTICS_VIEW,
  ADMIN_ERROR_MESSAGE,
  ADMIN_PREFLIGHT_CRITICAL_PATH_SNAPSHOT,
  ADMIN_SERVICE_DISCOVERY,
  ENDPOINT_SYNC_UNHEALTHY_POLICY,
  HTTP_STATUS,
  TIMEOUT_BUDGET_CLASSIFICATION,
  createTimeoutBudgetError,
  normalizeIdentifier,
  normalizeSql,
  parseDiscoveryBooleanQuery,
  parseDiscoveryListQuery,
  parseServiceDiscoverySqlQuery,
} = ADMIN_WEBSOCKET_API_SHARED;

function createControlSnapshotRetryBudget(options, nowFn) {
  const queryTimeoutMs = Number(options?.queryTimeoutMs);
  if (!Number.isFinite(queryTimeoutMs) || queryTimeoutMs <= 0) {
    return Object.freeze({
      mode: CONTROL_SNAPSHOT_RETRY_BUDGET_MODE.DEFAULT,
    });
  }
  return Object.freeze({
    mode: CONTROL_SNAPSHOT_RETRY_BUDGET_MODE.CALLER_DEADLINE,
    budget: createTimeoutBudget({
      configuredBudgetMs: Math.floor(queryTimeoutMs),
      now: nowFn,
    }),
  });
}

function resolveControlSnapshotAttemptOptions(options, retryBudgetState, nowFn) {
  if (
    retryBudgetState.mode !==
    CONTROL_SNAPSHOT_RETRY_BUDGET_MODE.CALLER_DEADLINE
  ) {
    return Object.freeze({
      state: CONTROL_SNAPSHOT_ATTEMPT_STATE.READY,
      options,
    });
  }
  const remainingBudgetMs = getRemainingBudgetMs(
    retryBudgetState.budget,
    {now: nowFn},
  );
  if (remainingBudgetMs <= 0) {
    return Object.freeze({
      state: CONTROL_SNAPSHOT_ATTEMPT_STATE.DEADLINE_EXHAUSTED,
    });
  }
  return Object.freeze({
    state: CONTROL_SNAPSHOT_ATTEMPT_STATE.READY,
    options: {
      ...options,
      queryTimeoutMs: remainingBudgetMs,
    },
  });
}

function hasControlSnapshotRetryDelayBudget(retryBudgetState, nowFn) {
  return retryBudgetState.mode === CONTROL_SNAPSHOT_RETRY_BUDGET_MODE.DEFAULT ||
    getRemainingBudgetMs(retryBudgetState.budget, {now: nowFn}) >
      CONTROL_SNAPSHOT_RETRY_DELAY_MS;
}

function resolveControlSnapshotTerminalResult(
  resultOrError,
  retryBudgetState,
  nowFn,
) {
  if (resultOrError instanceof Error) {
    throw resultOrError;
  }
  if (resultOrError !== NO_CONTROL_SNAPSHOT_RETRY_RESULT) {
    return resolveControlSnapshotQueryResult(resultOrError);
  }
  const timeoutBudget = retryBudgetState.budget;
  throw createTimeoutBudgetError({
    message: ADMIN_ERROR_MESSAGE.queryTimeout(
      timeoutBudget.configuredBudgetMs,
    ),
    budget: timeoutBudget,
    classification: TIMEOUT_BUDGET_CLASSIFICATION.QUERY_TIMEOUT,
    nestedOperation: LOCAL_NESTED_OPERATION_ADMIN_CONTROL_SNAPSHOT,
    now: nowFn,
  });
}

function describeControlSnapshotRetryOutcome(resultOrError) {
  if (resultOrError === NO_CONTROL_SNAPSHOT_RETRY_RESULT) {
    return CONTROL_SNAPSHOT_RETRY_WAIT.noAttemptOutcome;
  }
  return resultOrError instanceof Error ?
    resultOrError.code || resultOrError.message :
    CONTROL_SNAPSHOT_RETRY_WAIT.resultOutcome;
}

// The caller deadline is spent before a retry could run: report it, then
// answer exactly as before (the last result, the last error, or a timeout).
function resolveSpentControlSnapshotRetry(
  owner,
  resultOrError,
  retryBudgetState,
  attempts,
) {
  const budget = retryBudgetState.budget;
  const now = typeof owner.nowFn === 'function' ? owner.nowFn : Date.now;
  reportWaitBoundSpent(owner.logger, {
    wait: CONTROL_SNAPSHOT_RETRY_WAIT.wait,
    awaited: CONTROL_SNAPSHOT_RETRY_WAIT.awaited,
    boundMs: budget.configuredBudgetMs,
    elapsedMs: now() - budget.startedAtMs,
    lastObserved: () => ({
      attempts,
      lastOutcome: describeControlSnapshotRetryOutcome(resultOrError),
    }),
    scope: {nodeId: owner.nodeId ?? null},
  });
  return resolveControlSnapshotTerminalResult(
    resultOrError,
    retryBudgetState,
    owner.nowFn,
  );
}

function createControlSnapshotViewPromise(api, view, timeoutMs) {
  if (view === ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_SERVE_LANE) {
    return api.buildLocalServeLaneControlSnapshot();
  }
  if (timeoutMs === undefined) {
    return runSingleFlightLocalSnapshot(
      api.controlSnapshot,
      CONTROL_SNAPSHOT_SINGLE_FLIGHT_KEY_FULL_DEFAULT,
      () => api.buildLocalControlSnapshot(),
    );
  }
  return api.resolveBoundedLocalControlSnapshot({
    allowAuthoritativeRepair: false,
    allowAuthoritativeReadinessRefresh: false,
    boundedObservationProbe: true,
    queryTimeoutMs: timeoutMs,
  });
}

function resolveControlSnapshotRequestTimeoutMs(view, requestedTimeoutMs) {
  if (
    view === ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_SERVE_LANE &&
    requestedTimeoutMs === undefined
  ) {
    return ADMIN_CONTROL_SNAPSHOT.DEFAULT_SERVE_LANE_QUERY_TIMEOUT_MS;
  }
  return requestedTimeoutMs;
}

const ADMIN_WEBSOCKET_DIAGNOSTICS_ROUTE_METHODS = {
  resolveServiceDiagnosticsReport() {
    if (
      !this.serviceDiagnosticsProvider ||
      typeof this.serviceDiagnosticsProvider !== 'function'
    ) {
      return null;
    }

    const report = this.serviceDiagnosticsProvider();
    if (!report || typeof report !== 'object') {
      return null;
    }
    return report;
  },

  async handleServiceDiagnostics(reply) {
    const report = this.resolveServiceDiagnosticsReport();
    if (!report) {
      reply
        .code(HTTP_STATUS.SERVICE_UNAVAILABLE)
        .send({error: ADMIN_ERROR_MESSAGE.SERVICE_DIAGNOSTICS_UNAVAILABLE});
      return;
    }

    reply.code(HTTP_STATUS.OK).send({
      nodeId: this.nodeId,
      timestamp: Date.now(),
      diagnostics: report,
    });
  },

  async handleCdcDiagnostics(reply) {
    try {
      const diagnostics = this.buildLocalCdcDiagnostics();
      reply.code(HTTP_STATUS.OK).send(diagnostics);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  async handlePartitionDiagnostics(request, reply) {
    const rawView =
      request?.query?.[ADMIN_PARTITION_DIAGNOSTICS_VIEW.QUERY_KEY];
    let view = ADMIN_PARTITION_DIAGNOSTICS_VIEW.FULL;
    if (rawView !== undefined) {
      view = String(rawView).trim().toLowerCase();
      if (
        view !== ADMIN_PARTITION_DIAGNOSTICS_VIEW.FULL &&
        view !== ADMIN_PARTITION_DIAGNOSTICS_VIEW.LEADERS &&
        view !== ADMIN_PARTITION_DIAGNOSTICS_VIEW.PLACEMENT
      ) {
        reply.code(HTTP_STATUS.BAD_REQUEST).send({
          error: ADMIN_ERROR_MESSAGE.PARTITION_DIAGNOSTICS_VIEW_UNSUPPORTED,
        });
        return;
      }
    }
    try {
      const diagnostics = this.buildLocalPartitionDiagnostics({view});
      reply.code(HTTP_STATUS.OK).send(diagnostics);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  async handleSqlDiagnostics(reply) {
    try {
      const diagnostics = this.buildLocalSqlDiagnostics();
      reply.code(HTTP_STATUS.OK).send(diagnostics);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  /**
   * Answer this node's transaction-path telemetry from memory: no I/O, no
   * system cache, nothing changed by the read. An answer never exceeds
   * TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES; a cursor of another window, or
   * ahead of this one, is refused with its typed reason (409); a failed
   * build answers 503 like the sibling diagnostics routes.
   * @param {Object} request
   * @param {Object} reply
   */
  async handleTransactionDiagnostics(request, reply) {
    if (!this.transactionTelemetryAnswerBuilder) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE)
        .send({error: ADMIN_ERROR_MESSAGE.TRANSACTION_TELEMETRY_NOT_COMPOSED});
      return;
    }
    const cursor = parseTransactionTelemetryCursor(request?.query);
    if (cursor === null) {
      reply.code(HTTP_STATUS.BAD_REQUEST)
        .send({error: ADMIN_ERROR_MESSAGE.TRANSACTION_TELEMETRY_CURSOR_INVALID});
      return;
    }
    try {
      const built = this.transactionTelemetryAnswerBuilder({
        sqlQueryEngine: this.sqlQueryEngine,
        cursor,
      });
      if (built.cursorRefusal !== undefined) {
        reply.code(HTTP_STATUS.CONFLICT).send({
          error: ADMIN_ERROR_MESSAGE.TRANSACTION_TELEMETRY_CURSOR_REFUSED,
          ...built.cursorRefusal,
        });
        return;
      }
      // The builder serialized the answer within its bound; it is sent as is.
      reply.code(HTTP_STATUS.OK).type(ADMIN_CONTENT_TYPE.JSON).send(built.body);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  /**
   * Answer this node's Call Cell invocation and coordination cost telemetry
   * from memory: no I/O, no system cache, nothing changed by the read.
   * Returns explicit typed unavailability when the Call Cell telemetry store
   * is not composed on the SQL runtime, or 503 when the builder itself is
   * uncomposed.
   * @param {Object} reply
   */
  async handleCallCellDiagnostics(reply) {
    if (!this.callCellTelemetryAnswerBuilder) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE)
        .send({error: ADMIN_ERROR_MESSAGE.CALL_CELL_TELEMETRY_NOT_COMPOSED});
      return;
    }
    try {
      const built = this.callCellTelemetryAnswerBuilder({
        sqlQueryEngine: this.sqlQueryEngine,
      });
      reply.code(HTTP_STATUS.OK).type(ADMIN_CONTENT_TYPE.JSON).send(built.body);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  async handlePreflightCriticalPathSnapshot(reply) {
    try {
      const snapshot = await this.resolvePreflightCriticalPathSnapshot();
      reply.code(HTTP_STATUS.OK).send(snapshot);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  resolveControlSnapshotViewParam(rawView) {
    if (rawView === undefined) {
      return {view: ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_FULL, error: null};
    }
    const view = String(rawView).trim().toLowerCase();
    if (
      view !== ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_FULL &&
      view !== ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_SERVE_LANE
    ) {
      return {
        view: null,
        error: ADMIN_ERROR_MESSAGE.CONTROL_SNAPSHOT_VIEW_UNSUPPORTED,
      };
    }
    return {view, error: null};
  },

  resolveControlSnapshotTimeoutParam(rawTimeoutMs) {
    if (rawTimeoutMs === undefined) {
      return {requestedTimeoutMs: undefined, error: null};
    }
    const timeoutText = String(rawTimeoutMs).trim();
    const parsedTimeoutMs = Number(timeoutText);
    if (
      timeoutText.length === 0 ||
      !Number.isSafeInteger(parsedTimeoutMs) ||
      parsedTimeoutMs <= 0 ||
      parsedTimeoutMs > ADMIN_CONTROL_SNAPSHOT.MAX_HTTP_QUERY_TIMEOUT_MS
    ) {
      return {
        requestedTimeoutMs: undefined,
        error: ADMIN_ERROR_MESSAGE.CONTROL_SNAPSHOT_TIMEOUT_INVALID,
      };
    }
    return {requestedTimeoutMs: parsedTimeoutMs, error: null};
  },

  async handleControlSnapshot(request, reply) {
    const scope = String(
      request?.query?.[ADMIN_CONTROL_SNAPSHOT.QUERY_SCOPE_KEY] ||
        ADMIN_CONTROL_SNAPSHOT.QUERY_SCOPE_LOCAL,
    )
      .trim()
      .toLowerCase();
    if (scope !== ADMIN_CONTROL_SNAPSHOT.QUERY_SCOPE_LOCAL) {
      reply.code(HTTP_STATUS.BAD_REQUEST).send({
        error: ADMIN_ERROR_MESSAGE.CONTROL_SNAPSHOT_SCOPE_UNSUPPORTED,
      });
      return;
    }
    const viewCheck = this.resolveControlSnapshotViewParam(
      request?.query?.[ADMIN_CONTROL_SNAPSHOT.QUERY_VIEW_KEY],
    );
    if (viewCheck.error) {
      reply.code(HTTP_STATUS.BAD_REQUEST).send({error: viewCheck.error});
      return;
    }
    const timeoutCheck = this.resolveControlSnapshotTimeoutParam(
      request?.query?.[ADMIN_CONTROL_SNAPSHOT.QUERY_TIMEOUT_MS_KEY],
    );
    if (timeoutCheck.error) {
      reply.code(HTTP_STATUS.BAD_REQUEST).send({error: timeoutCheck.error});
      return;
    }
    await this.serveControlSnapshotView(
      request,
      reply,
      viewCheck.view,
      timeoutCheck.requestedTimeoutMs,
    );
  },

  async serveControlSnapshotView(request, reply, view, requestedTimeoutMs) {
    try {
      const timeoutMs =
        resolveControlSnapshotRequestTimeoutMs(view, requestedTimeoutMs);
      const lifecycleResult = await awaitSnapshotWithRequestLifecycle(
        createControlSnapshotViewPromise(this, view, timeoutMs),
        {request, reply, timeoutMs},
      );
      if (lifecycleResult.disconnected) {
        return;
      }
      reply.code(HTTP_STATUS.OK).send(lifecycleResult.snapshot);
    } catch (error) {
      if (reply?.raw?.destroyed === true || request?.raw?.destroyed === true) {
        return;
      }
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  async handleServiceDiscovery(request, reply) {
    const protocolAllowlist = parseDiscoveryListQuery(
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_PROTOCOL_KEY],
    );
    const serviceIdAllowlist = parseDiscoveryListQuery(
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_SERVICE_ID_KEY],
    );
    const nodeIdAllowlist = parseDiscoveryListQuery(
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_NODE_ID_KEY],
    );
    const healthyOnly = parseDiscoveryBooleanQuery(
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_HEALTHY_ONLY_KEY],
      false,
    );
    const unhealthyPolicyRaw =
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_UNHEALTHY_POLICY_KEY];
    const unhealthyPolicy = String(
      unhealthyPolicyRaw || ENDPOINT_SYNC_UNHEALTHY_POLICY.NOT_READY,
    )
      .trim()
      .toLowerCase();
    const tableName = normalizeIdentifier(
      request?.query?.[ADMIN_SERVICE_DISCOVERY.QUERY_TABLE_NAME_KEY],
    );
    const resolvedUnhealthyPolicy =
      unhealthyPolicy === ENDPOINT_SYNC_UNHEALTHY_POLICY.EXCLUDE ?
        ENDPOINT_SYNC_UNHEALTHY_POLICY.EXCLUDE :
        ENDPOINT_SYNC_UNHEALTHY_POLICY.NOT_READY;

    try {
      const snapshot =
        await this.serviceDiscovery.resolveServiceDiscoverySnapshot({
          protocolAllowlist,
          serviceIdAllowlist,
          nodeIdAllowlist,
          tableName,
          healthyOnly,
          unhealthyPolicy: resolvedUnhealthyPolicy,
        });
      reply.code(HTTP_STATUS.OK).send(snapshot);
    } catch (error) {
      reply.code(HTTP_STATUS.SERVICE_UNAVAILABLE).send({
        error: error.message,
      });
    }
  },

  isPreflightCriticalPathSnapshotQuery(sql) {
    return (
      normalizeSql(sql) ===
      normalizeSql(ADMIN_PREFLIGHT_CRITICAL_PATH_SNAPSHOT.QUERY_SQL)
    );
  },

  isControlSnapshotQuery(sql) {
    return this.parseControlSnapshotQuery(sql).isQuery;
  },

  parseControlSnapshotQuery(sql) {
    const normalizedSql = normalizeSql(sql);
    if (normalizedSql === normalizeSql(ADMIN_CONTROL_SNAPSHOT.QUERY_SQL)) {
      return {
        isQuery: true,
        forceAuthoritativeRepair: false,
      };
    }
    if (
      normalizedSql ===
      normalizeSql(ADMIN_CONTROL_SNAPSHOT.QUERY_SQL_FORCE_REPAIR)
    ) {
      return {
        isQuery: true,
        forceAuthoritativeRepair: true,
      };
    }
    return {
      isQuery: false,
      forceAuthoritativeRepair: false,
    };
  },

  isServiceDiscoveryQuery(sql) {
    return parseServiceDiscoverySqlQuery(sql).isQuery;
  },

  async buildServiceDiscoveryQueryResult(options = {}) {
    return this.serviceDiscovery.buildServiceDiscoveryQueryResult(options);
  },

  async resolveServiceDiscoverySnapshot(options = {}) {
    return this.serviceDiscovery.resolveServiceDiscoverySnapshot(options);
  },

  buildServiceDiscoveryReplicaReadiness(replica, readinessContext) {
    return this.serviceDiscovery.buildServiceDiscoveryReplicaReadiness(
      replica,
      readinessContext,
    );
  },

  async buildLocalPreflightCriticalPathSnapshot() {
    return this.preflightSnapshot.buildLocalPreflightCriticalPathSnapshot();
  },

  async resolvePreflightCriticalPathSnapshot() {
    return this.preflightSnapshot.resolvePreflightCriticalPathSnapshot();
  },

  async buildPreflightCriticalPathSnapshotQueryResult() {
    return this.preflightSnapshot.buildPreflightCriticalPathSnapshotQueryResult();
  },

  buildPreflightCacheFreshnessSummary(options) {
    return this.preflightSnapshot.buildPreflightCacheFreshnessSummary(options);
  },

  async buildLocalControlSnapshot() {
    if (
      typeof this.controlSnapshot.resolveLocalControlSnapshot ===
      'function'
    ) {
      return this.controlSnapshot.resolveLocalControlSnapshot();
    }
    return this.controlSnapshot.buildLocalControlSnapshot();
  },

  buildControlSnapshotLeaderSummary(partitionRows = [], serviceRows = []) {
    return this.controlSnapshot.buildControlSnapshotLeaderSummary(
      partitionRows,
      serviceRows,
    );
  },

  buildControlSnapshotVoterCounts(serviceRows = []) {
    return this.controlSnapshot.buildControlSnapshotVoterCounts(serviceRows);
  },

  buildControlSnapshotReplicaOperationSummary(
    replicaOperationRows = [],
    options = {},
  ) {
    return this.controlSnapshot.buildControlSnapshotReplicaOperationSummary(
      replicaOperationRows,
      options,
    );
  },

  buildLocalCdcTelemetry() {
    return this.controlSnapshot.buildLocalCdcTelemetry();
  },

  buildLocalCdcDiagnostics() {
    return this.controlSnapshot.buildLocalCdcDiagnostics();
  },

  async buildLocalServeLaneControlSnapshot(options = {}) {
    return this.controlSnapshot.buildLocalServeLaneControlSnapshot(options);
  },

  async resolveBoundedLocalControlSnapshot(options = {}) {
    return this.controlSnapshot.resolveBoundedLocalControlSnapshot(options);
  },

  buildLocalPartitionDiagnostics(options = {}) {
    return this.controlSnapshot.buildLocalPartitionDiagnostics(options);
  },

  buildLocalSqlDiagnostics() {
    return this.controlSnapshot.buildLocalSqlDiagnostics();
  },

  async buildControlSnapshotQueryResult(options = {}) {
    let attempts = 0;
    let resultOrError = NO_CONTROL_SNAPSHOT_RETRY_RESULT;
    const retryBudgetState = createControlSnapshotRetryBudget(
      options,
      this.nowFn,
    );
    while (true) {
      const attempt = resolveControlSnapshotAttemptOptions(
        options,
        retryBudgetState,
        this.nowFn,
      );
      if (attempt.state === CONTROL_SNAPSHOT_ATTEMPT_STATE.DEADLINE_EXHAUSTED) {
        return resolveSpentControlSnapshotRetry(
          this,
          resultOrError,
          retryBudgetState,
          attempts,
        );
      }
      try {
        resultOrError = await this.controlSnapshot.buildControlSnapshotQueryResult(
          attempt.options,
        );
      } catch (error) {
        resultOrError = error;
      }

      const decision = evaluateControlSnapshotRetryDecision(
        options,
        attempts,
        resultOrError,
      );

      if (decision.outcome === CONTROL_SNAPSHOT_RETRY_DECISION.RETRY) {
        if (!hasControlSnapshotRetryDelayBudget(
          retryBudgetState,
          this.nowFn,
        )) {
          return resolveSpentControlSnapshotRetry(
            this,
            resultOrError,
            retryBudgetState,
            attempts,
          );
        }
        attempts += 1;
        this.logger.warn(SNAPSHOT_RETRY_LOG_MSG, {
          attempt: attempts,
          reason: decision.reason,
        });

        this.closeStaleSnapshotLaneSockets(options?.activeClientId || null);

        await new Promise((resolve) =>
          setTimeout(resolve, CONTROL_SNAPSHOT_RETRY_DELAY_MS),
        );
        continue;
      }

      if (decision.outcome === CONTROL_SNAPSHOT_RETRY_DECISION.STOP_FAILURE) {
        return resolveControlSnapshotTerminalResult(
          resultOrError,
          retryBudgetState,
          this.nowFn,
        );
      }

      return resolveControlSnapshotQueryResult(resultOrError);
    }
  },
};

export {ADMIN_WEBSOCKET_DIAGNOSTICS_ROUTE_METHODS};

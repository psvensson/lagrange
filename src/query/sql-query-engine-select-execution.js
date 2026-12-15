import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {SQLQueryEngineBootstrapRoutingOverlay} from './sql-query-engine-bootstrap-routing-overlay.js';
import {SERVICE_PARTITION_ACCESS_KIND} from '../constants/index.js';
import {
  createSQLQueryEngineProvisioningMethods,
} from './sql-query-engine-provisioning-methods.js';
import {throwIfCancellationRequested} from './query-cancellation.js';
import {buildControlPlaneReadAuthority} from
  '../control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../control-plane/control-plane-system-table-gateway-constants.js';
import {
  collectAllBaseTableNames,
  hasSubqueryCteOrCompound,
} from './distributed/distributed-select-fanout-soundness.js';
import {PARTICIPANT_ENLISTMENT_MODE} from
  './distributed/distributed-transaction-coordinator-constants.js';
import {
  recordObservedTableEpochs, validateObservedTableEpochs,
} from './distributed/distributed-transaction-participant-set.js';
import {
  executeLockingReadReservations,
  isLockingReadAst,
} from './sql-locking-read-execution.js';
import {
  executeFromlessSelectInSession,
  hasSuppressiveLimitClause,
  isAggregateOrGroupedSystemTableSelect,
  reportConditionWaitSpent,
  resolveConfirmEmptyExpectedUniqueKeyCount,
  selectRequestOptions,
  shouldConfirmEmptySystemTableLookup,
} from './sql-select-execution-helpers.js';
import {hasCompleteTablePartitions} from '../partition/partition-routing-completeness.js';
import {
  METADATA_AUTHORITY_ERROR_CODE,
  METADATA_AUTHORITY_REFRESH_OUTCOME,
  METADATA_AUTHORITY_UNAVAILABLE_REASON,
  refreshTableRoutingMetadataFromAuthority,
  resolveSelectExecutionPlanWithAuthorityRefresh,
} from './sql-query-engine-metadata-authority-refresh.js';
import {
  COORDINATOR_ADMISSION_DECISION,
  evaluateCoordinatorSelectAdmission,
} from './coordinator-sql-admission.js';
import {
  executeSelectWithGlobalIndexSupport,
} from './sql-query-engine-global-index-integration.js';
import {
  executeSelectWithEpochReplan,
} from './sql-query-engine-select-epoch-replan.js';
import {
  cloneResultWithMetadata,
} from './distributed/parallel-query-partition-outcomes.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_STR_WAIT_FOR_CONDITION = 'wait_for_condition';
const LOCAL_STR_COLUMN_REF = 'column_ref';
const LOCAL_STR_STAR = 'star';

const {
  AuthoritativeControlPlaneView,
  CONTROL_PLANE_READINESS_DIMENSION,
  LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_LOG_MSG,
  RETRYABLE_CONTROL_PLANE_TIMEOUT_CLASSIFICATIONS,
  TIMEOUT_BUDGET_CLASSIFICATION,
  TIMEOUT_BUDGET_DEFAULT,
  createTimeoutBudgetError,
  getRemainingBudgetMs,
  getSchemaByTableName,
  isRetryableControlPlaneError,
} = SQL_QUERY_ENGINE_SHARED;

function selectTableEpochEntries(engine, ast) {
  return collectAllBaseTableNames(ast).map((name) => {
    const info = engine.getTableInfo?.(name);
    const version = info && !engine.isSystemTable?.(name) ?
      (engine.resolveActivePartitionVersion?.(info) ?? info.partitionVersion ?? null) : null;
    return [name, version];
  });
}

function canDeferSelectBegin(lockingRead, ast, allParticipants) {
  if (!lockingRead) return true;
  const hasJoins = Array.isArray(ast.joins) && ast.joins.length > 0;
  const hasLimit = ast.limit !== undefined && ast.limit !== null;
  return !hasJoins && !hasSubqueryCteOrCompound(ast) &&
    ast.limit !== 0 && (!hasLimit || allParticipants.length <= 1);
}

function selectEnlistOptions(lockingRead, deferBeginToStatement, opts) {
  return {
    durableBeforePrepare: lockingRead,
    deferBeginToStatement,
    failFastOnEmptyNoHandlerRoute: true,
    ...(opts.timeoutMs !== undefined ? {timeoutMs: opts.timeoutMs} : {}),
    ...(opts.timeoutBudget ? {timeoutBudget: opts.timeoutBudget} : {}),
    ...(opts.cancellationToken ? {cancellationToken: opts.cancellationToken} : {}),
  };
}

const SELECT_ENLISTMENT_STATE = Object.freeze({
  ADMITTED: 'admitted',
  REFUSED: 'refused',
});

function finalizeSelectEnlistment(tx, tableEpochs, enlisted, deferBeginToStatement) {
  if (enlisted.success !== true) {
    return {state: SELECT_ENLISTMENT_STATE.REFUSED, response: enlisted};
  } else if (!deferBeginToStatement) {
    recordObservedTableEpochs(tx, tableEpochs);
    return {state: SELECT_ENLISTMENT_STATE.ADMITTED};
  }
  return {
    state: SELECT_ENLISTMENT_STATE.ADMITTED,
    recordEpochsOnSuccess: () => recordObservedTableEpochs(tx, tableEpochs),
  };
}

async function enlistTransactionSelectParticipants(
  engine, sessionId, ast, distributedPlan, transactionRead, queryOptions = {},
) {
  const tx = engine.transactionCoordinator?.transactionsBySession?.get(sessionId) ?? null;
  const tableEpochs = selectTableEpochEntries(engine, ast);
  const epochFailure = validateObservedTableEpochs(tx, tableEpochs,
    {skipIfPristine: transactionRead.isPristineBeforeRead?.() === true});
  if (epochFailure) return {state: SELECT_ENLISTMENT_STATE.REFUSED, response: epochFailure};
  const allParticipants = Array.from(distributedPlan.tablePlans.values())
    .flatMap((plan) => plan.partitions);
  const lockingRead = isLockingReadAst(ast);
  const deferBeginToStatement = canDeferSelectBegin(lockingRead, ast, allParticipants);
  const mode = lockingRead ?
    PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE : PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ;
  const enlisted = await transactionRead.enlist(
    allParticipants, mode, selectEnlistOptions(lockingRead, deferBeginToStatement, queryOptions));
  return finalizeSelectEnlistment(tx, tableEpochs, enlisted, deferBeginToStatement);
}

const ADMISSIBLE_SYSTEM_TABLE_SELECT_READ_MODES = Object.freeze([
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE
    .OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC,
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
]);

function resolveSuppliedSystemTableReadAuthority(queryOptions) {
  const candidate = queryOptions?.readAuthority;
  return candidate && Object.isFrozen(candidate) === true &&
    ADMISSIBLE_SYSTEM_TABLE_SELECT_READ_MODES.includes(
      candidate.authoritativeReadMode,
    ) ? candidate : null;
}

function requiresLeaderReadAuthority(queryOptions) {
  return queryOptions?.requireLeader === true ||
    queryOptions?.readAuthority?.leaderMode ===
      CONTROL_PLANE_READ_LEADER_MODE.REQUIRED;
}

function requiresFailClosedSystemTableAuthority(readAuthority) {
  return readAuthority?.authoritativeReadMode ===
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED ||
    readAuthority?.leaderMode === CONTROL_PLANE_READ_LEADER_MODE.REQUIRED;
}

function canUseAuthoritativeSystemTableReadLane(
  engine,
  tableName,
  ast,
  rawSql,
  queryOptions,
  suppliedReadAuthority,
) {
  if (!rawSql || !engine.isSystemTable(tableName)) {
    return false;
  }
  if (queryOptions?.preferLeader === true) {
    return false;
  }
  if (queryOptions?.requireLeader === true && !suppliedReadAuthority) {
    return false;
  }
  return !(Array.isArray(ast?.joins) && ast.joins.length > 0);
}

function buildAuthoritativeSystemTableReadOptions(
  queryOptions,
  expectedUniqueKeyCount,
) {
  const confirmEmpty = expectedUniqueKeyCount !== null;
  const suppliedReadAuthority =
    resolveSuppliedSystemTableReadAuthority(queryOptions);
  const readAuthority = suppliedReadAuthority ||
    buildControlPlaneReadAuthority({
      authoritativeReadMode: confirmEmpty ?
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE
          .OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC :
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
      localReadConsistency:
        LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY.LOCAL_LEADER,
      replicaFallbackConsistency: confirmEmpty ?
        LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY.ANY_REPLICA :
        null,
      ...(queryOptions?.routingReadinessDimension ?
        {routingReadinessDimension: queryOptions.routingReadinessDimension} : {}),
    });
  const nestedQueryOptions = {
    ...(confirmEmpty ? {expectedUniqueKeyCount} : {}),
    ...(queryOptions?.ownerFactFloor ?
      {ownerFactFloor: queryOptions.ownerFactFloor} : {}),
  };
  return {
    readAuthority,
    queryTimeoutMs: queryOptions?.timeoutMs,
    ...(Object.keys(nestedQueryOptions).length > 0 ?
      {queryOptions: nestedQueryOptions} : {}),
  };
}

function isRoutableJoinPlan(joinPlan) {
  return Boolean(
    joinPlan &&
    Array.isArray(joinPlan.partitions) &&
    (joinPlan.partitions.length > 0 || joinPlan.prunedEmpty === true),
  );
}

function buildSelectExecutionEnvelope(
  result,
  tableName,
  dualWriteMode,
  distributedPlan,
  planningDurationMs,
  executionDurationMs,
) {
  return cloneResultWithMetadata(result, {
    tableName,
    dualWriteMode,
    distributedPlan,
    distributedDiagnostics: distributedPlan.diagnostics,
    distributedMetrics: {
      planningDurationMs,
      executionDurationMs,
      fanout: result?.distributedMetrics?.fanout || null,
      mergeDurationMs: result?.distributedMetrics?.mergeDurationMs || 0,
    },
  });
}

class SQLQueryEngineSelectExecution extends SQLQueryEngineBootstrapRoutingOverlay {
  async refreshTableRoutingMetadataFromAuthority(tableName, queryOptions = {}) {
    return refreshTableRoutingMetadataFromAuthority(this, tableName, queryOptions);
  }
  createControlPlaneTimeoutBudget(configuredBudgetMs) {
    return this.controlPlaneTimeoutPolicy.createTopLevelBudget({configuredBudgetMs});
  }

  /**
   * Allocate one nested timeout budget from the remaining deadline.
   * @param {Object} options
   * @return {Object}
   * @private
   */
  allocateControlPlaneTimeoutBudget(options = {}) {
    return this.controlPlaneTimeoutPolicy.allocateOrThrow({
      timeoutBudget: options.timeoutBudget || null,
      requestedBudgetMs: options.requestedBudgetMs,
      minimumBudgetMs:
        options.minimumBudgetMs ||
        TIMEOUT_BUDGET_DEFAULT.MINIMUM_OPERATION_BUDGET_MS,
      classification: options.classification,
      nestedOperation: options.nestedOperation,
      timeoutError: options.timeoutError,
    });
  }

  /**
   * Wait for a condition with bounded timeout.
   * @param {Function} predicate - Condition callback.
   * @param {number} timeoutMs - Timeout in milliseconds.
   * @param {number} intervalMs - Poll interval in milliseconds.
   * @param {string} timeoutError - Timeout error message.
   * @return {Promise<void>}
   * @private
   */
  async waitForCondition(
    predicate,
    timeoutMs,
    intervalMs,
    timeoutError,
    timeoutOptions = {},
  ) {
    const cancellationToken = timeoutOptions.cancellationToken;
    throwIfCancellationRequested(cancellationToken);
    if (await predicate()) {
      return;
    }

    const effectiveBudget = timeoutOptions?.timeoutBudget ?
      this.allocateControlPlaneTimeoutBudget({
        timeoutBudget: timeoutOptions.timeoutBudget,
        requestedBudgetMs: timeoutMs,
        minimumBudgetMs:
            timeoutOptions.minimumBudgetMs ||
            TIMEOUT_BUDGET_DEFAULT.MINIMUM_OPERATION_BUDGET_MS,
        classification:
            timeoutOptions.classification ||
            TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
        nestedOperation:
            timeoutOptions.nestedOperation || 'wait_for_condition',
        timeoutError,
      }) :
      this.createControlPlaneTimeoutBudget(timeoutMs);

    let polls = 0;
    while (true) {
      throwIfCancellationRequested(cancellationToken);
      polls += 1;
      if (await predicate()) {
        return;
      }
      const remainingMs = getRemainingBudgetMs(effectiveBudget, {
        now: this.nowFn,
      });
      if (remainingMs <= 0) {
        break;
      }
      await this.sleep(Math.min(intervalMs, remainingMs));
      throwIfCancellationRequested(cancellationToken);
    }

    throwIfCancellationRequested(cancellationToken);
    if (await predicate()) {
      return;
    }
    const spentError = createTimeoutBudgetError({
      message: timeoutError,
      budget: effectiveBudget,
      classification:
        timeoutOptions.classification ||
        TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
      nestedOperation: timeoutOptions.nestedOperation || LOCAL_STR_WAIT_FOR_CONDITION,
      now: this.nowFn,
    });
    reportConditionWaitSpent(this, {
      error: spentError,
      budget: effectiveBudget,
      polls,
      timeoutError,
      timeoutOptions,
    });
    throw spentError;
  }

  /**
   * Delay helper for provisioning polling loops.
   * @param {number} ms - Delay in milliseconds.
   * @return {Promise<void>}
   * @private
   */
  async sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Execute a SELECT statement.
   * @param {Object} ast - Parsed SELECT AST.
   * @param {Array} params - Query parameters.
   * @param {string} sessionId - Session ID.
   * @return {Promise<Object>} Query result.
   * @private
   */
  async executeSelect(
    ast,
    params,
    sessionId,
    queryOptions = {},
    rawSql = null,
  ) {
    if (!sessionId) {
      return this.executeSelectOwned(ast, params, sessionId, queryOptions, rawSql);
    }
    // Capture the admitted identity before waiting for the request lane. A
    // later BEGIN on a reused session cannot adopt this earlier read.
    const expected = queryOptions.expectedTransactionId ??
      this.transactionCoordinator.getTransaction(sessionId)?.transactionId;
    return this.transactionCoordinator.executeReadStatement(sessionId,
      expected, (transactionRead) => this.executeSelectOwned(ast, params,
        sessionId, queryOptions, rawSql, transactionRead));
  }

  resolveSelectPreferLeader(
    tableName,
    routingReadinessDimension,
    queryOptions,
    transactionRead,
    preferSameLatencyGroup = false,
  ) {
    if (transactionRead || requiresLeaderReadAuthority(queryOptions)) {
      return true;
    }
    if (typeof queryOptions?.preferLeader === 'boolean') {
      return queryOptions.preferLeader;
    }
    if (this.isSystemTable(tableName)) {
      return (
        routingReadinessDimension !==
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE
      );
    }
    if (preferSameLatencyGroup === true) return false;
    return true;
  }

  buildJoinPlanFailure(joinTableName, joinTableInfo) {
    if (joinTableInfo) {
      return {
        success: false,
        tableName: joinTableName,
        outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE,
        reason: METADATA_AUTHORITY_UNAVAILABLE_REASON.AUTHORITY_READ_FAILED,
        error: `Authoritative routing metadata unavailable for table: ${joinTableName}`,
        errorCode: METADATA_AUTHORITY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
        deferRetry: true,
      };
    }
    return {
      success: false,
      error: `${QUERY_ERROR_MSG.TABLE_NOT_FOUND_PREFIX}${joinTableName}`,
      errorCode: QUERY_ERROR_CODE.TABLE_NOT_FOUND,
    };
  }

  validateSelectJoinPlans(ast, distributedPlan) {
    for (const join of ast.joins || []) {
      const joinTableName = join.table?.name;
      if (!joinTableName) continue;
      const joinAlias = join.table.alias || joinTableName;
      const joinPlan = distributedPlan.tablePlans.get(joinAlias) ||
        distributedPlan.tablePlans.get(joinTableName) || null;
      const joinTableInfo = this.getTableInfo?.(joinTableName) || null;
      if (!isRoutableJoinPlan(joinPlan) ||
          !hasCompleteTablePartitions(this, joinTableName, joinTableInfo)) {
        return this.buildJoinPlanFailure(joinTableName, joinTableInfo);
      }
    }
    return null;
  }

  async finalizeSelectSuccess(ast, sessionId, queryOptions, transactionRead,
    result, partitionIds, params = []) {
    this.recordServicePartitionAccess(
      queryOptions,
      Array.isArray(result.partitions) ? result.partitions : partitionIds,
      SERVICE_PARTITION_ACCESS_KIND.READ,
    );
    if (transactionRead && isLockingReadAst(ast)) {
      const lockingOutcome = await executeLockingReadReservations({
        engine: this,
        ast,
        params,
        sessionId,
        queryOptions,
        transactionRead,
        selectResult: result,
      });
      if (lockingOutcome.success !== true) {
        return lockingOutcome;
      }
    }
    return null;
  }

  async executeSelectOwned(ast, params, sessionId, queryOptions, rawSql,
    transactionRead = null) {
    const admission = evaluateCoordinatorSelectAdmission(ast);
    if (admission.decision === COORDINATOR_ADMISSION_DECISION.REFUSED) {
      return admission.response;
    }
    const baseTableNames = collectAllBaseTableNames(ast);
    if (!ast.from || baseTableNames.length === 0) {
      return this.executeFromlessSelect(ast, params, sessionId, queryOptions,
        transactionRead);
    }

    const tableName = hasSubqueryCteOrCompound(ast) ?
      baseTableNames[0] :
      ast.from.name;
    const authoritativeLocalResult = (transactionRead || hasSubqueryCteOrCompound(ast)) ?
      null :
      await this.tryExecuteAuthoritativeSystemTableSelect(
        tableName,
        ast,
        rawSql,
        params,
        queryOptions,
      );
    if (authoritativeLocalResult) {
      return authoritativeLocalResult;
    }

    return executeSelectWithEpochReplan(this, {
      ast,
      queryOptions,
      transactionRead,
      runOnce: (attemptOpts) => executeSelectWithGlobalIndexSupport(
        this,
        {ast, params, sessionId, queryOptions: attemptOpts, transactionRead},
        async () => {
          const planResolution =
            await resolveSelectExecutionPlanWithAuthorityRefresh(
              this, ast, params, {sessionId, queryOptions: attemptOpts},
            );
          if (planResolution.settled) return planResolution.response;
          const {
            distributedPlan, rootPlan, dualWriteMode, planningDurationMs,
          } = planResolution;
          const partitionIds = rootPlan.partitions;
          this.logger.debug(QUERY_LOG_MSG.RESOLVED_PARTITIONS_SELECT, {
            tableName,
            totalPartitions: partitionIds.length,
            targetPartitions: partitionIds.length,
            sessionId,
          });
          const routingReadinessDimension = this.resolveTableRoutingReadinessDimension(
            tableName, attemptOpts.routingReadinessDimension,
          );
          const preferSameLatencyGroup =
            attemptOpts.preferSameLatencyGroup === true ||
            this.resolveIssuingServiceReadLocality(attemptOpts);
          const preferLeader = this.resolveSelectPreferLeader(
            tableName, routingReadinessDimension, attemptOpts,
            transactionRead, preferSameLatencyGroup,
          );
          const enlistment = transactionRead ?
            await enlistTransactionSelectParticipants(
              this, sessionId, ast, distributedPlan, transactionRead, attemptOpts,
            ) : {state: SELECT_ENLISTMENT_STATE.ADMITTED};
          if (enlistment.state === SELECT_ENLISTMENT_STATE.REFUSED) return enlistment.response;
          const executionStartTimeMs = Date.now();
          const deliveryPriority = this.resolveRoutedDeliveryPriority(
            tableName, attemptOpts.deliveryPriority,
          );
          const result = await this.queryExecutor.executeSelect(
            ast, partitionIds, params,
            {
              ...selectRequestOptions(attemptOpts, sessionId, transactionRead),
              preferLeader,
              preferSameLatencyGroup,
              deliveryPriority,
              distributedPlan,
              routingReadinessDimension,
            },
          );
          const executionDurationMs = Date.now() - executionStartTimeMs;
          if (result?.success === true) {
            enlistment.recordEpochsOnSuccess?.();
            const lockingFailure = await this.finalizeSelectSuccess(
              ast, sessionId, attemptOpts, transactionRead,
              result, partitionIds, params,
            );
            if (lockingFailure) return lockingFailure;
          }
          return buildSelectExecutionEnvelope(
            result, tableName, dualWriteMode, distributedPlan,
            planningDurationMs, executionDurationMs,
          );
        },
      ),
    });
  }

  /**
   * Prefer node-local authoritative reads for single-table system-table
   * selects when a local partition replica is available. This avoids routing
   * hot control-plane reads back through the cluster under pressure.
   * @param {string} tableName
   * @param {Object} ast
   * @param {string|null} rawSql
   * @param {Array<*>} params
   * @param {Object} queryOptions
   * @return {Promise<Object|null>}
   * @private
   */
  async tryExecuteAuthoritativeSystemTableSelect(
    tableName,
    ast,
    rawSql,
    params,
    queryOptions = {},
  ) {
    const authoritativeControlPlaneView =
      this.getAuthoritativeControlPlaneView();
    const suppliedReadAuthority =
      resolveSuppliedSystemTableReadAuthority(queryOptions);
    if (
      !authoritativeControlPlaneView ||
      !canUseAuthoritativeSystemTableReadLane(
        this,
        tableName,
        ast,
        rawSql,
        queryOptions,
        suppliedReadAuthority,
      )
    ) {
      return null;
    }
    // Non-bounded pk-less projections take the routed SQL path; bounded pk
    // lookups use the authoritative local-read lane where single-replica reads
    // preserve projected rows directly and multi-replica merges fail closed to
    // owner RPC if any primary-key column is absent.
    const expectedUniqueKeyCount =
      this.resolveConfirmEmptyExpectedKeyCount(tableName, ast, params);
    const confirmEmptyLocalReadWithOwnerRpc = expectedUniqueKeyCount !== null;
    if (
      !this.systemTableSelectProjectsPrimaryKey(tableName, ast) &&
      !confirmEmptyLocalReadWithOwnerRpc
    ) {
      return null;
    }
    const executableSql = this.queryExecutor.buildSelectSQL(ast);
    const localResult = await authoritativeControlPlaneView.readRows(
      tableName,
      executableSql,
      params,
      buildAuthoritativeSystemTableReadOptions(
        queryOptions,
        expectedUniqueKeyCount,
      ),
    );
    if (!localResult?.success &&
        !requiresFailClosedSystemTableAuthority(suppliedReadAuthority)) {
      return null;
    }

    const partitions = this.getTablePartitions(tableName)
      .map((partition) => partition?.partition_id)
      .filter((partitionId) => typeof partitionId === 'string');

    return cloneResultWithMetadata(localResult, {
      partitions,
      tableName,
      distributedPlan: null,
      distributedDiagnostics: null,
      distributedMetrics: {
        planningDurationMs: 0,
        executionDurationMs: 0,
        fanout: partitions.length,
        mergeDurationMs: 0,
      },
    });
  }

  /**
   * Whether a system-table select's projection carries the table's primary
   * key under its own name. The node-local authoritative read merges
   * per-replica row sets KEYED BY THE PRIMARY KEY and silently drops rows
   * whose key field is absent, so a statement that projects other columns
   * (or aliases the key away, or aggregates) must take the routed execution
   * path instead — the 2026-07-18 learned-affinity attribution stall was a
   * pk-less projection returning a successful empty result forever.
   * @param {string} tableName
   * @param {Object} ast
   * @return {boolean}
   * @private
   */
  systemTableSelectProjectsPrimaryKey(tableName, ast) {
    if (
      isAggregateOrGroupedSystemTableSelect(ast) ||
      hasSuppressiveLimitClause(ast, 1)
    ) {
      return false;
    }
    const columns = Array.isArray(ast?.columns) ? ast.columns : [];
    if (columns.some((column) => column?.type === LOCAL_STR_STAR)) {
      return true;
    }
    const primaryKeyColumns = this.getSystemTablePrimaryKeyColumns(tableName);
    if (primaryKeyColumns.length === 0) {
      return false;
    }
    return primaryKeyColumns.every((primaryKeyColumn) =>
      columns.some((column) =>
        column?.expression?.type === LOCAL_STR_COLUMN_REF &&
        column.expression.column === primaryKeyColumn &&
        (column.alias === null || column.alias === undefined ||
          column.alias === primaryKeyColumn)));
  }

  /**
   * Determine whether one system-table read should confirm empty local rows
   * through the authoritative owner lane before accepting the result.
   * @param {string} tableName
   * @param {Object} ast
   * @return {boolean}
   * @private
   */
  shouldConfirmEmptyAuthoritativeSystemTableRead(tableName, ast) {
    return shouldConfirmEmptySystemTableLookup(
      tableName,
      ast,
      this.getSystemTablePrimaryKeyColumns(tableName),
    );
  }

  resolveConfirmEmptyExpectedKeyCount(tableName, ast, params) {
    return resolveConfirmEmptyExpectedUniqueKeyCount(
      tableName,
      ast,
      this.getSystemTablePrimaryKeyColumns(tableName),
      params,
    );
  }

  /**
   * Resolve primary-key columns from the canonical system-table schema.
   * @param {string} tableName
   * @return {string[]}
   * @private
   */
  getSystemTablePrimaryKeyColumns(tableName) {
    const schema = getSchemaByTableName(tableName);
    if (!schema) return [];
    const isNonEmptyString = (name) => typeof name === LOCAL_STR_STRING && name.length > 0;
    if (Array.isArray(schema.primaryKey) && schema.primaryKey.length > 0) {
      return schema.primaryKey.filter(isNonEmptyString);
    }
    if (!Array.isArray(schema.columns)) return [];
    return schema.columns
      .filter((column) => column?.primaryKey === true)
      .map((column) => column.name)
      .filter(isNonEmptyString);
  }

  /**
   * Resolve the shared authoritative control-plane read view.
   * @return {AuthoritativeControlPlaneView|null}
   * @private
   */
  getAuthoritativeControlPlaneView() {
    if (this.authoritativeControlPlaneView) {
      return this.authoritativeControlPlaneView;
    }
    if (!this.cdcIntegrationService) {
      return null;
    }
    this.authoritativeControlPlaneView = new AuthoritativeControlPlaneView({
      nodeId: this.nodeId,
      cdcIntegrationService: this.cdcIntegrationService,
      messageRouter: this.messageRouter,
      now: this.nowFn,
    });
    return this.authoritativeControlPlaneView;
  }

  /**
   * Execute a SELECT without a FROM clause (e.g., SELECT 1, SELECT 1+1).
   * Routes to any available partition and lets SQLite evaluate the
   * expression directly.
   * @param {Object} ast - Parsed SELECT AST with null from.
   * @param {Array} params - Query parameters.
   * @param {string} sessionId - Session ID.
   * @return {Promise<Object>} Query result.
   * @private
   */
  async executeFromlessSelect(ast, params, _sessionId, queryOptions,
    _transactionRead) {
    return executeFromlessSelectInSession(ast, params, queryOptions);
  }

  isRetryableControlPlaneMutationFailure(error) {
    if (isRetryableControlPlaneError(error)) return true;
    const tc = error?.timeoutClassification && typeof error.timeoutClassification === 'object' ?
      error.timeoutClassification : null;
    return [tc?.classification, tc?.originalClassification].some(
      (cls) => typeof cls === LOCAL_STR_STRING &&
        RETRYABLE_CONTROL_PLANE_TIMEOUT_CLASSIFICATIONS.has(cls),
    );
  }
}

Object.defineProperties(
  SQLQueryEngineSelectExecution.prototype,
  createSQLQueryEngineProvisioningMethods(),
);

export {SQLQueryEngineSelectExecution};

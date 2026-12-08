import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {SQLQueryEngineInitialPartitionProvisioning} from './sql-query-engine-initial-partition-provisioning.js';
import {createSQLQueryEngineRoutingMetadataMethods} from './sql-query-engine-routing-metadata-methods.js';
import {throwIfCancellationRequested} from './query-cancellation.js';
import {deliverProcessedSourceReplicationStart} from
  '../partition/managed-source-replication-start-delivery.js';
import {
  describeOutstandingSplitProposal,
} from '../partition/partition-split-merge-manager-proposal-methods.js';
import {
  parseTablePartitionTransition,
} from '../partition/partition-transition-row.js';
import {
  resolveManagedTransitionDeferral,
} from '../partition/managed-split-retry-policy.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_TABLE_PARTITION_METADATA_WAIT = 'table_partition_metadata_wait';
const LOCAL_STR_PARTITION_ROUTING_WAIT = 'partition_routing_wait';
const LOCAL_STR_PARTITION_LEADER_WAIT = 'partition_leader_wait';
const METADATA_HYDRATION_BUDGET_DIVISOR = 2;

const {
  DEFAULT_PARTITION_VERSION,
  PARTITION_SERVICE_MESSAGE_TYPE,
  PARTITION_TRANSITION_METADATA_FIELD,
  QUERY_ERROR_MSG,
  SERVICE_TYPE,
  TABLES,
  TIMEOUT_BUDGET_CLASSIFICATION,
  getRemainingBudgetMs,
  isRetryableManagedSplitTransition,
} = SQL_QUERY_ENGINE_SHARED;

function resolveMinimumHydrationCount(minimumCount, replicaCount) {
  const normalized = Number.isInteger(minimumCount) && minimumCount > 0 ? minimumCount : 1;
  return Math.max(1, Math.min(normalized, replicaCount));
}

function countPresentReplicaServiceMetadata(engine, replicaIds) {
  let count = 0;
  for (const replicaId of replicaIds) {
    if (engine.hasServiceMetadata(replicaId)) count += 1;
  }
  return count;
}

function resolveMetadataHydrationCapMs(engine, timeoutBudget) {
  const remainingMs = timeoutBudget ?
    getRemainingBudgetMs(timeoutBudget, {now: engine.nowFn}) :
    engine.tablePartitionProvisioningTimeoutMs;
  const halfBudgetMs = Math.floor(remainingMs / METADATA_HYDRATION_BUDGET_DIVISOR);
  return Math.min(
    engine.tablePartitionProvisioningTimeoutMs,
    Math.max(engine.tablePartitionProvisioningPollIntervalMs, halfBudgetMs),
  );
}

function resolveLocalTransitionOwnerId(engine, transition) {
  const isMerge = Array.isArray(transition?.metadata?.sourcePartitionIds);
  const workflow = isMerge ? engine.managedMergeWorkflow : engine.managedSplitWorkflow;
  return workflow?.workflowOwnerId || null;
}

function isRetryScheduleDue(transition, nowMs) {
  const retry = transition?.metadata?.[PARTITION_TRANSITION_METADATA_FIELD.RETRY];
  if (!retry?.nextAttemptAt) return true;
  const nextAttemptAtMs = Date.parse(retry.nextAttemptAt);
  return !Number.isFinite(nextAttemptAtMs) || nextAttemptAtMs <= nowMs;
}

class SQLQueryEnginePartitionRoutingReadiness extends SQLQueryEngineInitialPartitionProvisioning {
  listManagedSplitPartitions() {
    if (!this.systemCache || typeof this.systemCache.getAll !== LOCAL_STR_FUNCTION) {
      return [];
    }

    const tables = this.systemCache.getAll(TABLES.TABLES) || [];
    const partitions = this.systemCache.getAll(TABLES.PARTITIONS) || [];
    const activeVersionByTableId = new Map();
    const blockedTableIds = new Set();
    const deferredTableIds = new Set();

    const nowMs = this.nowFn();
    for (const table of tables) {
      const tableId = table.table_id || table.tableId;
      if (!tableId) {
        continue;
      }
      const transition = this.parsePartitionTransition(table);
      if (transition && !isRetryableManagedSplitTransition(transition, nowMs)) {
        blockedTableIds.add(tableId);
        continue;
      }
      if (transition && !this.isManagedSplitRetryDue(transition, {tableId, nowMs})) {
        deferredTableIds.add(tableId);
      }
      activeVersionByTableId.set(
        tableId,
        this.resolveActivePartitionVersion(table),
      );
    }

    return partitions.filter((partition) => {
      const tableId = partition.table_id || partition.tableId;
      if (
        !tableId ||
        blockedTableIds.has(tableId) ||
        deferredTableIds.has(tableId)
      ) {
        return false;
      }
      if (!this.isLocalManagedSplitLeader(partition)) {
        return false;
      }
      return this.isPartitionVisibleForRouting(
        partition,
        activeVersionByTableId.get(tableId) || DEFAULT_PARTITION_VERSION,
      );
    });
  }

  /**
   * The outstanding durable split proposals: one per tables row whose
   * transition is a retryable split (BLOCKED / DEFERRED / retryable
   * FAILED) naming a source partition. The split/merge manager re-drives
   * them; `localLeader` says whether this node's manager owns the re-drive.
   * @return {Array<Object>} Proposal descriptors.
   */
  listOutstandingManagedSplitProposals() {
    if (!this.systemCache || typeof this.systemCache.getAll !== LOCAL_STR_FUNCTION) {
      return [];
    }
    const partitionsById = new Map();
    for (const partition of this.systemCache.getAll(TABLES.PARTITIONS) || []) {
      partitionsById.set(partition.partition_id || partition.partitionId, partition);
    }
    const proposals = [];
    const nowMs = this.nowFn();
    const localWorkflowOwnerId = this.managedSplitWorkflow?.workflowOwnerId || null;
    for (const table of this.systemCache.getAll(TABLES.TABLES) || []) {
      const proposal = describeOutstandingSplitProposal(
        parseTablePartitionTransition(table),
        {tableId: table.table_id || table.tableId, nowMs, localWorkflowOwnerId},
      );
      if (proposal) {
        proposals.push({
          ...proposal,
          localLeader: this.isLocalManagedSplitLeader(
            partitionsById.get(proposal.partitionId),
          ),
        });
      }
    }
    return proposals;
  }

  /**
   * Resolve whether a retryable split transition is eligible to run now.
   * Missing retry metadata remains backward-compatible and is treated as due.
   * @param {Object|null} transition
   * @return {boolean}
   * @private
   */
  isManagedSplitRetryDue(transition, context = {}) {
    const nowMs = Number.isFinite(context?.nowMs) ? context.nowMs : this.nowFn();
    const deferral = resolveManagedTransitionDeferral(transition, {
      nowMs,
      tableId: context?.tableId ?? null,
      localWorkflowOwnerId: resolveLocalTransitionOwnerId(this, transition),
    });
    return deferral === null && isRetryScheduleDue(transition, nowMs);
  }

  /**
   * Execute one managed split for a source partition.
   * @param {string} partitionId - Source partition ID.
   * @param {Object} [executionOptions={}] - Optional workflow execution hints.
   * @return {Promise<Object>} Split orchestration result.
   */
  async executeManagedSplit(partitionId, executionOptions = {}) {
    if (
      !this.managedSplitWorkflow ||
      typeof this.managedSplitWorkflow.execute !== LOCAL_STR_FUNCTION
    ) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_START_FAILED);
    }
    return this.managedSplitWorkflow.execute(partitionId, executionOptions);
  }

  /**
   * Build one managed split plan using the shared split manager median logic.
   * @param {Object} partitionInfo - Source partition row.
   * @param {string} tableName - Logical table name.
   * @param {string} tableId - Table ID.
   * @param {string} primaryKeyColumn - Partition key column.
   * @return {Promise<Object>} Split plan.
   * @private
   */
  async buildManagedSplitPlan(
    partitionInfo,
    tableName,
    tableId,
    primaryKeyColumn,
  ) {
    const manager = this.partitionSplitMergeManager;
    if (!manager || typeof manager.splitPartition !== LOCAL_STR_FUNCTION) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_START_FAILED);
    }

    return manager.splitPartition({
      partitionId: partitionInfo.partition_id || partitionInfo.partitionId,
      tableName,
      tableId,
      primaryKeyColumn,
      partitionService: {
        executeQuery: async (sql, params = []) => {
          const result = await this.queryExecutor.executeOnPartition(
            partitionInfo.partition_id || partitionInfo.partitionId,
            sql,
            params,
            true,
            true,
            false,
          );
          return {
            rows: result.rows || [],
          };
        },
        getKeyRange: () => ({
          start:
            partitionInfo.partition_key_start ??
            partitionInfo.partitionKeyStart,
          end: partitionInfo.partition_key_end ?? partitionInfo.partitionKeyEnd,
        }),
      },
    });
  }

  /**
   * Ask the source partition leader to start snapshot backfill + CDC mirroring.
   * @param {string} partitionId - Source partition ID.
   * @param {string} tableId - Table ID.
   * @param {string} tableName - Table name.
   * @param {Object} transitionMetadata - Split transition metadata.
   * @return {Promise<void>}
   * @private
   */
  async startSplitReplicationOnSourcePartition(
    partitionId,
    tableId,
    tableName,
    transitionMetadata,
  ) {
    const serviceInfo = this.queryExecutor.findPartitionService(partitionId);
    if (!serviceInfo) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_START_FAILED);
    }

    await deliverProcessedSourceReplicationStart(
      this.messageRouter, serviceInfo.address, {
        type: PARTITION_SERVICE_MESSAGE_TYPE.START_SPLIT_REPLICATION,
        partitionId,
        tableId,
        tableName,
        transitionMetadata,
      }, QUERY_ERROR_MSG.TABLE_SPLIT_START_FAILED);
  }

  /**
   * Wait for table + partition metadata to appear in local cache before
   * dispatching replica creation.
   * @param {string|null} tableId - Table ID.
   * @param {string} partitionId - Partition ID.
   * @return {Promise<void>}
   * @private
   */
  async waitForTablePartitionMetadata(
    tableId,
    partitionId,
    timeoutBudget = null,
    waitOptions = {},
  ) {
    throwIfCancellationRequested(waitOptions.cancellationToken);
    const hasTableAndPartitionMetadata = () => {
      const hasPartitionRecord =
        this.queryExecutor &&
        typeof this.queryExecutor.hasPartitionRecord === 'function' ?
          this.queryExecutor.hasPartitionRecord(partitionId) :
          false;
      const hasTableRecord = tableId ? this.hasTableMetadata(tableId) : true;
      return hasPartitionRecord && hasTableRecord;
    };
    if (hasTableAndPartitionMetadata()) {
      return;
    }

    const effectiveBudget = this.allocateControlPlaneTimeoutBudget({
      timeoutBudget,
      requestedBudgetMs: this.tablePartitionProvisioningTimeoutMs,
      minimumBudgetMs: this.tablePartitionProvisioningPollIntervalMs,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
      nestedOperation: 'table_partition_metadata_wait',
      timeoutError:
        QUERY_ERROR_MSG.TABLE_PARTITION_METADATA_TIMEOUT_PREFIX + partitionId,
    });
    const waitBudgetMs = getRemainingBudgetMs(effectiveBudget, {
      now: this.nowFn,
    });

    await this.waitForCondition(
      hasTableAndPartitionMetadata,
      waitBudgetMs,
      this.tablePartitionProvisioningPollIntervalMs,
      QUERY_ERROR_MSG.TABLE_PARTITION_METADATA_TIMEOUT_PREFIX + partitionId,
      {
        timeoutBudget: effectiveBudget,
        cancellationToken: waitOptions.cancellationToken || null,
        classification: TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
        nestedOperation: LOCAL_STR_TABLE_PARTITION_METADATA_WAIT,
        scope: {partitionId, tableId},
        observe: () => ({
          hasPartitionRecord:
            this.queryExecutor?.hasPartitionRecord?.(partitionId) === true,
          hasTableRecord: tableId ? this.hasTableMetadata(tableId) : true,
        }),
      },
    );
  }

  /**
   * Wait for at least one routable service row for the partition.
   * @param {string} partitionId - Partition ID.
   * @return {Promise<void>}
   * @private
   */
  async waitForRoutablePartitionService(
    partitionId,
    timeoutBudget = null,
    waitOptions = {},
  ) {
    await this.waitForRoutablePartitionServiceCount(
      partitionId,
      1,
      timeoutBudget,
      this.queryExecutor?.defaultRoutingReadinessDimension,
      waitOptions,
    );
  }

  /**
   * Wait for one partition service row to become visible in local cache.
   * Polls the local metadata view within the provisioning budget.
   * @param {string} replicaId - Partition service replica ID.
   * @return {Promise<void>}
   * @private
   */
  async waitForPartitionServiceMetadata(
    replicaId,
    timeoutBudget = null,
    waitOptions = {},
  ) {
    const {
      cancellationToken = null,
      conditionFn = () => this.hasServiceMetadata(replicaId),
      maxWaitMs = null,
      scope = {replicaId},
      observe = () => ({hasServiceMetadata: this.hasServiceMetadata(replicaId)}),
    } = waitOptions;
    throwIfCancellationRequested(cancellationToken);
    if (conditionFn()) {
      return;
    }

    const nestedOperation = 'partition_service_metadata_wait';
    const hasMaxWait = Number.isFinite(maxWaitMs) && maxWaitMs > 0;
    const requestedBudgetMs = hasMaxWait ?
      Math.min(this.tablePartitionProvisioningTimeoutMs, maxWaitMs) :
      this.tablePartitionProvisioningTimeoutMs;
    const effectiveBudget = this.allocateControlPlaneTimeoutBudget({
      timeoutBudget,
      requestedBudgetMs,
      minimumBudgetMs: this.tablePartitionProvisioningPollIntervalMs,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
      nestedOperation,
      timeoutError:
        QUERY_ERROR_MSG.TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX +
        replicaId,
    });
    const remainingBudgetMs = getRemainingBudgetMs(effectiveBudget, {
      now: this.nowFn,
    });
    const waitBudgetMs = hasMaxWait ?
      Math.min(requestedBudgetMs, remainingBudgetMs) :
      remainingBudgetMs;

    await this.waitForCondition(
      conditionFn,
      waitBudgetMs,
      this.tablePartitionProvisioningPollIntervalMs,
      QUERY_ERROR_MSG.TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX +
        replicaId,
      {
        timeoutBudget: effectiveBudget,
        cancellationToken,
        classification: TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
        nestedOperation,
        scope,
        observe,
      },
    );
  }

  /**
   * Best-effort metadata hydration for split quorum waits.
   * @param {string} partitionId - Partition ID.
   * @param {string[]} replicaIds - Candidate replica IDs.
   * @param {number} minimumRoutableReplicaCount - Required routable cohort.
   * @param {Object|null} timeoutBudget - Shared timeout budget.
   * @return {Promise<void>}
   * @private
   */
  async waitForMinimumRoutableReplicaMetadata(
    partitionId, replicaIds, minimumRoutableReplicaCount, timeoutBudget = null,
    routingReadinessDimension = this.queryExecutor?.defaultRoutingReadinessDimension,
    waitOptions = {},
  ) {
    throwIfCancellationRequested(waitOptions.cancellationToken);
    const uniqueReplicaIds = [...new Set(
      (Array.isArray(replicaIds) ? replicaIds : []).filter(
        (replicaId) => typeof replicaId === 'string' && replicaId.length > 0,
      ),
    )];
    if (uniqueReplicaIds.length === 0) return;
    const requiredCount = resolveMinimumHydrationCount(
      minimumRoutableReplicaCount, uniqueReplicaIds.length,
    );
    const isHydrated = () =>
      countPresentReplicaServiceMetadata(this, uniqueReplicaIds) >= requiredCount ||
      this.getRoutablePartitionServiceNodeIds(
        partitionId, routingReadinessDimension,
      ).length >= requiredCount;
    if (isHydrated()) return;
    try {
      await this.waitForPartitionServiceMetadata(partitionId, timeoutBudget, {
        cancellationToken: waitOptions.cancellationToken || null,
        conditionFn: isHydrated,
        maxWaitMs: resolveMetadataHydrationCapMs(this, timeoutBudget),
        scope: {partitionId, replicaIds: uniqueReplicaIds, requiredCount},
        observe: () => ({
          presentMetadataCount: countPresentReplicaServiceMetadata(this, uniqueReplicaIds),
          requiredCount,
        }),
      });
    } catch (_error) {
      throwIfCancellationRequested(waitOptions.cancellationToken);
      // Best-effort hydration: aggregate routable-count wait with routing repair is authoritative.
    }
  }

  /**
   * Wait for minimum routable partition service replica count.
   * @param {string} partitionId - Partition ID.
   * @param {number} minimumCount - Minimum routable replicas.
   * @return {Promise<void>}
   * @private
   */
  async waitForRoutablePartitionServiceCount(
    partitionId,
    minimumCount,
    timeoutBudget = null,
    routingReadinessDimension = this.queryExecutor
      ?.defaultRoutingReadinessDimension,
    waitOptions = {},
  ) {
    throwIfCancellationRequested(waitOptions.cancellationToken);
    const requiredCount =
      Number.isInteger(minimumCount) && minimumCount > 0 ? minimumCount : 1;
    const hasRequiredRoutableCount = () =>
      this.getRoutablePartitionServiceNodeIds(
        partitionId,
        routingReadinessDimension,
      ).length >= requiredCount;
    if (hasRequiredRoutableCount()) {
      return;
    }

    const effectiveBudget = this.allocateControlPlaneTimeoutBudget({
      timeoutBudget,
      requestedBudgetMs: this.tablePartitionProvisioningTimeoutMs,
      minimumBudgetMs: this.tablePartitionProvisioningPollIntervalMs,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
      nestedOperation: 'partition_routing_wait',
      timeoutError:
        QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX + partitionId,
    });
    const repairOptions = {
      timeoutBudget: effectiveBudget,
      cancellationToken: waitOptions.cancellationToken || null,
    };
    const checkRoutableCountWithRepair = async () => {
      if (hasRequiredRoutableCount()) {
        return true;
      }
      return (
        (await this.maybeAwaitPartitionRoutingRepair(
          partitionId,
          routingReadinessDimension,
          repairOptions,
        )) && hasRequiredRoutableCount()
      );
    };
    if (await checkRoutableCountWithRepair()) {
      return;
    }

    await this.waitForCondition(
      checkRoutableCountWithRepair,
      getRemainingBudgetMs(effectiveBudget, {now: this.nowFn}),
      this.tablePartitionProvisioningPollIntervalMs,
      QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX + partitionId,
      {
        timeoutBudget: effectiveBudget,
        cancellationToken: waitOptions.cancellationToken || null,
        classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
        nestedOperation: LOCAL_STR_PARTITION_ROUTING_WAIT,
        scope: {partitionId},
        observe: () => {
          const snapshot = this.queryExecutor.getPartitionRoutingSnapshot(
            partitionId, routingReadinessDimension,
          );
          // The count the wait condition measures, from its one authority.
          return {
            requiredCount,
            routableCount: this.getRoutablePartitionServiceNodeIds(
              partitionId, routingReadinessDimension,
            ).length,
            routingReadinessDimension,
            routing: this.queryExecutor.summarizePartitionRoutingSnapshot(snapshot),
          };
        },
      },
    );
  }

  /**
   * Await one canonical routing-owner repair when stale readiness evidence
   * filters all active partition services locally.
   * @param {string} partitionId
   * @return {Promise<boolean>}
   * @private
   */
  async maybeAwaitPartitionRoutingRepair(
    partitionId,
    routingReadinessDimension = this.queryExecutor
      ?.defaultRoutingReadinessDimension,
    options = {},
  ) {
    if (
      !partitionId ||
      !this.queryExecutor ||
      typeof this.queryExecutor.getPartitionRoutingSnapshot !== LOCAL_STR_FUNCTION ||
      typeof this.queryExecutor.maybeAwaitDeniedPartitionRoutingRepair !==
        LOCAL_STR_FUNCTION
    ) {
      return false;
    }

    let routingSnapshot = null;
    try {
      routingSnapshot = this.queryExecutor.getPartitionRoutingSnapshot(
        partitionId,
        routingReadinessDimension,
      );
    } catch (_error) {
      throwIfCancellationRequested(options?.cancellationToken);
      return false;
    }

    try {
      return await this.queryExecutor.maybeAwaitDeniedPartitionRoutingRepair(
        routingSnapshot,
        options,
      );
    } catch (_error) {
      throwIfCancellationRequested(options?.cancellationToken);
      return false;
    }
  }

  /**
   * Wait for one active leader service row to become visible for the partition.
   * @param {string} partitionId - Partition ID.
   * @return {Promise<void>}
   * @private
   */
  async waitForPartitionLeaderService(
    partitionId,
    timeoutBudget = null,
    options = {},
  ) {
    throwIfCancellationRequested(options.cancellationToken);
    const routingReadinessDimension =
      typeof options?.routingReadinessDimension === 'string' &&
      options.routingReadinessDimension.length > 0 ?
        options.routingReadinessDimension :
        this.queryExecutor?.defaultRoutingReadinessDimension;
    const hasLeaderRoute = () => {
      this.maybeInstallBootstrapLeaderOverlay(partitionId, options);
      if (
        !this.queryExecutor ||
        typeof this.queryExecutor.findPartitionLeaderAddress !== 'function'
      ) {
        return false;
      }
      const address = this.queryExecutor.findPartitionLeaderAddress(
        partitionId,
        routingReadinessDimension,
      );
      return typeof address === 'string' && address.length > 0;
    };
    if (hasLeaderRoute()) {
      return;
    }

    const effectiveBudget = this.allocateControlPlaneTimeoutBudget({
      timeoutBudget,
      requestedBudgetMs: this.tablePartitionProvisioningTimeoutMs,
      minimumBudgetMs: this.tablePartitionProvisioningPollIntervalMs,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
      nestedOperation: 'partition_leader_wait',
      timeoutError:
        QUERY_ERROR_MSG.TABLE_PARTITION_LEADER_TIMEOUT_PREFIX + partitionId,
    });
    const repairOptions = {
      timeoutBudget: effectiveBudget,
      cancellationToken: options.cancellationToken || null,
    };
    const checkLeaderRouteWithRepair = async () => {
      if (hasLeaderRoute()) {
        return true;
      }
      return (
        (await this.maybeAwaitPartitionRoutingRepair(
          partitionId,
          routingReadinessDimension,
          repairOptions,
        )) && hasLeaderRoute()
      );
    };
    if (await checkLeaderRouteWithRepair()) {
      return;
    }

    await this.waitForCondition(
      checkLeaderRouteWithRepair,
      getRemainingBudgetMs(effectiveBudget, {now: this.nowFn}),
      this.tablePartitionProvisioningPollIntervalMs,
      QUERY_ERROR_MSG.TABLE_PARTITION_LEADER_TIMEOUT_PREFIX + partitionId,
      {
        timeoutBudget: effectiveBudget,
        cancellationToken: options.cancellationToken || null,
        classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
        nestedOperation: LOCAL_STR_PARTITION_LEADER_WAIT,
        scope: {partitionId},
        observe: () => ({
          leaderRouteFound: false,
          routableCount: this.getRoutablePartitionServiceNodeIds(
            partitionId,
            routingReadinessDimension,
          ).length,
          routingReadinessDimension,
        }),
      },
    );
  }

  /**
   * Check whether table metadata is available in local cache.
   * @param {string} tableId - Table ID.
   * @return {boolean} True when table exists in cache.
   * @private
   */
  hasTableMetadata(tableId) {
    if (!tableId || !this.systemCache) {
      return false;
    }

    if (typeof this.systemCache.has === LOCAL_STR_FUNCTION) {
      return this.systemCache.has(TABLES.TABLES, tableId);
    }

    if (typeof this.systemCache.get === LOCAL_STR_FUNCTION) {
      return Boolean(this.systemCache.get(TABLES.TABLES, tableId));
    }

    if (typeof this.systemCache.filter === LOCAL_STR_FUNCTION) {
      const matches = this.systemCache.filter(
        TABLES.TABLES,
        (row) => row.table_id === tableId,
      );
      return Array.isArray(matches) && matches.length > 0;
    }

    return false;
  }

  /**
   * Get current partition service rows from the local cache.
   * @param {string} partitionId - Partition ID.
   * @return {Array<Object>} Partition service rows.
   * @private
   */
  getPartitionServiceRows(partitionId) {
    if (!partitionId || !this.systemCache) {
      return [];
    }
    if (typeof this.systemCache.filter === LOCAL_STR_FUNCTION) {
      const rows = this.systemCache.filter(
        TABLES.SERVICES,
        (service) =>
          service?.partition_id === partitionId &&
          service?.service_type === SERVICE_TYPE.PARTITION,
      );
      return Array.isArray(rows) ? rows : [];
    }
    if (typeof this.systemCache.getAll === LOCAL_STR_FUNCTION) {
      const rows = this.systemCache.getAll(TABLES.SERVICES);
      if (!Array.isArray(rows)) {
        return [];
      }
      return rows.filter(
        (service) =>
          service?.partition_id === partitionId &&
          service?.service_type === SERVICE_TYPE.PARTITION,
      );
    }
    return [];
  }

  /**
   * Resolve the canonical partition row from cache only, without routing
   * overlay fallbacks.
   * @param {string} partitionId
   * @return {Object|null}
   * @private
   */
  getCachedPartitionRecord(partitionId) {
    if (!partitionId || !this.systemCache) {
      return null;
    }
    if (typeof this.systemCache.get === LOCAL_STR_FUNCTION) {
      const record = this.systemCache.get(TABLES.PARTITIONS, partitionId);
      if (record) {
        return record;
      }
    }
    if (typeof this.systemCache.filter === LOCAL_STR_FUNCTION) {
      const records = this.systemCache.filter(
        TABLES.PARTITIONS,
        (partition) =>
          partition?.partition_id === partitionId ||
          partition?.partitionId === partitionId,
      );
      if (Array.isArray(records) && records.length > 0) {
        return records[0];
      }
    }
    if (typeof this.systemCache.getAll === LOCAL_STR_FUNCTION) {
      const records = this.systemCache.getAll(TABLES.PARTITIONS) || [];
      return (
        records.find(
          (partition) =>
            partition?.partition_id === partitionId ||
            partition?.partitionId === partitionId,
        ) || null
      );
    }
    return null;
  }
}

Object.defineProperties(
  SQLQueryEnginePartitionRoutingReadiness.prototype,
  createSQLQueryEngineRoutingMetadataMethods(),
);

export {SQLQueryEnginePartitionRoutingReadiness};

import {TABLES} from '../constants/index.js';
import {
  INITIAL_PARTITION_IDS,
} from '../bootstrap/system-table-schemas-constants.js';
import {
  CONTROL_PLANE_FAILURE_REASON,
} from '../control-plane/control-plane-error-classification.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {
  readAuthoritativeControlPlaneRows,
} from '../control-plane/control-plane-system-table-gateway.js';
import {
  resolveControlPlaneQueryTimeoutMs,
} from '../control-plane/timeout-budget.js';

const CHILD_PARTITION_READ_PLACEHOLDER = '?';
const CHILD_PARTITION_READ_SEPARATOR = ', ';
const CHILD_PARTITION_READ_SQL_PREFIX =
  'SELECT * FROM partitions WHERE partition_id IN (';
const CHILD_PARTITION_READ_SQL_SUFFIX = ')';
const CHILD_PARTITION_READ_UNAVAILABLE =
  CONTROL_PLANE_FAILURE_REASON.AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE;
const NO_PARTITIONS_POSITION = Object.freeze({
  partitionId: INITIAL_PARTITION_IDS[TABLES.PARTITIONS],
  index: 0,
  term: 0,
});
import {readCommittedGroupMemberIds} from './group-retirement-members.js';
import {observeSystemRows} from './group-retirement-redrive.js';
import {
  classifySystemPartition,
} from '../bootstrap/system-partition-classification.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  validateSqlQueryEngineTopologyAdapter,
} from './managed-workflow-topology-binding-contract.js';
import {
  readWorkflowRoutablePartitionServiceNodeIds,
  repairWorkflowPartitionRouting,
} from './managed-workflow-ownership-core.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_REPLICA_HANDLER_ADDRESS_SUFFIX = '/service/replica-handler';
const ADAPTER_NAME = 'ManagedSplitTopologyAdapter';

const REQUIRED_SPLIT_ENGINE_METHODS = Object.freeze([
  'getPartitionInfo',
  'getTableInfo',
  'parsePartitionTransition',
  'isLocalManagedSplitLeader',
  'resolveActivePartitionVersion',
  'buildManagedSplitPlan',
  'resolveProvisionTargetNodeIds',
  'getRoutablePartitionServiceNodeIds',
  'captureManagedSplitTopologySnapshot',
  'calculateQuorumReplicaCount',
  'createControlPlaneTimeoutBudget',
  'estimateSplitAdmissionBytes',
  'waitForTablePartitionMetadata',
  'probeInitialTablePartitionProvisioning',
  'provisionInitialTablePartition',
  'startSplitReplicationOnSourcePartition',
  'maybeAwaitPartitionRoutingRepair',
  'sleep',
]);

function getRuntimeView(runtime) {
  return runtime.systemCache;
}

class ManagedSplitTopologyAdapter {
  constructor(options = {}) {
    this.sqlQueryEngine = validateSqlQueryEngineTopologyAdapter(
      ADAPTER_NAME,
      options,
      REQUIRED_SPLIT_ENGINE_METHODS,
    );
  }

  getCDCIntegrationService() {
    return this.sqlQueryEngine.cdcIntegrationService || null;
  }

  getPartitionInfo(partitionId) {
    return this.sqlQueryEngine.getPartitionInfo(partitionId) || null;
  }

  async readAuthoritativeChildPartitionRows(partitionIds) {
    const ids = Array.isArray(partitionIds) ? partitionIds.filter(Boolean) : [];
    if (ids.length === 0) return [];
    const placeholders = ids
      .map(() => CHILD_PARTITION_READ_PLACEHOLDER)
      .join(CHILD_PARTITION_READ_SEPARATOR);
    const answer = await readOwnerFact(
      (tableName, sql, params, readOptions) => readAuthoritativeControlPlaneRows(
        this.sqlQueryEngine.controlPlaneSystemTableGateway,
        tableName,
        sql,
        params,
        readOptions,
      ),
      {
        tableName: TABLES.PARTITIONS,
        sql: `${CHILD_PARTITION_READ_SQL_PREFIX}${placeholders}${CHILD_PARTITION_READ_SQL_SUFFIX}`,
        params: ids,
        floor: NO_PARTITIONS_POSITION,
        deadline: {timeoutMs: resolveControlPlaneQueryTimeoutMs()},
        routingReadinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      },
    );
    if (answer.state !== OWNER_FACT_STATE.READY) {
      const errorMessage = answer.reason || CHILD_PARTITION_READ_UNAVAILABLE;
      throw Object.assign(
        new Error(errorMessage),
        {
          cause: answer,
          failureCode: answer.reason,
          deferRetry: true,
          retryable: true,
        },
      );
    }
    return ownerFactRows(answer);
  }

  getTableInfo(tableNameOrId) {
    return this.sqlQueryEngine.getTableInfo(tableNameOrId) || null;
  }

  listTableInfos() {
    return getRuntimeView(this.sqlQueryEngine)?.getAll(TABLES.TABLES) || [];
  }

  parsePartitionTransition(tableInfo) {
    return this.sqlQueryEngine.parsePartitionTransition(tableInfo) || null;
  }

  isLocalManagedSplitLeader(partitionInfo) {
    return this.sqlQueryEngine.isLocalManagedSplitLeader(partitionInfo) ===
      true;
  }

  resolveActivePartitionVersion(tableInfo) {
    return this.sqlQueryEngine.resolveActivePartitionVersion(tableInfo) || 1;
  }

  buildManagedSplitPlan(...args) {
    return this.sqlQueryEngine.buildManagedSplitPlan(...args);
  }

  resolveProvisionTargetNodeIds(replicaCount) {
    return this.sqlQueryEngine.resolveProvisionTargetNodeIds(replicaCount) ||
      [];
  }

  getRoutablePartitionServiceNodeIds(partitionId) {
    return readWorkflowRoutablePartitionServiceNodeIds(this.sqlQueryEngine, partitionId);
  }

  repairPartitionRouting(partitionId, options = {}) {
    return repairWorkflowPartitionRouting(this.sqlQueryEngine, partitionId, options);
  }

  isSystemTablePartitionId(partitionId) {
    return Boolean(this.sqlQueryEngine.rebalanceCoordinator) &&
      classifySystemPartition({partitionId}).systemTable;
  }

  captureTopologySnapshot(context) {
    return this.sqlQueryEngine
      .captureManagedSplitTopologySnapshot(context) || null;
  }

  calculateQuorumReplicaCount(replicaCount) {
    return this.sqlQueryEngine.calculateQuorumReplicaCount(replicaCount);
  }

  get storageAdmissionService() {
    return this.sqlQueryEngine.rebalanceCoordinator
      ?.storageAdmissionService || null;
  }

  get messageRouter() {
    return this.sqlQueryEngine.messageRouter || null;
  }

  createExecutionTimeoutBudget() {
    return this.sqlQueryEngine.createControlPlaneTimeoutBudget(
      this.sqlQueryEngine.tablePartitionProvisioningTimeoutMs,
    );
  }

  estimateSplitAdmissionBytes(partitionInfo, tableInfo) {
    return this.sqlQueryEngine
      .estimateSplitAdmissionBytes(partitionInfo, tableInfo);
  }

  waitForTablePartitionMetadata(tableId, partitionId, timeoutBudget) {
    return this.sqlQueryEngine.waitForTablePartitionMetadata(
      tableId,
      partitionId,
      timeoutBudget,
    );
  }

  probeInitialTablePartitionProvisioning(context) {
    return this.sqlQueryEngine.probeInitialTablePartitionProvisioning(context);
  }

  provisionInitialTablePartition(context) {
    return this.sqlQueryEngine.provisionInitialTablePartition(context);
  }

  startSplitReplicationOnSourcePartition(
    partitionId,
    tableId,
    tableName,
    transitionMetadata,
  ) {
    return this.sqlQueryEngine.startSplitReplicationOnSourcePartition(
      partitionId,
      tableId,
      tableName,
      transitionMetadata,
    );
  }

  /**
   * List authoritative partitions rows belonging to one table. Used by
   * the split workflow to compute the non-participating sibling set
   * that must be carried forward into the target epoch at cutover.
   * @param {string} tableId - Table ID.
   * @return {Array<Object>} Partitions rows.
   */
  listTablePartitionRows(tableId) {
    const rows =
      getRuntimeView(this.sqlQueryEngine)?.getAll(TABLES.PARTITIONS) || [];
    return rows.filter((row) => {
      const rowTableId = row?.table_id ?? row?.tableId;
      return String(rowTableId || '') === String(tableId || '');
    });
  }

  /**
   * List authoritative services rows hosting replicas of one partition.
   * Used by the split workflow to enumerate the retired source raft
   * group (and the aborted children) at dissolution/teardown.
   * @param {string} partitionId - Partition ID.
   * @return {Array<Object>} Services rows.
   */
  listPartitionServiceRows(partitionId) {
    const rows =
      getRuntimeView(this.sqlQueryEngine)?.getAll(TABLES.SERVICES) || [];
    return rows.filter((row) => {
      const rowPartitionId = row?.partition_id ?? row?.partitionId;
      return String(rowPartitionId || '') === String(partitionId || '');
    });
  }

  /**
   * The committed member identities of one partition's group (voters and
   * learners), read from its leader by the creation owner's
   * committed-membership read over this node's rebalance coordinator: the
   * group-retirement step's frozen member set (group-retirement-members.js).
   * @param {string} partitionId - Partition ID.
   * @return {Promise<string[]>} Throws the read's typed refusal.
   */
  readCommittedGroupMembers(partitionId) {
    return readCommittedGroupMemberIds(
      this.sqlQueryEngine.rebalanceCoordinator || null, partitionId);
  }

  /**
   * Observe nodes-, services-, partitions- and tables-row changes (the
   * workflow owner's group-retirement events: node ready/departed, member
   * row changed, group row changed, retiring record).
   * @param {Function} listener - (tableName, operation, row) => void.
   * @return {Function|null} Unsubscribe.
   */
  observeSystemRows(listener) {
    return observeSystemRows(getRuntimeView(this.sqlQueryEngine),
      listener);
  }

  /**
   * Deliver one replica-removal request to the node hosting a retired
   * replica. Reuses the existing rebalancer REMOVE_REPLICA node
   * handler (ReplicaHandler.handleRemoveReplica).
   * @param {Object} request - Replica removal request.
   * @param {string} request.nodeId - Hosting node ID.
   * @return {Promise<Object>} Handler response.
   */
  deliverReplicaRemoval(request) {
    const nodeId = String(request?.nodeId || '');
    if (!nodeId || !this.messageRouter) {
      return Promise.resolve(null);
    }
    return this.messageRouter.deliver(
      nodeId + LOCAL_STR_REPLICA_HANDLER_ADDRESS_SUFFIX,
      request.message,
    ).then(({answer}) => answer);
  }

  /**
   * Observe the query plane's routing evidence for one split child: its
   * canonical leader node and the node ids whose services are routable
   * on the serve dimension the write path uses. The workflow owner
   * decides cutover readiness from this evidence.
   * @param {string} partitionId - Child partition ID.
   * @return {{leaderNodeId: string, routableNodeIds: string[]}}
   */
  resolveSplitChildLeaderRoutingEvidence(partitionId) {
    const queryExecutor = this.sqlQueryEngine.queryExecutor;
    if (typeof queryExecutor?.getPartitionRoutingSnapshot !==
        LOCAL_STR_FUNCTION) {
      return {leaderNodeId: '', routableNodeIds: []};
    }
    const routingSnapshot = queryExecutor.getPartitionRoutingSnapshot(
      partitionId,
      CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
    );
    return {
      leaderNodeId: String(routingSnapshot?.canonicalLeaderNodeId || ''),
      routableNodeIds: (routingSnapshot?.routableServices || [])
        .map((service) => String(service?.node_id ?? service?.nodeId ?? ''))
        .filter((nodeId) => nodeId.length > 0),
    };
  }

  /**
   * Request one canonical routing-owner repair when a split child's
   * leader or serve-routable services are not yet visible locally.
   * @param {string} partitionId - Child partition ID.
   * @param {Object} [options] - Repair options.
   * @return {Promise<boolean>}
   */
  repairSplitChildLeaderRoutingEvidence(partitionId, options = {}) {
    return this.sqlQueryEngine.maybeAwaitPartitionRoutingRepair(
      partitionId,
      CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
      options,
    );
  }

  /**
   * The engine's table-partition provisioning poll cadence: the wait
   * interval every routable wait already runs on.
   * @return {number}
   */
  resolveRoutingWaitPollIntervalMs() {
    return this.sqlQueryEngine.tablePartitionProvisioningPollIntervalMs;
  }

  /**
   * Sleep through the engine's clock-owned sleep.
   * @param {number} ms
   * @return {Promise<void>}
   */
  delay(ms) {
    return this.sqlQueryEngine.sleep(ms);
  }

  get logger() {
    return this.sqlQueryEngine.logger || console;
  }

  get transactionCoordinator() {
    return this.sqlQueryEngine.transactionCoordinator || null;
  }
}

export {ManagedSplitTopologyAdapter};

import {TABLES} from '../../src/constants/index.js';
import {
  ManagedSplitWorkflow,
} from '../../src/partition/managed-split-workflow.js';
import {
  DistributedTransactionCoordinator,
} from '../../src/query/distributed/distributed-transaction-coordinator.js';
import {
  STORAGE_ADMISSION_DECISION_TYPE,
  STORAGE_ADMISSION_OPERATION_TYPE,
} from '../../src/rebalancer/storage-admission-constants.js';
import {tablesColumnOf} from './tables-row-defaults.js';

function createAdmissionResult(overrides = {}) {
  return {
    allowed: true,
    decisionType: STORAGE_ADMISSION_DECISION_TYPE.ADMITTED,
    operationType: STORAGE_ADMISSION_OPERATION_TYPE.PARTITION_SPLIT,
    requiredReplicaCount: 2,
    eligibleNodeIds: ['node-a', 'node-b'],
    ineligibleNodes: [],
    blockingReasons: [],
    decisionTimestamp: '1970-01-01T00:00:01.000Z',
    ...overrides,
  };
}

function createTransactionCoordinator(now = () => 1000) {
  return new DistributedTransactionCoordinator({
    beginParticipant: async () => {},
    prepareParticipant: async () => {},
    commitParticipant: async () => {},
    rollbackParticipant: async () => {},
    now,
  });
}

function buildWorkflow(options = {}) {
  const updateCalls = options.updateCalls || [];
  // One shared durable tables row per built workflow so the ownership
  // CAS (conditional on the previous partition_transition_metadata
  // payload) observes its own prior writes: the default mock applies
  // updates to this row, and the row is threaded into getTableInfo /
  // listTableInfos / durableTableRows below unless the caller supplies
  // its own.
  const sharedTableRow = {
    table_id: 'tbl-users',
    table_name: 'users',
    partition_key: 'id',
    partition_key_type: 'TEXT',
    active_partition_version: 1,
    partition_transition_state: null,
    partition_transition_metadata: null,
  };
  const insertCalls = options.insertCalls || [];
  const admissionCalls = options.admissionCalls || [];
  const probeProvisioningCalls = options.probeProvisioningCalls || [];
  const provisionCalls = options.provisionCalls || [];
  const durableTableRows = Array.isArray(options.durableTableRows) ?
    options.durableTableRows :
    [sharedTableRow];
  const defaultTableInfo = {
    table_id: 'tbl-users',
    table_name: 'users',
    partition_key: 'id',
    partition_key_type: 'TEXT',
    active_partition_version: 1,
    partition_transition_state: null,
    partition_transition_metadata: null,
  };
  const resolvedTableInfo = durableTableRows && durableTableRows.length > 0 ?
    durableTableRows[0] :
    (options.tableInfo || defaultTableInfo);
  const transactionCoordinator =
    Object.prototype.hasOwnProperty.call(options, 'transactionCoordinator') ?
      options.transactionCoordinator :
      createTransactionCoordinator(options.now || (() => 1000));
  const workflow = new ManagedSplitWorkflow({
    workflowOwnerId: options.workflowOwnerId,
    nodeId: 'node-a',
    cdcIntegrationService: options.cdcIntegrationService || {
      async updateSystemTableRow(tableName, whereClause, data, updateOptions) {
        updateCalls.push({tableName, whereClause, data, options: updateOptions});
        // Model the real CDC seam: every where-clause column is an
        // exact-match predicate. The ownership CAS guards on the full
        // previous partition_transition_metadata payload — a mock that
        // applies data without honouring that predicate would let a
        // stale claim/transition "land" in tests while the real
        // conditional update would match zero rows.
        const matchesWhere = (row) => Object.entries(whereClause || {})
          .every(([column, expected]) => {
            const actual = tablesColumnOf(row, column);
            if (expected === null || expected === undefined) {
              return actual === null || actual === undefined;
            }
            return String(actual ?? '') === String(expected);
          });
        let affectedRows = 0;
        if (tableName === TABLES.TABLES &&
            durableTableRows &&
            durableTableRows.length > 0) {
          if (matchesWhere(durableTableRows[0])) {
            Object.assign(durableTableRows[0], data);
            affectedRows = 1;
          }
        } else {
          // No durable row to match: the default single-row world.
          affectedRows = 1;
        }
        return {success: true, affectedRows};
      },
      async insertSystemTableRow(tableName, row, options) {
        insertCalls.push({tableName, row, options});
        return {success: true, affectedRows: 1};
      },
    },
    getPartitionInfo: options.getPartitionInfo || (() => ({
      partition_id: 'users-p1',
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'TEXT',
      replica_count: 3,
      leader_node_id: 'node-a',
      size_bytes: 128,
    })),
    getTableInfo: options.getTableInfo ||
      (() => durableTableRows ? durableTableRows[0] : resolvedTableInfo),
    listTableInfos: options.listTableInfos ||
      (() => durableTableRows ? durableTableRows : [resolvedTableInfo]),
    parsePartitionTransition: options.parsePartitionTransition || (() => null),
    isLocalManagedSplitLeader: options.isLocalManagedSplitLeader ||
      (() => true),
    resolveActivePartitionVersion: options.resolveActivePartitionVersion ||
      (() => 1),
    buildManagedSplitPlan: options.buildManagedSplitPlan || (async () => ({
      medianKey: 'm',
      leftPartition: {
        partitionId: 'users-p-left',
        keyRange: {start: null, end: 'm'},
      },
      rightPartition: {
        partitionId: 'users-p-right',
        keyRange: {start: 'm', end: null},
      },
    })),
    calculateQuorumReplicaCount: options.calculateQuorumReplicaCount ||
      (() => 2),
    resolveProvisionTargetNodeIds: options.resolveProvisionTargetNodeIds ||
      (() => ['node-a', 'node-b', 'node-c']),
    getRoutablePartitionServiceNodeIds:
      options.getRoutablePartitionServiceNodeIds ||
      (() => ['node-a', 'node-b']),
    repairPartitionRouting: options.repairPartitionRouting || null,
    captureTopologySnapshot:
      options.captureTopologySnapshot || null,
    storageAdmissionService:
      Object.hasOwn(options, 'storageAdmissionService') ?
        options.storageAdmissionService :
        {
          async checkSplit(payload) {
            admissionCalls.push(payload);
            return createAdmissionResult();
          },
        },
    pressureGovernor: options.pressureGovernor || null,
    waitForTablePartitionMetadata:
      options.waitForTablePartitionMetadata || (async () => {}),
    probeInitialTablePartitionProvisioning:
      options.probeInitialTablePartitionProvisioning || (async (context) => {
        probeProvisioningCalls.push(context);
        return {
          existingRoutableNodeIds: [],
          candidateTargetNodeIds: Array.isArray(context?.targetNodeIds) ?
            [...context.targetNodeIds] :
            [],
          admittedTargetNodeIds: Array.isArray(context?.targetNodeIds) ?
            [...context.targetNodeIds] :
            [],
          rejectedTargetNodePlans: [],
          maximumProvisionableReplicaCount: Array.isArray(
            context?.targetNodeIds,
          ) ?
            context.targetNodeIds.length :
            0,
        };
      }),
    provisionInitialTablePartition:
      options.provisionInitialTablePartition || (async (context) => {
        provisionCalls.push(context);
      }),
    startSplitReplicationOnSourcePartition:
      options.startSplitReplicationOnSourcePartition || (async () => {}),
    listTablePartitionRows:
      options.listTablePartitionRows || (() => []),
    listPartitionServiceRows:
      options.listPartitionServiceRows || (() => []),
    // The group leader's committed configuration (production: the
    // committed-membership read): here, the replicas the test's own rows
    // declare for the group. No rows: membership unavailable.
    readCommittedGroupMembers: options.readCommittedGroupMembers ||
      (async (partitionId) => {
        const listRows = options.listPartitionServiceRows || (() => []);
        const rows = listRows(partitionId) || [];
        const replicaIds = rows
          .map((row) => String(row?.replica_id ?? row?.replicaId ?? ''))
          .filter((id) => id.length > 0);
        const nodeIdsByReplicaId = Object.fromEntries(rows
          .map((row) => [
            String(row?.replica_id ?? row?.replicaId ?? ''),
            String(row?.node_id ?? row?.nodeId ?? ''),
          ])
          .filter(([replicaId, nodeId]) => replicaId.length > 0 && nodeId.length > 0));
        return {replicaIds, nodeIdsByReplicaId};
      }),
    deliverReplicaRemoval:
      options.deliverReplicaRemoval || (async () => null),
    // Cutover readiness evidence: by default every child's canonical
    // leader is serve-routable, so the healthy cutover path is unchanged.
    resolveSplitChildLeaderRoutingEvidence:
      options.resolveSplitChildLeaderRoutingEvidence ||
      (() => ({leaderNodeId: 'node-a', routableNodeIds: ['node-a', 'node-b']})),
    repairSplitChildLeaderRoutingEvidence:
      options.repairSplitChildLeaderRoutingEvidence || null,
    resolveRoutingWaitPollIntervalMs:
      options.resolveRoutingWaitPollIntervalMs || null,
    delay: options.delay || null,
    createExecutionTimeoutBudget: options.createExecutionTimeoutBudget || null,
    splitCompletionListener: options.splitCompletionListener || null,
    logger: options.logger || {info() {}, error() {}, warn() {}},
    now: options.now || (() => 1000),
    transactionCoordinator,
    groupRetirementScheduler: options.groupRetirementScheduler,
    groupRetirementLeaseScheduler: options.groupRetirementLeaseScheduler,
    workflowLeaseMs: options.workflowLeaseMs,
  });

  // Expose the durable row so tests can drive the ownership claim
  // through the real method and inspect the CAS witness chain.
  const durableRow = durableTableRows ? durableTableRows[0] : null;

  return {
    workflow,
    updateCalls,
    insertCalls,
    admissionCalls,
    probeProvisioningCalls,
    provisionCalls,
    durableRow,
  };
}

export {
  buildWorkflow,
  createAdmissionResult,
  createTransactionCoordinator,
};

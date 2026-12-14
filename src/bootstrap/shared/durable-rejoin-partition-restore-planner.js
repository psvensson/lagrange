import fs from 'node:fs';
import path from 'node:path';
import {durableRowVersion} from '../../utils/replica-lifecycle-version.js';
import {readOperationRecordWorkflowStep} from '../../rebalancer/replica-operation-progress.js';
import {assertCritical} from '../../utils/assert.js';
import {
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
  UNIFIED_SERVICE_TYPE,
} from '../../constants/index.js';
import {
  ReplicaStatus,
  TERMINAL_STATUSES,
  isTerminalStep,
  isValidWorkflowStep,
} from '../../rebalancer/replica-status.js';
import {
  buildReplicatedServiceBootstrapTopology,
  formatReplicatedServiceAddress,
} from '../../service/replicated-service-topology.js';
import {
  getSchemaByTableName,
} from '../system-table-schemas-constants.js';
import {getPartitionDbPath} from '../../storage/data-directory-manager.js';
import {durableRecordBootstrap} from
  '../../raft/raft-committed-membership-stamp.js';
import {
  isCatchupLearnerRaftRole,
  isVoterRaftRole,
} from '../../raft/replica-voter-readiness.js';
import {
  REPLICATION_TARGET_SOURCE,
  resolveDesiredReplicationFactor,
} from '../replication-target-authority.js';
import {STORAGE_DEFAULT} from '../../storage/storage-constants.js';
import {RAFT_ROLE} from '../../raft/constants.js';
import {inspectOnDiskDurableReplicaVoter} from
  '../../partition/durable-replica-voter-inspection.js';
import {isDurableReplicaLifecycleClosed} from
  '../../node/replica-handler-remove-execution-methods.js';


const RESTORABLE_DURABLE_REJOIN_PARTITION_STATUSES = new Set([
  ReplicaStatus.ACTIVE,
  SERVICE_STATUS.ACTIVE,
]);

function normalizeJoinMetadataString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readJoinCacheRows(systemTableCache, tableName) {
  if (!systemTableCache) {
    return [];
  }
  if (typeof systemTableCache.getAll === 'function') {
    const rows = systemTableCache.getAll(tableName);
    return Array.isArray(rows) ? rows : [];
  }
  if (typeof systemTableCache.filter === 'function') {
    const rows = systemTableCache.filter(tableName, () => true);
    return Array.isArray(rows) ? rows : [];
  }
  return [];
}

function getJoinCacheRow(
  systemTableCache,
  tableName,
  key,
  predicate = null,
) {
  if (key !== null &&
      key !== undefined &&
      typeof systemTableCache?.get === 'function') {
    const row = systemTableCache.get(tableName, key);
    if (row) {
      return row;
    }
  }
  if (typeof predicate !== 'function') {
    return null;
  }
  return readJoinCacheRows(systemTableCache, tableName)
    .find(predicate) || null;
}

function filterRestorablePartitionServiceRows(serviceRows, partitionId) {
  return serviceRows.filter((row) => {
    return normalizeJoinMetadataString(
      row?.partition_id,
    ) === partitionId &&
      normalizeJoinMetadataString(
        row?.service_type,
      ).toLowerCase() === SERVICE_TYPE.PARTITION &&
      RESTORABLE_DURABLE_REJOIN_PARTITION_STATUSES.has(
        normalizeJoinMetadataString(
          row?.status,
        ).toLowerCase(),
      );
  });
}

function hasActiveReplicaOperationOwner(systemTableCache, partitionId) {
  return readJoinCacheRows(systemTableCache, TABLES.REPLICA_OPERATIONS)
    .some((row) => {
      const entityType = normalizeJoinMetadataString(
        row?.entity_type || row?.entityType,
      ).toLowerCase();
      if (entityType.length > 0 &&
          entityType !== SERVICE_TYPE.PARTITION) {
        return false;
      }

      const operationPartitionId = normalizeJoinMetadataString(
        row?.entity_id ||
          row?.entityId ||
          row?.partition_id ||
          row?.partitionId,
      );
      if (operationPartitionId !== partitionId) {
        return false;
      }

      const operationType = normalizeJoinMetadataString(
        row?.type,
      ).toUpperCase();
      const workflowStep = normalizeJoinMetadataString(
        readOperationRecordWorkflowStep(row),
      ).toUpperCase();
      if (operationType.length > 0 &&
          workflowStep.length > 0 &&
          isValidWorkflowStep(operationType, workflowStep)) {
        return !isTerminalStep(operationType, workflowStep);
      }

      const status = normalizeJoinMetadataString(
        row?.status,
      ).toLowerCase();
      return status.length === 0 ||
        !TERMINAL_STATUSES.includes(status);
    });
}

function isDurableRejoinLearnerRow(serviceRow) {
  return isCatchupLearnerRaftRole(serviceRow?.raft_role);
}

function resolvePartitionRowForRestore(systemTableCache, partitionRowById, partitionId, replicaId) {
  if (partitionRowById.has(partitionId)) {
    return partitionRowById.get(partitionId);
  }
  const partitionRow = getJoinCacheRow(
    systemTableCache,
    TABLES.PARTITIONS,
    partitionId,
    (row) => normalizeJoinMetadataString(row?.partition_id) === partitionId,
  );
  assertCritical(
    partitionRow,
    `Missing partition metadata for durable rejoin replica ${replicaId}`,
  );
  partitionRowById.set(partitionId, partitionRow);
  return partitionRow;
}

function isOverTargetRowAuthoritativeForRestore(partitionRow, serviceRow, nodeId) {
  if (normalizeJoinMetadataString(partitionRow?.leader_node_id) === nodeId) {
    return true;
  }
  const status = normalizeJoinMetadataString(serviceRow?.status).toLowerCase();
  return status === SERVICE_STATUS.ACTIVE && isVoterRaftRole(serviceRow?.raft_role);
}

function shouldRestoreDurableRejoinPartition({
  systemTableCache,
  partitionId,
  partitionRow,
  partitionServiceRows,
  nodeId,
  serviceRow,
}) {
  // Row decode is owned by the single policy authority; an undeclared policy
  // keeps this planner's explicit conservative branch (restore).
  const desiredTarget = resolveDesiredReplicationFactor(partitionRow);
  if (desiredTarget.source === REPLICATION_TARGET_SOURCE.UNDECLARED) {
    return true;
  }
  if (partitionServiceRows.length <= desiredTarget.replicationFactor) {
    return true;
  }
  if (isOverTargetRowAuthoritativeForRestore(partitionRow, serviceRow, nodeId)) {
    return true;
  }
  return hasActiveReplicaOperationOwner(systemTableCache, partitionId);
}

function buildDurableRejoinPartitionRestoreOptions({
  systemTableCache,
  serviceRows,
  serviceRow,
  partitionId,
  replicaId,
  nodeId,
  dataDir,
}) {
  const partitionRow = getJoinCacheRow(
    systemTableCache,
    TABLES.PARTITIONS,
    partitionId,
    (row) => normalizeJoinMetadataString(
      row?.partition_id,
    ) === partitionId,
  );
  assertCritical(
    partitionRow,
    `Missing partition metadata for durable rejoin replica ${replicaId}`,
  );

  const tableId = normalizeJoinMetadataString(
    partitionRow.table_id || partitionRow.table_name,
  );
  assertCritical(
    tableId,
    `Missing table metadata reference for durable rejoin partition ${partitionId}`,
  );

  const tableName = normalizeJoinMetadataString(
    partitionRow.table_name || tableId,
  );
  const tableRow = getJoinCacheRow(
    systemTableCache,
    TABLES.TABLES,
    tableId,
    (row) => normalizeJoinMetadataString(
      row?.table_id,
    ) === tableId ||
      normalizeJoinMetadataString(
        row?.table_name,
      ) === tableName,
  );
  let schema = null;
  if (tableRow?.schema_definition) {
    schema = typeof tableRow.schema_definition === 'string' ?
      JSON.parse(tableRow.schema_definition) :
      tableRow.schema_definition;
  } else {
    schema = getSchemaByTableName(tableName);
  }
  assertCritical(
    schema,
    `Missing schema definition for durable rejoin partition ${partitionId}`,
  );

  const partitionServiceRows = filterRestorablePartitionServiceRows(
    serviceRows,
    partitionId,
  );
  const topology = buildReplicatedServiceBootstrapTopology({
    serviceType: SERVICE_TYPE.PARTITION,
    serviceRows: partitionServiceRows,
    targetReplicaId: replicaId,
    targetNodeId: nodeId,
    targetAddress: serviceRow?.address,
  });

  const leaderNodeId = normalizeJoinMetadataString(
    partitionRow?.leader_node_id,
  );
  const leaderService = leaderNodeId.length > 0 ?
    partitionServiceRows.find((row) =>
      normalizeJoinMetadataString(
        row?.node_id,
      ) === leaderNodeId,
    ) :
    null;
  const leaderReplicaId = normalizeJoinMetadataString(
    leaderService?.replica_id ||
      leaderService?.service_id,
  );
  const leaderAddress = leaderService ?
    formatReplicatedServiceAddress(
      SERVICE_TYPE.PARTITION,
      leaderNodeId,
      leaderReplicaId,
      leaderService?.address,
    ) :
    null;

  const version = durableRowVersion(serviceRow);
  return {
    serviceType: UNIFIED_SERVICE_TYPE.PARTITION,
    partitionId,
    tableId,
    tableName,
    schema,
    keyRange: {
      start: partitionRow.partition_key_start ?? null,
      end: partitionRow.partition_key_end ?? null,
    },
    replicaId,
    // The rows are this replica's address book only: its consensus opens
    // from its own durable record, and a replica without one is refused
    // (DURABLE_RECORD_MISSING) rather than bootstrapped from rows (O4).
    replicaIds: topology?.replicaIds || [],
    peerAddresses: topology?.peerAddresses || [],
    bootstrapMembership: durableRecordBootstrap(),
    nodeId,
    dbPath: getPartitionDbPath(
      dataDir,
      partitionId,
      replicaId,
    ),
    leaderAddress,
    isJoiningExistingGroup: isDurableRejoinLearnerRow(serviceRow),
    deferElection: true,
    suppressLifecycleLogs: true,
    restoringExistingReplica: true,
    lifecycleAuthority: {
      nodeId: serviceRow.node_id,
      partitionId: serviceRow.partition_id,
      replicaId: serviceRow.service_id,
      replicaCreatedAt: serviceRow.created_at,
      serviceType: serviceRow.service_type,
      status: serviceRow.status,
      durableVersionColumn: version?.column ?? null,
      durableVersion: version?.value ?? null,
    },
  };
}

const DURABLE_REJOIN_RESTORE_SKIPPED_MSG =
  'Durable rejoin restore skipped for partition with incomplete metadata';
const UNPUBLISHED_RECOVERY_VOTER_DISK_SCAN_SKIPPED_MSG =
  'Durable rejoin disk scan skipped for unpublished recovery voters';
const QUARANTINED_SUFFIX = '.quarantined';

function readDirectoryEntries(dirPath, logger, nodeId) {
  if (!fs.existsSync(dirPath)) {
    return Object.freeze({readable: false, entries: []});
  }
  try {
    return Object.freeze({
      readable: true,
      entries: fs.readdirSync(dirPath, {withFileTypes: true}),
    });
  } catch (error) {
    logger?.warn?.(UNPUBLISHED_RECOVERY_VOTER_DISK_SCAN_SKIPPED_MSG, {
      nodeId,
      dirPath,
      error: error?.message || String(error),
    });
    return Object.freeze({readable: false, errorCode: error?.code ?? null, entries: []});
  }
}

function extractReplicaIdFromDbFileName(fileName) {
  const ext = STORAGE_DEFAULT.DB_EXT;
  if (!fileName.endsWith(ext) || fileName.endsWith(QUARANTINED_SUFFIX)) return '';
  return fileName.slice(0, fileName.length - ext.length);
}

function buildUnpublishedRecoveryTargetVoterPlan({
  systemTableCache,
  serviceRows,
  partitionId,
  replicaId,
  nodeId,
  dataDir,
  recoveryTargetRecord,
}) {
  const syntheticServiceRow = {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: partitionId,
    node_id: nodeId,
    service_type: SERVICE_TYPE.PARTITION,
    status: SERVICE_STATUS.ACTIVE,
    raft_role: RAFT_ROLE.FOLLOWER,
    created_at: recoveryTargetRecord.targetReplicaCreatedAt,
    address: `${nodeId}/partition/${replicaId}`,
  };
  const plan = buildDurableRejoinPartitionRestoreOptions({
    systemTableCache,
    serviceRows,
    serviceRow: syntheticServiceRow,
    partitionId,
    replicaId,
    nodeId,
    dataDir,
  });
  return {
    ...plan,
    unpublishedRecoveryTargetVoter: true,
    lifecycleAuthority: {
      nodeId,
      partitionId,
      replicaId,
      replicaCreatedAt: recoveryTargetRecord.targetReplicaCreatedAt ?? null,
      serviceType: SERVICE_TYPE.PARTITION,
      status: SERVICE_STATUS.ACTIVE,
      durableVersionColumn: null,
      durableVersion: null,
    },
  };
}

function isUnpublishedRecoveryTargetCandidate(inspection, replicaId, nodeId) {
  const target = inspection.recoveryTargetRecord;
  return inspection.committedVoter === true &&
    inspection.locallyExcludedFenced !== true &&
    inspection.lifecycleClosed !== true &&
    target !== null &&
    target.targetReplicaId === replicaId &&
    target.targetNodeId === nodeId;
}

function discoverUnpublishedVotersInPartitionDir({
  partitionDir,
  partitionId,
  nodeId,
  seenReplicaIds,
  knownServiceReplicaIdsOnNode,
  logger,
}) {
  const dirRead = readDirectoryEntries(partitionDir, logger, nodeId);
  if (!dirRead.readable) return [];
  const candidates = [];
  for (const fileEntry of dirRead.entries) {
    if (!fileEntry.isFile()) continue;
    const replicaId = extractReplicaIdFromDbFileName(fileEntry.name);
    if (replicaId.length === 0 || seenReplicaIds.has(replicaId) ||
        knownServiceReplicaIdsOnNode.has(replicaId)) {
      continue;
    }
    const inspection = inspectOnDiskDurableReplicaVoter(
      path.join(partitionDir, fileEntry.name),
      partitionId,
      replicaId,
      {isLifecycleClosed: isDurableReplicaLifecycleClosed},
    );
    if (!isUnpublishedRecoveryTargetCandidate(inspection, replicaId, nodeId)) continue;
    candidates.push({
      partitionId,
      replicaId,
      recoveryTargetRecord: inspection.recoveryTargetRecord,
    });
  }
  return candidates;
}

function materializeUnpublishedRecoveryTargetPlans(candidates, context) {
  const {
    systemTableCache,
    serviceRows,
    nodeId,
    dataDir,
    seenReplicaIds,
    failedPartitionIds,
    logger,
  } = context;
  const plans = [];
  for (const candidate of candidates) {
    const {partitionId, replicaId, recoveryTargetRecord} = candidate;
    if (seenReplicaIds.has(replicaId) || failedPartitionIds.has(partitionId)) continue;
    try {
      seenReplicaIds.add(replicaId);
      plans.push(buildUnpublishedRecoveryTargetVoterPlan({
        systemTableCache,
        serviceRows,
        partitionId,
        replicaId,
        nodeId,
        dataDir,
        recoveryTargetRecord,
      }));
    } catch (error) {
      failedPartitionIds.add(partitionId);
      logger?.warn?.(DURABLE_REJOIN_RESTORE_SKIPPED_MSG, {
        nodeId,
        partitionId,
        replicaId,
        error: error?.message || String(error),
      });
    }
  }
  return plans;
}

function collectUnpublishedRecoveryTargetVoterPlans(context) {
  const {
    systemTableCache,
    nodeId,
    dataDir,
    seenReplicaIds,
    knownServiceReplicaIdsOnNode,
    partitionRowById,
    failedPartitionIds,
    logger,
  } = context;
  if (typeof dataDir !== 'string' || dataDir.length === 0 || nodeId.length === 0) {
    return [];
  }
  const partitionsDir = path.join(dataDir, STORAGE_DEFAULT.PARTITIONS_DIRNAME);
  const rootRead = readDirectoryEntries(partitionsDir, logger, nodeId);
  if (!rootRead.readable) return [];
  const candidates = [];
  for (const partitionEntry of rootRead.entries) {
    if (!partitionEntry.isDirectory()) continue;
    const partitionId = partitionEntry.name;
    if (failedPartitionIds.has(partitionId)) continue;
    const partitionRow = partitionRowById.get(partitionId) ?? getJoinCacheRow(
      systemTableCache,
      TABLES.PARTITIONS,
      partitionId,
      (row) => normalizeJoinMetadataString(row?.partition_id) === partitionId,
    );
    if (!partitionRow) continue;
    partitionRowById.set(partitionId, partitionRow);
    candidates.push(...discoverUnpublishedVotersInPartitionDir({
      partitionDir: path.join(partitionsDir, partitionId),
      partitionId,
      nodeId,
      seenReplicaIds,
      knownServiceReplicaIdsOnNode,
      logger,
    }));
  }
  return materializeUnpublishedRecoveryTargetPlans(candidates, context);
}

function recordKnownNodePartitionReplica(knownReplicaIds, nodeId, serviceType, serviceNodeId,
  replicaId) {
  if (serviceType === SERVICE_TYPE.PARTITION && serviceNodeId === nodeId && replicaId.length > 0) {
    knownReplicaIds.add(replicaId);
  }
}

function buildDurableRejoinPartitionRestorePlans(options = {}) {
  const systemTableCache = options.systemTableCache || null;
  const nodeId = normalizeJoinMetadataString(options.nodeId);
  const dataDir = options.dataDir || null;
  const logger = options.logger || null;
  const serviceRows = readJoinCacheRows(
    systemTableCache,
    TABLES.SERVICES,
  );
  const restorePlans = [];
  const seenReplicaIds = new Set();
  const knownServiceReplicaIdsOnNode = new Set();
  const partitionRowById = new Map();
  const failedPartitionIds = new Set();

  for (const serviceRow of serviceRows) {
    const serviceType = normalizeJoinMetadataString(
      serviceRow?.service_type,
    ).toLowerCase();
    const serviceNodeId = normalizeJoinMetadataString(
      serviceRow?.node_id,
    );
    const replicaId = normalizeJoinMetadataString(
      serviceRow?.replica_id || serviceRow?.service_id,
    );
    const partitionId = normalizeJoinMetadataString(
      serviceRow?.partition_id,
    );
    const status = normalizeJoinMetadataString(
      serviceRow?.status,
    ).toLowerCase();

    recordKnownNodePartitionReplica(
      knownServiceReplicaIdsOnNode, nodeId, serviceType, serviceNodeId, replicaId);

    if (serviceType !== SERVICE_TYPE.PARTITION ||
        serviceNodeId !== nodeId ||
        replicaId.length === 0 ||
        partitionId.length === 0 ||
        !RESTORABLE_DURABLE_REJOIN_PARTITION_STATUSES.has(status) ||
        seenReplicaIds.has(replicaId) ||
        failedPartitionIds.has(partitionId)) {
      continue;
    }

    try {
      const partitionRow = resolvePartitionRowForRestore(
        systemTableCache,
        partitionRowById,
        partitionId,
        replicaId,
      );
      const eligible = shouldRestoreDurableRejoinPartition({
        systemTableCache,
        partitionId,
        partitionRow,
        partitionServiceRows: filterRestorablePartitionServiceRows(
          serviceRows,
          partitionId,
        ),
        nodeId,
        serviceRow,
      });
      if (eligible !== true) {
        continue;
      }

      seenReplicaIds.add(replicaId);
      restorePlans.push(
        buildDurableRejoinPartitionRestoreOptions({
          systemTableCache,
          serviceRows,
          serviceRow,
          partitionId,
          replicaId,
          nodeId,
          dataDir,
        }),
      );
    } catch (error) {
      // CL-024: incomplete metadata for ONE partition (e.g. a load-created
      // table whose TABLES row lacks schema_definition in the join cache at
      // restore time) must fail closed for THAT partition only — its restore
      // is skipped and the replica is re-established by post-join repair.
      // Aborting the whole rejoin here exits the node process.
      failedPartitionIds.add(partitionId);
      logger?.warn?.(DURABLE_REJOIN_RESTORE_SKIPPED_MSG, {
        nodeId,
        partitionId,
        replicaId,
        error: error?.message || String(error),
      });
    }
  }

  restorePlans.push(...collectUnpublishedRecoveryTargetVoterPlans({
    systemTableCache,
    serviceRows,
    nodeId,
    dataDir,
    seenReplicaIds,
    knownServiceReplicaIdsOnNode,
    partitionRowById,
    failedPartitionIds,
    logger,
  }));

  return restorePlans;
}

export {
  buildDurableRejoinPartitionRestorePlans,
};

import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {MEMBERSHIP_OBLIGATION} from
  '../rebalancer/replica-operation-message-group-membership-permit.js';
import {CONTROL_PLANE_PUBLICATION_STATUS} from './publication-owner-constants.js';
import {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
  OPERATIONAL_RETENTION_ERROR_CODE,
  OPERATIONAL_RETENTION_LOG_MSG,
  OPERATIONAL_RETENTION_SQL,
  REPLICA_OPERATION_PRUNE_DECISION,
  RETENTION_AUTHORITY_STATE,
  RETENTION_TABLE_OUTCOME,
  TERMINAL_RESERVATION_STATUS_LIST,
} from './operational-system-table-retention-constants.js';
import {
  buildAuthoritativeServicesReferenceIndex,
  buildLiveOperationIdSet,
  buildRetentionTableOutcome,
  buildSqlPlaceholders,
  distinctNonEmptyFieldValues,
  evaluateReplicaOperationPruneSafety,
  isPublicationSafeToPrune,
  isStorageReservationSafeToPrune,
} from './operational-system-table-retention-safety.js';

const FIELD_PARTITION_ID = 'partition_id';
const FIELD_OPERATION_ID = 'operation_id';
const TYPE_STRING = 'string';
const EMPTY_PRUNABLE_CLAUSES = Object.freeze([]);

function createQueryError(message) {
  const error = new Error(message);
  error.code = OPERATIONAL_RETENTION_ERROR_CODE.QUERY_FAILED;
  return error;
}

function resolveReplicaOpsCursor(rows, batchSize) {
  if (rows.length < batchSize) {
    return null;
  }
  const last = rows[rows.length - 1];
  return {completedAt: last.completed_at, operationId: last.operation_id};
}

function filterReplicaOpsCandidatePage(rows, context, eligibleClauses, batchSize) {
  let protectedCount = 0;
  let authorityUnavailableBlocks = 0;
  for (const row of rows) {
    if (eligibleClauses.length >= batchSize) {
      break;
    }
    const decision = evaluateReplicaOperationPruneSafety(row, context);
    if (decision.eligible) {
      eligibleClauses.push({
        operation_id: row.operation_id,
        completed_at: row.completed_at,
      });
    } else {
      protectedCount += 1;
      if (decision.reason ===
          REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_FOUNDER_AUTHORITY_UNAVAILABLE) {
        authorityUnavailableBlocks += 1;
      }
    }
  }
  return {protectedCount, authorityUnavailableBlocks};
}

async function readReplicaOpsCandidatePage(owner, cutoffMs) {
  const cursor = owner.replicaOpsCursor;
  const sql = cursor ?
    OPERATIONAL_RETENTION_SQL.SELECT_REPLICA_OPS_AFTER_CURSOR :
    OPERATIONAL_RETENTION_SQL.SELECT_REPLICA_OPS_INITIAL;
  const params = cursor ?
    [
      cutoffMs,
      MEMBERSHIP_OBLIGATION.SETTLED,
      cursor.completedAt,
      cursor.completedAt,
      cursor.operationId,
      owner.batchSize,
    ] :
    [cutoffMs, MEMBERSHIP_OBLIGATION.SETTLED, owner.batchSize];
  return owner.readOwnerFactTable(SYSTEM_TABLE_NAME.REPLICA_OPERATIONS, sql, params);
}

async function loadReplicaOperationsSafetyAuthorities(owner) {
  const [partitionsRead, servicesRead] = await Promise.all([
    owner.readOwnerFactTable(
      SYSTEM_TABLE_NAME.PARTITIONS,
      OPERATIONAL_RETENTION_SQL.SELECT_LIVE_PARTITION_IDS,
      [],
    ),
    owner.readOwnerFactTable(
      SYSTEM_TABLE_NAME.SERVICES,
      OPERATIONAL_RETENTION_SQL.SELECT_LIVE_SERVICE_REFS,
      [],
    ),
  ]);
  const livePartitionIds = partitionsRead.state === RETENTION_AUTHORITY_STATE.READY ?
    new Set(distinctNonEmptyFieldValues(partitionsRead.rows, FIELD_PARTITION_ID)) :
    null;
  const servicesIndex = servicesRead.state === RETENTION_AUTHORITY_STATE.READY ?
    buildAuthoritativeServicesReferenceIndex(servicesRead.rows) :
    null;
  return {livePartitionIds, servicesIndex, partitionsRead, servicesRead};
}

async function collectEligibleReplicaOperationClauses(
  owner,
  firstRows,
  cutoffMs,
  authorities,
) {
  const tableName = SYSTEM_TABLE_NAME.REPLICA_OPERATIONS;
  const eligibleClauses = [];
  const context = {
    cutoffMs,
    livePartitionIds: authorities.livePartitionIds,
    servicesIndex: authorities.servicesIndex,
  };
  let currentRows = firstRows;
  let protectedCount = 0;
  let authorityUnavailableBlocks = 0;

  for (let page = 0; page < owner.maxScanPagesPerSweep; page += 1) {
    const nextCursor = resolveReplicaOpsCursor(currentRows, owner.batchSize);
    if (authorities.livePartitionIds !== null) {
      owner.replicaOpsCursor = nextCursor;
    }
    const pageCounts = filterReplicaOpsCandidatePage(
      currentRows,
      context,
      eligibleClauses,
      owner.batchSize,
    );
    protectedCount += pageCounts.protectedCount;
    authorityUnavailableBlocks += pageCounts.authorityUnavailableBlocks;
    if (eligibleClauses.length >= owner.batchSize ||
        nextCursor === null ||
        authorities.livePartitionIds === null ||
        !owner.isLeaderAndActive(tableName)) {
      break;
    }
    const nextPage = await readReplicaOpsCandidatePage(owner, cutoffMs);
    if (nextPage.state !== RETENTION_AUTHORITY_STATE.READY ||
        nextPage.rows.length === 0) {
      owner.replicaOpsCursor = null;
      break;
    }
    currentRows = nextPage.rows;
  }

  return {eligibleClauses, protectedCount, authorityUnavailableBlocks};
}

async function pruneReplicaOperations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.REPLICA_OPERATIONS;
  const firstPage = await readReplicaOpsCandidatePage(owner, cutoffMs);
  if (firstPage.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: firstPage.error},
    );
  }
  if (firstPage.rows.length === 0) {
    owner.replicaOpsCursor = null;
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const authorities = await loadReplicaOperationsSafetyAuthorities(owner);
  if (authorities.servicesIndex === null) {
    owner.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.AUTHORITY_UNAVAILABLE, {
      tableName,
      dependency: SYSTEM_TABLE_NAME.SERVICES,
      error: authorities.servicesRead.error,
    });
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
  }
  if (authorities.livePartitionIds === null) {
    owner.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.AUTHORITY_UNAVAILABLE, {
      tableName,
      dependency: SYSTEM_TABLE_NAME.PARTITIONS,
      error: authorities.partitionsRead.error,
    });
  }
  const collected = await collectEligibleReplicaOperationClauses(
    owner,
    firstPage.rows,
    cutoffMs,
    authorities,
  );
  if (collected.eligibleClauses.length === 0) {
    const outcome = collected.authorityUnavailableBlocks > 0 ?
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE :
      RETENTION_TABLE_OUTCOME.NO_CANDIDATES;
    return buildRetentionTableOutcome(tableName, outcome, 0, {
      protectedCount: collected.protectedCount,
    });
  }
  const deleted = await owner.deletePropagatedRowsBounded(
    tableName,
    collected.eligibleClauses,
  );
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted, {
    protectedCount: collected.protectedCount,
  });
}

async function loadLiveOperationIdsForReservations(owner, operationIds) {
  if (operationIds.length === 0) {
    return {state: RETENTION_AUTHORITY_STATE.READY, liveIds: new Set()};
  }
  const sql = OPERATIONAL_RETENTION_SQL.SELECT_REPLICA_OPS_BY_IDS_PREFIX +
    buildSqlPlaceholders(operationIds.length) +
    OPERATIONAL_RETENTION_SQL.SQL_CLOSING_PAREN;
  const opsRead = await owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    sql,
    operationIds,
  );
  return opsRead.state === RETENTION_AUTHORITY_STATE.READY ?
    {
      state: RETENTION_AUTHORITY_STATE.READY,
      liveIds: buildLiveOperationIdSet(opsRead.rows),
    } :
    {state: RETENTION_AUTHORITY_STATE.UNAVAILABLE, liveIds: new Set()};
}

async function pruneStorageReservations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS;
  const candidates = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_STORAGE_RESERVATIONS,
    [...TERMINAL_RESERVATION_STATUS_LIST, cutoffMs, owner.batchSize],
  );
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  if (candidates.rows.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const operationIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_OPERATION_ID);
  const opsState = await loadLiveOperationIdsForReservations(owner, operationIds);
  if (opsState.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
  }
  const eligibleClauses = candidates.rows
    .filter((row) => isStorageReservationSafeToPrune(row, cutoffMs, opsState.liveIds))
    .map((row) => ({reservation_id: row.reservation_id, status: row.status}));
  if (eligibleClauses.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deletePropagatedRowsBounded(tableName, eligibleClauses);
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

async function resolveProtectedLatestPublishedId(owner, kind, topRows) {
  const hasPublishedInTop = topRows.some(
    (row) => row.status === CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED,
  );
  if (hasPublishedInTop) {
    return null;
  }
  const latestPublished = await owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS,
    OPERATIONAL_RETENTION_SQL.SELECT_LATEST_PUBLISHED_FOR_KIND,
    [kind, FORMATION_PUBLICATION_ID, CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED],
  );
  if (latestPublished.state !== RETENTION_AUTHORITY_STATE.READY) {
    throw createQueryError(latestPublished.error);
  }
  return latestPublished.rows[0]?.publication_id ?? null;
}

async function selectPrunablePublicationsForKind(owner, kind, remainingLimit) {
  const tableName = SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS;
  const topRows = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_TOP_PUBLICATIONS_FOR_KIND,
    [kind, FORMATION_PUBLICATION_ID, owner.publicationRetainEpochs],
  );
  if (topRows.state !== RETENTION_AUTHORITY_STATE.READY) {
    throw createQueryError(topRows.error);
  }
  if (topRows.rows.length < owner.publicationRetainEpochs) {
    return EMPTY_PRUNABLE_CLAUSES;
  }
  const floorEpoch = topRows.rows[topRows.rows.length - 1].publication_epoch;
  const protectedLatestPublishedId = await resolveProtectedLatestPublishedId(
    owner,
    kind,
    topRows.rows,
  );
  const olderRows = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_OLDER_PUBLICATIONS_FOR_KIND,
    [kind, FORMATION_PUBLICATION_ID, floorEpoch, remainingLimit],
  );
  if (olderRows.state !== RETENTION_AUTHORITY_STATE.READY) {
    throw createQueryError(olderRows.error);
  }
  return olderRows.rows
    .filter((row) => isPublicationSafeToPrune(
      row,
      floorEpoch,
      protectedLatestPublishedId,
    ))
    .map((row) => ({publication_id: row.publication_id}));
}

async function pruneControlPlanePublications(owner) {
  const tableName = SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS;
  const kindsResult = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_PUBLICATION_KINDS,
    [FORMATION_PUBLICATION_ID, FORMATION_PUBLICATION_KIND],
  );
  if (kindsResult.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: kindsResult.error},
    );
  }
  const whereClauses = [];
  for (const kindRow of kindsResult.rows) {
    if (whereClauses.length >= owner.batchSize || !owner.isLeaderAndActive(tableName)) {
      break;
    }
    const kind = kindRow?.publication_kind;
    if (typeof kind !== TYPE_STRING || kind.length === 0 ||
        kind === FORMATION_PUBLICATION_KIND) {
      continue;
    }
    const selected = await selectPrunablePublicationsForKind(
      owner,
      kind,
      owner.batchSize - whereClauses.length,
    );
    whereClauses.push(...selected);
  }
  if (whereClauses.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deletePropagatedRowsBounded(tableName, whereClauses);
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

export {
  pruneControlPlanePublications,
  pruneReplicaOperations,
  pruneStorageReservations,
};

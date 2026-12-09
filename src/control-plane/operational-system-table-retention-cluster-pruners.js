import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {CREATE_ADMISSION_STATE} from '../node/replica-create-admission-state.js';
import {MEMBERSHIP_OBLIGATION} from
  '../rebalancer/replica-operation-message-group-membership-permit.js';
import {CONTROL_PLANE_PUBLICATION_STATUS} from './publication-owner-constants.js';
import {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
  OPERATIONAL_RETENTION_ERROR_CODE,
  OPERATIONAL_RETENTION_LOG_MSG,
  OPERATIONAL_RETENTION_SQL,
  PRUNABLE_PUBLICATION_STATUS_LIST,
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
const EMPTY_PRUNABLE_ENTRIES = Object.freeze([]);

function createQueryError(message) {
  const error = new Error(message);
  error.code = OPERATIONAL_RETENTION_ERROR_CODE.QUERY_FAILED;
  return error;
}

function replicaOpCursorFromRow(row) {
  return {completedAt: row.completed_at, operationId: row.operation_id};
}

function reservationCursorFromRow(row) {
  return {updatedAt: row.updated_at, reservationId: row.reservation_id};
}

function readReplicaOpsCandidatePage(owner, cutoffMs, cursor) {
  const sql = cursor ?
    OPERATIONAL_RETENTION_SQL.SELECT_REPLICA_OPS_AFTER_CURSOR :
    OPERATIONAL_RETENTION_SQL.SELECT_REPLICA_OPS_INITIAL;
  const params = cursor ?
    [
      cutoffMs,
      MEMBERSHIP_OBLIGATION.SETTLED,
      CREATE_ADMISSION_STATE.CLOSED,
      cursor.completedAt,
      cursor.completedAt,
      cursor.operationId,
      owner.batchSize,
    ] :
    [
      cutoffMs,
      MEMBERSHIP_OBLIGATION.SETTLED,
      CREATE_ADMISSION_STATE.CLOSED,
      owner.batchSize,
    ];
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

function evaluateReplicaOpsCandidatePage(rows, remainingBudget, context) {
  const eligibleItems = [];
  let lastProcessedRow = null;
  let truncated = false;
  let protectedCount = 0;
  let authorityUnavailableBlocks = 0;

  for (const row of rows) {
    if (eligibleItems.length >= remainingBudget) {
      truncated = true;
      break;
    }
    lastProcessedRow = row;
    const decision = evaluateReplicaOperationPruneSafety(row, context);
    if (decision.eligible) {
      eligibleItems.push({
        whereClause: {
          operation_id: row.operation_id,
          completed_at: row.completed_at,
        },
        row,
      });
    } else {
      protectedCount += 1;
      if (decision.reason ===
          REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_FOUNDER_AUTHORITY_UNAVAILABLE) {
        authorityUnavailableBlocks += 1;
      }
    }
  }
  return {
    authorityUnavailable: false,
    eligibleItems,
    lastProcessedRow,
    truncated,
    protectedCount,
    authorityUnavailableBlocks,
    holdCursor: context.livePartitionIds === null,
  };
}

async function pruneReplicaOperations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.REPLICA_OPERATIONS;
  let authorities = null;

  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readReplicaOpsCandidatePage(owner, cutoffMs, cursor),
    cursorFromRow: replicaOpCursorFromRow,
    evaluatePage: async (rows, remainingBudget) => {
      if (authorities === null) {
        authorities = await loadReplicaOperationsSafetyAuthorities(owner);
        if (authorities.servicesIndex === null) {
          owner.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.AUTHORITY_UNAVAILABLE, {
            tableName,
            dependency: SYSTEM_TABLE_NAME.SERVICES,
            error: authorities.servicesRead.error,
          });
          return {
            authorityUnavailable: true,
            error: authorities.servicesRead.error,
            eligibleItems: [],
          };
        }
        if (authorities.livePartitionIds === null) {
          owner.logger.warn(OPERATIONAL_RETENTION_LOG_MSG.AUTHORITY_UNAVAILABLE, {
            tableName,
            dependency: SYSTEM_TABLE_NAME.PARTITIONS,
            error: authorities.partitionsRead.error,
          });
        }
      }
      return evaluateReplicaOpsCandidatePage(rows, remainingBudget, {
        cutoffMs,
        livePartitionIds: authorities.livePartitionIds,
        servicesIndex: authorities.servicesIndex,
      });
    },
  });

  if (scan.authorityUnavailable) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      scan.error ? {error: scan.error} : {},
    );
  }
  if (scan.collected.length === 0) {
    if (!scan.holdCursor) {
      owner.setTableCursor(tableName, scan.nextCursor);
    }
    const outcome = scan.authorityUnavailableBlocks > 0 ?
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE :
      RETENTION_TABLE_OUTCOME.NO_CANDIDATES;
    return buildRetentionTableOutcome(tableName, outcome, 0, {
      protectedCount: scan.protectedCount,
    });
  }
  const deleteSummary = await owner.deletePropagatedRowsBounded(
    tableName,
    scan.collected,
  );
  owner.commitPropagatedCursor(
    tableName,
    scan,
    deleteSummary,
    replicaOpCursorFromRow,
  );
  return buildRetentionTableOutcome(
    tableName,
    RETENTION_TABLE_OUTCOME.PRUNED,
    deleteSummary.deleted,
    {protectedCount: scan.protectedCount},
  );
}

function readStorageReservationsPage(owner, cutoffMs, cursor) {
  const sql = cursor ?
    OPERATIONAL_RETENTION_SQL.SELECT_STORAGE_RESERVATIONS_AFTER_CURSOR :
    OPERATIONAL_RETENTION_SQL.SELECT_STORAGE_RESERVATIONS_INITIAL;
  const params = cursor ?
    [
      ...TERMINAL_RESERVATION_STATUS_LIST,
      cutoffMs,
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.reservationId,
      owner.batchSize,
    ] :
    [...TERMINAL_RESERVATION_STATUS_LIST, cutoffMs, owner.batchSize];
  return owner.readOwnerFactTable(SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS, sql, params);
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

function selectPrunableReservationsFromPage(rows, remainingBudget, cutoffMs, liveIds) {
  const eligibleItems = [];
  let lastProcessedRow = null;
  let truncated = false;
  let protectedCount = 0;

  for (const row of rows) {
    if (eligibleItems.length >= remainingBudget) {
      truncated = true;
      break;
    }
    lastProcessedRow = row;
    if (isStorageReservationSafeToPrune(row, cutoffMs, liveIds)) {
      eligibleItems.push({
        whereClause: {reservation_id: row.reservation_id, status: row.status},
        row,
      });
    } else {
      protectedCount += 1;
    }
  }
  return {
    authorityUnavailable: false,
    eligibleItems,
    lastProcessedRow,
    truncated,
    protectedCount,
  };
}

async function pruneStorageReservations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS;
  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readStorageReservationsPage(owner, cutoffMs, cursor),
    cursorFromRow: reservationCursorFromRow,
    evaluatePage: async (rows, remainingBudget) => {
      const operationIds = distinctNonEmptyFieldValues(rows, FIELD_OPERATION_ID);
      const opsState = await loadLiveOperationIdsForReservations(owner, operationIds);
      if (opsState.state !== RETENTION_AUTHORITY_STATE.READY) {
        return {authorityUnavailable: true, eligibleItems: []};
      }
      return selectPrunableReservationsFromPage(
        rows,
        remainingBudget,
        cutoffMs,
        opsState.liveIds,
      );
    },
  });

  if (scan.authorityUnavailable) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      scan.error ? {error: scan.error} : {},
    );
  }
  if (scan.collected.length === 0) {
    if (!scan.holdCursor) {
      owner.setTableCursor(tableName, scan.nextCursor);
    }
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleteSummary = await owner.deletePropagatedRowsBounded(
    tableName,
    scan.collected,
  );
  owner.commitPropagatedCursor(
    tableName,
    scan,
    deleteSummary,
    reservationCursorFromRow,
  );
  return buildRetentionTableOutcome(
    tableName,
    RETENTION_TABLE_OUTCOME.PRUNED,
    deleteSummary.deleted,
  );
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
    return EMPTY_PRUNABLE_ENTRIES;
  }
  const floorEpoch = topRows.rows[topRows.rows.length - 1].publication_epoch;
  const protectedLatestPublishedId = await resolveProtectedLatestPublishedId(
    owner,
    kind,
    topRows.rows,
  );
  const excludedSecondId = protectedLatestPublishedId ?? FORMATION_PUBLICATION_ID;
  const olderRows = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_OLDER_PUBLICATIONS_FOR_KIND,
    [
      kind,
      FORMATION_PUBLICATION_ID,
      excludedSecondId,
      floorEpoch,
      ...PRUNABLE_PUBLICATION_STATUS_LIST,
      remainingLimit,
    ],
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
    .map((row) => ({whereClause: {publication_id: row.publication_id}, row}));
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
  const deleteEntries = [];
  for (const kindRow of kindsResult.rows) {
    if (deleteEntries.length >= owner.batchSize || !owner.isLeaderAndActive(tableName)) {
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
      owner.batchSize - deleteEntries.length,
    );
    deleteEntries.push(...selected);
  }
  if (deleteEntries.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleteSummary = await owner.deletePropagatedRowsBounded(
    tableName,
    deleteEntries,
  );
  return buildRetentionTableOutcome(
    tableName,
    RETENTION_TABLE_OUTCOME.PRUNED,
    deleteSummary.deleted,
  );
}

export {
  pruneControlPlanePublications,
  pruneReplicaOperations,
  pruneStorageReservations,
};

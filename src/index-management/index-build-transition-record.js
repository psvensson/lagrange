/**
 * Canonical `tables` transition-record occupancy owner for CREATE INDEX
 * (local and global) and orphan recovery.
 *
 * Reuses `applyRecordChange` in `managed-workflow-record-store.js` with
 * `INDEX_BUILD_RECORD_STATE` so CREATE INDEX, ALTER TABLE schema migrations,
 * splits, and merges serialize strictly on the table's single canonical
 * transition record without introducing competing locks or catalog authorities.
 */
import {TABLES} from '../constants/index.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {
  INDEX_BUILD_RECORD_STATE,
  RECORD_CHANGE_OUTCOME,
  RECORD_CLEARED,
  RECORD_UNCHANGED,
  applyRecordChange,
  authoritativeRecordOf,
  refuseRecordChange,
} from '../partition/managed-workflow-record-store.js';
import {storedTransitionOf} from '../partition/managed-workflow-record-bytes.js';
import {RecordProjectedWorkflowCoordinator} from
  '../partition/managed-workflow-record-coordinator.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {GLOBAL_INDEX_ERROR_CODE, GLOBAL_INDEX_STATE} from './index-constants.js';
import {createUnavailableError} from './global-index-partition-discovery.js';

const INDEX_BUILD_RECORD = Object.freeze({
  OWNER_ID: 'index-build',
  OCCUPIED: 'record-occupied',
  UNKNOWN_STATE: 'unknown',
  MUTATION_OPTIONS: Object.freeze({workClass: PRESSURE_WORK_CLASS.READINESS}),
  SELECT_OCCUPIED_SQL:
    'SELECT table_id, partition_transition_state, partition_transition_metadata ' +
    `FROM ${TABLES.TABLES} WHERE partition_transition_state = ?`,
});

const INDEX_BUILD_LOG_MSG = Object.freeze({
  RELEASE_DEFERRED: 'Index build transition record release deferred',
  RELEASE_FAILED: 'Index build transition record release failed; recovery will reclaim',
});

const INCOMPLETE_GSI_RECORD_STATES = new Set([
  GLOBAL_INDEX_STATE.CREATING,
  GLOBAL_INDEX_STATE.WRITE_ONLY,
  GLOBAL_INDEX_STATE.BACKFILLING,
]);

function normalizeStoredBuildEntries(metadata) {
  if (!metadata || typeof metadata !== 'object') return [];
  if (Array.isArray(metadata.builds)) {
    return metadata.builds
      .filter((entry) => entry && typeof entry.workflowId === 'string' && entry.workflowId)
      .map((entry) => ({
        workflowId: String(entry.workflowId),
        indexName: entry.indexName ?? null,
        isGlobal: entry.isGlobal === true,
      }));
  }
  if (!metadata.workflowId) return [];
  return [{
    workflowId: String(metadata.workflowId),
    indexName: metadata.indexName ?? null,
    isGlobal: metadata.isGlobal === true,
  }];
}

function getIndexBuildRecordOwner(indexService) {
  if (indexService._indexBuildRecordOwner) {
    return indexService._indexBuildRecordOwner;
  }
  const nowFn = () => Date.now();
  const owner = {
    workflowOwnerId: INDEX_BUILD_RECORD.OWNER_ID,
    logger: indexService.logger,
    now: nowFn,
    listTableInfos: () => [],
    getControlPlaneSystemTableGateway: () =>
      indexService.getControlPlaneSystemTableGateway(),
    decodeWorkflowRecord(_recordKey, row) {
      const transition = storedTransitionOf(row);
      if (transition?.state !== INDEX_BUILD_RECORD_STATE) return null;
      const builds = normalizeStoredBuildEntries(transition.metadata);
      if (builds.length === 0) return null;
      const recordKey = indexBuildRecordKey(row.table_id);
      return {
        workflowId: recordKey,
        ownerKey: recordKey,
        tableId: String(row.table_id),
        status: transition.state,
        step: transition.state,
        metadata: {...transition.metadata, builds},
        participants: new Map(),
      };
    },
    encodeWorkflowRecord(next) {
      const builds = normalizeStoredBuildEntries(next.metadata);
      const primary = builds[0] ?? {
        workflowId: next.workflowId,
        indexName: next.metadata?.indexName ?? null,
        isGlobal: next.metadata?.isGlobal === true,
      };
      return {
        data: {
          partition_transition_state: INDEX_BUILD_RECORD_STATE,
          partition_transition_metadata: JSON.stringify({
            workflowId: next.workflowId,
            indexName: primary.indexName,
            isGlobal: primary.isGlobal,
            builds: builds.length > 0 ? builds : [primary],
          }),
          updated_at: nowFn(),
        },
        options: INDEX_BUILD_RECORD.MUTATION_OPTIONS,
      };
    },
    encodeWorkflowRecordClear() {
      return {
        data: {
          partition_transition_state: null,
          partition_transition_metadata: null,
          updated_at: nowFn(),
        },
        options: INDEX_BUILD_RECORD.MUTATION_OPTIONS,
      };
    },
  };
  owner.workflowCoordinator = new RecordProjectedWorkflowCoordinator({owner, now: nowFn});
  indexService._indexBuildRecordOwner = owner;
  return owner;
}

function indexBuildRecordKey(tableId) {
  return `${INDEX_BUILD_RECORD.OWNER_ID}:${String(tableId)}`;
}

function buildIndexOccupancyRecord(tableId, builds) {
  const primary = builds[0];
  const recordKey = indexBuildRecordKey(tableId);
  return {
    workflowId: recordKey,
    status: INDEX_BUILD_RECORD_STATE,
    metadata: {
      workflowId: recordKey,
      indexName: primary.indexName,
      isGlobal: primary.isGlobal,
      builds,
    },
    participants: new Map(),
  };
}

function occupyIndexBuildChange(tableId, workflowId, indexName, isGlobal) {
  const incoming = {workflowId, indexName: indexName ?? null, isGlobal: isGlobal === true};
  return (workflow, stored) => {
    if (workflow) {
      const existing = normalizeStoredBuildEntries(workflow.metadata);
      if (existing.some((entry) => entry.workflowId === String(workflowId))) {
        return RECORD_UNCHANGED;
      }
      return buildIndexOccupancyRecord(tableId, [...existing, incoming]);
    }
    if (stored.state !== null || stored.metadata !== null) {
      return refuseRecordChange(INDEX_BUILD_RECORD.OCCUPIED, {state: stored.state});
    }
    return buildIndexOccupancyRecord(tableId, [incoming]);
  };
}

function releaseIndexBuildChange(tableId, workflowId) {
  return (workflow) => {
    if (!workflow) return RECORD_UNCHANGED;
    const existing = normalizeStoredBuildEntries(workflow.metadata);
    const remaining = existing.filter((entry) => entry.workflowId !== String(workflowId));
    if (remaining.length === existing.length) return RECORD_UNCHANGED;
    if (remaining.length === 0) return RECORD_CLEARED;
    return buildIndexOccupancyRecord(tableId, remaining);
  };
}

function buildTransitionOccupiedError(tableId, indexName, state) {
  const error = new Error(
    `Cannot create index '${indexName ?? ''}' on table '${tableId}': ` +
    `table transition record is occupied by '${state ?? INDEX_BUILD_RECORD.UNKNOWN_STATE}'`,
  );
  error.code = QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE;
  error.retryable = true;
  error.tableId = tableId;
  error.activeTransitionState = state ?? null;
  return error;
}

function activeIndexBuildsOf(indexService) {
  if (!indexService._activeIndexBuilds) {
    indexService._activeIndexBuilds = new Set();
  }
  return indexService._activeIndexBuilds;
}

function assertTransitionReadBaseAvailable(readBase, tableId, buildLabel) {
  if (readBase === undefined) {
    throw createUnavailableError(
      GLOBAL_INDEX_ERROR_CODE.DEPENDENCY_UNAVAILABLE,
      `Table transition authority is unavailable for index build '${buildLabel}' on '${tableId}'`,
    );
  }
  if (readBase === null) {
    throw new Error(`Table '${tableId}' not found in catalog for index build '${buildLabel}'`);
  }
}

function settleAcquireOutcome(indexService, write, {tableId, workflowId, indexName, buildLabel}) {
  if (write.accepted || write.outcome === RECORD_CHANGE_OUTCOME.ALREADY_APPLIED) {
    activeIndexBuildsOf(indexService).add(workflowId);
    return {tableId, workflowId};
  }
  if (write.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED) {
    throw createUnavailableError(
      GLOBAL_INDEX_ERROR_CODE.DEPENDENCY_UNAVAILABLE,
      `Table transition record write unconfirmed for index build '${buildLabel}' on '${tableId}'`,
    );
  }
  throw buildTransitionOccupiedError(tableId, indexName, write.refusal?.details?.state ?? null);
}

/**
 * Acquire exclusive occupancy of the table's canonical transition record for
 * CREATE INDEX. Refuses with a typed retryable error when a schema migration,
 * split, merge, or another index build currently holds the record.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId: string, indexName?: string, isGlobal?: boolean}} params
 * @return {Promise<{tableId: string, workflowId: string}>}
 */
async function acquireIndexBuildTransitionRecord(indexService, params) {
  const {tableId, workflowId, indexName = null, isGlobal = false} = params;
  const buildLabel = indexName ?? workflowId;
  const owner = getIndexBuildRecordOwner(indexService);
  const readBase = await authoritativeRecordOf(owner, tableId);
  assertTransitionReadBaseAvailable(readBase, tableId, buildLabel);
  const write = await applyRecordChange(
    owner,
    indexBuildRecordKey(tableId),
    occupyIndexBuildChange(tableId, workflowId, indexName, isGlobal),
    {tableId, readBase},
  );
  return settleAcquireOutcome(indexService, write, {tableId, workflowId, indexName, buildLabel});
}

function logDeferredReleaseOutcome(indexService, tableId, workflowId, outcome) {
  if (outcome === RECORD_CHANGE_OUTCOME.ACCEPTED ||
      outcome === RECORD_CHANGE_OUTCOME.ALREADY_APPLIED) {
    return;
  }
  indexService.logger?.warn?.(INDEX_BUILD_LOG_MSG.RELEASE_DEFERRED, {
    tableId, workflowId, outcome,
  });
}

function formatReleaseFailure(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Release an index build's occupancy of the table's canonical transition record.
 * A deferred release is logged and reclaimed by `recoverIndexBuildRecords`.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId: string}} params
 * @return {Promise<string>}
 */
async function releaseIndexBuildTransitionRecord(indexService, {tableId, workflowId}) {
  activeIndexBuildsOf(indexService).delete(workflowId);
  if (!tableId || !workflowId) return RECORD_CHANGE_OUTCOME.ALREADY_APPLIED;
  try {
    const owner = getIndexBuildRecordOwner(indexService);
    const readBase = await authoritativeRecordOf(owner, tableId);
    if (readBase === null) return RECORD_CHANGE_OUTCOME.ALREADY_APPLIED;
    const write = await applyRecordChange(
      owner,
      indexBuildRecordKey(tableId),
      releaseIndexBuildChange(tableId, workflowId),
      {tableId, readBase: readBase ?? null},
    );
    logDeferredReleaseOutcome(indexService, tableId, workflowId, write.outcome);
    return write.outcome;
  } catch (error) {
    indexService.logger?.warn?.(INDEX_BUILD_LOG_MSG.RELEASE_FAILED, {
      tableId, workflowId, error: formatReleaseFailure(error),
    });
    return RECORD_CHANGE_OUTCOME.UNCONFIRMED;
  }
}

function resolveGlobalIndexCatalogRecord(indexService, tableId, indexName) {
  const fromCoordinator = indexService.globalIndexCoordinator?.getCatalogRecord?.(indexName);
  if (fromCoordinator) return fromCoordinator;
  return indexService.getIndex?.(tableId, indexName) ?? null;
}

function isIncompleteGlobalIndexBuild(indexService, tableId, meta) {
  if (meta.isGlobal !== true || !meta.indexName) {
    return false;
  }
  const cat = resolveGlobalIndexCatalogRecord(indexService, tableId, meta.indexName);
  return Boolean(cat && INCOMPLETE_GSI_RECORD_STATES.has(cat.state));
}

function extractRecoverableIndexBuildEntries(row, active) {
  const tableId = row?.table_id ? String(row.table_id) : null;
  const transition = storedTransitionOf(row);
  if (!tableId || transition?.state !== INDEX_BUILD_RECORD_STATE) {
    return [];
  }
  return normalizeStoredBuildEntries(transition.metadata)
    .filter((entry) => !active.has(entry.workflowId))
    .map((entry) => ({tableId, workflowId: entry.workflowId, meta: entry}));
}

/**
 * Reclaim orphaned `index_build` occupancies from crashed or terminal builds.
 * Active in-process builds and incomplete global indexes awaiting recovery
 * keep their occupancy until settled.
 * @param {Object} indexService
 * @return {Promise<Array<{tableId: string, workflowId: string, outcome: string}>>}
 */
async function recoverIndexBuildRecords(indexService) {
  if (!indexService?.canReadMetadata?.() || !indexService?.canWriteSystemTable?.()) {
    return [];
  }
  const gateway = indexService.getControlPlaneSystemTableGateway();
  const result = await gateway.readRows(
    TABLES.TABLES,
    INDEX_BUILD_RECORD.SELECT_OCCUPIED_SQL,
    [INDEX_BUILD_RECORD_STATE],
  );
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const active = activeIndexBuildsOf(indexService);
  const released = [];
  for (const row of rows) {
    for (const candidate of extractRecoverableIndexBuildEntries(row, active)) {
      if (isIncompleteGlobalIndexBuild(indexService, candidate.tableId, candidate.meta)) {
        continue;
      }
      const {tableId, workflowId} = candidate;
      const outcome = await releaseIndexBuildTransitionRecord(indexService, {tableId, workflowId});
      released.push({tableId, workflowId, outcome});
    }
  }
  return released;
}

/**
 * Run an index-creation critical section while holding the table's canonical
 * `tables` transition record under `INDEX_BUILD_RECORD_STATE`.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId: string, indexName?: string,
 *   isGlobal?: boolean, keepOccupancyWhen?: Function}} params
 * @param {Function} work
 * @return {Promise<*>}
 */
async function withIndexBuildTransitionRecord(indexService, params, work) {
  const {keepOccupancyWhen = null} = params;
  const lease = await acquireIndexBuildTransitionRecord(indexService, params);
  let keepOccupancy = false;
  try {
    const result = await work();
    if (keepOccupancyWhen && keepOccupancyWhen(result) === true) {
      keepOccupancy = true;
    }
    return result;
  } finally {
    if (keepOccupancy) {
      activeIndexBuildsOf(indexService).delete(lease.workflowId);
    } else {
      await releaseIndexBuildTransitionRecord(indexService, lease);
    }
  }
}

export {
  INDEX_BUILD_RECORD_STATE,
  acquireIndexBuildTransitionRecord,
  recoverIndexBuildRecords,
  releaseIndexBuildTransitionRecord,
  withIndexBuildTransitionRecord,
};

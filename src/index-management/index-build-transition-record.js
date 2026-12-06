/**
 * Canonical `tables` transition-record occupancy owner for CREATE INDEX
 * (local and global) and orphan recovery.
 *
 * Reuses `applyRecordChange` in `managed-workflow-record-store.js` with
 * `INDEX_BUILD_RECORD_STATE` so CREATE INDEX, ALTER TABLE schema migrations,
 * splits, and merges serialize strictly on the table's single canonical
 * transition record without introducing competing locks or catalog authorities.
 *
 * Each build entry records `(workflowId, indexName, isGlobal, ownerNodeId,
 * ownerIncarnationId, leaseExpiresAt)`. Active local builds renew their bounded
 * lease while running. Multi-node recovery (`recoverIndexBuildRecords`) never
 * releases a build owned by another node while its lease is unexpired, and for
 * global indexes always performs an authoritative `TABLES.INDICES` read (never
 * local cache) before judging a GSI build terminal.
 */
import {randomUUID} from 'node:crypto';
import {TABLES} from '../constants/index.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {
  readAuthoritativeControlPlaneRows,
} from '../control-plane/control-plane-system-table-gateway.js';
import {resolveControlPlaneQueryTimeoutMs} from '../control-plane/timeout-budget.js';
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

const DEFAULT_INDEX_BUILD_LEASE_TTL_MS = 30_000;
const MIN_LEASE_RENEWAL_INTERVAL_MS = 250;
const LEASE_RENEWAL_DIVISOR = 3;

const INDEX_BUILD_RECORD = Object.freeze({
  OWNER_ID: 'index-build',
  OCCUPIED: 'record-occupied',
  UNKNOWN_STATE: 'unknown',
  MUTATION_OPTIONS: Object.freeze({workClass: PRESSURE_WORK_CLASS.READINESS}),
  SELECT_OCCUPIED_SQL:
    'SELECT table_id, partition_transition_state, partition_transition_metadata ' +
    `FROM ${TABLES.TABLES} WHERE partition_transition_state = ?`,
  SELECT_GSI_STATE_SQL:
    `SELECT index_id, state FROM ${TABLES.INDICES} WHERE table_id = ? AND index_name = ?`,
});

const INDEX_BUILD_LOG_MSG = Object.freeze({
  RELEASE_DEFERRED: 'Index build transition record release deferred',
  RELEASE_FAILED: 'Index build transition record release failed; recovery will reclaim',
  LEASE_RENEW_FAILED: 'Index build transition record lease renewal failed',
  AUTHORITATIVE_GSI_READ_FAILED:
    'Skipping index build recovery because authoritative indices read failed',
});

const INCOMPLETE_GSI_RECORD_STATES = new Set([
  GLOBAL_INDEX_STATE.CREATING,
  GLOBAL_INDEX_STATE.WRITE_ONLY,
  GLOBAL_INDEX_STATE.BACKFILLING,
]);

const GSI_RECOVERY_CHECK_OUTCOME = Object.freeze({
  NOT_APPLICABLE: 'not_applicable',
  INCOMPLETE: 'incomplete',
  COMPLETE: 'complete',
  UNCONFIRMED: 'unconfirmed',
});

function readNowMs(indexService) {
  return indexService.timeSource.now();
}

function resolveLeaseTtlMs(indexService) {
  const configured = Number(indexService?.indexBuildLeaseTtlMs);
  return Number.isFinite(configured) && configured > 0 ?
    configured :
    DEFAULT_INDEX_BUILD_LEASE_TTL_MS;
}

function resolveOwnerNodeId(indexService) {
  const candidate = indexService?.nodeId;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

function resolveOwnerIncarnationId(indexService) {
  if (!indexService._indexBuildOwnerIncarnationId) {
    indexService._indexBuildOwnerIncarnationId = randomUUID();
  }
  return indexService._indexBuildOwnerIncarnationId;
}

function normalizeLeaseExpiry(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizeStoredBuildEntry(entry) {
  return {
    workflowId: String(entry.workflowId),
    indexName: entry.indexName ?? null,
    isGlobal: entry.isGlobal === true,
    ownerNodeId: typeof entry.ownerNodeId === 'string' && entry.ownerNodeId ?
      entry.ownerNodeId : null,
    ownerIncarnationId: typeof entry.ownerIncarnationId === 'string' && entry.ownerIncarnationId ?
      entry.ownerIncarnationId : null,
    leaseExpiresAt: normalizeLeaseExpiry(entry.leaseExpiresAt),
  };
}

function normalizeStoredBuildEntries(metadata) {
  if (!metadata || typeof metadata !== 'object') return [];
  if (Array.isArray(metadata.builds)) {
    return metadata.builds
      .filter((entry) => entry && typeof entry.workflowId === 'string' && entry.workflowId)
      .map(normalizeStoredBuildEntry);
  }
  if (!metadata.workflowId) return [];
  return [normalizeStoredBuildEntry(metadata)];
}

function getIndexBuildRecordOwner(indexService) {
  if (indexService._indexBuildRecordOwner) {
    return indexService._indexBuildRecordOwner;
  }
  const nowFn = () => readNowMs(indexService);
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
      const primary = builds[0] ?? normalizeStoredBuildEntry({
        workflowId: next.workflowId,
        indexName: next.metadata?.indexName ?? null,
        isGlobal: next.metadata?.isGlobal === true,
        ownerNodeId: next.metadata?.ownerNodeId ?? null,
        ownerIncarnationId: next.metadata?.ownerIncarnationId ?? null,
        leaseExpiresAt: next.metadata?.leaseExpiresAt ?? null,
      });
      return {
        data: {
          partition_transition_state: INDEX_BUILD_RECORD_STATE,
          partition_transition_metadata: JSON.stringify({
            workflowId: next.workflowId,
            indexName: primary.indexName,
            isGlobal: primary.isGlobal,
            ownerNodeId: primary.ownerNodeId,
            ownerIncarnationId: primary.ownerIncarnationId,
            leaseExpiresAt: primary.leaseExpiresAt,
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
      ownerNodeId: primary.ownerNodeId,
      ownerIncarnationId: primary.ownerIncarnationId,
      leaseExpiresAt: primary.leaseExpiresAt,
      builds,
    },
    participants: new Map(),
  };
}

function occupyIndexBuildChange(tableId, incoming) {
  return (workflow, stored) => {
    if (workflow) {
      const existing = normalizeStoredBuildEntries(workflow.metadata);
      if (existing.some((entry) => entry.workflowId === incoming.workflowId)) {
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

function renewIndexBuildLeaseChange(tableId, workflowId, nextLeaseExpiresAt) {
  return (workflow) => {
    if (!workflow) return RECORD_UNCHANGED;
    const existing = normalizeStoredBuildEntries(workflow.metadata);
    let updated = false;
    const nextBuilds = existing.map((entry) => {
      if (entry.workflowId !== String(workflowId)) return entry;
      updated = true;
      return {...entry, leaseExpiresAt: nextLeaseExpiresAt};
    });
    return updated ? buildIndexOccupancyRecord(tableId, nextBuilds) : RECORD_UNCHANGED;
  };
}

function matchesReleaseTarget(entry, {workflowId, indexName, isGlobal}) {
  if (workflowId && entry.workflowId === String(workflowId)) return true;
  return isGlobal === true && Boolean(indexName) &&
    entry.isGlobal === true && entry.indexName === indexName;
}

function releaseIndexBuildChange(tableId, target) {
  return (workflow) => {
    if (!workflow) return RECORD_UNCHANGED;
    const existing = normalizeStoredBuildEntries(workflow.metadata);
    const remaining = existing.filter((entry) => !matchesReleaseTarget(entry, target));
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
 * Acquire refcounted occupancy of the table's canonical transition record under
 * `INDEX_BUILD_RECORD_STATE`. Concurrent index builds share occupancy via
 * `metadata.builds` while refusing and blocking concurrent schema migrations,
 * splits, and merges until every active build releases.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId: string, indexName?: string, isGlobal?: boolean}} params
 * @return {Promise<{tableId: string, workflowId: string}>}
 */
function enqueueTableIndexBuildOp(indexService, tableId, fn) {
  indexService._indexBuildTableQueues ??= new Map();
  const key = String(tableId);
  const prev = indexService._indexBuildTableQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined).finally(() => {
    if (indexService._indexBuildTableQueues.get(key) === tail) {
      indexService._indexBuildTableQueues.delete(key);
    }
  });
  indexService._indexBuildTableQueues.set(key, tail);
  return next;
}

async function acquireIndexBuildTransitionRecord(indexService, params) {
  const {tableId, workflowId, indexName = null, isGlobal = false} = params;
  const buildLabel = indexName ?? workflowId;
  return enqueueTableIndexBuildOp(indexService, tableId, async () => {
    const owner = getIndexBuildRecordOwner(indexService);
    const readBase = await authoritativeRecordOf(owner, tableId);
    assertTransitionReadBaseAvailable(readBase, tableId, buildLabel);
    const incoming = normalizeStoredBuildEntry({
      workflowId,
      indexName,
      isGlobal,
      ownerNodeId: resolveOwnerNodeId(indexService),
      ownerIncarnationId: resolveOwnerIncarnationId(indexService),
      leaseExpiresAt: readNowMs(indexService) + resolveLeaseTtlMs(indexService),
    });
    const write = await applyRecordChange(
      owner,
      indexBuildRecordKey(tableId),
      occupyIndexBuildChange(tableId, incoming),
      {tableId, readBase, preferReadBase: true},
    );
    return settleAcquireOutcome(indexService, write, {tableId, workflowId, indexName, buildLabel});
  });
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
 * When `isGlobal: true` and `indexName` are supplied, also matches retained GSI
 * entries for that index name so deferred/resumed/dropped GSIs release cleanly.
 * Returns `UNCONFIRMED` when transition authority is unavailable.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId?: string|null, indexName?: string|null,
 *   isGlobal?: boolean}} params
 * @return {Promise<string>}
 */
function hasReleaseIdentity({tableId, workflowId, indexName, isGlobal}) {
  if (!tableId) return false;
  return Boolean(workflowId || (isGlobal && indexName));
}

async function releaseIndexBuildTransitionRecord(
  indexService,
  {tableId, workflowId = null, indexName = null, isGlobal = false},
) {
  if (workflowId) activeIndexBuildsOf(indexService).delete(workflowId);
  if (!hasReleaseIdentity({tableId, workflowId, indexName, isGlobal})) {
    return RECORD_CHANGE_OUTCOME.ALREADY_APPLIED;
  }
  const logId = workflowId ?? indexName;
  return enqueueTableIndexBuildOp(indexService, tableId, async () => {
    try {
      const owner = getIndexBuildRecordOwner(indexService);
      const readBase = await authoritativeRecordOf(owner, tableId);
      if (readBase === undefined) {
        logDeferredReleaseOutcome(indexService, tableId, logId, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
        return RECORD_CHANGE_OUTCOME.UNCONFIRMED;
      }
      if (readBase === null) return RECORD_CHANGE_OUTCOME.ALREADY_APPLIED;
      const write = await applyRecordChange(
        owner,
        indexBuildRecordKey(tableId),
        releaseIndexBuildChange(tableId, {workflowId, indexName, isGlobal}),
        {tableId, readBase, preferReadBase: true},
      );
      logDeferredReleaseOutcome(indexService, tableId, logId, write.outcome);
      return write.outcome;
    } catch (error) {
      indexService.logger?.warn?.(INDEX_BUILD_LOG_MSG.RELEASE_FAILED, {
        tableId, workflowId: logId, error: formatReleaseFailure(error),
      });
      return RECORD_CHANGE_OUTCOME.UNCONFIRMED;
    }
  });
}

async function renewIndexBuildTransitionLease(indexService, {tableId, workflowId}) {
  return enqueueTableIndexBuildOp(indexService, tableId, async () => {
    try {
      const owner = getIndexBuildRecordOwner(indexService);
      const readBase = await authoritativeRecordOf(owner, tableId);
      if (!readBase) return;
      await applyRecordChange(
        owner,
        indexBuildRecordKey(tableId),
        renewIndexBuildLeaseChange(
          tableId, workflowId, readNowMs(indexService) + resolveLeaseTtlMs(indexService),
        ),
        {tableId, readBase, preferReadBase: true},
      );
    } catch (error) {
      indexService.logger?.warn?.(INDEX_BUILD_LOG_MSG.LEASE_RENEW_FAILED, {
        tableId, workflowId, error: formatReleaseFailure(error),
      });
    }
  });
}

function isRemoteOrUnexpiredLeaseLive(indexService, entry, nowMs) {
  const localNodeId = resolveOwnerNodeId(indexService);
  const localIncarnationId = resolveOwnerIncarnationId(indexService);
  const leaseUnexpired = entry.leaseExpiresAt === null || entry.leaseExpiresAt > nowMs;
  if (entry.ownerNodeId === null) return leaseUnexpired;
  if (localNodeId !== null && entry.ownerNodeId === localNodeId) {
    if (entry.ownerIncarnationId !== null && entry.ownerIncarnationId !== localIncarnationId) {
      return false;
    }
    return leaseUnexpired;
  }
  return leaseUnexpired;
}

function readIndexBuildOwnerFact(gateway, tableName, sql, params) {
  return readOwnerFact(
    (tbl, stmt, vals, readOptions) =>
      readAuthoritativeControlPlaneRows(gateway, tbl, stmt, vals, readOptions),
    {
      tableName,
      sql,
      params,
      floor: Object.freeze({partitionId: INITIAL_PARTITION_IDS[tableName], index: 0, term: 0}),
      deadline: {timeoutMs: resolveControlPlaneQueryTimeoutMs()},
      routingReadinessDimension:
        CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    },
  );
}

async function checkAuthoritativeGsiBuildState(indexService, gateway, tableId, meta) {
  if (meta.isGlobal !== true || !meta.indexName) {
    return GSI_RECOVERY_CHECK_OUTCOME.NOT_APPLICABLE;
  }
  const answer = await readIndexBuildOwnerFact(
    gateway,
    TABLES.INDICES,
    INDEX_BUILD_RECORD.SELECT_GSI_STATE_SQL,
    [tableId, meta.indexName],
  );
  if (answer.state !== OWNER_FACT_STATE.READY) {
    indexService.logger?.warn?.(INDEX_BUILD_LOG_MSG.AUTHORITATIVE_GSI_READ_FAILED, {
      tableId, indexName: meta.indexName, reason: answer.reason ?? null,
    });
    return GSI_RECOVERY_CHECK_OUTCOME.UNCONFIRMED;
  }
  return ownerFactRows(answer).some((row) => INCOMPLETE_GSI_RECORD_STATES.has(row?.state)) ?
    GSI_RECOVERY_CHECK_OUTCOME.INCOMPLETE :
    GSI_RECOVERY_CHECK_OUTCOME.COMPLETE;
}

function extractRecoverableIndexBuildEntries(row, active) {
  const tableId = row?.table_id ? String(row.table_id) : null;
  const transition = storedTransitionOf(row);
  if (!tableId || transition?.state !== INDEX_BUILD_RECORD_STATE) return [];
  return normalizeStoredBuildEntries(transition.metadata)
    .filter((entry) => !active.has(entry.workflowId))
    .map((entry) => ({tableId, workflowId: entry.workflowId, meta: entry}));
}

async function shouldRetainBuildDuringRecovery(indexService, gateway, candidate, nowMs) {
  if (isRemoteOrUnexpiredLeaseLive(indexService, candidate.meta, nowMs)) return true;
  const gsiOutcome = await checkAuthoritativeGsiBuildState(
    indexService, gateway, candidate.tableId, candidate.meta,
  );
  return gsiOutcome === GSI_RECOVERY_CHECK_OUTCOME.INCOMPLETE ||
    gsiOutcome === GSI_RECOVERY_CHECK_OUTCOME.UNCONFIRMED;
}

/**
 * Reclaim orphaned `index_build` occupancies from crashed or terminal builds.
 * Active in-process builds, remote builds with unexpired leases, and incomplete
 * global indexes (verified via authoritative `TABLES.INDICES` read) keep their
 * occupancy until settled or lease expiry.
 * @param {Object} indexService
 * @return {Promise<Array<{tableId: string, workflowId: string, outcome: string}>>}
 */
async function recoverIndexBuildRecords(indexService) {
  if (!indexService?.canReadMetadata?.() || !indexService?.canWriteSystemTable?.()) {
    return [];
  }
  const gateway = indexService.getControlPlaneSystemTableGateway();
  const answer = await readIndexBuildOwnerFact(
    gateway,
    TABLES.TABLES,
    INDEX_BUILD_RECORD.SELECT_OCCUPIED_SQL,
    [INDEX_BUILD_RECORD_STATE],
  );
  if (answer.state !== OWNER_FACT_STATE.READY) {
    return [];
  }
  const rows = ownerFactRows(answer);
  const active = activeIndexBuildsOf(indexService);
  const nowMs = readNowMs(indexService);
  const released = [];
  for (const row of rows) {
    for (const candidate of extractRecoverableIndexBuildEntries(row, active)) {
      if (await shouldRetainBuildDuringRecovery(indexService, gateway, candidate, nowMs)) {
        continue;
      }
      const {tableId, workflowId} = candidate;
      const outcome = await releaseIndexBuildTransitionRecord(indexService, {tableId, workflowId});
      released.push({tableId, workflowId, outcome});
    }
  }
  return released;
}

function startBuildLeaseRenewer(indexService, lease) {
  const intervalMs = Math.max(
    MIN_LEASE_RENEWAL_INTERVAL_MS,
    Math.floor(resolveLeaseTtlMs(indexService) / LEASE_RENEWAL_DIVISOR),
  );
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight || !activeIndexBuildsOf(indexService).has(lease.workflowId)) return;
    inFlight = true;
    renewIndexBuildTransitionLease(indexService, lease).finally(() => {
      inFlight = false;
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Run an index-creation critical section while holding the table's canonical
 * `tables` transition record under `INDEX_BUILD_RECORD_STATE` with active
 * lease renewal.
 * @param {Object} indexService
 * @param {{tableId: string, workflowId: string, indexName?: string,
 *   isGlobal?: boolean, keepOccupancyWhen?: Function}} params
 * @param {Function} work
 * @return {Promise<*>}
 */
async function withIndexBuildTransitionRecord(indexService, params, work) {
  const {keepOccupancyWhen = null} = params;
  const lease = await acquireIndexBuildTransitionRecord(indexService, params);
  const stopRenewal = startBuildLeaseRenewer(indexService, lease);
  let keepOccupancy = false;
  try {
    const result = await work();
    if (keepOccupancyWhen && keepOccupancyWhen(result) === true) {
      keepOccupancy = true;
    }
    return result;
  } finally {
    stopRenewal();
    if (keepOccupancy) {
      activeIndexBuildsOf(indexService).delete(lease.workflowId);
    } else {
      await releaseIndexBuildTransitionRecord(indexService, lease);
    }
  }
}

export {
  acquireIndexBuildTransitionRecord,
  recoverIndexBuildRecords,
  releaseIndexBuildTransitionRecord,
  withIndexBuildTransitionRecord,
};

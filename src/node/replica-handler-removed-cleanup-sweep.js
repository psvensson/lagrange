/**
 * Startup sweep owning removed-replica cleanup debt (rebalancer safety-audit
 * finding 12).
 *
 * A replica removal atomically replaces the exact durable REMOVING row with
 * a non-routable cleanup marker before touching storage. A failed cleanup
 * (or a crash in between) retains that marker so a later startup can resume
 * the exact token without exposing an ownership gap. Historical row-less
 * artifacts are discovery inputs only: the sweep must win an INSERT-only
 * marker before it may delete them.
 *
 * Startup first freezes the local node's persisted markers behind an
 * admission barrier. Only those frozen tokens may resume; ordinary disk
 * candidates must acquire their own marker and never borrow another
 * claimant's token. Quarantined evidence is not re-deleted. Partial or
 * unknown deletion retains the marker for the next startup. An unreadable
 * partitions directory fails closed rather than deleting against ambiguous
 * evidence.
 */

import {ERRNO, SERVICE_TYPE} from '../constants/index.js';
import {
  REPLICA_CLEANUP_ACQUIRE_OUTCOME, cleanupReceiptOperationId,
} from './replica-cleanup-tombstone-owner.js';
import {REPLICA_CLEANUP_AUTHORITY_KIND} from
  './replica-cleanup-constants.js';
import {
  checkpointArtifactsAbsent,
  replicaStorageArtifactsAbsent,
} from './replica-storage-artifacts.js';
import {RAFT_CHECKPOINTS_DIRNAME} from '../raft/snapshot-install.js';
import {finalizeDeferredCleanupRemoval} from './replica-state-machine-recovery.js';
import {recordReplicaRemovalCompletion} from './replica-removal-completion-record.js';
import {
  isStrandedRemovingPartitionRow,
  resumeDurableRetiringReplicaRemoval,
} from './replica-retiring-continuation.js';
import {inspectOnDiskDurableReplicaVoter} from '../partition/durable-replica-voter-inspection.js';

const LOCAL_DB_EXT_LENGTH = '.db'.length;
const QUARANTINED_SUFFIX = '.quarantined';
const REPLICA_STORAGE_ARTIFACT_SUFFIXES = Object.freeze([
  '',
  '-wal',
  '-shm',
  '-journal',
]);
const LOCAL_ZERO = 0;
const ONLINE_CLEANUP_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 15000, 30000]);
const ONLINE_CLEANUP_DEBT_STATE = Symbol('onlineCleanupDebtState');
const ONLINE_CLEANUP_COMPLETION_REASON = 'online_cleanup_debt_recovery';
const ONLINE_CLEANUP_TYPEOF = Object.freeze({
  NUMBER: 'number',
});
const ONLINE_DEBT_LIFECYCLE_STATUS = Object.freeze({
  IDLE: 'idle',
  SCHEDULED: 'scheduled',
  RUNNING: 'running',
});
const ONLINE_DEBT_ENTRY_PHASE = Object.freeze({
  RETIRING: 'retiring',
  CLEANUP: 'cleanup',
  FINALIZE_TRACKING: 'finalize_tracking',
  RELEASE_RECEIPT: 'release_receipt',
});
const IDLE_DEBT_LIFECYCLE = Object.freeze({
  status: ONLINE_DEBT_LIFECYCLE_STATUS.IDLE,
});
const ABSENT_REMOVAL_AUTHORITY = Object.freeze({present: false});
const TRACKING_NOT_NEEDED = Object.freeze({finalized: false, retryable: false});
const SWEEP_CANDIDATE_OUTCOME = Object.freeze({
  SKIPPED: 'skipped',
  DELETED: 'deleted',
  FAILED: 'failed',
});
const SWEEP_SKIPPED_COMMITTED_VOTER_MSG =
  'Skipping orphan cleanup sweep for non-excluded committed Raft voter on disk';

function formatSweepErrorMessage(error) {
  return error?.message ?? String(error);
}

function buildReplicaFileName(replicaId, storageDefault) {
  return `${replicaId}${storageDefault.DB_EXT}`;
}

function addLiveTrackedServiceKeys(collection, storageDefault, keys) {
  if (!collection?.values) return;
  for (const service of collection.values()) {
    if (!service || service.isShutdown === true) continue;
    const {partitionId, replicaId} = service;
    if (typeof partitionId === 'string' && partitionId.length > LOCAL_ZERO &&
        typeof replicaId === 'string' && replicaId.length > LOCAL_ZERO) {
      keys.add(`${partitionId}/${buildReplicaFileName(replicaId, storageDefault)}`);
    }
  }
}

function buildAssignedReplicaFileKeys(handler, systemTableName, storageDefault) {
  const keys = new Set();
  const rows = handler.systemTableCache.filter(
    systemTableName.SERVICES,
    (row) =>
      row.node_id === handler.nodeId &&
      row.service_type === SERVICE_TYPE.PARTITION &&
      typeof row.partition_id === 'string' &&
      row.partition_id.length > LOCAL_ZERO &&
      typeof (row.replica_id || row.service_id) === 'string' &&
      (row.replica_id || row.service_id).length > LOCAL_ZERO,
  );
  for (const row of rows) {
    keys.add(`${row.partition_id}/${buildReplicaFileName(
      row.replica_id || row.service_id,
      storageDefault,
    )}`);
  }
  addLiveTrackedServiceKeys(handler.localServices, storageDefault, keys);
  addLiveTrackedServiceKeys(handler.partitionServices, storageDefault, keys);
  return keys;
}

function addOrphanCheckpointKeys(
  partitionName,
  checkpointEntries,
  storageDefault,
  keys,
) {
  for (const checkpointEntry of checkpointEntries) {
    if (!checkpointEntry.isDirectory()) continue;
    if (checkpointEntry.name.length <= LOCAL_ZERO) continue;
    keys.add(`${partitionName}/${buildReplicaFileName(
      checkpointEntry.name,
      storageDefault,
    )}`);
  }
}

function readOptionalCheckpointsDir(checkpointsParentDir, fs) {
  try {
    return fs.readdirSync(checkpointsParentDir, {withFileTypes: true});
  } catch (error) {
    if (error?.code === ERRNO.ENOENT) {
      return [];
    }
    throw error;
  }
}

function listOnDiskReplicaDbFiles(partitionsDir, fs, path, storageDefault) {
  const files = [];
  let partitionEntries;
  try {
    partitionEntries = fs.readdirSync(partitionsDir, {withFileTypes: true});
  } catch (_error) {
    return {files, partitionsDirReadable: false};
  }
  for (const partitionEntry of partitionEntries) {
    if (!partitionEntry.isDirectory()) {
      continue;
    }
    const partitionDir = path.join(partitionsDir, partitionEntry.name);
    const checkpointsParentDir = path.join(partitionDir, RAFT_CHECKPOINTS_DIRNAME);
    let replicaEntries;
    let checkpointEntries;
    try {
      replicaEntries = fs.readdirSync(
        partitionDir,
        {withFileTypes: true},
      );
      checkpointEntries = readOptionalCheckpointsDir(checkpointsParentDir, fs);
    } catch (_error) {
      return {files, partitionsDirReadable: false};
    }
    const keys = new Set();
    for (const replicaEntry of replicaEntries) {
      if (!replicaEntry.isFile()) continue;
      const dbIndex = replicaEntry.name.indexOf(storageDefault.DB_EXT);
      if (dbIndex <= LOCAL_ZERO) continue;
      const suffix = replicaEntry.name.slice(
        dbIndex + storageDefault.DB_EXT.length,
      );
      if (!REPLICA_STORAGE_ARTIFACT_SUFFIXES.includes(suffix)) continue;
      keys.add(`${partitionEntry.name}/` +
        replicaEntry.name.slice(LOCAL_ZERO,
          dbIndex + storageDefault.DB_EXT.length));
    }
    addOrphanCheckpointKeys(
      partitionEntry.name, checkpointEntries, storageDefault, keys,
    );
    files.push(...keys);
  }
  return {files, partitionsDirReadable: true};
}

function hasVisibleOrphanFiles(partitionsDir, key, fs, path) {
  const dbPath = path.join(partitionsDir, key);
  return !replicaStorageArtifactsAbsent(fs, dbPath) ||
    !checkpointArtifactsAbsent(fs, dbPath);
}

function parseReplicaFileKey(key) {
  const separatorIndex = key.indexOf('/');
  if (separatorIndex <= LOCAL_ZERO ||
    separatorIndex === key.length - LOCAL_DB_EXT_LENGTH - 1) {
    return {partitionId: '', replicaId: ''};
  }
  const partitionId = key.slice(LOCAL_ZERO, separatorIndex);
  const fileName = key.slice(separatorIndex + 1);
  const replicaId = fileName.slice(
    LOCAL_ZERO,
    fileName.length - LOCAL_DB_EXT_LENGTH,
  );
  return {partitionId, replicaId};
}

async function resolveSweepCleanupAuthority(owner, startupAuthorities,
  handler, replicaId, partitionId) {
  const resumed = await owner.resumePersistedAtStartup(
    startupAuthorities,
    {replicaId, partitionId, nodeId: handler.nodeId},
  );
  handler.throwIfShuttingDown();
  if (resumed) return resumed;
  const acquired = await owner.acquire({
    replicaId,
    partitionId,
    nodeId: handler.nodeId,
    reason: 'startup_orphan_cleanup',
  });
  if (acquired.outcome === REPLICA_CLEANUP_ACQUIRE_OUTCOME.LIVE_GENERATION) {
    return false;
  }
  return acquired.outcome === REPLICA_CLEANUP_ACQUIRE_OUTCOME.ACQUIRED ?
    acquired.authority : null;
}

async function completeSweepCleanup(handler, owner, authority, fs, dbPath) {
  if (!replicaStorageArtifactsAbsent(fs, dbPath) ||
      !checkpointArtifactsAbsent(fs, dbPath)) {
    return false;
  }
  if (!await owner.requireCurrent(authority)) return false;
  handler.throwIfShuttingDown();
  if (cleanupReceiptOperationId(authority.ownerToken)) {
    const completed = authority.kind ===
      REPLICA_CLEANUP_AUTHORITY_KIND.COMPLETE ?
      authority : await owner.markComplete(authority, {artifactsAbsent: true});
    if (!completed || !await owner.isReceiptOperationTerminal(completed)) {
      return completed || false;
    }
    handler.throwIfShuttingDown();
    return owner.release(completed, {artifactsAbsent: true});
  }
  return owner.release(authority, {artifactsAbsent: true});
}

/**
 * Run the removed-replica cleanup-debt sweep for one handler.
 * @param {Object} handler ReplicaHandler instance (method receiver shape).
 * @param {Object} options Injected runtime modules/constants (fs, path,
 *   REPLICA_HANDLER_LOG_MSG, STORAGE_DEFAULT, SYSTEM_TABLE_NAME).
 * @return {Promise<Object>} Sweep report
 *   ({sweepCompleted, candidates, deleted, failed}).
 */
async function executeSweepCandidateCleanup(
  handler, options, partitionsDir, key, owner, authority,
) {
  const {fs, path, REPLICA_HANDLER_LOG_MSG} = options;
  const {partitionId, replicaId} = parseReplicaFileKey(key);
  if (!authority || !await owner.requireCurrent(authority)) {
    throw new Error(`Cleanup ownership unavailable for ${replicaId}`);
  }
  handler.throwIfShuttingDown();
  if (authority.kind !== REPLICA_CLEANUP_AUTHORITY_KIND.COMPLETE) {
    await handler.cleanupReplicaResources(partitionId, replicaId, authority);
  }
  const dbPath = path.join(partitionsDir, key);
  const completion = await completeSweepCleanup(handler, owner, authority, fs, dbPath);
  if (completion !== true) {
    throw new Error(`Cleanup completion deferred for ${replicaId}`);
  }
  handler.logger.info(
    REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_DELETED,
    {replicaId, partitionId, nodeId: handler.nodeId},
  );
  return SWEEP_CANDIDATE_OUTCOME.DELETED;
}

function isProtectedUnassignedVoterOnDisk(
  handler, options, startupAuthorities, partitionsDir, key, partitionId, replicaId,
) {
  if (startupAuthorities?.has?.(replicaId)) return false;
  const tracked = handler.getTrackedService?.(replicaId);
  if (tracked && tracked.isShutdown !== true) return true;
  const isLifecycleClosed = () => {
    const lc = handler.readReplicaDurableLifecycle?.(partitionId, replicaId);
    return lc ? handler.lifecycleVerdictsOf?.(lc)?.retired === true : false;
  };
  const inspection = inspectOnDiskDurableReplicaVoter(
    options.path.join(partitionsDir, key), partitionId, replicaId, {isLifecycleClosed});
  if (inspection.committedVoter !== true || inspection.locallyExcludedFenced ||
      inspection.lifecycleClosed) return false;
  handler.logger.warn(SWEEP_SKIPPED_COMMITTED_VOTER_MSG,
    {replicaId, partitionId, nodeId: handler.nodeId});
  return true;
}

async function sweepSingleOrphanCandidate(
  handler, options, startupAuthorities, partitionsDir, key,
) {
  const {REPLICA_HANDLER_LOG_MSG} = options;
  const {partitionId, replicaId} = parseReplicaFileKey(key);
  if (isProtectedUnassignedVoterOnDisk(
    handler, options, startupAuthorities, partitionsDir, key, partitionId, replicaId,
  )) return SWEEP_CANDIDATE_OUTCOME.SKIPPED;
  const owner = handler.getReplicaCleanupTombstoneOwner();
  let acquiredAuthority;
  try {
    // Only a marker frozen before request admission may be resumed. A new
    // acquisition may use only the token proposed by this process; an
    // OWNED result is another live claimant and is never borrowed.
    const authority = await resolveSweepCleanupAuthority(
      owner, startupAuthorities, handler, replicaId, partitionId);
    if (authority === false) {
      return SWEEP_CANDIDATE_OUTCOME.SKIPPED;
    }
    acquiredAuthority = authority;
    return await executeSweepCandidateCleanup(
      handler, options, partitionsDir, key, owner, authority);
  } catch (error) {
    handler.logger.warn(
      REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_FAILED,
      {
        replicaId,
        partitionId,
        nodeId: handler.nodeId,
        error: formatSweepErrorMessage(error),
        artifactOutcomes: error?.artifactOutcomes ?? null,
      },
    );
    if (acquiredAuthority && !handler.shuttingDown) {
      enqueueOnlineRemovedReplicaCleanupDebt(handler, options, {
        replicaId,
        partitionId,
        service: null,
        operationId: null,
        cleanupAuthority: acquiredAuthority,
        removalAuthority: null,
      });
    }
    return SWEEP_CANDIDATE_OUTCOME.FAILED;
  }
}

function adoptStrandedRemovingReplicaRows(handler, options) {
  const {SYSTEM_TABLE_NAME} = options;
  if (!handler || handler.shuttingDown || !handler.replicaStateMachine) {
    return;
  }
  const rows = handler.systemTableCache.filter(
    SYSTEM_TABLE_NAME.SERVICES,
    (row) => isStrandedRemovingPartitionRow(row, handler.nodeId, SERVICE_TYPE.PARTITION),
  );
  for (const row of rows) {
    const replicaId = row.replica_id || row.service_id;
    enqueueOnlineRetiringReplicaContinuation(handler, options, {
      replicaId,
      partitionId: row.partition_id,
      service: handler.getTrackedService?.(replicaId) ?? null,
      operationId: null,
      reason: row.trigger_reason ?? null,
      expectedCreatedAt: row.created_at ?? null,
    });
  }
}

async function sweepRemovedReplicaCleanupDebt(
  handler,
  options,
  startupAuthorities = new Map(),
) {
  const {
    fs,
    path,
    REPLICA_HANDLER_LOG_MSG,
    STORAGE_DEFAULT,
    SYSTEM_TABLE_NAME,
  } = options;
  const partitionsDir = path.join(
    handler.dataDir,
    STORAGE_DEFAULT.PARTITIONS_DIRNAME,
  );
  const onDisk = listOnDiskReplicaDbFiles(
    partitionsDir,
    fs,
    path,
    STORAGE_DEFAULT,
  );
  if (!onDisk.partitionsDirReadable) {
    handler.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_SKIPPED, {
      partitionsDir,
      nodeId: handler.nodeId,
    });
    return {
      sweepCompleted: false,
      candidates: LOCAL_ZERO,
      deleted: LOCAL_ZERO,
      failed: LOCAL_ZERO,
    };
  }
  const assigned = buildAssignedReplicaFileKeys(
    handler,
    SYSTEM_TABLE_NAME,
    STORAGE_DEFAULT,
  );
  // Row-less replica .db files with any visible DB/WAL/SHM sibling. The
  // reconciliation sweep may already have quarantined the main .db; the
  // removal debt still owns the stranded WAL/SHM, and quarantined evidence
  // is never re-deleted here.
  const candidates = new Set(onDisk.files.filter((key) =>
    !assigned.has(key) &&
    !key.endsWith(QUARANTINED_SUFFIX) &&
    hasVisibleOrphanFiles(partitionsDir, key, fs, path)));
  for (const authority of startupAuthorities.values()) {
    candidates.add(`${authority.partitionId}/${buildReplicaFileName(
      authority.replicaId,
      STORAGE_DEFAULT,
    )}`);
  }
  const orphaned = [...candidates];
  let deleted = LOCAL_ZERO;
  let failed = LOCAL_ZERO;
  for (const key of orphaned) {
    const outcome = await sweepSingleOrphanCandidate(
      handler, options, startupAuthorities, partitionsDir, key);
    if (outcome === SWEEP_CANDIDATE_OUTCOME.DELETED) {
      deleted += 1;
    } else if (outcome === SWEEP_CANDIDATE_OUTCOME.FAILED) {
      failed += 1;
    }
  }
  if (orphaned.length > LOCAL_ZERO) {
    handler.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_RESULT, {
      candidateCount: orphaned.length,
      deletedCount: deleted,
      failedCount: failed,
      assignedCount: assigned.size,
      nodeId: handler.nodeId,
    });
  }
  adoptStrandedRemovingReplicaRows(handler, options);
  return {
    sweepCompleted: true,
    candidates: orphaned.length,
    deleted,
    failed,
  };
}

function getOnlineCleanupDebtState(handler) {
  let state = handler[ONLINE_CLEANUP_DEBT_STATE];
  if (!state) {
    state = {
      entries: new Map(),
      lifecycle: IDLE_DEBT_LIFECYCLE,
      attempt: LOCAL_ZERO,
    };
    handler[ONLINE_CLEANUP_DEBT_STATE] = state;
  }
  return state;
}

function resolveOnlineCleanupRetryDelayMs(handler, attempt) {
  const delays = Array.isArray(handler.onlineCleanupRetryDelaysMs) &&
      handler.onlineCleanupRetryDelaysMs.length > LOCAL_ZERO ?
    handler.onlineCleanupRetryDelaysMs :
    ONLINE_CLEANUP_RETRY_DELAYS_MS;
  const idx = Math.min(attempt, delays.length - 1);
  const candidate = delays[idx];
  return typeof candidate === ONLINE_CLEANUP_TYPEOF.NUMBER &&
      candidate >= LOCAL_ZERO ?
    candidate :
    ONLINE_CLEANUP_RETRY_DELAYS_MS[LOCAL_ZERO];
}

function clearOnlineCleanupTimer(state) {
  if (state.lifecycle.status !== ONLINE_DEBT_LIFECYCLE_STATUS.SCHEDULED) {
    return;
  }
  clearTimeout(state.lifecycle.handle);
  state.lifecycle = IDLE_DEBT_LIFECYCLE;
}

function observedCleanupAuthorityMatches(observed, expected) {
  return Boolean(observed) &&
    observed.kind === expected.kind &&
    observed.replicaId === expected.replicaId &&
    observed.partitionId === expected.partitionId &&
    observed.nodeId === expected.nodeId &&
    observed.ownerToken === expected.ownerToken &&
    observed.updatedAt === expected.updatedAt &&
    observed.replicaCreatedAt === expected.replicaCreatedAt &&
    observed.createAttemptToken === expected.createAttemptToken;
}

async function finalizeOnlineRemovedReplicaTracking(
  handler, entry, completion,
) {
  if (!entry.removalAuthorityState.present || !handler.replicaStateMachine) {
    return TRACKING_NOT_NEEDED;
  }
  const onComplete = () => {
    if (entry.service &&
        handler.localServices?.get?.(entry.replicaId) === entry.service) {
      handler.localServices.delete(entry.replicaId);
    }
    recordReplicaRemovalCompletion(handler, {
      replicaId: entry.replicaId,
      partitionId: entry.partitionId,
      operationId: entry.operationId,
      service: null,
    });
  };
  return finalizeDeferredCleanupRemoval(
    handler.replicaStateMachine,
    entry.replicaId,
    entry.removalAuthorityState.authority,
    onComplete,
    {
      partitionId: entry.partitionId,
      nodeId: handler.nodeId,
      reason: ONLINE_CLEANUP_COMPLETION_REASON,
      serviceId: entry.replicaId,
      completionReceipt: completion === true ? null : completion,
    },
  );
}

async function retryTrackingFinalizationOnly(handler, options, entry) {
  const {REPLICA_HANDLER_LOG_MSG} = options;
  const tracking = await finalizeOnlineRemovedReplicaTracking(
    handler, entry, true);
  if (tracking.retryable) {
    throw new Error(`Replica removal finalization deferred for ${entry.replicaId}`);
  }
  handler.logger.info(
    REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_DELETED,
    {
      replicaId: entry.replicaId,
      partitionId: entry.partitionId,
      nodeId: handler.nodeId,
    },
  );
  return {done: true};
}

async function observeOnlineCleanupDebtOwnership(owner, entry) {
  const observation = await owner.observeAuthority(
    entry.cleanupAuthority.replicaId);
  if (observation.available !== true) {
    throw new Error(
      `Cleanup ownership observation unavailable for ${entry.replicaId}`);
  }
  return observation;
}

async function finishOnlineCleanupCompletion(
  handler, options, entry, completion,
) {
  const {REPLICA_HANDLER_LOG_MSG} = options;
  const tracking = await finalizeOnlineRemovedReplicaTracking(
    handler, entry, completion);
  if (completion === true) {
    if (tracking.retryable) {
      entry.phase = ONLINE_DEBT_ENTRY_PHASE.FINALIZE_TRACKING;
      throw new Error(
        `Replica removal finalization deferred for ${entry.replicaId}`);
    }
    handler.logger.info(
      REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_DELETED,
      {
        replicaId: entry.replicaId,
        partitionId: entry.partitionId,
        nodeId: handler.nodeId,
      },
    );
    return {done: true};
  }
  entry.cleanupAuthority = completion;
  entry.phase = ONLINE_DEBT_ENTRY_PHASE.RELEASE_RECEIPT;
  if (!tracking.retryable) {
    entry.removalAuthorityState = ABSENT_REMOVAL_AUTHORITY;
  }
  return {done: false};
}

async function retrySingleOnlineCleanupDebtEntry(handler, options, entry) {
  const {fs} = options;
  if (handler.shuttingDown) {
    return {done: true};
  }
  if (entry.phase === ONLINE_DEBT_ENTRY_PHASE.RETIRING) {
    return resumeDurableRetiringReplicaRemoval(handler, entry);
  }
  if (entry.phase === ONLINE_DEBT_ENTRY_PHASE.FINALIZE_TRACKING) {
    return retryTrackingFinalizationOnly(handler, options, entry);
  }
  const owner = handler.getReplicaCleanupTombstoneOwner();
  const observation = await observeOnlineCleanupDebtOwnership(owner, entry);
  if (!observedCleanupAuthorityMatches(
    observation.authority, entry.cleanupAuthority,
  )) {
    if (observation.row === null && entry.removalAuthorityState.present) {
      entry.phase = ONLINE_DEBT_ENTRY_PHASE.FINALIZE_TRACKING;
      return retryTrackingFinalizationOnly(handler, options, entry);
    }
    return {done: true};
  }
  handler.throwIfShuttingDown();
  if (entry.cleanupAuthority.kind !== REPLICA_CLEANUP_AUTHORITY_KIND.COMPLETE) {
    await handler.cleanupRemovedReplicaLocalRuntime(
      entry.replicaId,
      entry.partitionId,
      entry.service,
      entry.cleanupAuthority,
    );
  }
  const dbPath = handler.getPartitionDbPath(entry.partitionId, entry.replicaId);
  const completion = await completeSweepCleanup(
    handler,
    owner,
    entry.cleanupAuthority,
    fs,
    dbPath,
  );
  if (completion !== true &&
      completion?.kind !== REPLICA_CLEANUP_AUTHORITY_KIND.COMPLETE) {
    throw new Error(`Cleanup completion deferred for ${entry.replicaId}`);
  }
  return finishOnlineCleanupCompletion(handler, options, entry, completion);
}

function scheduleOnlineCleanupRetry(handler, options, state) {
  if (handler.shuttingDown ||
      state.lifecycle.status !== ONLINE_DEBT_LIFECYCLE_STATUS.IDLE ||
      state.entries.size === LOCAL_ZERO) {
    return;
  }
  const delayMs = resolveOnlineCleanupRetryDelayMs(handler, state.attempt);
  const trigger = () => {
    state.lifecycle = IDLE_DEBT_LIFECYCLE;
    if (handler.shuttingDown || state.entries.size === LOCAL_ZERO) {
      return;
    }
    const pass = runOnlineCleanupDebtPass(handler, options, state);
    handler.registerOperationTask?.(pass);
  };
  const handle = setTimeout(trigger, delayMs);
  handle?.unref?.();
  state.lifecycle = Object.freeze({
    status: ONLINE_DEBT_LIFECYCLE_STATUS.SCHEDULED,
    handle,
  });
}

async function runOnlineCleanupDebtPass(handler, options, state) {
  const {REPLICA_HANDLER_LOG_MSG} = options;
  const run = async () => {
    let anyFailed = false;
    for (const [replicaId, entry] of [...state.entries.entries()]) {
      if (handler.shuttingDown) {
        return;
      }
      try {
        const result = await retrySingleOnlineCleanupDebtEntry(
          handler, options, entry);
        if (result.done) {
          if (state.entries.get(replicaId) === entry) {
            state.entries.delete(replicaId);
          }
        } else {
          anyFailed = true;
        }
      } catch (error) {
        if (handler.shuttingDown) {
          return;
        }
        anyFailed = true;
        handler.logger.warn(
          REPLICA_HANDLER_LOG_MSG.REMOVED_CLEANUP_SWEEP_FAILED,
          {
            replicaId: entry.replicaId,
            partitionId: entry.partitionId,
            nodeId: handler.nodeId,
            error: formatSweepErrorMessage(error),
            artifactOutcomes: error?.artifactOutcomes ?? null,
          },
        );
      }
    }
    if (state.entries.size === LOCAL_ZERO) {
      state.attempt = LOCAL_ZERO;
      return;
    }
    if (anyFailed) {
      state.attempt += 1;
    }
  };
  const promise = run().finally(() => {
    if (state.lifecycle.status === ONLINE_DEBT_LIFECYCLE_STATUS.RUNNING &&
        state.lifecycle.promise === promise) {
      state.lifecycle = IDLE_DEBT_LIFECYCLE;
    }
    scheduleOnlineCleanupRetry(handler, options, state);
  });
  state.lifecycle = Object.freeze({
    status: ONLINE_DEBT_LIFECYCLE_STATUS.RUNNING,
    promise,
  });
  return promise;
}

function pickDefined(primary, previous) {
  if (primary !== undefined && primary !== null) return primary;
  return previous !== undefined ? previous : null;
}

function buildRetiringDebtEntry(debt, existing) {
  return {
    replicaId: debt.replicaId,
    partitionId: debt.partitionId,
    service: pickDefined(debt.service, existing?.service),
    operationId: pickDefined(debt.operationId, existing?.operationId),
    reason: pickDefined(debt.reason, existing?.reason),
    expectedCreatedAt: pickDefined(debt.expectedCreatedAt, existing?.expectedCreatedAt),
    learnerRetirement: pickDefined(debt.learnerRetirement, existing?.learnerRetirement),
    voterRetirement: pickDefined(debt.voterRetirement, existing?.voterRetirement),
    groupRetirement: pickDefined(debt.groupRetirement, existing?.groupRetirement),
    groupRetirementEvidence:
      pickDefined(debt.groupRetirementEvidence, existing?.groupRetirementEvidence),
    phase: ONLINE_DEBT_ENTRY_PHASE.RETIRING,
  };
}

function enqueueOnlineRetiringReplicaContinuation(handler, options, debt) {
  if (!handler || handler.shuttingDown || !debt?.replicaId ||
      !debt.partitionId) {
    return false;
  }
  const state = getOnlineCleanupDebtState(handler);
  const existing = state.entries.get(debt.replicaId);
  if (existing && existing.phase !== ONLINE_DEBT_ENTRY_PHASE.RETIRING) {
    return false;
  }
  state.entries.set(debt.replicaId, buildRetiringDebtEntry(debt, existing));
  state.attempt = LOCAL_ZERO;
  scheduleOnlineCleanupRetry(handler, options, state);
  return true;
}

function enqueueOnlineRemovedReplicaCleanupDebt(handler, options, debt) {
  if (!handler || handler.shuttingDown || !debt?.cleanupAuthority ||
      !debt.replicaId || !debt.partitionId) {
    return false;
  }
  const state = getOnlineCleanupDebtState(handler);
  const removalAuthorityState = debt.removalAuthority ?
    Object.freeze({present: true, authority: debt.removalAuthority}) :
    ABSENT_REMOVAL_AUTHORITY;
  state.entries.set(debt.replicaId, {
    replicaId: debt.replicaId,
    partitionId: debt.partitionId,
    service: debt.service ?? null,
    operationId: debt.operationId ?? null,
    cleanupAuthority: debt.cleanupAuthority,
    removalAuthorityState,
    phase: ONLINE_DEBT_ENTRY_PHASE.CLEANUP,
  });
  state.attempt = LOCAL_ZERO;
  scheduleOnlineCleanupRetry(handler, options, state);
  return true;
}

function cancelOnlineRemovedReplicaCleanupDebtRetry(handler) {
  const state = handler?.[ONLINE_CLEANUP_DEBT_STATE];
  if (!state) {
    return;
  }
  clearOnlineCleanupTimer(state);
  state.entries.clear();
  state.attempt = LOCAL_ZERO;
}

export {
  cancelOnlineRemovedReplicaCleanupDebtRetry,
  enqueueOnlineRemovedReplicaCleanupDebt,
  enqueueOnlineRetiringReplicaContinuation,
  sweepRemovedReplicaCleanupDebt,
};

// Leader/follower checkpoint cadence owner (SN1 / F5). Rides the 1s
// prepared-state-hold sweep; owns its role gate (re-checked after async
// creation) and in-flight flag. In-memory and control-plane partitions are
// typed refusals. On fire: S1 checkpoint, S5 retention sweep with full pins,
// proof-gated compaction on raft-rs durable store, and non-blocking WAL hygiene.

import fs from 'node:fs';
import path from 'node:path';

import {readRaftDurabilityClockMs, recordRaftWalCheckpoint} from '../diagnostics/raft-durability-census.js';
import {trackRaftSnapshotCadenceEvaluate} from '../diagnostics/raft-churn-sync-sections.js';
import {DEFAULT_CONFIG} from '../config/config-definitions.js';
import {CONFIG_KEY} from '../config/config-key-constants.js';
import {ConfigurationManager} from '../config/configuration-manager.js';
import {LoggingService} from '../logging/logging-service.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {RAFT_COMPACTION_OUTCOME} from '../raft/compaction-policy.js';
import {RaftRsDurableStore} from '../raft/raft-rs-durable-store.js';
import {buildSnapshotCatchupIdentityFromCache, listInFlightGenerationIndexes} from '../raft/snapshot-catchup.js';
import {
  RAFT_CHECKPOINT_CREATION_OUTCOME, RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE, RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
} from '../raft/snapshot-checkpoint-constants.js';
import {createSqliteStateMachineCheckpoint, listCheckpointGenerations, readCheckpointAsync} from '../raft/snapshot-checkpoint-store.js';
import {compactRaftRsCommittedEntriesAsync as compactRaftRsCommittedEntries, drainCompactedRaftRsLogPrefixAsync} from '../raft/snapshot-compaction.js';
import {runSingleWriterIncrementalVacuumAsync, runSnapshotWorkerTask, SNAPSHOT_WORKER_TASK} from '../raft/snapshot-io-worker.js';
import {resolveActiveMirrorRetentionBarrierIndex} from './partition-committed-statement-outcome.js';
import {pruneCompactedStatementOutcomeEffectsIn} from './partition-mirror-effect-retention.js';
import {resolveReplicaCheckpointsRoot} from '../raft/snapshot-install.js';
import {gatherRetentionPins, isCatchupInstallActive, sweepCheckpointGenerations} from '../raft/snapshot-retention.js';
import {hasBlockingWalTruncateReaders} from '../storage/retained-read-view-custody.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';

const {
  CONTROL_PLANE_PARTITION_IDS, INITIAL_PARTITION_IDS,
  PARTITION_SERVICE_DEFAULT, SYSTEM_TABLE_NAME,
} = PARTITION_SERVICE_SHARED;
// High-churn control-plane partitions allowed to run S1-S5 compaction.
// `nodes-p1` and `partitions-p1` stay excluded per their refusal contracts.
const COMPACTABLE_CONTROL_PLANE_PARTITION_IDS = Object.freeze(new Set([
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.TABLES],
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.LOGS],
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SERVICES],
]));

// Typed outcomes of one cadence tick.
const RAFT_SNAPSHOT_CADENCE_OUTCOME = Object.freeze({
  CHECKPOINTED: 'checkpointed',
  COMPACTED: 'compacted',
  BELOW_THRESHOLD: 'below_threshold',
  NOT_LEADER: 'not_leader',
  ALREADY_IN_FLIGHT: 'already_in_flight',
  UNSUPPORTED_PARTITION: 'unsupported_partition',
  COMMITTED_LOG_UNSUPPORTED: 'committed_log_unsupported',
  CREATION_REFUSED: 'creation_refused',
  LEADERSHIP_LOST_MID_CREATION: 'leadership_lost_mid_creation',
  TICK_FAILED: 'tick_failed',
});

const CADENCE_KIB = 1024;
const CADENCE_MIB = CADENCE_KIB * CADENCE_KIB;
const SNAPSHOT_CADENCE_LOG_SUBSYSTEM = 'raft-snapshot-cadence';
const TICK_FAILED_LOG_MSG = 'Partition snapshot cadence tick failed';
const COMPACTION_DRAIN_INCOMPLETE_LOG_MSG =
  'Partition snapshot compaction log drain incomplete; resuming on subsequent ticks';
const CLOSED_DB_ERROR_PATTERN = /database connection is not open/iu;
const COMPACTION_ELIGIBLE_ROLES = Object.freeze(new Set([
  RAFT_ROLE.LEADER,
  RAFT_ROLE.FOLLOWER,
]));
const STAT_STAMP_OPTIONS = Object.freeze({bigint: true, throwIfNoEntry: false});
// Linux coarse filesystem timestamps (ktime_get_coarse_real_ts64) advance in
// ~4 ms jiffies. Never cache or trust a stat stamp whose mtime/ctime is within
// 25 ms of current wall time so same-jiffy in-place overwrites cannot collide.
const RACY_STAT_WINDOW_NS = 25_000_000n;
const NS_PER_MS = 1_000_000n;
const LOCAL_STR_FUNCTION = 'function';
const WAL_CHECKPOINT_TRUNCATE_PRAGMA = 'wal_checkpoint(TRUNCATE)';
const RAFT_SNAPSHOT_CADENCE_DEFAULT = Object.freeze({
  ENTRY_THRESHOLD: DEFAULT_CONFIG.raft.snapshotThreshold,
  BYTE_THRESHOLD_BYTES: 16 * CADENCE_MIB,
});

function recordWalCheckpointMetrics(durationMs, row) {
  recordRaftWalCheckpoint({
    durationMs,
    busyPages: Number.isFinite(row?.busy) ? row.busy : 0,
    logPages: Number.isFinite(row?.log) ? row.log : 0,
    checkpointedPages: Number.isFinite(row?.checkpointed) ? row.checkpointed : 0,
  });
  return row;
}

function runWalCheckpointPragma(db, pragma) {
  const startMs = readRaftDurabilityClockMs();
  const rows = db.pragma(pragma);
  return recordWalCheckpointMetrics(
    readRaftDurabilityClockMs() - startMs, Array.isArray(rows) ? rows[0] : rows);
}

function isCompactedLogDrainReadyForWal(compaction) {
  return compaction?.outcome === RAFT_COMPACTION_OUTCOME.COMPACTED &&
    compaction.logDrainComplete !== false &&
    compaction.removedEntryCount > 0;
}

function isWalCheckpointDbReady(db) {
  return Boolean(db?.open) && !db.memory && !db.inTransaction;
}

function isWalCheckpointFenced(service, checkpointsRoot) {
  return Boolean(
    service?.isShutdown || service?.isShuttingDown || service?.shutdownSettlement ||
    (checkpointsRoot && isCatchupInstallActive(checkpointsRoot)),
  );
}

function resolveWalCheckpointDbPath(service) {
  const candidate = typeof service?.db?.name === 'string' && service.db.name.length > 0 ?
    service.db.name : service?.dbPath;
  return typeof candidate === 'string' && candidate.length > 0 &&
    candidate !== PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH ? candidate : null;
}

async function checkpointCompactedReplicaWalAsync(
  service, compaction, checkpointsRoot, options = {},
) {
  const sourceDbPath = resolveWalCheckpointDbPath(service);
  if (!isCompactedLogDrainReadyForWal(compaction) || !isWalCheckpointDbReady(service?.db) ||
      isWalCheckpointFenced(service, checkpointsRoot) || !sourceDbPath) {
    return;
  }
  const runWorkerTask = options.runWorkerTask || runSnapshotWorkerTask;
  const allowTruncate = !hasBlockingWalTruncateReaders(service.dbPath || sourceDbPath);
  const canRun = () => isWalCheckpointDbReady(service?.db) &&
    !isWalCheckpointFenced(service, checkpointsRoot);
  if (allowTruncate) {
    await runSingleWriterIncrementalVacuumAsync(service.db, {shouldContinue: canRun});
    if (!canRun()) return;
  }
  const result = await runWorkerTask(SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE, {
    sourceDbPath: path.resolve(sourceDbPath), allowTruncate,
  });
  recordWalCheckpointMetrics(result.passiveDurationMs, result.passive);
  if (result.truncate) recordWalCheckpointMetrics(result.truncateDurationMs, result.truncate);
}

function isStatPastRacyWindow(stat, nowNs) {
  return (nowNs - stat.mtimeNs) >= RACY_STAT_WINDOW_NS &&
    (nowNs - stat.ctimeNs) >= RACY_STAT_WINDOW_NS;
}

function readCheckpointFilesStamp(checkpointDir) {
  const descriptorPath = path.join(checkpointDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE);
  const payloadPath = path.join(checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
  for (const suffix of RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES) {
    if (fs.existsSync(`${payloadPath}${suffix}`)) {
      return null;
    }
  }
  const descStat = fs.statSync(descriptorPath, STAT_STAMP_OPTIONS);
  const payStat = fs.statSync(payloadPath, STAT_STAMP_OPTIONS);
  const nowNs = BigInt(Math.trunc(Date.now())) * NS_PER_MS;
  if (!descStat || !payStat ||
      !isStatPastRacyWindow(descStat, nowNs) ||
      !isStatPastRacyWindow(payStat, nowNs)) {
    return null;
  }
  return `${descStat.dev}:${descStat.ino}:${descStat.size}:` +
    `${descStat.mtimeNs}:${descStat.ctimeNs}|` +
    `${payStat.dev}:${payStat.ino}:${payStat.size}:` +
    `${payStat.mtimeNs}:${payStat.ctimeNs}`;
}

function tickResult(outcome, extra = {}) {
  return Object.freeze({outcome, ...extra});
}

function resolveEntryThreshold(injected) {
  if (Number.isSafeInteger(injected) && injected > 0) return injected;
  const configured = ConfigurationManager.getInstance().get(CONFIG_KEY.RAFT_SNAPSHOT_THRESHOLD);
  return Number.isSafeInteger(configured) && configured > 0 ?
    configured : RAFT_SNAPSHOT_CADENCE_DEFAULT.ENTRY_THRESHOLD;
}

function resolveByteThreshold(injected) {
  return Number.isSafeInteger(injected) && injected > 0 ?
    injected : RAFT_SNAPSHOT_CADENCE_DEFAULT.BYTE_THRESHOLD_BYTES;
}

async function readVerifiedCheckpointDescriptorAsync(
  checkpointDir, generationIndex, verifiedDescriptors) {
  const stampBefore = readCheckpointFilesStamp(checkpointDir);
  if (stampBefore !== null && verifiedDescriptors) {
    const prior = verifiedDescriptors.get(generationIndex);
    if (prior && prior.checkpointDir === checkpointDir && prior.filesStamp === stampBefore) {
      return prior.descriptor;
    }
  }
  const validation = await readCheckpointAsync({checkpointDir});
  if (validation.outcome !== RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID) {
    verifiedDescriptors?.delete(generationIndex);
    return null;
  }
  const {descriptor} = validation;
  const stampAfter = stampBefore !== null && verifiedDescriptors ?
    readCheckpointFilesStamp(checkpointDir) : null;
  if (stampAfter !== null && stampAfter === stampBefore) {
    verifiedDescriptors.set(generationIndex, {
      checkpointDir,
      filesStamp: stampAfter,
      descriptor,
    });
  }
  return descriptor;
}

async function isValidUncompactedCheckpointAsync(
  service,
  checkpointDir,
  generationIndex,
  verifiedDescriptors,
) {
  if (!service.db?.open) {
    return null;
  }
  const entryTerm = RaftRsDurableStore.readLogEntryTermIn(
    service.db, service.partitionId, generationIndex);
  if (entryTerm === null) {
    return null;
  }
  const descriptor = await readVerifiedCheckpointDescriptorAsync(
    checkpointDir, generationIndex, verifiedDescriptors);
  if (!descriptor) {
    return null;
  }
  const groupMatches = !descriptor.raftRs ||
    descriptor.raftRs.groupId === service.partitionId;
  if (descriptor.lastIncludedIndex !== generationIndex ||
      !groupMatches ||
      Number(entryTerm) !== descriptor.lastIncludedTerm) {
    verifiedDescriptors?.delete(generationIndex);
    return null;
  }
  return {checkpointDir, descriptor};
}

function pruneVerifiedDescriptors(verifiedDescriptors, compactedIndex, generations) {
  if (!verifiedDescriptors || verifiedDescriptors.size === 0) return;
  const present = new Set(generations);
  for (const cachedGen of verifiedDescriptors.keys()) {
    if (cachedGen <= compactedIndex || !present.has(cachedGen)) {
      verifiedDescriptors.delete(cachedGen);
    }
  }
}

async function pruneInvalidLocalCheckpointAsync(
  service, checkpointsRoot, checkpointDir, generationIndex,
) {
  if (!canMutateCheckpoints(service, checkpointsRoot)) {
    return;
  }
  const refreshedPins = new Set(gatherRetentionPins({
    checkpointsRoot,
    inProcessPins: listInFlightGenerationIndexes(),
  }));
  if (!refreshedPins.has(generationIndex) &&
      canMutateCheckpoints(service, checkpointsRoot)) {
    await fs.promises.rm(checkpointDir, {recursive: true, force: true});
  }
}

async function inspectCheckpointCoverageAsync(
  service,
  checkpointsRoot,
  committedIndex,
  verifiedDescriptors,
) {
  const compactedIndex = Number(RaftRsDurableStore.readSnapshotIndexIn(
    service.db, service.partitionId));
  const generations = listCheckpointGenerations(checkpointsRoot);
  pruneVerifiedDescriptors(verifiedDescriptors, compactedIndex, generations);
  const pinned = new Set(gatherRetentionPins({
    checkpointsRoot,
    inProcessPins: listInFlightGenerationIndexes(),
  }));
  let uncompactedCheckpoint = null;
  for (const generationIndex of generations) {
    if (generationIndex <= compactedIndex) {
      verifiedDescriptors?.delete(generationIndex);
      continue;
    }
    // Generations ahead of local committedIndex may be incoming catch-up
    // snapshots awaiting install on a lagging follower; never prune them here.
    if (generationIndex > committedIndex) {
      continue;
    }
    const checkpointDir = path.join(checkpointsRoot, String(generationIndex));
    const valid = await isValidUncompactedCheckpointAsync(
      service, checkpointDir, generationIndex, verifiedDescriptors);
    if (valid) {
      uncompactedCheckpoint = valid;
    } else if (!pinned.has(generationIndex)) {
      await pruneInvalidLocalCheckpointAsync(
        service, checkpointsRoot, checkpointDir, generationIndex);
    }
  }
  const checkpointedIndex = uncompactedCheckpoint ?
    uncompactedCheckpoint.descriptor.lastIncludedIndex :
    compactedIndex;
  return {
    compactedIndex,
    checkpointedIndex,
    uncompactedCheckpoint,
  };
}

function computePendingLogBytes(service, checkpointedIndex, committedIndex) {
  if (committedIndex <= checkpointedIndex) return 0;
  if (Number.isFinite(service.pendingLogBytes) && service.pendingLogBytes >= 0) {
    return service.pendingLogBytes;
  }
  return RaftRsDurableStore.readLogDataBytesInRangeIn(
    service.db, service.partitionId, checkpointedIndex, committedIndex);
}

function isUnsupportedPartition(service) {
  return service.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH ||
    (CONTROL_PLANE_PARTITION_IDS.has(service.partitionId) &&
      !COMPACTABLE_CONTROL_PLANE_PARTITION_IDS.has(service.partitionId));
}

function isCompactionRoleReady(service) {
  return COMPACTION_ELIGIBLE_ROLES.has(service.role) && !service.isShutdown &&
    !service.isShuttingDown && !service.shutdownSettlement && Boolean(service.db?.open);
}

function canMutateCheckpoints(service, checkpointsRoot) {
  return isCompactionRoleReady(service) && !isCatchupInstallActive(checkpointsRoot);
}

function checkpointMutationPausedResult(service, checkpointsRoot) {
  if (isCatchupInstallActive(checkpointsRoot)) {
    return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT);
  }
  return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER, {role: service.role});
}

async function compactToGenerationAsync(service, creation, options = {}) {
  const mirrorBarrierIndex = resolveActiveMirrorRetentionBarrierIndex(service);
  const lastIncludedIndex = creation.descriptor.lastIncludedIndex;
  const retentionFloorIndex = mirrorBarrierIndex !== null ?
    Math.min(lastIncludedIndex, mirrorBarrierIndex) :
    undefined;
  const toIndex = retentionFloorIndex !== undefined ?
    retentionFloorIndex :
    lastIncludedIndex;
  return compactRaftRsCommittedEntries(
    service.db,
    service.partitionId,
    {
      toIndex,
      proof: {checkpointDir: creation.checkpointDir},
      ...(retentionFloorIndex !== undefined ? {retentionFloorIndex} : {}),
      ...(options.deleteChunkSize !== undefined ?
        {deleteChunkSize: options.deleteChunkSize} : {}),
    },
    pruneCompactedStatementOutcomeEffectsIn,
  );
}

function isCompactionPinnedByMirrorBarrier(service, compactedIndex, uncompactedCheckpoint) {
  if (!uncompactedCheckpoint) {
    return false;
  }
  const mirrorBarrierIndex = resolveActiveMirrorRetentionBarrierIndex(service);
  if (mirrorBarrierIndex === null) {
    return false;
  }
  const targetIndex = Math.min(
    uncompactedCheckpoint.descriptor.lastIncludedIndex,
    mirrorBarrierIndex,
  );
  return targetIndex <= compactedIndex;
}

async function evaluateCadenceThresholdsAsync(
  service, options, checkpointsRoot, metadata, verifiedDescriptors,
) {
  const committedIndex = Number(metadata.appliedIndex);
  const coverage = await inspectCheckpointCoverageAsync(
    service, checkpointsRoot, committedIndex, verifiedDescriptors);
  if (!service.db?.open) {
    return {
      ...coverage,
      hasPendingCompactedLogDrain: false,
      pendingEntryCount: 0,
      pendingLogBytes: 0,
      entryThreshold: resolveEntryThreshold(options.entryThreshold),
      byteThresholdBytes: resolveByteThreshold(options.byteThresholdBytes),
      belowThreshold: true,
    };
  }
  const hasPendingCompactedLogDrain = coverage.compactedIndex > 0 &&
    RaftRsDurableStore.hasCompactedLogRowsIn(
      service.db, service.partitionId, coverage.compactedIndex);
  const pendingEntryCount = Math.max(
    0, committedIndex - coverage.checkpointedIndex);
  const pendingLogBytes = trackRaftSnapshotCadenceEvaluate(() =>
    computePendingLogBytes(
      service, coverage.checkpointedIndex, committedIndex));
  const entryThreshold = resolveEntryThreshold(options.entryThreshold);
  const byteThresholdBytes =
    resolveByteThreshold(options.byteThresholdBytes);
  const overEntryThreshold = pendingEntryCount >= entryThreshold;
  const overByteThreshold = pendingLogBytes >= byteThresholdBytes;
  return {
    ...coverage,
    hasPendingCompactedLogDrain,
    pendingEntryCount,
    pendingLogBytes,
    entryThreshold,
    byteThresholdBytes,
    belowThreshold: pendingEntryCount <= 0 ||
      (!overEntryThreshold && !overByteThreshold),
  };
}

function resolveCadenceIdentity(service) {
  return buildSnapshotCatchupIdentityFromCache({
    partitionId: service.partitionId,
    tableName: service.tableName || service.tableId || service.partitionId,
    systemTableCache: service.systemTableCache,
  });
}

function logCompactionDrainIncomplete(service, compaction) {
  LoggingService.getInstance().forSubsystem(SNAPSHOT_CADENCE_LOG_SUBSYSTEM)
    .warn(COMPACTION_DRAIN_INCOMPLETE_LOG_MSG, {
      partitionId: service?.partitionId,
      role: service?.role,
      logDeletePendingUpToIndex: compaction.logDeletePendingUpToIndex,
      removedEntryCount: compaction.removedEntryCount,
      deletedChunks: compaction.deletedChunks,
    });
}

function compactionDrainFields(compaction) {
  const complete = compaction.logDrainComplete !== false;
  return complete ?
    {logDrainComplete: true} :
    {logDrainComplete: false, logDeletePendingUpToIndex: compaction.logDeletePendingUpToIndex};
}

async function resumeCompactedLogDrainAsync(service, checkpointsRoot, thresholds, options) {
  if (!canMutateCheckpoints(service, checkpointsRoot)) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  const drainOpts = options.deleteChunkSize !== undefined ?
    {deleteChunkSize: options.deleteChunkSize} : {};
  const compaction = await drainCompactedRaftRsLogPrefixAsync(
    service.db, service.partitionId, drainOpts);
  if (!service.db?.open && !compaction.changed) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  if (compaction.logDrainComplete === false) logCompactionDrainIncomplete(service, compaction);
  await checkpointCompactedReplicaWalAsync(service, compaction, checkpointsRoot, options);
  return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED, {
    compaction,
    checkpointedIndex: thresholds.checkpointedIndex,
    compactedIndex: thresholds.compactedIndex,
    compactedUpToIndex: thresholds.compactedIndex,
    ...compactionDrainFields(compaction),
  });
}

function resolveCompactedBoundaryIndex(service, compacted, compaction) {
  return compacted && Number.isSafeInteger(compaction.boundary?.lastIncludedIndex) ?
    compaction.boundary.lastIncludedIndex :
    Number(RaftRsDurableStore.readSnapshotIndexIn(service.db, service.partitionId));
}

function buildSweepCompactionOutcome(service, creation, sweep, compaction) {
  const compacted = compaction.outcome === RAFT_COMPACTION_OUTCOME.COMPACTED;
  const targetIndex = creation.descriptor.lastIncludedIndex;
  if (!compacted && !service.db?.open) {
    return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER, {role: service.role});
  }
  if (compacted && compaction.logDrainComplete === false) {
    logCompactionDrainIncomplete(service, compaction);
  }
  const compactedIndex = resolveCompactedBoundaryIndex(service, compacted, compaction);
  return tickResult(
    compacted ?
      RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED :
      RAFT_SNAPSHOT_CADENCE_OUTCOME.CHECKPOINTED,
    {
      creation, sweep, compaction, checkpointedIndex: targetIndex, compactedIndex,
      ...(compacted ? {
        compactedUpToIndex: compactedIndex,
        ...compactionDrainFields(compaction),
      } : {}),
    },
  );
}

async function sweepAndCompactCheckpointAsync(service, checkpointsRoot, creation, options = {}) {
  if (!canMutateCheckpoints(service, checkpointsRoot)) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  const sweep = await sweepCheckpointGenerations({
    checkpointsRoot,
    pinnedGenerationIndexes: gatherRetentionPins({
      checkpointsRoot, inProcessPins: listInFlightGenerationIndexes(),
    }),
  });
  if (!canMutateCheckpoints(service, checkpointsRoot)) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  const compaction = await compactToGenerationAsync(service, creation, options);
  await checkpointCompactedReplicaWalAsync(service, compaction, checkpointsRoot, options);
  return buildSweepCompactionOutcome(service, creation, sweep, compaction);
}

async function runCheckpointAndCompaction(
  service, checkpointsRoot, identity, options, startedAsLeader,
) {
  if (!canMutateCheckpoints(service, checkpointsRoot)) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  const creation = await createSqliteStateMachineCheckpoint({
    db: service.db, identity, checkpointsRoot, raftRsGroupId: service.partitionId,
    inProcessPins: listInFlightGenerationIndexes(),
    isPublishFenced: () => !isCompactionRoleReady(service),
    ...(options?.runWorkerTask ? {runWorkerTask: options.runWorkerTask} : {}),
  });
  if (creation.outcome === RAFT_CHECKPOINT_CREATION_OUTCOME.PUBLISH_FENCED) {
    return checkpointMutationPausedResult(service, checkpointsRoot);
  }
  if (creation.outcome !== RAFT_CHECKPOINT_CREATION_OUTCOME.CREATED) {
    return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.CREATION_REFUSED, {creation});
  }
  await options?.onAfterCreateCheckpoint?.(creation);
  const lostLeadership = startedAsLeader && service.role !== RAFT_ROLE.LEADER;
  if (lostLeadership || !canMutateCheckpoints(service, checkpointsRoot)) {
    return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.LEADERSHIP_LOST_MID_CREATION, {
      creation, checkpointedIndex: creation.descriptor.lastIncludedIndex,
    });
  }
  return sweepAndCompactCheckpointAsync(service, checkpointsRoot, creation, options);
}

function isRetiringClosedDatabaseError(service, error) {
  if (service?.db?.open) {
    return false;
  }
  return Boolean(
    service?.isShutdown ||
    service?.isShuttingDown ||
    service?.shutdownSettlement ||
    CLOSED_DB_ERROR_PATTERN.test(String(error?.message || error)),
  );
}

function logCadenceTickFailure(service, error) {
  LoggingService.getInstance().forSubsystem(SNAPSHOT_CADENCE_LOG_SUBSYSTEM)
    .error(TICK_FAILED_LOG_MSG, {
      partitionId: service?.partitionId,
      role: service?.role,
      error: error?.message || String(error),
      cause: error?.cause?.message,
      stack: error?.stack,
    });
}

function isCatchupInstallBlockingPath(replicaPath) {
  return Boolean(replicaPath) &&
    isCatchupInstallActive(resolveReplicaCheckpointsRoot(replicaPath));
}

function handleCadenceTickError(service, error) {
  if (isRetiringClosedDatabaseError(service, error)) {
    return isCatchupInstallBlockingPath(service?.dbPath) ?
      tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT) :
      tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER, {role: service?.role});
  }
  logCadenceTickFailure(service, error);
  return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.TICK_FAILED, {
    detail: error?.message, cause: error?.cause?.message, stack: error?.stack,
  });
}

/**
 * Create the checkpoint cadence owner for one partition service (runs on both
 * leaders and followers so logs and WASM MemStorage stay bounded).
 * @param {Object} options - {service, entryThreshold?, byteThresholdBytes?,
 *   onAfterCreateCheckpoint?}.
 * @return {Object} Frozen {tick(nowMs), isInFlight(), whenIdle()}.
 */
async function executeBelowThresholdTickAsync(service, checkpointsRoot, thresholds, options) {
  const uncompactedPinned = isCompactionPinnedByMirrorBarrier(
    service, thresholds.compactedIndex, thresholds.uncompactedCheckpoint);
  if (!thresholds.uncompactedCheckpoint || uncompactedPinned) {
    if (thresholds.hasPendingCompactedLogDrain) {
      return resumeCompactedLogDrainAsync(service, checkpointsRoot, thresholds, options);
    }
    return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD, {
      checkpointedIndex: thresholds.checkpointedIndex,
      compactedIndex: thresholds.compactedIndex,
      pendingEntryCount: thresholds.pendingEntryCount,
      pendingLogBytes: thresholds.pendingLogBytes,
      entryThreshold: thresholds.entryThreshold,
      byteThresholdBytes: thresholds.byteThresholdBytes,
    });
  }
  return sweepAndCompactCheckpointAsync(
    service, checkpointsRoot, thresholds.uncompactedCheckpoint, options);
}

function createPartitionSnapshotCadence(options) {
  const {service} = options;
  const state = {inFlight: false, validatedUncompacted: new Map()};
  const activeTicks = new Set();

  const evaluate = async (_nowMs) => {
    if (isUnsupportedPartition(service)) {
      return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.UNSUPPORTED_PARTITION, {
        partitionId: service.partitionId,
      });
    }
    if (state.inFlight) return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT);
    if (!isCompactionRoleReady(service)) {
      return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER, {role: service.role});
    }
    if (!RaftRsDurableStore.hasDurableRecordIn(service.db, service.partitionId)) {
      return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.COMMITTED_LOG_UNSUPPORTED, {
        partitionId: service.partitionId,
      });
    }
    const startedAsLeader = service.role === RAFT_ROLE.LEADER;
    const checkpointsRoot = resolveReplicaCheckpointsRoot(service.dbPath);
    if (isCatchupInstallActive(checkpointsRoot)) {
      return tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT);
    }
    state.inFlight = true;
    try {
      const metadata = trackRaftSnapshotCadenceEvaluate(() =>
        RaftRsDurableStore.readDurableMetadataIn(service.db, service.partitionId));
      const thresholds = await evaluateCadenceThresholdsAsync(
        service, options, checkpointsRoot, metadata, state.validatedUncompacted);
      if (!canMutateCheckpoints(service, checkpointsRoot)) {
        return checkpointMutationPausedResult(service, checkpointsRoot);
      }
      if (thresholds.belowThreshold) {
        return await executeBelowThresholdTickAsync(
          service, checkpointsRoot, thresholds, options);
      }
      const identity = resolveCadenceIdentity(service);
      return await runCheckpointAndCompaction(
        service, checkpointsRoot, identity, options, startedAsLeader);
    } finally {
      state.inFlight = false;
    }
  };

  return Object.freeze({
    tick(nowMs) {
      if (state.inFlight) {
        return Promise.resolve(
          tickResult(RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT));
      }
      const run = (async () => {
        try {
          return await evaluate(nowMs);
        } catch (error) {
          return handleCadenceTickError(service, error);
        }
      })();
      const tracked = run.finally(() => {
        activeTicks.delete(tracked);
      });
      activeTicks.add(tracked);
      return tracked;
    },
    isInFlight() {
      return state.inFlight;
    },
    whenIdle() {
      return activeTicks.size === 0 ?
        Promise.resolve() : Promise.all([...activeTicks]).then(() => undefined);
    },
  });
}

const CADENCE_STATUS_COMPACTED = 'compacted';
const CADENCE_STATUS_SKIPPED = 'skipped';
const CADENCE_STATUS_FAILED = 'failed';
const CADENCE_REASON_CANNOT_COMPACT = 'cannot_compact';
const CADENCE_REASON_BELOW_THRESHOLD = 'below_threshold';

function hasDurableCompactionSupport(service) {
  return Boolean(
    service?.durableCheckpointingEnabled === true ||
    service?.durableCheckpointing === true || service?.db,
  );
}

function resolveCompactionTargetFn(service) {
  if (!service) return null;
  if (service.raftBackend === null) {
    return typeof service.raft?.compactLog === LOCAL_STR_FUNCTION ?
      (idx) => service.raft.compactLog(idx) : null;
  }
  if (typeof service.compactDurableRaftLog === LOCAL_STR_FUNCTION) {
    return (idx) => service.compactDurableRaftLog(idx);
  }
  if (typeof service.raftBackend?.compactLog === LOCAL_STR_FUNCTION) {
    return (idx) => service.raftBackend.compactLog(idx);
  }
  if (typeof service.raft?.compactLog === LOCAL_STR_FUNCTION &&
      hasDurableCompactionSupport(service)) {
    return (idx) => service.raft.compactLog(idx);
  }
  return null;
}

/**
 * Whether a partition service can compact its Raft log.
 * @param {Object} service - The PartitionService instance.
 * @return {boolean} Whether log compaction is supported.
 */
function canCompactPartitionRaftLog(service) {
  return resolveCompactionTargetFn(service) !== null;
}

function resolveServiceSnapshotThreshold(service) {
  return Number.isSafeInteger(service?.snapshotThreshold) &&
    service.snapshotThreshold > 0 ?
    service.snapshotThreshold :
    RAFT_SNAPSHOT_CADENCE_DEFAULT.ENTRY_THRESHOLD;
}

function resolveServiceCommitIndex(service) {
  const candidates = [
    service?.lastCommittedIndex, service?.lastIncludedIndex,
    service?.commitIndex, service?.raft?.commitIndex,
    service?.raft?.lastApplied, service?.lastCheckpointedCommitIndex,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return 0;
}

function runServiceLogCompaction(service, compactFn, commitIndex) {
  if (service.raftBackend !== null && typeof service.db?.pragma === LOCAL_STR_FUNCTION) {
    runWalCheckpointPragma(service.db, WAL_CHECKPOINT_TRUNCATE_PRAGMA);
  }
  const compactionResult = compactFn(commitIndex);
  service.lastCheckpointedCommitIndex = commitIndex;
  service.committedWritesSinceSnapshot = 0;
  return {status: CADENCE_STATUS_COMPACTED, commitIndex, compactionResult};
}

/**
 * Evaluate snapshot cadence and compact the Raft log if eligible.
 * @param {Object} service - The PartitionService instance.
 * @return {Object} Evaluated cadence outcome.
 */
function evaluatePartitionSnapshotCadence(service) {
  const compactFn = resolveCompactionTargetFn(service);
  const threshold = resolveServiceSnapshotThreshold(service);
  const writes = service?.committedWritesSinceSnapshot;
  if (!compactFn) {
    return {status: CADENCE_STATUS_SKIPPED, reason: CADENCE_REASON_CANNOT_COMPACT};
  } else if (typeof writes === 'number' && writes < threshold) {
    return {
      status: CADENCE_STATUS_SKIPPED, reason: CADENCE_REASON_BELOW_THRESHOLD,
      committedWritesSinceSnapshot: writes, threshold,
    };
  }
  const commitIndex = resolveServiceCommitIndex(service);
  try {
    return runServiceLogCompaction(service, compactFn, commitIndex);
  } catch (error) {
    return {status: CADENCE_STATUS_FAILED, error: error?.message || String(error), commitIndex};
  }
}

export {
  RAFT_SNAPSHOT_CADENCE_DEFAULT,
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  canCompactPartitionRaftLog,
  createPartitionSnapshotCadence,
  evaluatePartitionSnapshotCadence,
};

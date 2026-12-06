import {
  PRESSURE_GOVERNOR_ACTION,
  PRESSURE_WORK_CLASS,
  PressureGovernor,
} from '../control-plane/pressure-governor.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {TABLES} from '../constants/index.js';
import {localRecordReplicasOf} from './migration-own-state-read.js';
import {CONSENSUS_OBSERVATION_KIND} from '../node/replica-handler-membership-relay.js';

const LOCAL_STR_FUNCTION = 'function';

const MIGRATION_RECOVERY_REASON = Object.freeze({
  NODE_RESTART: 'node_restart',
  // The node's replica of the migration record (schema_migrations-p1) became
  // its leader (the node's consensus relay: a leader observation naming it).
  LEADER_ELECTED: 'leader_elected',
  // While it leads, it applied a newer position: an admission, a stage write,
  // an attempt record, or its own election log (from which it can vouch for
  // its read point).
  RECORD_APPLIED_PROGRESS: 'record_applied_progress',
  // While it leads, a `partitions` row changed (a user partition's leader or
  // placement moved).
  PARTITION_ROW_CHANGED: 'partition_row_changed',
  // Bounded exponential-backoff re-drive while this node leads the migration
  // record and a non-terminal migration remains stalled (covers silent return
  // of a user partition or transient recording failure; never runs when idle).
  STALLED_RETRY: 'stalled_retry',
});
const RECORD_PARTITION_ID = INITIAL_PARTITION_IDS[TABLES.SCHEMA_MIGRATIONS];
const RECORD_OBSERVATION_KINDS = Object.freeze([CONSENSUS_OBSERVATION_KIND.CONSENSUS,
  CONSENSUS_OBSERVATION_KIND.APPLIED_PROGRESS]);
// No trigger is owed a pass.
const NOT_PENDING = 'not_pending';

const MIGRATION_RECOVERY_LOG_MSG = Object.freeze({
  SKIPPED: 'Schema migration recovery skipped: migration coordinator unavailable',
  START: 'Starting schema migration recovery',
  COMPLETE: 'Schema migration recovery completed',
  FAILED: 'Schema migration recovery failed',
});

const MIGRATION_RECOVERY_DEFAULT = Object.freeze({
  LEADER_ELECTION_COOLDOWN_MS: 1000,
  STALLED_RETRY_BASE_MS: 2000,
  STALLED_RETRY_MAX_MS: 30000,
});

const RECOVERY_PASS_STATE = Object.freeze({
  SKIPPED: 'skipped',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

function recoveryPassOutcome(state, result) {
  return Object.freeze({state, result});
}

function defaultNow() {
  return Date.now();
}

function normalizeNonNegativeMs(value, defaultMs) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : defaultMs;
}

function computeStalledRetryDelayMs(attempts, baseMs, maxMs) {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(baseMs * (2 ** exponent), maxMs);
}

function leadsRecordOf(sqlQueryEngine) {
  const owner = sqlQueryEngine?.migrationCoordinator?.sqlCore ?
    sqlQueryEngine.migrationCoordinator :
    sqlQueryEngine;
  return localRecordReplicasOf(owner).some((service) => service.isLeader === true);
}

async function recoverMigrationsForReason(sqlQueryEngine, logger, reason) {
  const migrationCoordinator = sqlQueryEngine?.migrationCoordinator || null;
  if (!migrationCoordinator?.recoverMigrations) {
    logger.debug(MIGRATION_RECOVERY_LOG_MSG.SKIPPED, {reason});
    return recoveryPassOutcome(RECOVERY_PASS_STATE.SKIPPED, null);
  }
  logger.debug(MIGRATION_RECOVERY_LOG_MSG.START, {reason});
  try {
    const recoveryResult = await migrationCoordinator.recoverMigrations();
    logger.debug(MIGRATION_RECOVERY_LOG_MSG.COMPLETE, {
      reason,
      recoveredCount: recoveryResult?.recovered || 0,
    });
    return recoveryPassOutcome(RECOVERY_PASS_STATE.COMPLETED, recoveryResult);
  } catch (error) {
    logger.error(MIGRATION_RECOVERY_LOG_MSG.FAILED, {
      reason,
      error: error.message,
    });
    return recoveryPassOutcome(RECOVERY_PASS_STATE.FAILED, null);
  }
}

// The wakes of the node that hosts the migration record's leader (the one
// driver of an admitted migration), each a hint that only schedules the one
// pass (the pass's own committed reads decide, and anywhere else they end it
// without effect):
// - the node's consensus relay (one subscription for the trigger's lifetime,
//   following every replica the node hosts, present and future), filtered to
//   the record partition: its replica on this node became leader, or, while
//   it leads, applied a newer position;
// - the node's system-table cache, while the node's record replica leads: a
//   `partitions` row changed (a user partition's leader or placement moved,
//   the one wake for a step a user partition blocked).
function wireRecordWakes(migrationCoordinator, consensusEvents, leadsRecord, trigger) {
  const stopConsensus = consensusEvents.subscribe((event) => {
    if (event?.partitionId !== RECORD_PARTITION_ID) return;
    if (typeof event.leaderReplicaId === 'string' &&
        event.leaderReplicaId === event.replicaId) {
      trigger(MIGRATION_RECOVERY_REASON.LEADER_ELECTED);
    } else if (event.appliedProgress === true) {
      trigger(MIGRATION_RECOVERY_REASON.RECORD_APPLIED_PROGRESS);
    }
  }, RECORD_OBSERVATION_KINDS);
  const cache = migrationCoordinator?.systemTableCache ?? null;
  if (cache === null) return stopConsensus;
  const onRow = (tableName) => {
    if (tableName === TABLES.PARTITIONS && leadsRecord()) {
      trigger(MIGRATION_RECOVERY_REASON.PARTITION_ROW_CHANGED);
    }
  };
  cache.onCacheChange(onRow);
  return () => {
    stopConsensus();
    cache.offCacheChange(onRow);
  };
}

function resolveTriggerTiming(options) {
  // Injectable scheduler pairs with the injectable clock: the coalescing
  // window is timing-exact, so deterministic tests drive both instead of
  // racing real timers on a loaded host.
  const {
    now = defaultNow,
    scheduleTimeout = setTimeout,
    cancelTimeout = clearTimeout,
  } = options;
  const leaderElectionCooldownMs = normalizeNonNegativeMs(
    options.leaderElectionCooldownMs, MIGRATION_RECOVERY_DEFAULT.LEADER_ELECTION_COOLDOWN_MS);
  const stalledRetryBaseMs = normalizeNonNegativeMs(
    options.stalledRetryBaseMs, MIGRATION_RECOVERY_DEFAULT.STALLED_RETRY_BASE_MS);
  const stalledRetryMaxMs = Math.max(stalledRetryBaseMs, normalizeNonNegativeMs(
    options.stalledRetryMaxMs, MIGRATION_RECOVERY_DEFAULT.STALLED_RETRY_MAX_MS));
  return {now, scheduleTimeout, cancelTimeout, leaderElectionCooldownMs,
    stalledRetryBaseMs, stalledRetryMaxMs};
}

function resolvePressureDelayMs(getPressureGovernor) {
  const pressureDecision = getPressureGovernor().evaluate({
    workClass: PRESSURE_WORK_CLASS.BACKGROUND,
    resourceKeys: ['migration:recovery', 'control-plane:write'],
  });
  return pressureDecision.action === PRESSURE_GOVERNOR_ACTION.DEFER ?
    pressureDecision.retryAfterMs : 0;
}

function shouldScheduleStalledRetry(outcome, leadsRecord) {
  if (!outcome || outcome.state === RECOVERY_PASS_STATE.SKIPPED || !leadsRecord()) {
    return false;
  }
  if (outcome.state === RECOVERY_PASS_STATE.FAILED) {
    return true;
  }
  const result = outcome.result;
  return result?.unavailable === undefined && Number(result?.remainingNonTerminal) > 0;
}

function wireMigrationRecoveryOnLeaderElection(options = {}) {
  const sqlQueryEngine = options.sqlQueryEngine || null;
  // The node's consensus relay (the replica handler's consensusEvents).
  const consensusEvents = options.replicaConsensusEvents || null;
  const logger = options.logger || console;
  if (!sqlQueryEngine || typeof consensusEvents?.subscribe !== LOCAL_STR_FUNCTION) {
    return () => {};
  }
  const timing = resolveTriggerTiming(options);
  const leadsRecord = () => leadsRecordOf(sqlQueryEngine);

  let pressureGovernor = options.pressureGovernor || null;
  const getPressureGovernor = () => {
    if (pressureGovernor) {
      pressureGovernor.configure?.({messageRouter: sqlQueryEngine?.messageRouter || null});
      return pressureGovernor;
    }
    pressureGovernor = PressureGovernor.getShared({
      nodeId: sqlQueryEngine?.nodeId || null,
      messageRouter: sqlQueryEngine?.messageRouter || null,
    });
    return pressureGovernor;
  };

  let recoveryInFlight = null;
  let recoveryTimer = null;
  let scheduledDueAtMs = null;
  // The reason of the trigger still owed a pass, or NOT_PENDING.
  let pendingReason = NOT_PENDING;
  let lastRecoveryCompletedAtMs = null;
  let stalledRetryAttempts = 0;
  let detached = false;

  const clearScheduledRecovery = () => {
    if (recoveryTimer) {
      timing.cancelTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    scheduledDueAtMs = null;
  };

  const handlePassCompleted = (outcome) => {
    lastRecoveryCompletedAtMs = timing.now();
    recoveryInFlight = null;
    if (detached) {
      return;
    }
    if (pendingReason !== NOT_PENDING) {
      void scheduleRecovery(pendingReason, 0);
      return;
    }
    if (!shouldScheduleStalledRetry(outcome, leadsRecord)) {
      stalledRetryAttempts = 0;
      return;
    }
    stalledRetryAttempts = outcome.result?.progressed === true ? 1 : stalledRetryAttempts + 1;
    const backoffMs = computeStalledRetryDelayMs(
      stalledRetryAttempts, timing.stalledRetryBaseMs, timing.stalledRetryMaxMs);
    void scheduleRecovery(MIGRATION_RECOVERY_REASON.STALLED_RETRY, backoffMs);
  };

  const startRecovery = (reason) => {
    if (recoveryInFlight) {
      pendingReason = reason;
      return recoveryInFlight;
    }
    recoveryInFlight = recoverMigrationsForReason(sqlQueryEngine, logger, reason)
      .then(handlePassCompleted);
    return recoveryInFlight;
  };

  // Every trigger but the node's start waits out the cooldown since the last
  // pass, any bounded stalled-retry backoff, and the pressure governor's
  // deferral; triggers meanwhile coalesce, and earlier event wakes preempt
  // longer backoff timers.
  function scheduleRecovery(reason, minDelayMs = 0) {
    pendingReason = reason;
    if (recoveryInFlight) {
      return recoveryInFlight;
    }
    const currentNow = timing.now();
    const elapsedMs = Number.isFinite(lastRecoveryCompletedAtMs) ?
      Math.max(0, currentNow - lastRecoveryCompletedAtMs) : null;
    const cooldownDelayMs = Number.isFinite(elapsedMs) &&
      elapsedMs < timing.leaderElectionCooldownMs ?
      timing.leaderElectionCooldownMs - elapsedMs : 0;
    const delayMs = Math.max(
      cooldownDelayMs, minDelayMs, resolvePressureDelayMs(getPressureGovernor));
    const dueAtMs = currentNow + delayMs;
    if (recoveryTimer && Number.isFinite(scheduledDueAtMs) && scheduledDueAtMs <= dueAtMs) {
      return null;
    }
    clearScheduledRecovery();
    recoveryTimer = timing.scheduleTimeout(() => {
      recoveryTimer = null;
      scheduledDueAtMs = null;
      if (pendingReason === NOT_PENDING || detached) {
        return;
      }
      const nextReason = pendingReason;
      pendingReason = NOT_PENDING;
      void startRecovery(nextReason);
    }, delayMs);
    recoveryTimer?.unref?.();
    scheduledDueAtMs = dueAtMs;
    return null;
  }

  const triggerRecovery = (reason) => {
    stalledRetryAttempts = 0;
    if (reason === MIGRATION_RECOVERY_REASON.NODE_RESTART) {
      return startRecovery(reason);
    }
    return scheduleRecovery(reason, 0);
  };

  const detachRecordWakes = wireRecordWakes(
    sqlQueryEngine.migrationCoordinator, consensusEvents, leadsRecord,
    (reason) => void triggerRecovery(reason));
  void triggerRecovery(MIGRATION_RECOVERY_REASON.NODE_RESTART);

  return () => {
    detached = true;
    clearScheduledRecovery();
    pendingReason = NOT_PENDING;
    stalledRetryAttempts = 0;
    detachRecordWakes();
  };
}

export {
  MIGRATION_RECOVERY_DEFAULT,
  MIGRATION_RECOVERY_LOG_MSG,
  MIGRATION_RECOVERY_REASON,
  recoverMigrationsForReason,
  wireMigrationRecoveryOnLeaderElection,
};

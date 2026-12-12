import {readDurableMirrorRetentionCustodyIn, replicateSourceMirrorRetentionCustody} from './partition-mirror-effect-retention.js';
import {canAssumeMirrorCustody} from './partition-mirror-custody-codec.js';
import {
  PRIOR_BACKFILL_CUSTODY_ACTION,
  isStoppedMergeWorker,
  isStoppedSplitWorker,
  reconcileFailedMirrorCustody,
  resolvePriorBackfillCustodyDisposition,
} from './partition-mirror-custody-lifecycle.js';
import {ERRORS} from '../constants/index.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {PARTICIPANT_ACK_RESULT} from '../workflow/workflow-constants.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {
  SOURCE_START_OUTCOME,
  forwardSourceReplicationStart,
} from './managed-source-replication-start-delivery.js';
import {
  isRetryableManagedSplitExecutionFailure,
} from './managed-split-retry-policy.js';
import {RECORD_CHANGE_OUTCOME} from './managed-workflow-record-store.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_MESSAGE_TYPE,
} from './partition-service-constants.js';
import {PARTITION_TRANSITION_STATE, WORKFLOW_FAMILY} from './partition-constants.js';
import {MERGE_ACK_STATUS} from './merge-ack-constants.js';
import {assertCertifiedSnapshotWatermark, loadDurableDeltasBehindWatermark, resolveSnapshotBarrierIndex} from
  './partition-mirror-replay-cursor.js';
import {
  REPLICATION_FAILURE_REASON,
  createReplicationError,
  createReplicationRejection,
  evaluateSourceStartAbort,
} from './partition-replication-error.js';

const {RaftRole, SPLIT_ACK_STATUS} = PARTITION_SERVICE_SHARED;
const LOCAL_STR_CONSTRUCTOR = 'constructor';
const RECOVERED_SPLIT_PHASES = /* @__PURE__ */ new Set([
  PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
  PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
]);
const RECOVERED_MERGE_PHASES = /* @__PURE__ */ new Set([
  PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
  PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
]);
const START_METHOD = Object.freeze({
  AUTHORIZE_MERGE: 'authorizeAndRunMergeReplication',
  AUTHORIZE_SPLIT: 'authorizeAndRunSplitReplication',
  BEGIN_ACTIVITY: 'beginSourceReplicationActivity',
  DISCARD_MERGE: 'discardProvisionalMergeReplication',
  DISCARD_SPLIT: 'discardProvisionalSplitReplication',
  FINISH_ACTIVITY: 'finishSourceReplicationActivity',
  PREPARE_HANDLE: 'prepareSourceReplicationHandle',
  QUIESCE_HANDLE: 'quiesceSourceReplicationHandle',
  START_MERGE: 'startMergeReplicationHandle',
  START_SPLIT: 'startSplitReplicationHandle',
  WAIT_MERGE: 'waitForMergeReplicationStart',
  WAIT_SPLIT: 'waitForSplitReplicationStart',
});

function authorizationAccepted(result) {
  return result?.result === PARTICIPANT_ACK_RESULT.ACCEPTED ||
    result?.result === PARTICIPANT_ACK_RESULT.DUPLICATE;
}

async function acknowledgeCommittedStart(send, confirm) {
  try {
    return authorizationAccepted(await send());
  } catch (error) {
    if (await confirm()) return true;
    throw error;
  }
}

function sameArray(left, right) {
  return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function startIdentityMatches(left, right) {
  return Boolean(left && right) && left.workflowId === right.workflowId &&
    left.workflowAttempt === right.workflowAttempt &&
    left.workflowFenceToken === right.workflowFenceToken;
}

function requestTableMatches(service, payload) {
  return (!payload?.tableId || payload.tableId === service.tableId) &&
    (!payload?.tableName || payload.tableName === service.tableName);
}

function forwardSplitStartIfFollower(service, payload, transitionMetadata) {
  if (service.role === RaftRole.LEADER) return null;
  let leaderAddress;
  try {
    leaderAddress = service.resolveLeaderAddress();
  } catch {
    // No live leader at a committed address: the typed retryable no-leader answer.
    return rejected(ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE, {retryable: true, deferRetry: true});
  }
  if (service.transport) {
    // A forwarding hop answers with the leader's answer (or its refusal).
    return forwardSourceReplicationStart(service.transport, leaderAddress, {
      type: PARTITION_SERVICE_MESSAGE_TYPE.START_SPLIT_REPLICATION,
      partitionId: payload.partitionId || service.partitionId,
      tableId: payload.tableId || service.tableId,
      tableName: payload.tableName || service.tableName,
      transitionMetadata,
    });
  }
  return rejected(ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE, {retryable: true, deferRetry: true});
}

function splitStartIsDuplicate(service, metadata) {
  const current = service.splitReplication;
  return Boolean(current) &&
    service.isSameSplitReplication(current.metadata, metadata);
}

function mergeStartIsDuplicate(service, metadata) {
  const current = service.mergeReplication;
  return Boolean(current) &&
    service.isSameMergeReplication(current.metadata, metadata);
}

function acceptsSourceWork(handle) {
  return !handle.terminal && !handle.quiescing &&
    handle.phase !== PARTITION_TRANSITION_STATE.FAILED;
}

function predecessorAllowsStart(previous, metadata) {
  if (!previous) return true;
  if (previous.terminal !== true || previous.quiesced !== true) return false;
  if (previous.metadata.workflowId !== metadata.workflowId) return true;
  return metadata.workflowAttempt > previous.metadata.workflowAttempt ||
    (metadata.workflowAttempt === previous.metadata.workflowAttempt &&
     metadata.workflowFenceToken > previous.metadata.workflowFenceToken);
}

function captureAdmissiblePredecessors(service, metadata) {
  const predecessors = {
    split: service.splitReplication,
    merge: service.mergeReplication,
  };
  return predecessorAllowsStart(predecessors.split, metadata) &&
    predecessorAllowsStart(predecessors.merge, metadata) ? predecessors : null;
}

function consumeAuthorizedPredecessors(service, handle, family) {
  const predecessors = handle.predecessors || {};
  if (family === WORKFLOW_FAMILY.SPLIT &&
      service.mergeReplication === predecessors.merge) {
    service.mergeReplication = null;
  }
  if (family === WORKFLOW_FAMILY.MERGE &&
      service.splitReplication === predecessors.split) {
    service.splitReplication = null;
  }
  handle.predecessors = null;
}

function rejected(error, details = null) {
  return {success: false, error, ...(details || {})};
}

function unconfirmedStartRecordRejection(error, custodyAcquired) {
  if (error?.sourcePinRefusal) {
    return rejected(error.message, {retryable: true, deferRetry: true,
      reasonCode: error.sourcePinRefusal});
  }
  if (error?.recordChangeOutcome !== RECORD_CHANGE_OUTCOME.UNCONFIRMED ||
      !isRetryableManagedSplitExecutionFailure(error)) {
    return null;
  }
  return rejected(error.message, {
    retryable: true,
    deferRetry: true,
    recordChangeOutcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
    ...(custodyAcquired ?
      {sourceStartOutcome: SOURCE_START_OUTCOME.ANSWER_UNKNOWN} :
      {}),
  });
}

function snapshotExecutionMetadata(metadata) {
  return Object.freeze({...metadata,
    ...(Array.isArray(metadata?.targetPartitionIds) ?
      {targetPartitionIds: Object.freeze([...metadata.targetPartitionIds])} :
      {}),
    ...(Array.isArray(metadata?.sourcePartitionIds) ?
      {sourcePartitionIds: Object.freeze([...metadata.sourcePartitionIds])} :
      {})});
}

function createExecutionHandle(metadata, phase, startedAt) {
  return {metadata: snapshotExecutionMetadata(metadata), phase,
    pendingEntries: [], flushPromise: null, startedAt,
    lastError: null, authorized: false, terminal: false,
    quiescing: false, quiesced: false,
    authorizationPromise: null, startPromise: null, runPromise: null,
    activities: new Set()};
}

async function acquireSourceCustody(service, handle, family, recoveredPhases) {
  await reconcileFailedMirrorCustody(service);
  if (recoveredPhases.has(handle.phase)) {
    const custody = readDurableMirrorRetentionCustodyIn(service.db);
    if (!custody || !canAssumeMirrorCustody(custody, {...handle.metadata, family}) ||
        custody.barrierIndex > handle.replayWatermarkIndex) {
      throw new Error(PARTITION_SERVICE_ERROR_MSG.RECOVERED_MIRROR_CUSTODY_MISMATCH);
    }
    assertCertifiedSnapshotWatermark(service, handle.metadata, family, handle.snapshotBarrierIndex);
    // Re-propose on the new live cohort even when the workflow fence is unchanged.
  } else {
    handle.snapshotBarrierIndex = resolveSnapshotBarrierIndex(service);
  }
  await replicateSourceMirrorRetentionCustody(service, handle.metadata, {
    family, barrierIndex: handle.snapshotBarrierIndex,
  });
}

function refreshAuthorizedReplayQueue(service, handle, recoveredPhases, family) {
  if (!recoveredPhases.has(handle.phase)) {
    handle.pendingEntries = [];
    return;
  }
  if (!Number.isSafeInteger(handle.replayWatermarkIndex) ||
      handle.replayWatermarkIndex < 1 || !service.db?.open) {
    throw createReplicationError(
      family,
      REPLICATION_FAILURE_REASON.REPLAY_WATERMARK_UNAVAILABLE,
    );
  }
  // Reconstruction first reads the log while START is still unauthorized.
  // Read it again at the exact acceptance turn so writes committed during the
  // awaited owner decision are included before live mirroring is enabled.
  handle.pendingEntries = loadDurableDeltasBehindWatermark(
    service, handle.replayWatermarkIndex);
}

async function resolveAuthorizedBackfillCustody(service, handle, family) {
  const disposition = await resolvePriorBackfillCustodyDisposition(service, {
    family,
    metadata: handle.metadata,
    phase: handle.phase,
  });
  switch (disposition.action) {
  case PRIOR_BACKFILL_CUSTODY_ACTION.PROCEED_BACKFILL:
    return {proceed: true};
  case PRIOR_BACKFILL_CUSTODY_ACTION.RESUME_FROM_AUTHORITATIVE:
    handle.phase = disposition.phase;
    handle.metadata = snapshotExecutionMetadata(disposition.metadata);
    handle.snapshotBarrierIndex = disposition.metadata.snapshotBarrierIndex;
    handle.replayWatermarkIndex = disposition.metadata.replayWatermarkIndex;
    return {proceed: true};
  case PRIOR_BACKFILL_CUSTODY_ACTION.ABORT_BACKFILL:
    if (family === WORKFLOW_FAMILY.SPLIT) {
      await service.emitSplitSourceAck(disposition.metadata, SPLIT_ACK_STATUS.BACKFILL_FAILED);
    } else {
      await service.emitMergeSourceAck(disposition.metadata, MERGE_ACK_STATUS.BACKFILL_FAILED);
    }
    await reconcileFailedMirrorCustody(service);
    return {
      proceed: false,
      answer: createReplicationRejection(
        family,
        REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_ABORTED,
      ),
    };
  case PRIOR_BACKFILL_CUSTODY_ACTION.DEFER:
    return {
      proceed: false,
      answer: createReplicationRejection(
        family,
        REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_DEFERRED,
      ),
    };
  default:
    await reconcileFailedMirrorCustody(service);
    return {
      proceed: false,
      answer: createReplicationRejection(
        family,
        REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_ABORTED,
      ),
    };
  }
}

function invokeStartMethod(service, name, ...args) {
  return PartitionServiceSourceReplicationStartMethods.prototype[name]
    .call(service, ...args);
}

class PartitionServiceSourceReplicationStartMethods {
  isSameSplitReplication(left, right) {
    return startIdentityMatches(left, right) &&
      left.primaryKeyColumn === right.primaryKeyColumn &&
      left.sourcePartitionId === right.sourcePartitionId &&
      left.splitKey === right.splitKey &&
      left.targetPartitionVersion === right.targetPartitionVersion &&
      sameArray(left.targetPartitionIds, right.targetPartitionIds);
  }

  isSameMergeReplication(left, right) {
    return startIdentityMatches(left, right) &&
      left.primaryKeyColumn === right.primaryKeyColumn &&
      left.targetPartitionId === right.targetPartitionId &&
      left.targetPartitionVersion === right.targetPartitionVersion &&
      sameArray(left.sourcePartitionIds, right.sourcePartitionIds);
  }

  async handleStartSplitReplication(payload) {
    const request = payload || {};
    const transitionMetadata = request.transitionMetadata;
    const metadata = this.normalizeSplitTransitionMetadata(transitionMetadata);
    if (!metadata || !requestTableMatches(this, request)) {
      return rejected(PARTITION_SERVICE_ERROR_MSG.INVALID_SPLIT_REPLICATION);
    }
    this.logger.info(PARTITION_SERVICE_LOG_MSG.START_SPLIT_REPLICATION_REQUEST,
      {partitionId: this.partitionId,
        tableId: request.tableId || this.tableId,
        tableName: request.tableName || this.tableName,
        targetPartitionIds: metadata.targetPartitionIds,
        targetPartitionVersion: metadata.targetPartitionVersion});
    const followerResponse = forwardSplitStartIfFollower(
      this, request, transitionMetadata);
    if (followerResponse) return followerResponse;
    if (splitStartIsDuplicate(this, metadata)) {
      const current = this.splitReplication;
      if (isStoppedSplitWorker(current)) {
        return await this.startOrResumeSplitReplicationFromDurable() ? {success: true} :
          createReplicationRejection(
            WORKFLOW_FAMILY.SPLIT,
            REPLICATION_FAILURE_REASON.STOPPED_WORKER_UNRESUMABLE,
          );
      }
      return invokeStartMethod(this, START_METHOD.WAIT_SPLIT, current, true);
    }
    const predecessors = captureAdmissiblePredecessors(this, metadata);
    if (!predecessors) {
      return createReplicationRejection(
        WORKFLOW_FAMILY.SPLIT,
        REPLICATION_FAILURE_REASON.CONFLICTING_REPLICATION_ACTIVE,
      );
    }
    const handle = createExecutionHandle(metadata,
      PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING, this.timeSource.now());
    handle.predecessors = predecessors;
    this.splitReplication = handle;
    return invokeStartMethod(this, START_METHOD.START_SPLIT, handle);
  }

  startSplitReplicationHandle(handle) {
    invokeStartMethod(this, START_METHOD.PREPARE_HANDLE, handle);
    if (!handle.startPromise) {
      handle.startPromise = invokeStartMethod(this,
        START_METHOD.AUTHORIZE_SPLIT, handle);
    }
    return invokeStartMethod(this, START_METHOD.WAIT_SPLIT, handle);
  }

  async authorizeAndRunSplitReplication(handle) {
    const workflow = this.sqlQueryEngine?.managedSplitWorkflow;
    let custodyAcquired = false;
    try {
      const custodyGate = await resolveAuthorizedBackfillCustody(
        this, handle, WORKFLOW_FAMILY.SPLIT);
      if (!custodyGate.proceed) {
        invokeStartMethod(this, START_METHOD.DISCARD_SPLIT, handle);
        return custodyGate.answer;
      }
      const {metadata} = handle;
      handle.authorizationPromise = workflow.reserveSourceMirrorCustody(WORKFLOW_FAMILY.SPLIT,
        this.partitionId, metadata, this.tableId, this.tableName);
      if (!await handle.authorizationPromise) {
        invokeStartMethod(this, START_METHOD.DISCARD_SPLIT, handle);
        return createReplicationRejection(
          WORKFLOW_FAMILY.SPLIT,
          REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED,
        );
      }
      await acquireSourceCustody(this, handle, WORKFLOW_FAMILY.SPLIT, RECOVERED_SPLIT_PHASES);
      custodyAcquired = true;
      const custodyAbort = evaluateSourceStartAbort({
        service: this, handle, activeHandle: this.splitReplication,
        leaderRole: RaftRole.LEADER,
      });
      if (custodyAbort.aborted) {
        invokeStartMethod(this, START_METHOD.DISCARD_SPLIT, handle);
        return createReplicationRejection(WORKFLOW_FAMILY.SPLIT, custodyAbort.reasonCode);
      }
      const started = await acknowledgeCommittedStart(
        () => this.emitSplitSourceAck(metadata, SPLIT_ACK_STATUS.SNAPSHOT_STARTED),
        () =>
          workflow.confirmSplitReplicationStart(metadata, this.tableId, this.tableName,
            {requireExecutable: true}),
      );
      const startAbort = evaluateSourceStartAbort({
        service: this, handle, activeHandle: this.splitReplication,
        leaderRole: RaftRole.LEADER, started,
      });
      if (startAbort.aborted) {
        invokeStartMethod(this, START_METHOD.DISCARD_SPLIT, handle);
        return createReplicationRejection(WORKFLOW_FAMILY.SPLIT, startAbort.reasonCode);
      }
      refreshAuthorizedReplayQueue(this, handle, RECOVERED_SPLIT_PHASES, WORKFLOW_FAMILY.SPLIT);
    } catch (error) {
      invokeStartMethod(this, START_METHOD.DISCARD_SPLIT, handle);
      const retryableRejection = unconfirmedStartRecordRejection(
        error, custodyAcquired);
      if (retryableRejection) {
        return retryableRejection;
      }
      throw error;
    }
    handle.authorized = true;
    consumeAuthorizedPredecessors(this, handle, WORKFLOW_FAMILY.SPLIT);
    const run = this.runSplitReplicationWorkflow()
      .catch(async (error) => {
        handle.terminal = true;
        if (this.splitReplication === handle) {
          handle.failedPhase = handle.phase;
          handle.lastError = error.message;
          handle.phase = PARTITION_TRANSITION_STATE.FAILED;
        }
        this.logger.error(PARTITION_SERVICE_LOG_MSG.SPLIT_REPLICATION_FAILED,
          {partitionId: this.partitionId, error: error.message});
        await reconcileFailedMirrorCustody(this);
      }).finally(() => handle.terminal === true ? invokeStartMethod(this,
        START_METHOD.QUIESCE_HANDLE, handle) : undefined);
    handle.runPromise = run;
    this.splitReplicationRun = run;
    return {success: true};
  }

  async waitForSplitReplicationStart(handle, requireLive = false) {
    const response = handle.startPromise ? await handle.startPromise : null;
    if (response && response.success === false) {
      return response;
    }
    const abort = evaluateSourceStartAbort({
      service: this,
      handle,
      activeHandle: this.splitReplication,
      leaderRole: RaftRole.LEADER,
      started: response?.success === true && handle.authorized === true &&
        Boolean(handle.runPromise),
      requireLive,
      acceptsWork: acceptsSourceWork(handle),
    });
    return abort.aborted ?
      createReplicationRejection(WORKFLOW_FAMILY.SPLIT, abort.reasonCode) :
      response;
  }

  discardProvisionalSplitReplication(handle) {
    handle.terminal = true;
    handle.quiesced = true;
    if (this.splitReplication === handle) {
      this.splitReplication = handle.predecessors?.split || null;
    }
    handle.predecessors = null;
  }

  async handleStartMergeReplication(payload) {
    const request = payload || {};
    const transitionMetadata = request.transitionMetadata;
    const metadata = this.normalizeMergeTransitionMetadata(transitionMetadata);
    if (!metadata || !requestTableMatches(this, request)) {
      return rejected(PARTITION_SERVICE_ERROR_MSG.INVALID_MERGE_REPLICATION);
    }
    this.logger.info(PARTITION_SERVICE_LOG_MSG.START_MERGE_REPLICATION_REQUEST,
      {partitionId: this.partitionId,
        tableId: request.tableId || this.tableId,
        tableName: request.tableName || this.tableName,
        targetPartitionId: metadata.targetPartitionId,
        targetPartitionVersion: metadata.targetPartitionVersion});
    if (this.role !== RAFT_ROLE.LEADER) {
      return this.forwardStartMergeReplicationToLeader(
        request, transitionMetadata);
    }
    if (mergeStartIsDuplicate(this, metadata)) {
      const current = this.mergeReplication;
      if (isStoppedMergeWorker(current)) {
        return await this.startOrResumeMergeReplicationFromDurable() ? {success: true} :
          createReplicationRejection(
            WORKFLOW_FAMILY.MERGE,
            REPLICATION_FAILURE_REASON.STOPPED_WORKER_UNRESUMABLE,
          );
      }
      return invokeStartMethod(this, START_METHOD.WAIT_MERGE, current, true);
    }
    const predecessors = captureAdmissiblePredecessors(this, metadata);
    if (!predecessors) {
      return createReplicationRejection(
        WORKFLOW_FAMILY.MERGE,
        REPLICATION_FAILURE_REASON.CONFLICTING_REPLICATION_ACTIVE,
      );
    }
    const handle = createExecutionHandle(metadata,
      PARTITION_TRANSITION_STATE.MERGE_BACKFILLING, Date.now());
    handle.predecessors = predecessors;
    this.mergeReplication = handle;
    return invokeStartMethod(this, START_METHOD.START_MERGE, handle);
  }

  startMergeReplicationHandle(handle) {
    invokeStartMethod(this, START_METHOD.PREPARE_HANDLE, handle);
    if (!handle.startPromise) {
      handle.startPromise = invokeStartMethod(this,
        START_METHOD.AUTHORIZE_MERGE, handle);
    }
    return invokeStartMethod(this, START_METHOD.WAIT_MERGE, handle);
  }

  async authorizeAndRunMergeReplication(handle) {
    const workflow = this.sqlQueryEngine?.managedMergeWorkflow;
    let custodyAcquired = false;
    try {
      const custodyGate = await resolveAuthorizedBackfillCustody(
        this, handle, WORKFLOW_FAMILY.MERGE);
      if (!custodyGate.proceed) {
        invokeStartMethod(this, START_METHOD.DISCARD_MERGE, handle);
        return custodyGate.answer;
      }
      const {metadata} = handle;
      handle.authorizationPromise = workflow.reserveSourceMirrorCustody(WORKFLOW_FAMILY.MERGE,
        this.partitionId, metadata, this.tableId, this.tableName);
      if (!await handle.authorizationPromise) {
        invokeStartMethod(this, START_METHOD.DISCARD_MERGE, handle);
        return createReplicationRejection(
          WORKFLOW_FAMILY.MERGE,
          REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED,
        );
      }
      await acquireSourceCustody(this, handle, WORKFLOW_FAMILY.MERGE, RECOVERED_MERGE_PHASES);
      custodyAcquired = true;
      const custodyAbort = evaluateSourceStartAbort({
        service: this, handle, activeHandle: this.mergeReplication,
        leaderRole: RaftRole.LEADER,
      });
      if (custodyAbort.aborted) {
        invokeStartMethod(this, START_METHOD.DISCARD_MERGE, handle);
        return createReplicationRejection(WORKFLOW_FAMILY.MERGE, custodyAbort.reasonCode);
      }
      const started = await acknowledgeCommittedStart(
        () => this.emitMergeSourceAck(metadata, MERGE_ACK_STATUS.SNAPSHOT_STARTED),
        () =>
          workflow.confirmMergeReplicationStart(this.partitionId, metadata, this.tableId,
            this.tableName, {requireExecutable: true}),
      );
      const startAbort = evaluateSourceStartAbort({
        service: this, handle, activeHandle: this.mergeReplication,
        leaderRole: RaftRole.LEADER, started,
      });
      if (startAbort.aborted) {
        invokeStartMethod(this, START_METHOD.DISCARD_MERGE, handle);
        return createReplicationRejection(WORKFLOW_FAMILY.MERGE, startAbort.reasonCode);
      }
      refreshAuthorizedReplayQueue(this, handle, RECOVERED_MERGE_PHASES, WORKFLOW_FAMILY.MERGE);
    } catch (error) {
      invokeStartMethod(this, START_METHOD.DISCARD_MERGE, handle);
      const retryableRejection = unconfirmedStartRecordRejection(
        error, custodyAcquired);
      if (retryableRejection) {
        return retryableRejection;
      }
      throw error;
    }
    handle.authorized = true;
    consumeAuthorizedPredecessors(this, handle, WORKFLOW_FAMILY.MERGE);
    const {metadata} = handle;
    const run = this.runMergeReplicationWorkflow()
      .catch((error) => this.handleMergeReplicationRunFailure(
        metadata, error, handle).finally(() => {
        handle.terminal = true;
      }))
      .finally(() => handle.terminal === true ? invokeStartMethod(this,
        START_METHOD.QUIESCE_HANDLE, handle) : undefined);
    handle.runPromise = run;
    this.mergeReplicationRun = run;
    return {success: true};
  }

  async waitForMergeReplicationStart(handle, requireLive = false) {
    const response = handle.startPromise ? await handle.startPromise : null;
    if (response && response.success === false) {
      return response;
    }
    const abort = evaluateSourceStartAbort({
      service: this,
      handle,
      activeHandle: this.mergeReplication,
      leaderRole: RAFT_ROLE.LEADER,
      started: response?.success === true && handle.authorized === true &&
        Boolean(handle.runPromise),
      requireLive,
      acceptsWork: acceptsSourceWork(handle),
    });
    return abort.aborted ?
      createReplicationRejection(WORKFLOW_FAMILY.MERGE, abort.reasonCode) :
      response;
  }

  discardProvisionalMergeReplication(handle) {
    handle.terminal = true;
    handle.quiesced = true;
    if (this.mergeReplication === handle) {
      this.mergeReplication = handle.predecessors?.merge || null;
    }
    handle.predecessors = null;
  }

  prepareSourceReplicationHandle(handle) {
    handle.metadata = snapshotExecutionMetadata(handle.metadata);
    handle.authorized = handle.authorized === true;
    handle.terminal = handle.terminal === true;
    handle.quiescing = false;
    handle.quiesced = false;
    handle.authorizationPromise = null;
    handle.startPromise = null;
    handle.runPromise = null;
    handle.activities = new Set();
    handle.predecessors = handle.predecessors || null;
    return handle;
  }

  beginSourceReplicationActivity(handle) {
    if (!handle?.authorized || handle.quiescing || handle.quiesced) {
      return null;
    }
    let finish;
    const activity = {done: new Promise((resolve) => {
      finish = resolve;
    })};
    activity.finish = finish;
    handle.activities.add(activity);
    return activity;
  }

  finishSourceReplicationActivity(handle, activity) {
    if (!activity) return;
    handle.activities.delete(activity);
    activity.finish();
  }

  async retireReleasedMirrorHandle(custody) {
    const split = custody.family === WORKFLOW_FAMILY.SPLIT;
    const handle = split ? this.splitReplication : this.mergeReplication;
    if (!handle || !canAssumeMirrorCustody({...handle.metadata, family: custody.family}, custody)) {
      return;
    }
    handle.terminal = true;
    await this.quiesceSourceReplicationHandle(handle);
    await Promise.allSettled([handle.runPromise]);
    if (split && this.splitReplication === handle) this.splitReplication = null;
    if (!split && this.mergeReplication === handle) this.mergeReplication = null;
  }

  async quiesceSourceReplicationHandle(handle) {
    handle.quiescing = true;
    while (handle.activities.size > 0) {
      await Promise.allSettled([...handle.activities]
        .map((activity) => activity.done));
    }
    if (handle.flushPromise) {
      await Promise.allSettled([handle.flushPromise]);
    }
    handle.quiesced = true;
  }
}

function createPartitionServiceSourceReplicationStartMethods() {
  const methods = {};
  for (const name of Object.getOwnPropertyNames(
    PartitionServiceSourceReplicationStartMethods.prototype)) {
    if (name !== LOCAL_STR_CONSTRUCTOR) {
      methods[name] = PartitionServiceSourceReplicationStartMethods.prototype[name];
    }
  }
  return methods;
}

function startSplitReplicationHandleForService(service, handle) {
  return invokeStartMethod(service, START_METHOD.START_SPLIT, handle);
}

function startMergeReplicationHandleForService(service, handle) {
  return invokeStartMethod(service, START_METHOD.START_MERGE, handle);
}

function beginSourceReplicationActivityForService(service, handle) {
  return invokeStartMethod(service, START_METHOD.BEGIN_ACTIVITY, handle);
}

function finishSourceReplicationActivityForService(service, handle, activity) {
  return invokeStartMethod(service, START_METHOD.FINISH_ACTIVITY,
    handle, activity);
}

export {
  acceptsSourceWork,
  beginSourceReplicationActivityForService,
  createPartitionServiceSourceReplicationStartMethods,
  finishSourceReplicationActivityForService,
  startMergeReplicationHandleForService,
  startSplitReplicationHandleForService,
};

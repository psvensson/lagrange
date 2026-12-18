import {CDC_OPERATION} from '../constants/cdc.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
} from './executor-outcome-constants.js';
import {ReplicaStatus} from './replica-status.js';
import {
  runtimeServiceReplicaBelongsToEntity,
} from './runtime-service-replica-identity.js';

// CL-029: bound on consecutive lane waits in the re-drive loop (each wait
// is a full holder execution, not a poll); past it the timed retry owns
// the evidence.
const EXECUTOR_OUTCOME_REDRIVE_MAX_LANE_WAITS = 50;
// Bound consecutive CDC wake-triggered immediate reruns inside one redrive
// hold; past it any armed retry timer keeps ownership without spinning.
const EXECUTOR_OUTCOME_REDRIVE_MAX_WAKE_RERUNS = 4;

function markPendingWake(owner, operationId) {
  owner.executorOutcomeRedrivePendingWakeByOperationId?.add(operationId);
}

function consumePendingWake(owner, operationId) {
  const pending = owner.executorOutcomeRedrivePendingWakeByOperationId;
  if (!pending || !pending.has(operationId)) {
    return false;
  }
  pending.delete(operationId);
  return true;
}

function clearPendingWake(owner, operationId) {
  owner.executorOutcomeRedrivePendingWakeByOperationId?.delete(operationId);
}

/**
 * CL-029: apply retained executor-outcome evidence under the operation
 * lane until it is consumed. operationWorkflowRunExclusive COALESCES —
 * a held lane returns the holder's promise and discards the factory —
 * so a plain single submission loses the evidence whenever the dispatch
 * step-walk (or any other holder) owns the lane when the outcome
 * arrives (the target_sync wedge). Awaiting the coalesced promise IS
 * the wait for the holder to finish; the loop then resubmits the
 * LATEST retained payload. Exits: payload consumed (applied), a retry
 * timer armed (it re-enters here on fire), payload left untouched by a
 * reconcile that ran (intentional non-consumption, e.g. remote-owner
 * wake), reconcile error (routed to the transition-retry machinery),
 * or the lane-wait cap (falls back to the timed retry so the evidence
 * keeps an owner). A holder's rejection is NOT the outcome's failure —
 * it has its own retry owners — so !factoryRan rejections just loop.
 * @param {Object} owner
 * @param {string} operationId
 * @return {Promise<void>}
 */
async function runSingleExecutorOutcomeRedriveAttempt(
  owner,
  operationId,
  payload,
) {
  let factoryRan = false;
  let caughtError = null;
  let hasError = false;
  try {
    await owner.operationWorkflowRunExclusive(
      owner.getOperationOwnerSingleFlightKey(operationId),
      () => {
        factoryRan = true;
        return owner.reconcileExecutorOutcome(payload);
      },
    );
  } catch (error) {
    caughtError = error;
    hasError = true;
  }
  return {factoryRan, caughtError, hasError};
}

async function stepExecutorOutcomeRedrive(owner, operationId, laneWait = 0) {
  if (owner.isShuttingDown || !owner.isInitialized) {
    return;
  }
  if (laneWait >= EXECUTOR_OUTCOME_REDRIVE_MAX_LANE_WAITS) {
    const retained =
      owner.executorOutcomeRetryPayloadByOperationId.get(operationId);
    if (retained) {
      owner.scheduleRetainedExecutorOutcomeRetry(retained, null);
    }
    return;
  }
  const payload =
    owner.executorOutcomeRetryPayloadByOperationId.get(operationId);
  if (!payload || owner.executorOutcomeRetryTimerByOperationId.has(operationId)) {
    return;
  }
  const {factoryRan, caughtError, hasError} =
    await runSingleExecutorOutcomeRedriveAttempt(owner, operationId, payload);
  if (hasError) {
    if (
      !factoryRan ||
      owner.supersedesExecutorStepRetry(
        payload,
        owner.executorOutcomeRetryPayloadByOperationId.get(operationId),
      )
    ) {
      return stepExecutorOutcomeRedrive(owner, operationId, laneWait + 1);
    }
    owner.handleDeferredExecutorOutcomeRetryFailure(payload, caughtError, null);
    return;
  }
  if (!factoryRan) {
    return stepExecutorOutcomeRedrive(owner, operationId, laneWait + 1);
  }
  const retainedAfterRun =
    owner.executorOutcomeRetryPayloadByOperationId.get(operationId);
  if (retainedAfterRun === payload) {
    owner.scheduleRetainedExecutorOutcomeRetry(payload, null);
    return;
  }
  return stepExecutorOutcomeRedrive(owner, operationId, laneWait + 1);
}

function shouldContinuePendingWakeRedrive(owner, operationId, wakeReruns) {
  if (!consumePendingWake(owner, operationId)) {
    return false;
  }
  if (
    owner.isShuttingDown ||
    !owner.isInitialized ||
    !owner.executorOutcomeRetryPayloadByOperationId.has(operationId)
  ) {
    return false;
  }
  return wakeReruns < EXECUTOR_OUTCOME_REDRIVE_MAX_WAKE_RERUNS;
}

async function runExecutorOutcomeRedriveCycle(owner, operationId, wakeReruns = 0) {
  await stepExecutorOutcomeRedrive(owner, operationId, 0);
  if (!shouldContinuePendingWakeRedrive(owner, operationId, wakeReruns)) {
    return;
  }
  // Cancel the armed retry timer strictly after deciding to re-enter
  // synchronously inside the held in-flight guard so the evidence always
  // keeps an owner and never hits the microtask window before finally.
  owner.cancelExecutorOutcomeRetryTimer(operationId);
  return runExecutorOutcomeRedriveCycle(owner, operationId, wakeReruns + 1);
}

async function redriveExecutorOutcomeReconcile(owner, operationId) {
  if (
    !operationId ||
    owner.executorOutcomeRedriveInFlightByOperationId.has(operationId)
  ) {
    return;
  }
  owner.executorOutcomeRedriveInFlightByOperationId.add(operationId);
  try {
    await runExecutorOutcomeRedriveCycle(owner, operationId, 0);
  } finally {
    clearPendingWake(owner, operationId);
    owner.executorOutcomeRedriveInFlightByOperationId.delete(operationId);
  }
}

function matchesRetainedRuntimeCreateOutcome(payload, record) {
  if (
    payload?.[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE] !==
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_ACTIVE
  ) {
    return false;
  }
  const replicaId = payload[EXECUTOR_OUTCOME_FIELD.REPLICA_ID];
  const rowReplicaId = record.service_id || record.replica_id || null;
  if (!replicaId || rowReplicaId !== replicaId) {
    return false;
  }
  const partitionId = payload[EXECUTOR_OUTCOME_FIELD.PARTITION_ID];
  if (!partitionId) {
    return true;
  }
  return record.partition_id === partitionId ||
    runtimeServiceReplicaBelongsToEntity(rowReplicaId, partitionId);
}

function redriveWokenRuntimeCreateOutcome(owner, operationId) {
  if (owner.executorOutcomeRedriveInFlightByOperationId.has(operationId)) {
    // Never destroy an active retry timer while a redrive already owns the
    // operation; record a pending wake so the active redrive consumes it
    // atomically before releasing the in-flight guard (CL-029).
    markPendingWake(owner, operationId);
    return;
  }
  owner.cancelExecutorOutcomeRetryTimer(operationId);
  owner.redriveExecutorOutcomeReconcile(operationId).catch((error) => {
    const retryOutcome =
      owner.executorOutcomeRetryPayloadByOperationId.get(operationId);
    if (!retryOutcome) return;
    owner.handleDeferredExecutorOutcomeRetryFailure(retryOutcome, error, null);
  });
}

function wakeRetainedRuntimeCreateOutcomeForServiceRow(
  owner,
  tableName,
  cdcOperation,
  record,
) {
  if (
    tableName !== SYSTEM_TABLE_NAME.SERVICES ||
    cdcOperation === CDC_OPERATION.DELETE ||
    record?.status !== ReplicaStatus.ACTIVE ||
    owner.isShuttingDown ||
    !owner.isInitialized ||
    !owner.executorOutcomeRetryPayloadByOperationId?.size
  ) {
    return;
  }
  for (const [operationId, payload] of owner.executorOutcomeRetryPayloadByOperationId.entries()) {
    if (matchesRetainedRuntimeCreateOutcome(payload, record)) {
      redriveWokenRuntimeCreateOutcome(owner, operationId);
    }
  }
}

export {
  redriveExecutorOutcomeReconcile,
  wakeRetainedRuntimeCreateOutcomeForServiceRow,
};

// Process-local CREATE custody. Durable admission remains the authority for
// which operation and physical worker may use this tracked incarnation.
import {CREATE_ADMISSION_ERROR_CODE} from './replica-create-admission-owner.js';
import {CREATE_ADMISSION_STATE} from './replica-create-admission-state.js';
import {CDC_OPERATION} from '../constants/index.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {readParticipantReleaseDiagnosticClock} from './participant-release-diagnostic-observation.js';
import {isSupersededAdmissionError} from './replica-create-admission-retained-recovery.js';
import {
  awaitBoundedReplicaAdmission, hasDecidedCreateReadiness, learnerAdmissionWaitError,
  LEARNER_ADMISSION_WAIT_OUTCOME, readHandlerNowMs,
} from './replica-handler-voter-readiness-methods.js';
import {PARTITION_SERVICE_EVENT} from '../partition/partition-service-constants.js';
import {readOptionalPartitionWriteOrigin} from
  '../partition/partition-participant-transaction-store.js';
import {RAFT_EVENT} from '../raft/constants.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {hasSystemCacheChangeReader} from '../cache/system-cache-client.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {FRESH_CREATE_RELEASE_UNAVAILABLE} from './replica-handler-release-recovery.js';
import {isExactReplicaHandlerRegistered} from './replica-transport-handler-identity.js';
import {PARTICIPANT_RELEASE_ROUTE_SUFFIX} from
  '../partition/partition-participant-transaction-cutover-constants.js';
import {REPLICA_HANDLER_CREATE_WORKER_OUTCOME as WORKER_OUTCOME, REPLICA_HANDLER_DEFAULT,
  REPLICA_HANDLER_LOG_MSG, REPLICA_HANDLER_PROGRESS, REPLICA_HANDLER_TYPEOF} from
  './replica-handler-constants.js';

const CREATE_VOTER_CACHE_REQUIRED = 'CREATE voter readiness requires a subscribable SERVICES cache';
const FRESH_CREATE_RELEASE_ROUTE_UNAVAILABLE = 'Fresh CREATE participant release route unavailable';
const LOCAL_RELEASE_ADMITTED_ROLES = Object.freeze(new Set(['learner', 'voter']));
const LOCAL_RELEASE_LEADER_ROLE = 'leader';
const LOCAL_RELEASE_RAFT_EVENTS = Object.freeze([
  RAFT_EVENT.APPLIED_PROGRESS,
  RAFT_EVENT.MEMBERSHIP_CHANGED,
  RAFT_EVENT.CONF_CHANGE_APPLIED,
  RAFT_EVENT.STATUS_CHANGED,
]);

function requireFreshCreateReleaseRoute(handler) {
  const router = handler.messageRouter;
  const deliver = router?.deliver;
  if (typeof deliver !== REPLICA_HANDLER_TYPEOF.FUNCTION ||
      !isExactReplicaHandlerRegistered(router,
        handler.nodeId + PARTICIPANT_RELEASE_ROUTE_SUFFIX, handler.registeredRouterHandler)) {
    throw Object.assign(new Error(FRESH_CREATE_RELEASE_ROUTE_UNAVAILABLE),
      {code: FRESH_CREATE_RELEASE_UNAVAILABLE});
  }
}

function armCreateAdmissionRecoveryRearm(handler) {
  if (handler.shuttingDown ||
      handler.replicaCreateAdmissionRecoveryRearmOwner?.current()) return;
  handler.replicaCreateAdmissionRecoveryRearmOwner?.arm?.(
    () => handler.startReplicaCreateAdmissionRecovery(),
    REPLICA_HANDLER_DEFAULT.CREATE_ADMISSION_RECOVERY_RETRY_MS,
  );
}

function lostBootPhysicalWorkerError(message) {
  return Object.assign(
    new Error(message),
    {
      code: CREATE_ADMISSION_ERROR_CODE.DEFERRED,
      errorCode: CREATE_ADMISSION_ERROR_CODE.DEFERRED,
      deferRetry: true,
      bootAuthorityUnavailable: true,
      bootIncarnationSuperseded: true,
    },
  );
}

// Correlate target worker decisions with the durable admission generation.
function traceCreateWorker(handler, request, boundary, outcome, error = null, elapsedMs = null) {
  const evidence = request.createAdmissionEvidence;
  handler.logger.info(REPLICA_HANDLER_LOG_MSG.CREATE_PHYSICAL_WORKER, {
    operationId: request.operationId,
    partitionId: request.partitionId,
    replicaId: request.replicaId,
    nodeId: handler.nodeId,
    attemptToken: evidence?.attemptToken ?? null,
    attemptSeq: evidence?.attemptSeq ?? null,
    ownerIncarnation: evidence?.ownerIncarnation ?? null,
    boundary,
    outcome,
    elapsedMs,
    errorCode: error?.code ?? null,
  });
}

async function measureCreateStage(handler, request, stage, observe) {
  const start = readParticipantReleaseDiagnosticClock();
  traceCreateWorker(handler, request, stage, WORKER_OUTCOME.STARTED);
  try {
    const result = await observe();
    traceCreateWorker(handler, request, stage,
      result === false ? WORKER_OUTCOME.REFUSED : WORKER_OUTCOME.SETTLED,
      null, readParticipantReleaseDiagnosticClock() - start);
    return result;
  } catch (error) {
    traceCreateWorker(handler, request, stage, WORKER_OUTCOME.ERROR, error,
      readParticipantReleaseDiagnosticClock() - start);
    throw error;
  }
}

function queuedCreateMayStart(handler, work, request, boundary) {
  const outcome = handler.shuttingDown ? WORKER_OUTCOME.SHUTDOWN :
    ownsReplicaCreateWork(handler, work) ? WORKER_OUTCOME.CURRENT : WORKER_OUTCOME.SUPERSEDED;
  traceCreateWorker(handler, request, boundary, outcome);
  return outcome === WORKER_OUTCOME.CURRENT;
}

function replicaCreateWork(handler, request) {
  const {operationId, replicaId, partitionId, createPhysicalWorkerClaim: claim} = request;
  return {
    operationId, replicaId, partitionId, claim,
    createAdmissionEvidence: request.createAdmissionEvidence,
    tracker: handler.inProgressOperations.get(operationId),
    service: handler.getTrackedService(replicaId),
    openedService: null,
    retiring: false,
    progress: null,
    owner: claim ? handler.getReplicaCreateAdmissionOwner() : null,
  };
}

function ownsReplicaCreateWork(handler, work) {
  const currentService = handler.getTrackedService(work.replicaId);
  return handler.inProgressOperations.get(work.operationId) === work.tracker &&
    (!work.progress?.replicaId ||
      handler.creationProgressByReplica.get(work.replicaId) === work.progress) &&
    (currentService === work.service || work.retiring && currentService === null) &&
    (!work.claim || work.owner.ownsPhysicalWorker(work.claim));
}

function requireReplicaCreateWork(handler, work) {
  if (!ownsReplicaCreateWork(handler, work) || work.openedService?.isShutdown === true) {
    throw Object.assign(new Error(`CREATE work superseded for ${work.replicaId}`), {
      code: CREATE_ADMISSION_ERROR_CODE.STALE,
    });
  }
  handler.throwIfShuttingDown();
}

function releaseReplicaCreateWork(handler, work) {
  if (work.released) return;
  work.released = true;
  work.retained = false;
  stopCreateReadinessWake(work);
  const {operationId, replicaId, progress, tracker, claim, owner} = work;
  if (tracker?.retainedActivation?.work === work) {
    tracker.retainedActivation = null;
  }
  if (progress && handler.creationProgressByReplica?.get(replicaId) === progress) {
    handler.clearReplicaCreationProgress(progress);
  }
  if (tracker && handler.inProgressOperations.get(operationId) === tracker) {
    handler.inProgressOperations.delete(operationId);
  }
  if (claim) owner.releasePhysicalWorker(claim);
}

function deferredCreateActivation(work) {
  return Object.assign(new Error(`CREATE activation observation deferred for ${work.replicaId}`),
    {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED});
}

async function observeCreateActivation(handler, work, deadlineAtMs, observe, onExpiry) {
  if (work.activationObservation) throw deferredCreateActivation(work);
  let observed;
  const withinBudget = await awaitBoundedReplicaAdmission(handler, () => {
    const observation = Promise.resolve().then(observe);
    work.activationObservation = observation;
    return observation.then((value) => {
      observed = value;
    }).finally(() => {
      work.activationObservation = null;
      if (work.retained && ownsReplicaCreateWork(handler, work)) {
        armCreateAdmissionRecoveryRearm(handler);
      }
    });
  }, deadlineAtMs);
  if (!withinBudget) throw (onExpiry ? onExpiry() : deferredCreateActivation(work));
  return observed;
}

function stopCreateReadinessWake(work) {
  work.stopReadinessWake?.();
  work.stopReadinessWake = null;
}

function hasDecidedCreateWorkReadiness(handler, work) {
  return hasDecidedCreateReadiness(handler, work.service, work.replicaId,
    work.voterReadinessRequired, work.createAdmissionEvidence);
}

function requireVoterReadinessInputs(handler, request) {
  if (request.createAdmissionEvidence &&
      !hasSystemCacheChangeReader(handler.systemTableCache) &&
      handler.shouldGateActivationOnVoterReadiness(request.partitionId,
        request.operationId, false, request.explicitOperationType)) {
    throw new Error(CREATE_VOTER_CACHE_REQUIRED);
  }
}

const TERMINAL_READINESS_WAKE_SERVICE_STATUSES = Object.freeze(new Set([
  ReplicaStatus.ACTIVE,
  ReplicaStatus.FAILED,
  ReplicaStatus.REMOVING,
  ReplicaStatus.REMOVED,
]));

function isTerminalReadinessWakeServiceChange(operation, row, work) {
  if (!row || row.service_id !== work.replicaId) return false;
  if (operation === CDC_OPERATION.DELETE) return true;
  const workEv = work.createAdmissionEvidence;
  if (!workEv) return false;
  const rowCreatedAt = Number(row.created_at);
  if (Number.isSafeInteger(rowCreatedAt) && rowCreatedAt > workEv.replicaCreatedAt) {
    return true;
  }
  const status = readLowerStateField(row.status);
  if (!TERMINAL_READINESS_WAKE_SERVICE_STATUSES.has(status)) return false;
  return row.created_at === workEv.replicaCreatedAt ||
    row.create_attempt_token === workEv.attemptToken;
}

function isTerminalReadinessWakeOperationChange(operation, row, work) {
  if (!row || row.operation_id !== work.operationId) return false;
  if (operation === CDC_OPERATION.DELETE ||
      row.completed_at != null ||
      row.create_admission_state === CREATE_ADMISSION_STATE.CLOSED) {
    return true;
  }
  const workEv = work.createAdmissionEvidence;
  if (!workEv) return false;
  const rowOwner = Number(row.create_admission_owner_incarnation);
  const supersededOwner = Number.isSafeInteger(rowOwner) &&
    rowOwner > workEv.ownerIncarnation;
  const rotatedAttempt = Boolean(row.create_admission_attempt_token) &&
    row.create_admission_attempt_token !== workEv.attemptToken;
  return supersededOwner || rotatedAttempt;
}

function hasCachedTerminalReadinessWakeState(cache, work) {
  const cachedService = cache.get(SYSTEM_TABLE_NAME.SERVICES, work.replicaId);
  if (isTerminalReadinessWakeServiceChange(null, cachedService, work)) return true;
  const cachedOperation = cache.get(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    work.operationId,
  );
  return isTerminalReadinessWakeOperationChange(null, cachedOperation, work);
}

function retainCreateReadinessWake(handler, work) {
  stopCreateReadinessWake(work);
  const {operationId, replicaId, service, voterReadinessRequired} = work;
  const cache = handler.systemTableCache;
  const hasCacheReader = hasSystemCacheChangeReader(cache);
  if (voterReadinessRequired && !hasCacheReader) return;
  const wake = () => {
    if (!handler.shuttingDown && service && !service.isShutdown &&
        work.retained && work.waitingForReadiness &&
        ownsReplicaCreateWork(handler, work) &&
        hasDecidedCreateWorkReadiness(handler, work)) {
      armCreateAdmissionRecoveryRearm(handler);
    }
  };
  const wakeIfParked = () => {
    if (!handler.shuttingDown && work.retained && ownsReplicaCreateWork(handler, work)) {
      armCreateAdmissionRecoveryRearm(handler);
    }
  };
  // These are changes to inputs of the same readiness decision. Re-read
  // current custody and readiness; a notification grants no authority.
  const stopConsensus = handler.consensusEvents.subscribe((event) => {
    if (event.replicaId === replicaId) wake();
  });
  const cacheChanged = (tableName, operation, row) => {
    if (tableName === SYSTEM_TABLE_NAME.SERVICES) {
      if (isTerminalReadinessWakeServiceChange(operation, row, work)) {
        wakeIfParked();
        return;
      }
      if (voterReadinessRequired && row?.service_id === replicaId) wake();
      return;
    }
    if (tableName === SYSTEM_TABLE_NAME.REPLICA_OPERATIONS &&
        isTerminalReadinessWakeOperationChange(operation, row, work)) {
      wakeIfParked();
    }
  };
  if (hasCacheReader) cache.onCacheChange(cacheChanged);
  const admissionSettled = (event) => {
    if (event.operationId === operationId) wake();
  };
  const serviceWithdrawn = () => armCreateAdmissionRecoveryRearm(handler);
  service?.on?.(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED, admissionSettled);
  service?.on?.(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, serviceWithdrawn);
  const stopService = handler.localServices.subscribeServiceChanges((event) => {
    if (!service || event.replicaId !== replicaId ||
        event.previous !== service || event.service === service) {
      return;
    }
    stopCreateReadinessWake(work);
    armCreateAdmissionRecoveryRearm(handler);
  });
  work.stopReadinessWake = () => {
    stopConsensus();
    stopService();
    if (hasCacheReader) cache.offCacheChange(cacheChanged);
    service?.off?.(PARTITION_SERVICE_EVENT.REPLICA_ADMISSION_SETTLED, admissionSettled);
    service?.off?.(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, serviceWithdrawn);
  };
  if (hasCacheReader && hasCachedTerminalReadinessWakeState(cache, work)) {
    wakeIfParked();
    return;
  }
  if (work.waitingForReadiness) wake();
}

async function waitForMaterializedCreateReadiness(
  handler, work, request, deadlineAtMs, isJoiningExistingGroup) {
  const {replicaId, operationId, partitionId, service, progress} = work;
  const persistLifecycle = !request.skipLifecycleStatusPersistence;
  const joining = isJoiningExistingGroup && persistLifecycle;
  const requireDelivery = joining && typeof operationId === REPLICA_HANDLER_TYPEOF.STRING &&
    operationId.length > 0;
  if (requireDelivery && !work.admissionRequested) {
    await observeCreateActivation(handler, work, deadlineAtMs, async () => {
      await service.requestReplicaAdmission(operationId);
      work.admissionRequested = true;
    }, () => learnerAdmissionWaitError(
      replicaId, LEARNER_ADMISSION_WAIT_OUTCOME.DEADLINE_EXCEEDED));
    requireReplicaCreateWork(handler, work);
  }
  const voterRequired = handler.shouldGateActivationOnVoterReadiness(
    partitionId, operationId, isJoiningExistingGroup, request.explicitOperationType);
  work.waitingForReadiness = voterRequired || joining;
  work.voterReadinessRequired = voterRequired;
  if (voterRequired) {
    handler.updateReplicaCreationProgress(progress, {
      stage: REPLICA_HANDLER_PROGRESS.STAGE_WAITING_VOTER_READY,
    });
    await handler.waitForVoterReadyActivation(replicaId, partitionId, {
      deadlineAtMs,
      expectedService: service,
      createAdmissionEvidence: work.createAdmissionEvidence,
      isCreateCurrent: () => ownsReplicaCreateWork(handler, work) && !handler.shuttingDown,
    });
  } else if (joining) {
    const result = await handler.waitForLearnerAdmissionActivation(replicaId, partitionId,
      {deadlineAtMs});
    requireReplicaCreateWork(handler, work);
    if (result?.ready !== true) throw learnerAdmissionWaitError(replicaId, result?.outcome);
  }
  requireReplicaCreateWork(handler, work);
  work.waitingForReadiness = false;
  work.admissionReady = true;
}

function isLocalWriteOriginReady(service, expectedOrigin) {
  if (!expectedOrigin) return true;
  const localOrigin = readOptionalPartitionWriteOrigin(service?.db);
  if (!localOrigin) return false;
  return localOrigin.originTerm > expectedOrigin.originTerm ||
    (localOrigin.originTerm === expectedOrigin.originTerm &&
      localOrigin.originIndex >= expectedOrigin.originIndex);
}

function hasLocalRaftLeader(snapshot) {
  return readLowerStateField(snapshot.role) === LOCAL_RELEASE_LEADER_ROLE ||
    (typeof snapshot.leaderAddress === REPLICA_HANDLER_TYPEOF.STRING &&
      snapshot.leaderAddress.length > 0);
}

function isReplicaInLocalRaftCohort(snapshot, replicaId) {
  if (LOCAL_RELEASE_ADMITTED_ROLES.has(readLowerStateField(snapshot.memberRole))) return true;
  return Array.isArray(snapshot.peers) &&
    snapshot.peers.some((peer) => peer?.replicaIdentity === replicaId);
}

function isLearnerLocallyReadyForRelease(service, replicaId) {
  const snapshot = service?.raft?.readStatus?.();
  if (!snapshot || snapshot.confChangePending === true || !hasLocalRaftLeader(snapshot)) {
    return false;
  }
  return isReplicaInLocalRaftCohort(snapshot, replicaId) &&
    isLocalWriteOriginReady(service, service?.replicaAdmissionRequest?.admittedWriteOrigin);
}

function scheduleLocalReleaseTimer(handler, callback, delayMs) {
  return handler?.timeSource?.setTimeout ?
    handler.timeSource.setTimeout(callback, delayMs) :
    setTimeout(callback, delayMs);
}

function clearLocalReleaseTimer(handler, timerId) {
  if (timerId === null || timerId === undefined) return;
  if (handler?.timeSource?.clearTimeout) handler.timeSource.clearTimeout(timerId);
  else clearTimeout(timerId);
}

function subscribeRaftReleaseEvents(service, onChange) {
  const cleanups = [];
  for (const eventName of LOCAL_RELEASE_RAFT_EVENTS) {
    const unsub = service?.raft?.subscribe?.(eventName, onChange);
    if (unsub) cleanups.push(unsub);
  }
  return cleanups;
}

function subscribeServiceReleaseShutdown(service, onAbort) {
  if (!service?.on) return null;
  service.on(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, onAbort);
  return () => service.off?.(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, onAbort);
}

function subscribeSignalReleaseAbort(handler, onAbort) {
  const signal = handler?.shutdownAbortController?.signal;
  if (!signal) return null;
  signal.addEventListener(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
  return () => signal.removeEventListener(TRANSPORT_EVENT.ABORT, onAbort);
}

function subscribeLearnerReleaseReadinessWakes(handler, work, onChange, onAbort) {
  const {service, replicaId} = work;
  const consensusUnsub = handler?.consensusEvents?.subscribe?.((event) => {
    if (event?.replicaId === replicaId) onChange();
  });
  const serviceUnsub = handler?.localServices?.subscribeServiceChanges?.((event) => {
    if (event?.replicaId === replicaId && event.service !== service) onAbort();
  });
  return [
    ...subscribeRaftReleaseEvents(service, onChange),
    consensusUnsub,
    serviceUnsub,
    subscribeServiceReleaseShutdown(service, onAbort),
    subscribeSignalReleaseAbort(handler, onAbort),
  ].filter(Boolean);
}

function awaitLearnerLocalReleaseReadiness(handler, work, deadlineAtMs, remainingMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    let cleanups = [];
    const finish = (ready) => {
      if (settled) return;
      settled = true;
      clearLocalReleaseTimer(handler, timerId);
      timerId = null;
      for (const cleanup of cleanups) cleanup();
      resolve(ready);
    };
    const onChange = () => {
      if (handler.shuttingDown || work.service?.isShutdown === true ||
          !ownsReplicaCreateWork(handler, work)) return finish(false);
      if (isLearnerLocallyReadyForRelease(work.service, work.replicaId)) finish(true);
    };
    const onTimeout = () => {
      timerId = null;
      if (settled) return;
      if (isLearnerLocallyReadyForRelease(work.service, work.replicaId)) return finish(true);
      const stillRemainingMs = deadlineAtMs - readHandlerNowMs(handler);
      if (stillRemainingMs > 0) {
        timerId = scheduleLocalReleaseTimer(handler, onTimeout, stillRemainingMs);
        return;
      }
      finish(false);
    };
    cleanups = subscribeLearnerReleaseReadinessWakes(
      handler, work, onChange, () => finish(false),
    );
    if (handler?.shutdownAbortController?.signal?.aborted) return finish(false);
    if (isLearnerLocallyReadyForRelease(work.service, work.replicaId)) return finish(true);
    timerId = scheduleLocalReleaseTimer(handler, onTimeout, remainingMs);
  });
}

async function waitForLearnerLocalReleaseReadiness(
  handler,
  work,
  deadlineAtMs,
  isJoiningExistingGroup = true,
) {
  if (!isJoiningExistingGroup) return;
  requireReplicaCreateWork(handler, work);
  if (!handler.isRealRaftMode() || !work.service?.raft) return;
  if (isLearnerLocallyReadyForRelease(work.service, work.replicaId)) return;
  const remainingMs = deadlineAtMs - readHandlerNowMs(handler);
  if (remainingMs <= 0) throw deferredCreateActivation(work);
  const ready = await awaitLearnerLocalReleaseReadiness(handler, work, deadlineAtMs, remainingMs);
  requireReplicaCreateWork(handler, work);
  if (!ready) throw deferredCreateActivation(work);
}

function canRetainCreateActivation(handler, work, error) {
  return work.tracker && work.claim && !handler.shuttingDown &&
    ownsReplicaCreateWork(handler, work) && !isSupersededAdmissionError(error) &&
    [CREATE_ADMISSION_ERROR_CODE.DEFERRED, FRESH_CREATE_RELEASE_UNAVAILABLE]
      .includes(error?.code);
}

function matchesRetainedCreateActivation(expected, observed) {
  return expected?.operationId === observed.operationId &&
    expected.replicaCreatedAt === observed.replicaCreatedAt &&
    expected.admissionToken === observed.admissionToken &&
    expected.attemptToken === observed.attemptToken &&
    expected.ownerIncarnation === observed.ownerIncarnation;
}

function retireReplicaCreateWork(handler, work, error) {
  work.retiring = true;
  if (work.openedService) {
    return handler.fenceFailedReplicaCreateRuntime(
      work.replicaId, work.partitionId, work.openedService, error);
  }
}

export {
  armCreateAdmissionRecoveryRearm,
  canRetainCreateActivation,
  hasDecidedCreateWorkReadiness,
  isLearnerLocallyReadyForRelease,
  lostBootPhysicalWorkerError,
  matchesRetainedCreateActivation,
  observeCreateActivation,
  ownsReplicaCreateWork,
  queuedCreateMayStart,
  releaseReplicaCreateWork,
  traceCreateWorker,
  measureCreateStage,
  replicaCreateWork,
  requireVoterReadinessInputs,
  requireFreshCreateReleaseRoute,
  requireReplicaCreateWork,
  retainCreateReadinessWake,
  retireReplicaCreateWork,
  stopCreateReadinessWake,
  waitForLearnerLocalReleaseReadiness,
  waitForMaterializedCreateReadiness,
};

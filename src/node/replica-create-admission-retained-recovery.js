import {hasSystemCacheChangeReader} from '../cache/system-cache-client.js';
import {memoizedParseStepsHistoryString} from '../rebalancer/steps-history-parse-memo.js';
import {STATE_ABSENT, readLowerStateField, readStateField} from '../utils/state-field-read.js';
import {CDC_OPERATION, SERVICE_TYPE, TABLES} from '../constants/index.js';
import {CREATE_ADMISSION_ERROR_CODE} from './replica-create-admission-owner.js';
import {CREATE_ADMISSION_STATE} from './replica-create-admission-state.js';
import {
  buildFailedCreateCleanupToken,
  isFailedCreateCleanupToken,
  matchesTerminalFailedCreateAttemptToken,
} from '../rebalancer/failed-create-cleanup-token.js';
import {validateBootstrapMembershipStamp} from '../raft/raft-committed-membership-stamp.js';
import {
  ReplicaOperationField, ReplicaOperationMessageType,
} from '../rebalancer/replica-operation-constants.js';
import {
  OPERATION_METADATA_KEY, ReplicaStatus,
  getOperationMetadataObject, getOperationMetadataStringArray,
  readOriginalCreateBootstrapMembership,
} from '../rebalancer/replica-status.js';

const RETAINED_CREATE_BOOTSTRAP_UNRESOLVED = 'RETAINED_CREATE_BOOTSTRAP_UNRESOLVED';
const EMPTY_ADMISSION_STEPS_HISTORY = Object.freeze([]);
const RETAINED_CREATE_BOOTSTRAP_CACHE_REQUIRED =
  'Retained CREATE bootstrap requires a subscribable system cache';
const NEVER_ACTIVE_FAILED_CREATE_PREVIOUS_STATES = Object.freeze(new Set([
  ReplicaStatus.PENDING,
  ReplicaStatus.CREATING,
  ReplicaStatus.SYNCING,
]));

function parseAdmissionStepsHistory(row) {
  if (Array.isArray(row?.steps_history)) return row.steps_history;
  if (typeof row?.steps_history !== 'string') {
    return EMPTY_ADMISSION_STEPS_HISTORY;
  }
  return memoizedParseStepsHistoryString(row.steps_history);
}

function originalBootstrapFromHistory(stepsHistory) {
  const bootstrap = readOriginalCreateBootstrapMembership(stepsHistory);
  const validation = validateBootstrapMembershipStamp(bootstrap);
  return validation.valid ? validation.stamp : null;
}

function buildRetainedCreateRequest(row, evidence) {
  const stepsHistory = parseAdmissionStepsHistory(row);
  const bootstrap = originalBootstrapFromHistory(stepsHistory);
  if (bootstrap === null) {
    // The exact durable attempt remains the debt. A missing original is
    // not a transient read error and cannot authorize a replacement stamp.
    const error = new Error(`Original CREATE bootstrap is unresolved for ${row.operation_id}`);
    error.code = RETAINED_CREATE_BOOTSTRAP_UNRESOLVED;
    throw error;
  }
  const request = {
    [ReplicaOperationField.TYPE]: ReplicaOperationMessageType.CREATE_REPLICA,
    [ReplicaOperationField.OPERATION_ID]: row.operation_id,
    [ReplicaOperationField.OPERATION_TYPE]: row.type,
    [ReplicaOperationField.ENTITY_TYPE]: row.entity_type,
    [ReplicaOperationField.ENTITY_ID]: row.entity_id,
    [ReplicaOperationField.PARTITION_ID]: row.partition_id,
    [ReplicaOperationField.REPLICA_ID]: row.replica_id,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: bootstrap,
    [ReplicaOperationField.CREATE_ADMISSION_TOKEN]: evidence.admissionToken,
    [ReplicaOperationField.CREATE_ADMISSION_WORKFLOW_UPDATED_AT]:
      evidence.workflowUpdatedAt,
    [ReplicaOperationField.CREATE_ADMISSION_ATTEMPT_TOKEN]:
      evidence.attemptToken,
    [ReplicaOperationField.CREATE_ADMISSION_ATTEMPT_SEQ]: evidence.attemptSeq,
    createAdmissionEvidence: evidence,
  };
  const replicaIds = getOperationMetadataStringArray(
    stepsHistory,
    OPERATION_METADATA_KEY.REPLICA_IDS,
  );
  const metadata = [
    [ReplicaOperationField.BOOTSTRAP_TABLE_METADATA,
      OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA],
    [ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA,
      OPERATION_METADATA_KEY.BOOTSTRAP_PARTITION_METADATA],
  ];
  if (replicaIds.length > 0) {
    request[ReplicaOperationField.REPLICA_IDS] = replicaIds;
  }
  for (const [field, key] of metadata) {
    const value = getOperationMetadataObject(stepsHistory, key);
    if (value) request[field] = value;
  }
  return request;
}

function retainedBootstrapPublicationMayClear(table, published, retained) {
  if (table === TABLES.REPLICA_OPERATIONS) {
    return published?.operation_id === retained.operation_id &&
      published.target_node_id === retained.target_node_id &&
      published.replica_id === retained.replica_id &&
      published.create_admission_token === retained.create_admission_token &&
      (isClosedOrCompletedRow(published) ||
        originalBootstrapFromHistory(parseAdmissionStepsHistory(published)) !== null);
  }
  return table === TABLES.SERVICES && published?.service_id === retained.replica_id &&
    published.replica_id === retained.replica_id &&
    published.service_type === SERVICE_TYPE.PARTITION &&
    published.partition_id === retained.partition_id &&
    published.node_id === retained.target_node_id &&
    published.created_at === retained.create_admission_replica_created_at &&
    published.create_attempt_token === retained.create_admission_attempt_token &&
    (published.status === ReplicaStatus.ACTIVE || published.status === ReplicaStatus.FAILED);
}

function queueRetainedBootstrapWake(handler, state) {
  if (handler.shuttingDown) return;
  if (state.scheduled) return;
  state.scheduled = true;
  const afterCurrentRecovery = () => {
    state.scheduled = false;
    if (handler.shuttingDown) return;
    if (state.rows.size === 0) return;
    return handler.startReplicaCreateAdmissionRecovery();
  };
  // Publish wakeups as hints to the existing owner. Its recovery task owns the
  // authoritative read, retry and shutdown join after the current scan.
  Promise.resolve(handler.replicaCreateAdmissionRecoveryTask)
    .then(afterCurrentRecovery, afterCurrentRecovery)
    .catch(() => {
      // startReplicaCreateAdmissionRecovery reports and owns its own failures.
    });
}

function retainedBootstrapPublicationAlreadyVisible(readProjected, row) {
  const operation = readProjected(TABLES.REPLICA_OPERATIONS, row.operation_id);
  const service = readProjected(TABLES.SERVICES, row.replica_id);
  return retainedBootstrapPublicationMayClear(TABLES.REPLICA_OPERATIONS, operation, row) ||
    retainedBootstrapPublicationMayClear(TABLES.SERVICES, service, row);
}

function onOriginalBootstrapPublication(handler, state, table, change, published) {
  if (change === CDC_OPERATION.DELETE ||
      (table !== TABLES.REPLICA_OPERATIONS && table !== TABLES.SERVICES)) return;
  if ([...state.rows.values()].some((retained) =>
    retainedBootstrapPublicationMayClear(table, published, retained))) {
    queueRetainedBootstrapWake(handler, state);
  }
}

function subscribeRetainedBootstrapPublications(handler) {
  const cache = handler.systemTableCache;
  const state = {rows: new Map(), scheduled: false, readProjected: cache.get.bind(cache)};
  const listener = (table, change, row) =>
    onOriginalBootstrapPublication(handler, state, table, change, row);
  cache.onCacheChange(listener);
  state.unsubscribe = () => cache.offCacheChange(listener);
  return state;
}

function retainBootstrapWake(handler, row) {
  let state = handler.retainedCreateBootstrapWake;
  if (!state) {
    state = subscribeRetainedBootstrapPublications(handler);
    handler.retainedCreateBootstrapWake = state;
  }
  const previous = state.rows.get(row.operation_id);
  if (previous?.create_admission_attempt_token === row.create_admission_attempt_token) return;
  state.rows.set(row.operation_id, {
    operation_id: row.operation_id,
    partition_id: row.partition_id,
    replica_id: row.replica_id,
    target_node_id: row.target_node_id,
    create_admission_token: row.create_admission_token,
    create_admission_attempt_token: row.create_admission_attempt_token,
    create_admission_replica_created_at: row.create_admission_replica_created_at,
  });
  // A publication that raced the initial authoritative scan is already
  // projected. Check that level once on parking, never on a repeated miss.
  if (retainedBootstrapPublicationAlreadyVisible(state.readProjected, row)) {
    queueRetainedBootstrapWake(handler, state);
  }
}

function disarmRetainedBootstrapWake(handler, operationId) {
  const state = handler.retainedCreateBootstrapWake;
  if (!state) return;
  state.rows.delete(operationId);
  if (state.rows.size === 0) stopRetainedBootstrapWake(handler);
}

function stopRetainedBootstrapWake(handler) {
  const state = handler.retainedCreateBootstrapWake;
  if (!state) return;
  handler.retainedCreateBootstrapWake = null;
  state.unsubscribe();
  state.rows.clear();
}

function deferredProgressError(operationId) {
  const error = new Error(`CREATE admission progress deferred ${operationId}`);
  error.code = CREATE_ADMISSION_ERROR_CODE.DEFERRED;
  error.errorCode = CREATE_ADMISSION_ERROR_CODE.DEFERRED;
  error.deferRetry = true;
  return error;
}

// Direct replay and retained recovery consume the same authoritative
// lifecycle fact; timeout settlement need not wait for another startup scan.
async function reconcileCreateAdmissionProgress(owner, evidence, lifecycleStatus) {
  if (lifecycleStatus === ReplicaStatus.FAILED &&
      [CREATE_ADMISSION_STATE.ADMITTED, CREATE_ADMISSION_STATE.MATERIALIZED]
        .includes(evidence.admissionState)) {
    return owner.markProgress(evidence, CREATE_ADMISSION_STATE.FAILED);
  }
  if (evidence.admissionState === CREATE_ADMISSION_STATE.ADMITTED) {
    return owner.markMaterialized(evidence);
  }
  return evidence;
}

function isSupersededAdmissionError(error) {
  return error?.bootIncarnationSuperseded === true ||
    error?.code === CREATE_ADMISSION_ERROR_CODE.STALE;
}

function firstNonEmptyValue(first, second) {
  if (first) return first;
  return second || null;
}

function readCandidateIdentity(candidate) {
  const service = candidate?.service || null;
  return {
    attemptToken: firstNonEmptyValue(
      candidate?.createAttemptToken,
      service?.createAttemptToken,
    ),
    admissionToken: firstNonEmptyValue(
      candidate?.createAdmissionToken,
      service?.createAdmissionToken,
    ),
    operationId: firstNonEmptyValue(
      candidate?.createAdmissionOperationId,
      service?.createAdmissionOperationId,
    ),
  };
}

function matchesTaggedField(expected, actual) {
  if (!expected || !actual) return null;
  return expected === actual;
}

function runtimeMatchesSupersededAdmission(
  candidate,
  {operationId, admissionToken, attemptToken, partitionService},
) {
  if (!candidate) return false;
  if (
    partitionService &&
    (candidate === partitionService || candidate.service === partitionService)
  ) {
    return true;
  }
  const identity = readCandidateIdentity(candidate);
  const matched =
    matchesTaggedField(attemptToken, identity.attemptToken) ??
    matchesTaggedField(admissionToken, identity.admissionToken) ??
    matchesTaggedField(operationId, identity.operationId);
  return matched === true;
}

function resolveFencedServiceCandidate(
  partitionService,
  currentService,
  currentReplica,
  serviceMatches,
  replicaMatches,
) {
  if (partitionService) return partitionService;
  if (serviceMatches) return currentService;
  return replicaMatches ? currentReplica?.service || null : null;
}

async function fenceSupersededRuntimeIfPresent(
  handler,
  replicaId,
  partitionId,
  serviceToFence,
  error,
) {
  if (
    !serviceToFence ||
    typeof handler?.fenceFailedReplicaCreateRuntime !== 'function'
  ) {
    return;
  }
  await handler.fenceFailedReplicaCreateRuntime(
    replicaId,
    partitionId,
    serviceToFence,
    error,
  );
}

function readRegisteredService(handler, replicaId) {
  if (!replicaId) return null;
  return handler.localServices?.get?.(replicaId) || null;
}

function readRegisteredReplica(handler, replicaId) {
  if (!replicaId) return null;
  return handler.localReplicas?.get?.(replicaId) || null;
}

function isLiveRegisteredReplicaService(handler, replicaId, service) {
  if (!service || !replicaId) return false;
  const currentService = readRegisteredService(handler, replicaId);
  const currentReplica = readRegisteredReplica(handler, replicaId);
  return currentService === service ||
    (currentReplica && currentReplica.service === service);
}

function hasActiveReplicaRemovalOwnership(handler, replicaId) {
  if (!replicaId || !handler) return false;
  if (handler.hasInProgressReplicaRemoval?.(replicaId) === true) {
    return true;
  }
  const tracked = handler.replicaStateMachine?.getState?.(replicaId) || null;
  return readStateField(tracked && tracked.state) === ReplicaStatus.REMOVING;
}

function shouldDeferShutdownForActiveRemoval(handler, replicaId, service, error) {
  if (error && error.bootIncarnationSuperseded === true) return false;
  return isLiveRegisteredReplicaService(handler, replicaId, service) &&
    hasActiveReplicaRemovalOwnership(handler, replicaId);
}

async function retireSupersededCreateAdmissionRuntime(handler, options = {}) {
  const {replicaId, partitionId, partitionService, excludeService = null, error} = options;
  const currentService = readRegisteredService(handler, replicaId);
  const currentReplica = readRegisteredReplica(handler, replicaId);
  const serviceMatches = runtimeMatchesSupersededAdmission(
    currentService,
    options,
  );
  const replicaMatches = runtimeMatchesSupersededAdmission(
    currentReplica,
    options,
  );
  const serviceToFence = resolveFencedServiceCandidate(
    partitionService,
    currentService,
    currentReplica,
    serviceMatches,
    replicaMatches,
  );
  if (!serviceToFence ||
      serviceToFence === excludeService ||
      shouldDeferShutdownForActiveRemoval(handler, replicaId, serviceToFence, error)) {
    return;
  }
  await fenceSupersededRuntimeIfPresent(
    handler,
    replicaId,
    partitionId,
    serviceToFence,
    error,
  );
}

function nullableSafeInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) ? normalized : null;
}

function retainedWorkTargetFromRow(row, overrides = {}) {
  if (!row) return {...overrides};
  return {
    operationId: row.operation_id || null,
    replicaId: row.replica_id || null,
    targetNodeId: row.target_node_id || null,
    admissionToken: row.create_admission_token || null,
    replicaCreatedAt: nullableSafeInteger(row.create_admission_replica_created_at),
    attemptToken: row.create_admission_attempt_token || null,
    attemptSeq: nullableSafeInteger(row.create_admission_attempt_seq),
    ownerIncarnation: nullableSafeInteger(row.create_admission_owner_incarnation),
    admissionState: row.create_admission_state || null,
    ...overrides,
  };
}

function retainedWorkTargetFromEvidence(evidence, overrides = {}) {
  if (!evidence) return {...overrides};
  return {
    operationId: evidence.operationId || null,
    replicaId: evidence.replicaId || null,
    targetNodeId: evidence.targetNodeId || null,
    admissionToken: evidence.admissionToken || null,
    replicaCreatedAt: nullableSafeInteger(evidence.replicaCreatedAt),
    attemptToken: evidence.attemptToken || null,
    attemptSeq: nullableSafeInteger(evidence.attemptSeq),
    ownerIncarnation: nullableSafeInteger(evidence.ownerIncarnation),
    admissionState: evidence.admissionState || null,
    ...overrides,
  };
}

function matchesFencedRetainedWorkAttempt(workEv, target) {
  const workOwner = nullableSafeInteger(workEv.ownerIncarnation);
  const workSeq = nullableSafeInteger(workEv.attemptSeq);
  const targetOwner = nullableSafeInteger(target.ownerIncarnation);
  if (workOwner === null || workSeq === null || targetOwner === null) {
    return false;
  }
  if (target.bootIncarnationSuperseded === true) {
    return targetOwner >= workOwner;
  }
  if (targetOwner !== workOwner) {
    return targetOwner > workOwner;
  }
  const targetSeq = nullableSafeInteger(target.attemptSeq);
  if (targetSeq === null || targetSeq < workSeq) {
    return false;
  }
  return targetSeq > workSeq || target.attemptToken === workEv.attemptToken;
}

function matchesRetainedWorkIdentity(workEv, target) {
  const sameOperation = workEv.operationId === target.operationId &&
    workEv.admissionToken === target.admissionToken &&
    nullableSafeInteger(workEv.replicaCreatedAt) === target.replicaCreatedAt;
  if (!sameOperation) return false;
  const sameReplica = !target.replicaId || workEv.replicaId === target.replicaId;
  const sameNode = !target.targetNodeId || workEv.targetNodeId === target.targetNodeId;
  return sameReplica && sameNode;
}

function readParkedRetainedActivation(handler, operationId) {
  const operations = handler && handler.inProgressOperations;
  if (!operationId || !operations) return null;
  const operation = operations.get(operationId);
  const retained = operation ? operation.retainedActivation : null;
  const work = retained ? retained.work : null;
  return work && work.retained === true && work.released !== true ? retained : null;
}

function findMatchingParkedRetainedCreateWork(handler, target) {
  const retained = readParkedRetainedActivation(handler, target ? target.operationId : null);
  const workEv = retained ? retained.work.createAdmissionEvidence : null;
  if (!workEv || !matchesRetainedWorkIdentity(workEv, target)) return null;
  return matchesFencedRetainedWorkAttempt(workEv, target) ? retained : null;
}

async function settleParkedRetainedCreateWork(handler, target, {
  retireRuntime = false,
  error = null,
} = {}) {
  const retained = findMatchingParkedRetainedCreateWork(handler, target);
  if (!retained) return {settled: false, attemptedService: null, shutdownError: null};
  const openedService = retained.work.openedService;
  const shouldFence = retireRuntime && Boolean(openedService) &&
    !shouldDeferShutdownForActiveRemoval(
      handler,
      retained.work.replicaId,
      openedService,
      error,
    );
  let shutdownError = null;
  try {
    if (shouldFence) {
      retained.work.retiring = true;
      await fenceSupersededRuntimeIfPresent(
        handler,
        retained.work.replicaId,
        retained.work.partitionId,
        openedService,
        error,
      );
    }
  } catch (cleanupError) {
    shutdownError = cleanupError;
  } finally {
    retained.release();
  }
  return {
    settled: true,
    attemptedService: shouldFence ? openedService : null,
    shutdownError,
  };
}

function releaseParkedRetainedCreateWork(handler, evidence) {
  const retained = findMatchingParkedRetainedCreateWork(
    handler,
    retainedWorkTargetFromEvidence(evidence),
  );
  if (!retained) return false;
  retained.release();
  return true;
}

function isConfirmedNeverActiveFailedCreateRow(row) {
  if (!row) return false;
  const previousState = readLowerStateField(row.previous_state);
  return NEVER_ACTIVE_FAILED_CREATE_PREVIOUS_STATES.has(previousState) ||
    (previousState === STATE_ABSENT && isFailedCreateCleanupToken(row.cleanup_token));
}

async function settleRetainedFailedCreateWork(handler, evidence, row = null) {
  if (!isConfirmedNeverActiveFailedCreateRow(row)) {
    releaseParkedRetainedCreateWork(handler, evidence);
    return;
  }
  const {shutdownError} = await settleParkedRetainedCreateWork(
    handler,
    retainedWorkTargetFromEvidence(evidence),
    {retireRuntime: true},
  );
  if (shutdownError) throw shutdownError;
}

function isClosedOrCompletedRow(row) {
  return row.create_admission_state === CREATE_ADMISSION_STATE.CLOSED ||
    (row.completed_at !== null && row.completed_at !== undefined);
}

async function retireSupersededTargetAndParkedWork(
  handler,
  target,
  runtimeOptions,
  error = null,
) {
  const {attemptedService, shutdownError} = await settleParkedRetainedCreateWork(
    handler,
    target,
    {retireRuntime: true, error},
  );
  await retireSupersededCreateAdmissionRuntime(handler, {
    ...runtimeOptions,
    excludeService: attemptedService,
    error,
  });
  if (shutdownError) throw shutdownError;
}

async function retireSupersededRowAndParkedWork(handler, row, error = null) {
  return retireSupersededTargetAndParkedWork(
    handler,
    retainedWorkTargetFromRow(row, {
      bootIncarnationSuperseded: error?.bootIncarnationSuperseded === true,
    }),
    {
      replicaId: row.replica_id,
      partitionId: row.partition_id,
      operationId: row.operation_id,
      admissionToken: row.create_admission_token,
      attemptToken: row.create_admission_attempt_token,
    },
    error,
  );
}

async function retireSupersededEvidenceAndParkedWork(handler, evidence, error = null) {
  return retireSupersededTargetAndParkedWork(
    handler,
    retainedWorkTargetFromEvidence(evidence, {
      bootIncarnationSuperseded: error?.bootIncarnationSuperseded === true,
    }),
    {
      replicaId: evidence.replicaId,
      partitionId: evidence.partitionId,
      operationId: evidence.operationId,
      admissionToken: evidence.admissionToken,
      attemptToken: evidence.attemptToken,
    },
    error,
  );
}

async function takeOverRetainedRowOrRetire(owner, row, retireRowAndWork) {
  try {
    const evidence = await owner.takeoverRetained(row);
    const sameNodeWithIncarnation = owner.ownerIncarnation !== null &&
      row.target_node_id === owner.nodeId;
    if (!evidence && (isClosedOrCompletedRow(row) || sameNodeWithIncarnation)) {
      await retireRowAndWork();
    }
    return evidence;
  } catch (error) {
    if (isSupersededAdmissionError(error)) {
      await retireRowAndWork(error);
      if (error?.bootIncarnationSuperseded === true) throw error;
      return null;
    }
    throw error;
  }
}

async function settleRetainedLifecycleProgress(
  owner,
  row,
  evidence,
  lifecycleStatus,
  retireEvidenceAndWork,
) {
  const settledState = lifecycleStatus === ReplicaStatus.ACTIVE ?
    CREATE_ADMISSION_STATE.ACTIVE :
    CREATE_ADMISSION_STATE.FAILED;
  if (evidence.admissionState === settledState) {
    return true;
  }
  let progressed = null;
  try {
    progressed = await owner.markProgress(evidence, settledState);
  } catch (error) {
    if (isSupersededAdmissionError(error)) {
      await retireEvidenceAndWork(error);
      if (error?.bootIncarnationSuperseded === true) throw error;
      return false;
    }
    throw error;
  }
  if (!progressed) {
    throw deferredProgressError(row.operation_id);
  }
  return true;
}

async function claimRetainedTerminalFailedCreateRow(handler, reconciled) {
  if (
    reconciled.row?.status !== ReplicaStatus.FAILED ||
    reconciled.evidence?.operationTerminal !== true ||
    reconciled.row?.cleanup_token !== null ||
    !matchesTerminalFailedCreateAttemptToken({
      terminalFailed: reconciled.evidence.operationTerminalFailed === true,
      admissionState: reconciled.evidence.admissionState,
      attemptToken: reconciled.evidence.attemptToken,
      previousAttemptToken: reconciled.evidence.previousAttemptToken,
    }, reconciled.row.create_attempt_token)
  ) {
    return;
  }
  await handler.replicaStateMachine?.claimFailedCreateCleanup?.(
    reconciled.row,
    buildFailedCreateCleanupToken(reconciled.evidence.operationId),
  );
}

async function settleTerminalRetainedOperation(handler, owner, row, reconciled) {
  // The exact operation is terminal and cannot start CREATE again.
  // Confirmed lifecycle absence lets its existing admission owner close
  // and retires any parked runtime; an existing row only releases custody
  // so REMOVE_REPLICA can close admission and drain consensus cleanly.
  if (!reconciled.row) {
    if (!await owner.close(reconciled.evidence)) {
      throw deferredProgressError(row.operation_id);
    }
    const {shutdownError} = await settleParkedRetainedCreateWork(
      handler,
      retainedWorkTargetFromEvidence(reconciled.evidence),
      {retireRuntime: true},
    );
    if (shutdownError) throw shutdownError;
    return;
  }
  releaseParkedRetainedCreateWork(handler, reconciled.evidence);
}

async function reconcileAndVerifyBoot(
  handler, owner, evidence, reconcileLifecycle, retireEvidenceAndWork,
) {
  try {
    const reconciled = await reconcileLifecycle(handler, evidence);
    await owner.requireCurrentBootIncarnation();
    return reconciled;
  } catch (error) {
    if (isSupersededAdmissionError(error)) {
      await retireEvidenceAndWork(error);
      if (error?.bootIncarnationSuperseded === true) throw error;
      return null;
    }
    throw error;
  }
}

async function recoverRetainedCreateAdmissionRow(
  handler, owner, row, {reconcileLifecycle},
) {
  await owner.runExclusive(row.operation_id, async () => {
    handler.throwIfShuttingDown();
    const retireRowAndWork = (error = null) =>
      retireSupersededRowAndParkedWork(handler, row, error);
    const evidence = await takeOverRetainedRowOrRetire(owner, row, retireRowAndWork);
    if (!evidence) return;
    const retireEvidenceAndWork = (error = null) =>
      retireSupersededEvidenceAndParkedWork(handler, evidence, error);
    const reconciled = await reconcileAndVerifyBoot(
      handler, owner, evidence, reconcileLifecycle, retireEvidenceAndWork,
    );
    if (!reconciled) return;
    const lifecycleStatus = readStateField(reconciled.row?.status);
    if (lifecycleStatus === ReplicaStatus.ACTIVE || lifecycleStatus === ReplicaStatus.FAILED) {
      await claimRetainedTerminalFailedCreateRow(handler, reconciled);
      const settled = await settleRetainedLifecycleProgress(
        owner, row, reconciled.evidence, lifecycleStatus, retireEvidenceAndWork,
      );
      if (settled) {
        if (lifecycleStatus === ReplicaStatus.FAILED) {
          await settleRetainedFailedCreateWork(handler, reconciled.evidence, reconciled.row);
        } else {
          releaseParkedRetainedCreateWork(handler, reconciled.evidence);
        }
      }
      return;
    }
    if (reconciled.evidence.operationTerminal) {
      await settleTerminalRetainedOperation(handler, owner, row, reconciled);
      return;
    }
    if (!await handler.resumeRetainedReplicaCreateActivation(reconciled.evidence)) {
      await handler.handleCreateReplica(buildRetainedCreateRequest(row, reconciled.evidence));
    }
  });
}

function parkUnresolvedBootstrap(handler, row, error, onFailure) {
  if (!hasSystemCacheChangeReader(handler.systemTableCache)) {
    onFailure?.(row, new Error(RETAINED_CREATE_BOOTSTRAP_CACHE_REQUIRED, {cause: error}));
    return;
  }
  retainBootstrapWake(handler, row);
  onFailure?.(row, error);
}

function orderRetainedRows(handler, rows) {
  const ops = handler.inProgressOperations;
  if (!ops?.size) return rows;
  const claimed = [];
  const other = [];
  for (const row of rows) (ops.has(row?.operation_id) ? claimed : other).push(row);
  return claimed.length > 0 ? [...claimed, ...other] : rows;
}

async function handleRetainedRowError(handler, owner, row, error, scan) {
  handler.throwIfShuttingDown();
  if (isSupersededAdmissionError(error)) {
    if (error?.bootIncarnationSuperseded === true) scan.supersededBootError = error;
    disarmRetainedBootstrapWake(handler, row.operation_id);
    await owner.runExclusive(row.operation_id, () =>
      retireSupersededRowAndParkedWork(handler, row, error));
    return;
  }
  if (error?.code === RETAINED_CREATE_BOOTSTRAP_UNRESOLVED) {
    parkUnresolvedBootstrap(handler, row, error, scan.onFailure);
    return;
  }
  if (error?.deferRetry === true || error?.code === CREATE_ADMISSION_ERROR_CODE.DEFERRED) {
    scan.deferredOperationIds.push(row.operation_id);
    return;
  }
  scan.onFailure?.(row, error);
}

async function recoverRetainedCreateAdmissionRows(
  handler, owner, rows, {reconcileLifecycle, onFailure},
) {
  const scan = {deferredOperationIds: [], supersededBootError: null, onFailure};
  for (const row of orderRetainedRows(handler, rows)) {
    handler.throwIfShuttingDown();
    if (scan.supersededBootError || row.create_admission_state === CREATE_ADMISSION_STATE.CLOSED) {
      disarmRetainedBootstrapWake(handler, row.operation_id);
      await owner.runExclusive(row.operation_id, () =>
        retireSupersededRowAndParkedWork(handler, row, scan.supersededBootError));
      continue;
    }
    try {
      await recoverRetainedCreateAdmissionRow(handler, owner, row, {reconcileLifecycle});
      disarmRetainedBootstrapWake(handler, row.operation_id);
    } catch (error) {
      await handleRetainedRowError(handler, owner, row, error, scan);
    }
  }
  return scan.deferredOperationIds;
}

export {
  reconcileCreateAdmissionProgress,
  releaseParkedRetainedCreateWork,
  settleRetainedFailedCreateWork,
  isSupersededAdmissionError,
  recoverRetainedCreateAdmissionRow,
  recoverRetainedCreateAdmissionRows,
  retireSupersededCreateAdmissionRuntime,
  stopRetainedBootstrapWake,
};

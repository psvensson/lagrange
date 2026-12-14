import {AddressManager} from '../../address/address-manager.js';
import {isExactReplicaHandlerRegistered} from
  '../../node/replica-transport-handler-identity.js';
import {REPLICA_REGISTERED_ACTIVATION_ERROR_CODE} from
  '../../node/replica-state-machine-registered-activation.js';
import {PartitionServiceRowOwner} from
  '../../partition/partition-service-row-owner.js';
import {
  isRetryableControlPlaneError,
} from '../../control-plane/control-plane-error-classification.js';
import {
  ENTITY_TYPE,
} from '../../constants/index.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../../control-plane/control-plane-readiness-constants.js';


const PARTITION_SERVICE_ACTIVATION_ERROR = Object.freeze({
  NODE_ID_REQUIRED:
    'Partition service activation requires nodeId',
  WRITER_REQUIRED:
    'Partition service activation requires system table writer',
  ROUTER_REQUIRED:
    'Partition service activation requires router registration lookup',
  runtimeRequired: (replicaId) =>
    `Partition service activation requires initialized runtime for ${replicaId}`,
  replicaHandlerRequired: (replicaId) =>
    'Partition service activation requires replica handler ' +
    `registration for ${replicaId}`,
});
const PARTITION_ACTIVE_ADMISSION_LOG_MSG =
  'Exact ACTIVE admission downstream evidence discriminator';

function partitionQueryExecutor(service) {
  return service?.sqlQueryEngine?.queryExecutor ||
    service?.cdcIntegrationService?.sqlQueryEngine?.queryExecutor ||
    null;
}

function valueOrNull(value) {
  return value ?? null;
}

function currentPartitionRuntimeRole(service) {
  if (typeof service?.getRole === 'function') {
    return service.getRole();
  }
  return valueOrNull(service?.role);
}

function capturePartitionRuntimeEvidence(service) {
  return Object.freeze({
    runtimeIsLeader: service?.isLeader === true,
    runtimeRole: currentPartitionRuntimeRole(service),
    pendingRole: valueOrNull(service?.pendingRoleUpdate),
    persistedRole: valueOrNull(service?.persistedRole),
    pendingLeaderNodeId: valueOrNull(service?.pendingLeaderNodeUpdate),
    persistedLeaderNodeId: valueOrNull(service?.persistedLeaderNodeId),
  });
}

function capturePartitionRoutingEvidence(queryExecutor, partitionId) {
  if (typeof queryExecutor?.getPartitionRoutingSnapshot !== 'function') {
    return null;
  }
  return queryExecutor.getPartitionRoutingSnapshot(
    partitionId,
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
  );
}

function hasReadinessDenial(routingSnapshot) {
  return routingSnapshot?.canonicalLeaderNodeId !== null &&
    routingSnapshot?.canonicalLeaderNodeId !== undefined &&
    Object.keys(routingSnapshot?.deniedByNodeId || {}).length > 0;
}

function observePartitionRoutingEvidence(queryExecutor, partitionId) {
  try {
    return Object.freeze({
      error: null,
      snapshot: capturePartitionRoutingEvidence(queryExecutor, partitionId),
    });
  } catch (error) {
    return Object.freeze({error, snapshot: null});
  }
}

function reassertMissingPartitionLeaderEvidence(
  service,
  routingSnapshot,
  runtime,
) {
  const canonicalLeaderMissing = routingSnapshot !== null &&
    (routingSnapshot.canonicalLeaderNodeId === null ||
      routingSnapshot.canonicalLeaderNodeId === undefined);
  if (!canonicalLeaderMissing || !runtime.runtimeIsLeader) {
    return Object.freeze({leader: false, role: false});
  }
  return Object.freeze({
    leader: service?.reassertDurableLeaderNodeId?.() === true,
    role: service?.reassertDurableRaftRole?.() === true,
  });
}

async function refreshDeniedPartitionReadiness(
  queryExecutor,
  routingSnapshot,
) {
  if (!hasReadinessDenial(routingSnapshot) ||
      typeof queryExecutor?.maybeAwaitDeniedPartitionRoutingRepair !==
        'function') {
    return Object.freeze({attempted: false, error: null});
  }
  try {
    await queryExecutor.maybeAwaitDeniedPartitionRoutingRepair(
      routingSnapshot,
      {
        allowReadinessAuthoritativeRefresh: true,
        routingReadinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
      },
    );
    return Object.freeze({attempted: true, error: null});
  } catch (error) {
    // Exact ACTIVE remains authoritative. The readiness owner retains its own
    // repair debt, and a later level-trigger retries this observation.
    return Object.freeze({attempted: true, error});
  }
}

function buildActiveAdmissionDiagnostic(options) {
  const {
    partitionId,
    replicaId,
    routingObservation,
    runtime,
    reassertion,
    readinessRefresh,
  } = options;
  const routingSnapshot = routingObservation.snapshot;
  const diagnostic = Object.freeze({
    partitionId,
    replicaId,
    canonicalLeaderNodeId:
      valueOrNull(routingSnapshot?.canonicalLeaderNodeId),
    canonicalLeaderRoutingGapState:
      valueOrNull(routingSnapshot?.canonicalLeaderRoutingGapState),
    deniedByNodeId: routingSnapshot?.deniedByNodeId || {},
    activeAddressedServiceCount:
      valueOrNull(routingSnapshot?.activeAddressedServiceCount),
    routableServiceCount:
      valueOrNull(routingSnapshot?.routableServiceCount),
    ...runtime,
    roleReasserted: reassertion.role,
    leaderReasserted: reassertion.leader,
    readinessRefreshAttempted: readinessRefresh.attempted,
    routingObservationError:
      routingObservation.error?.message || null,
    readinessRefreshError: readinessRefresh.error?.message || null,
  });
  return diagnostic;
}

async function settlePartitionServiceActiveAdmission(options = {}) {
  const {partitionId, replicaId, service} = options;
  const queryExecutor = partitionQueryExecutor(service);
  const routingObservation = observePartitionRoutingEvidence(
    queryExecutor,
    partitionId,
  );
  const runtime = capturePartitionRuntimeEvidence(service);
  const reassertion = reassertMissingPartitionLeaderEvidence(
    service,
    routingObservation.snapshot,
    runtime,
  );
  const readinessRefresh = await refreshDeniedPartitionReadiness(
    queryExecutor,
    routingObservation.snapshot,
  );
  const diagnostic = buildActiveAdmissionDiagnostic({
    partitionId,
    replicaId,
    routingObservation,
    runtime,
    reassertion,
    readinessRefresh,
  });
  service?.logger?.debug?.(
    PARTITION_ACTIVE_ADMISSION_LOG_MSG,
    diagnostic,
  );
  return diagnostic;
}

function resolveReplicaUnifiedAddress(nodeId, replicaId, service) {
  if (service &&
      typeof service.getUnifiedAddress === 'function') {
    return service.getUnifiedAddress();
  }
  if (typeof service?.unifiedAddress === 'string' &&
      service.unifiedAddress.length > 0) {
    return service.unifiedAddress;
  }
  return AddressManager.getInstance().format(
    nodeId,
    ENTITY_TYPE.PARTITION,
    replicaId,
  );
}

function isSupersededReplicaActivationError(error) {
  const code = error?.code || error?.errorCode || null;
  return code === REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.SOURCE_CHANGED ||
    code === REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.HANDLER_NOT_REGISTERED;
}

function isTransientActivationError(error) {
  return !isSupersededReplicaActivationError(error) &&
    isRetryableControlPlaneError(error);
}

function defaultPartitionServiceReady(_replicaId, service) {
  return service?.initialized !== false;
}

function resolveReplicaHandlerRegisteredCheck(options) {
  if (options.isReplicaHandlerRegistered) {
    return options.isReplicaHandlerRegistered;
  }
  if (options.messageRouter?.isRegistered) {
    return (replicaId, service) => isExactReplicaHandlerRegistered(
      options.messageRouter,
      resolveReplicaUnifiedAddress(options.nodeId, replicaId, service),
      service?.transportHandler,
    );
  }
  return null;
}

function buildMissingHandlerError(replicaId) {
  const error = new Error(
    PARTITION_SERVICE_ACTIVATION_ERROR.replicaHandlerRequired(replicaId),
  );
  error.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.HANDLER_NOT_REGISTERED;
  error.errorCode = error.code;
  return error;
}

async function preflightSingleActivationEntry(
  replicaId,
  service,
  context,
) {
  const partitionId = service?.partitionId || null;
  if (typeof partitionId !== 'string' || partitionId.length === 0) {
    return null;
  }
  const runtimeReady = await Promise.resolve(
    context.isPartitionServiceReady(replicaId, service),
  );
  if (runtimeReady !== true) {
    throw new Error(
      PARTITION_SERVICE_ACTIVATION_ERROR.runtimeRequired(replicaId),
    );
  }
  const handlerRegistered = await Promise.resolve(
    context.isReplicaHandlerRegistered(replicaId, service),
  );
  if (handlerRegistered !== true) {
    if (context.retireMissingHandler) {
      await Promise.resolve(context.onSupersededReplica?.({
        partitionId,
        replicaId,
        nodeId: context.nodeId,
        service,
        error: buildMissingHandlerError(replicaId),
      }));
      return null;
    }
    throw new Error(
      PARTITION_SERVICE_ACTIVATION_ERROR.replicaHandlerRequired(replicaId),
    );
  }
  return {
    partitionId,
    replicaId,
    registrationEvidence: context.evidenceMap?.get(replicaId),
    expectedReplicaIncarnation: context.expectedIncarnationMap?.get(replicaId),
    service,
  };
}

async function preflightPartitionServiceActivationEntries(options = {}) {
  if (typeof options.nodeId !== 'string' || options.nodeId.length === 0) {
    throw new Error(PARTITION_SERVICE_ACTIVATION_ERROR.NODE_ID_REQUIRED);
  }
  const isReplicaHandlerRegistered =
    resolveReplicaHandlerRegisteredCheck(options);
  if (!isReplicaHandlerRegistered) {
    throw new Error(PARTITION_SERVICE_ACTIVATION_ERROR.ROUTER_REQUIRED);
  }
  const partitionServices = options.partitionServices instanceof Map ?
    options.partitionServices :
    new Map();
  const context = {
    nodeId: options.nodeId,
    isReplicaHandlerRegistered,
    isPartitionServiceReady:
      options.isPartitionServiceReady ?? defaultPartitionServiceReady,
    evidenceMap:
      options.partitionRegistrationEvidenceByReplicaId instanceof Map ?
        options.partitionRegistrationEvidenceByReplicaId :
        null,
    expectedIncarnationMap:
      options.expectedReplicaIncarnationByReplicaId instanceof Map ?
        options.expectedReplicaIncarnationByReplicaId :
        null,
    retireMissingHandler:
      options.skipMissingHandlerPreflight === true &&
      options.retireSupersededReplicas === true,
    onSupersededReplica: options.onSupersededReplica,
  };
  const entries = [];
  for (const [replicaId, service] of partitionServices.entries()) {
    const entry = await preflightSingleActivationEntry(
      replicaId,
      service,
      context,
    );
    if (entry) {
      entries.push(entry);
    }
  }
  return {entries, isReplicaHandlerRegistered};
}

function buildPreSubmissionAbortError(replicaId, cause = null) {
  const error = new Error(
    `Replica activation ${REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE}: ` +
    `${replicaId} (aborted before submission)`,
  );
  error.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE;
  error.errorCode = error.code;
  error.deferRetry = true;
  error.submitted = false;
  error.abortedBeforeSubmission = true;
  error.abortedAfterSubmission = false;
  error.outcomeUncertain = false;
  if (cause) {
    error.cause = cause;
  }
  return error;
}

function buildPostSubmissionAbortError(replicaId, cause = null) {
  const error = new Error(
    `Replica activation ${REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE}: ` +
    `${replicaId} (aborted after submission)`,
  );
  error.code = REPLICA_REGISTERED_ACTIVATION_ERROR_CODE.AUTHORITY_UNAVAILABLE;
  error.errorCode = error.code;
  error.deferRetry = true;
  error.submitted = true;
  error.abortedBeforeSubmission = false;
  error.abortedAfterSubmission = true;
  error.outcomeUncertain = false;
  if (cause) {
    error.cause = cause;
  }
  return error;
}

function resolveRemainingActivationBudget(options, nowFn, replicaId) {
  if (options.signal?.aborted) {
    throw buildPreSubmissionAbortError(replicaId, options.signal.reason || null);
  }
  const budget = {};
  if (options.signal) {
    budget.signal = options.signal;
  }
  const hasDeadline = Number.isFinite(options.deadlineMs);
  if (hasDeadline) {
    const remainingMs = Math.floor(options.deadlineMs - nowFn());
    if (remainingMs <= 0) {
      throw buildPreSubmissionAbortError(replicaId);
    }
    budget.deadlineMs = options.deadlineMs;
    budget.timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ?
      Math.min(Math.floor(options.timeoutMs), remainingMs) :
      remainingMs;
  } else if (Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    budget.timeoutMs = Math.floor(options.timeoutMs);
  }
  return budget;
}

function isAbortActivationError(options, error) {
  return options.signal?.aborted === true ||
    error?.abortedBeforeSubmission === true ||
    error?.abortedAfterSubmission === true;
}

const ACTIVATION_ENTRY_OUTCOME = Object.freeze({
  ACTIVATED: 'activated',
  SUPERSEDED: 'superseded',
  DEFERRED: 'deferred',
  FATAL: 'fatal',
});

function classifyPartitionActivationEntryError(options, error) {
  if (isAbortActivationError(options, error)) {
    return ACTIVATION_ENTRY_OUTCOME.FATAL;
  }
  if (options.retireSupersededReplicas === true &&
      isSupersededReplicaActivationError(error)) {
    return ACTIVATION_ENTRY_OUTCOME.SUPERSEDED;
  }
  if (isTransientActivationError(error)) {
    return ACTIVATION_ENTRY_OUTCOME.DEFERRED;
  }
  return ACTIVATION_ENTRY_OUTCOME.FATAL;
}

async function handlePartitionActivationEntryError(options, entry, error) {
  const outcome = classifyPartitionActivationEntryError(options, error);
  const payload = {
    partitionId: entry.partitionId,
    replicaId: entry.replicaId,
    nodeId: options.nodeId,
    service: entry.service,
    error,
  };
  switch (outcome) {
  case ACTIVATION_ENTRY_OUTCOME.SUPERSEDED:
    await Promise.resolve(options.onSupersededReplica?.(payload));
    return {activated: false, outcome, error};
  case ACTIVATION_ENTRY_OUTCOME.DEFERRED:
    await Promise.resolve(options.onDeferredActivation?.(payload));
    if (options.deferTransientFailures === true) {
      return {activated: false, outcome, error};
    }
    throw error;
  default:
    throw error;
  }
}

const DEFAULT_PARTITION_ACTIVATION_CONCURRENCY = 4;

function resolvePartitionActivationConcurrency(options, entryCount) {
  const configured = options?.concurrency;
  const cap = Number.isInteger(configured) && configured >= 1 ?
    configured :
    DEFAULT_PARTITION_ACTIVATION_CONCURRENCY;
  return Math.min(cap, entryCount);
}

async function activateSinglePartitionServiceEntry(
  owner,
  options,
  entry,
  isReplicaHandlerRegistered,
  nowFn,
) {
  const {
    partitionId,
    replicaId,
    registrationEvidence,
    expectedReplicaIncarnation,
    service,
  } = entry;
  try {
    const budget = resolveRemainingActivationBudget(options, nowFn, replicaId);
    await owner.activateReplica({
      partitionId,
      replicaId,
      nodeId: options.nodeId,
      service,
      registrationEvidence,
      expectedReplicaIncarnation,
      ...budget,
      // Checked inside the replica's lifecycle lane immediately before the
      // ACTIVE CAS (the preflight above is only an early refusal).
      isEffectHandlerCurrent: () =>
        isReplicaHandlerRegistered(replicaId, service) === true,
    });
    if (options.signal?.aborted) {
      throw buildPostSubmissionAbortError(replicaId, options.signal.reason || null);
    }
    await settlePartitionServiceActiveAdmission({
      partitionId,
      replicaId,
      service,
    });
    return {
      activated: true,
      outcome: ACTIVATION_ENTRY_OUTCOME.ACTIVATED,
    };
  } catch (error) {
    return handlePartitionActivationEntryError(options, entry, error);
  }
}

async function activatePartitionServiceRows(options = {}) {
  if (typeof options.nodeId !== 'string' || options.nodeId.length === 0) {
    throw new Error(PARTITION_SERVICE_ACTIVATION_ERROR.NODE_ID_REQUIRED);
  }
  if (!options.systemTableWriter) {
    throw new Error(PARTITION_SERVICE_ACTIVATION_ERROR.WRITER_REQUIRED);
  }
  const {entries, isReplicaHandlerRegistered} =
    await preflightPartitionServiceActivationEntries(options);
  if (entries.length === 0) {
    return 0;
  }
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const owner = new PartitionServiceRowOwner({
    systemTableWriter: options.systemTableWriter,
    replicaStateMachine: options.replicaStateMachine,
    now: nowFn,
  });
  const workerCount = resolvePartitionActivationConcurrency(options, entries.length);
  let nextIndex = 0;
  let activatedCount = 0;
  let firstFatalError = null;

  const runWorker = async () => {
    while (firstFatalError === null && nextIndex < entries.length) {
      const entry = entries[nextIndex];
      nextIndex += 1;
      try {
        const result = await activateSinglePartitionServiceEntry(
          owner,
          options,
          entry,
          isReplicaHandlerRegistered,
          nowFn,
        );
        if (result.activated) {
          activatedCount += 1;
        }
      } catch (error) {
        if (firstFatalError === null) {
          firstFatalError = error;
        }
        throw error;
      }
    }
  };

  await Promise.allSettled(Array.from({length: workerCount}, () => runWorker()));
  if (firstFatalError !== null) {
    throw firstFatalError;
  }

  return activatedCount;
}

export {
  activatePartitionServiceRows,
  PARTITION_SERVICE_ACTIVATION_ERROR,
  preflightPartitionServiceActivationEntries,
  settlePartitionServiceActiveAdmission,
};

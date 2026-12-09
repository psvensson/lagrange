import {
  readLowerStateField,
  readStateField,
} from '../utils/state-field-read.js';
/**
 * ReplicaHandler voter-readiness gating methods.
 *
 * Owns the decision of whether activation must wait on voter readiness for
 * critical system partitions, and the wait/poll loop that blocks activation
 * until the replica is a routable non-learner.
 *
 * Requirements: 10.2, 3.1
 */
import {SERVICE_TYPE} from '../constants/service.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  isBootstrapCriticalSystemPartitionId,
} from '../bootstrap/system-partition-classification.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {isVoterRaftRole} from '../raft/replica-voter-readiness.js';
import {REMOVE_LIKE_TERMINAL_WORKFLOW_STEPS} from '../rebalancer/replica-operation-step-policy.js';
import {OperationType, ReplicaStatus} from '../rebalancer/replica-status.js';
import {REPLICA_HANDLER_LOG_MSG, REPLICA_HANDLER_TYPEOF} from './replica-handler-constants.js';
import {CREATE_ADMISSION_ERROR_CODE} from './replica-create-admission-owner.js';
import {isExactReplicaHandlerRegistered} from './replica-transport-handler-identity.js';
import {
  CRITICAL_VOTER_READY_FALLBACK_OPERATION_TYPES,
  CRITICAL_VOTER_READY_GATED_OPERATION_TYPES,
  VOTER_READY_CHECK_INTERVAL_MS,
} from './replica-handler-transition-policy.js';
import {waitForReadinessEventOrTimeout} from './replica-handler-readiness-wake.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const LOCAL_STR_PLACEMENT_ADMISSION_KEY = '"placementAdmission"';
const DEFAULT_TARGET_REPLICATION_FACTOR = 3;
const LEARNER_ADMISSION_WAIT_TOKEN = Object.freeze({
  ROLE_LEADER: 'leader',
  STATE_ADMITTED: 'admitted',
  STATE_PENDING: 'pending',
  STATE_REFUSED: 'refused',
});
const LEARNER_ADMISSION_WAIT_OUTCOME = Object.freeze({
  READY: 'ready',
  NOT_APPLICABLE: 'not_applicable',
  DEADLINE_EXCEEDED: 'deadline_exceeded',
  SERVICE_DISAPPEARED: 'service_disappeared',
  ADMISSION_REFUSED: 'admission_refused',
});
function learnerAdmissionWaitError(replicaId, outcome) {
  const error = new Error(`Learner admission wait failed for replica ${replicaId}: ${outcome}`);
  if (outcome === LEARNER_ADMISSION_WAIT_OUTCOME.DEADLINE_EXCEEDED) {
    error.code = CREATE_ADMISSION_ERROR_CODE.DEFERRED;
  }
  return error;
}

function isReplicaAdmissionRefused(service) {
  return readLowerStateField(service?.replicaAdmissionRequest?.state) ===
    LEARNER_ADMISSION_WAIT_TOKEN.STATE_REFUSED;
}

function hasDecidedCreateReadiness(handler, service, replicaId, voterRequired, evidence) {
  const voterBinding = voterRequired ?
    {expectedService: service, createAdmissionEvidence: evidence} : {};
  return isReplicaAdmissionRefused(service) ||
    handler.isReplicaVoterReady(replicaId, voterBinding) ||
    (!voterRequired && isLearnerAdmittedToGroup(service, replicaId));
}

function matchesVoterReadyServicesRow(replicaId, row, createAdmissionEvidence) {
  if (!row || row.service_id !== replicaId || !row.address) return false;
  if (row.status === ReplicaStatus.FAILED ||
      row.status === ReplicaStatus.REMOVING ||
      row.status === ReplicaStatus.REMOVED) {
    return false;
  }
  if (!createAdmissionEvidence) return true;
  return row.create_attempt_token === createAdmissionEvidence.attemptToken &&
    row.cleanup_token === null;
}

function isExactCreateVoterRow(row, service, evidence) {
  return service && !service.isShutdown &&
    row.service_type === SERVICE_TYPE.PARTITION && row.service_id === evidence.replicaId &&
    row.replica_id === evidence.replicaId && row.node_id === evidence.targetNodeId &&
    row.partition_id === evidence.partitionId && row.created_at === evidence.replicaCreatedAt &&
    row.create_attempt_token === evidence.attemptToken && row.cleanup_token === null &&
    row.address === service.unifiedAddress &&
    isExactReplicaHandlerRegistered(service.transport, service.unifiedAddress,
      service.transportHandler);
}

const ADMITTED_RAFT_MEMBER_ROLES = Object.freeze(
  new Set(['learner', 'voter']),
);
const VOTER_READY_ACTIVATION_WAIT = Object.freeze({
  wait: 'REPLICA_HANDLER_DEFAULT.SYNC_TIMEOUT_MS',
  awaited: 'local replica promoted to a routable voter (voter-ready activation)',
});

function readHandlerNowMs(handler) {
  return handler?.timeSource?.now ? handler.timeSource.now() : Date.now();
}

function clearHandlerTimer(handler, timerId) {
  if (timerId === null || timerId === undefined) return;
  if (handler?.timeSource?.clearTimeout) {
    handler.timeSource.clearTimeout(timerId);
  } else {
    clearTimeout(timerId);
  }
}

function scheduleHandlerTimer(handler, callback, delayMs) {
  if (handler?.timeSource?.setTimeout) {
    return handler.timeSource.setTimeout(callback, delayMs);
  }
  return setTimeout(callback, delayMs);
}

function isAdmissionHandlerShuttingDown(handler, signal) {
  if (handler?.shuttingDown === true) return true;
  return signal?.aborted === true;
}

function createBoundedAdmissionWait(handler, deadlineAtMs, remainingMs, signal) {
  let timerId = null;
  let settled = false;
  let removeAbortListener = null;
  const promise = new Promise((resolve) => {
    const finishFalse = () => {
      if (settled) return;
      settled = true;
      clearHandlerTimer(handler, timerId);
      timerId = null;
      resolve(false);
    };
    const onTimeout = () => {
      timerId = null;
      if (settled) return;
      const stillRemainingMs = deadlineAtMs - readHandlerNowMs(handler);
      if (stillRemainingMs > 0) {
        timerId = scheduleHandlerTimer(handler, onTimeout, stillRemainingMs);
        return;
      }
      finishFalse();
    };
    if (signal) {
      signal.addEventListener(TRANSPORT_EVENT.ABORT, finishFalse, {once: true});
      removeAbortListener = () =>
        signal.removeEventListener(TRANSPORT_EVENT.ABORT, finishFalse);
    }
    timerId = scheduleHandlerTimer(handler, onTimeout, remainingMs);
  });
  return {
    promise,
    dispose() {
      settled = true;
      removeAbortListener?.();
      clearHandlerTimer(handler, timerId);
      timerId = null;
    },
  };
}

async function awaitBoundedReplicaAdmission(handler, work, deadlineAtMs) {
  const signal = handler?.shutdownAbortController?.signal || null;
  if (isAdmissionHandlerShuttingDown(handler, signal)) return false;
  const remainingMs = deadlineAtMs - readHandlerNowMs(handler);
  if (remainingMs <= 0) return false;
  const wait = createBoundedAdmissionWait(handler, deadlineAtMs, remainingMs, signal);
  try {
    const completion = (async () => {
      await work();
      return true;
    })();
    completion.catch(() => false);
    const completed = await Promise.race([completion, wait.promise]);
    return completed &&
      handler?.shuttingDown !== true &&
      readHandlerNowMs(handler) < deadlineAtMs;
  } finally {
    wait.dispose();
  }
}

function buildLearnerAdmissionWaitOutcome(
  ready,
  outcome,
  deadlineAtMs,
  nowMs,
) {
  return Object.freeze({
    ready,
    outcome,
    remainingBudgetMs: Math.max(0, deadlineAtMs - nowMs),
  });
}

function isLearnerAdmittedToGroup(service, replicaId) {
  const raftSnapshot = service?.raft?.readStatus?.();
  const hasLeader =
    readLowerStateField(raftSnapshot?.role) ===
      LEARNER_ADMISSION_WAIT_TOKEN.ROLE_LEADER ||
    (typeof raftSnapshot?.leaderAddress === REPLICA_HANDLER_TYPEOF.STRING &&
      raftSnapshot.leaderAddress.length > 0);
  if (!hasLeader) return false;
  const normalizedMemberRole = readLowerStateField(raftSnapshot?.memberRole);
  const inCohort =
    ADMITTED_RAFT_MEMBER_ROLES.has(normalizedMemberRole) ||
    (Array.isArray(raftSnapshot?.peers) &&
      raftSnapshot.peers.some((peer) => peer?.replicaIdentity === replicaId));
  const requestRecord = service?.replicaAdmissionRequest;
  const currentState = readLowerStateField(requestRecord?.state);
  return (
    inCohort ||
    currentState === LEARNER_ADMISSION_WAIT_TOKEN.STATE_ADMITTED ||
    !requestRecord
  );
}

/**
 * The role, services-row status and address the handler last observed for
 * the replica.
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} spent - {replicaId, polls}.
 * @return {Object} The observation.
 */
function observeVoterReadyActivation(handler, spent) {
  const serviceRow = handler.systemTableCache?.get?.(
    SYSTEM_TABLE_NAME.SERVICES,
    spent.replicaId,
  ) ?? null;
  return {
    trackedRaftRole: handler.getTrackedReplicaRole?.(spent.replicaId) ?? null,
    serviceRowPresent: serviceRow !== null,
    serviceRowStatus: readStateField(serviceRow?.status),
    serviceRowRaftRole: readStateField(serviceRow?.raft_role),
    serviceRowHasAddress: Boolean(serviceRow?.address),
    polls: spent.polls,
  };
}

/**
 * The voter-ready activation wait spent its bound: one wait_bound_spent
 * ERROR with the role, services-row status and address the handler last
 * observed for the replica.
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} spent - {replicaId, partitionId, startedAtMs, polls}.
 * @return {void}
 */
function reportVoterReadyActivationSpent(handler, spent) {
  reportWaitBoundSpent(handler.logger, {
    ...VOTER_READY_ACTIVATION_WAIT,
    boundMs: handler.syncTimeoutMs,
    elapsedMs: readHandlerNowMs(handler) - spent.startedAtMs,
    // Observer: the cache and role reads run inside the reporter's guard,
    // so a failing read never replaces the voter-ready timeout error.
    lastObserved: () => observeVoterReadyActivation(handler, spent),
    scope: {
      nodeId: handler.nodeId,
      partitionId: spent.partitionId,
      replicaId: spent.replicaId,
    },
  });
}

function assignReplicaHandlerVoterReadinessMethods(ReplicaHandler) {
  class ReplicaHandlerVoterReadinessMethods {
    /**
     * Determine whether activation should be gated on voter readiness.
     * Critical partitions gate activation for explicit ADD operations. When ADD
     * metadata is not yet visible, we only gate if there is an in-flight paired
     * REMOVE for the same partition.
     * @param {string} partitionId - Partition ID.
     * @param {string} operationId - Replica operation ID.
     * @param {boolean} [isJoiningExistingGroup=false] - Whether this replica is
     * joining an existing Raft group.
     * @return {boolean} True when voter-ready activation is required.
     * @private
     */
    shouldGateActivationOnVoterReadiness(
      partitionId,
      operationId,
      isJoiningExistingGroup = false,
      explicitOperationType = null,
    ) {
      if (
        typeof partitionId !== REPLICA_HANDLER_TYPEOF.STRING ||
        !isBootstrapCriticalSystemPartitionId(partitionId)
      ) {
        return false;
      }
      const normalizedExplicitOperationType =
        typeof explicitOperationType === REPLICA_HANDLER_TYPEOF.STRING ?
          explicitOperationType.trim().toUpperCase() :
          null;
      if (normalizedExplicitOperationType) {
        if (isLearnerFirstGrowthAdd(this, partitionId, null, normalizedExplicitOperationType)) {
          return false;
        }
        return CRITICAL_VOTER_READY_GATED_OPERATION_TYPES.has(
          normalizedExplicitOperationType,
        );
      }
      if (
        !this.systemTableCache ||
        typeof this.systemTableCache.get !== REPLICA_HANDLER_TYPEOF.FUNCTION
      ) {
        return false;
      }
      if (!operationId) {
        return (
          isJoiningExistingGroup &&
          this.hasInFlightCriticalVoterReadyGateOperation(partitionId)
        );
      }
      const operationRow = this.systemTableCache.get(
        SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
        operationId,
      );
      if (!operationRow) {
        return (
          isJoiningExistingGroup &&
          this.hasInFlightCriticalVoterReadyGateOperation(partitionId)
        );
      }
      const operationType =
        typeof operationRow.type === REPLICA_HANDLER_TYPEOF.STRING ?
          operationRow.type.toUpperCase() :
          null;
      if (!operationType) {
        return false;
      }
      if (
        isLearnerFirstGrowthAdd(this, partitionId, operationRow, operationType)
      ) {
        return false;
      }
      return CRITICAL_VOTER_READY_GATED_OPERATION_TYPES.has(operationType);
    }
    /**
     * Check whether a critical partition has an in-flight REMOVE operation.
     * @param {string} partitionId - Partition ID.
     * @return {boolean} True when a non-terminal REMOVE exists.
     * @private
     */
    hasInFlightCriticalVoterReadyGateOperation(partitionId) {
      if (
        !this.systemTableCache ||
        typeof this.systemTableCache.filter !== REPLICA_HANDLER_TYPEOF.FUNCTION
      ) {
        return false;
      }
      const gateOperations = this.systemTableCache.filter(
        SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
        (row) => {
          if (
            row?.partition_id !== partitionId ||
            typeof row?.type !== REPLICA_HANDLER_TYPEOF.STRING
          ) {
            return false;
          }
          return CRITICAL_VOTER_READY_FALLBACK_OPERATION_TYPES.has(
            row.type.toUpperCase(),
          );
        },
      );
      return gateOperations.some((row) => {
        const workflowStep =
          typeof row?.workflow_step === REPLICA_HANDLER_TYPEOF.STRING ?
            row.workflow_step.toUpperCase() :
            null;
        if (workflowStep) {
          return !REMOVE_LIKE_TERMINAL_WORKFLOW_STEPS.has(workflowStep);
        }
        const status =
          typeof row?.status === REPLICA_HANDLER_TYPEOF.STRING ?
            row.status.toLowerCase() :
            null;
        return (
          status !== ReplicaStatus.REMOVED && status !== ReplicaStatus.FAILED
        );
      });
    }
    /**
     * Wait for replica to become non-learner and routable.
     * @param {string} replicaId - Replica ID.
     * @param {string} partitionId - Partition ID.
     * @param {Object} options - Original deadline and expected CREATE service.
     * @return {Promise<void>}
     * @private
     */
    async waitForVoterReadyActivation(replicaId, partitionId, options = {}) {
      this.logger.info(REPLICA_HANDLER_LOG_MSG.WAITING_VOTER_READY, {
        replicaId,
        partitionId,
        timeoutMs: this.syncTimeoutMs,
        nodeId: this.nodeId,
      });
      this.throwIfShuttingDown();
      const {expectedService = null} = options;
      let nowMs = readHandlerNowMs(this);
      const deadline = options.deadlineAtMs ?? nowMs + this.syncTimeoutMs;
      const startedAtMs = deadline - this.syncTimeoutMs;
      let polls = 0;
      while (nowMs < deadline) {
        this.throwIfShuttingDown();
        if (options.isCreateCurrent?.() === false ||
            (expectedService && (this.getTrackedService(replicaId) !== expectedService ||
              expectedService.isShutdown === true))) {
          return;
        }
        polls += 1;
        if (isReplicaAdmissionRefused(expectedService)) {
          throw learnerAdmissionWaitError(
            replicaId, LEARNER_ADMISSION_WAIT_OUTCOME.ADMISSION_REFUSED);
        }
        if (this.isReplicaVoterReady(replicaId, options)) {
          // CL-035: seed the locally-decided voting role into the local
          // SERVICES row so the REPLACE remove-safety gate observes the
          // promotion (the durable raft_role write defers through the
          // recovering control plane). Every partition: the promotion is a
          // committed local raft decision regardless of partition class.
          this.seedLocalReplicaVoterRaftRole(replicaId);
          // The seed makes the promotion locally visible — but it also makes
          // the local cache row equal to the durable write the owner still
          // has pending, which historically dedup-masked that write (run-27:
          // the cluster read a raft LEADER as a learner forever, the
          // quorum-spread hold never released). Level-trigger the owner's
          // durable re-assert; with the helper's authoritative dedup this is
          // a no-op once the durable row has truly converged.
          this.getTrackedService(replicaId)?.reassertDurableRaftRole?.();
          this.logger.info(REPLICA_HANDLER_LOG_MSG.VOTER_READY_ACTIVATED, {
            replicaId,
            partitionId,
            nodeId: this.nodeId,
          });
          return;
        }
        nowMs = readHandlerNowMs(this);
        const remainingMs = deadline - nowMs;
        if (remainingMs <= 0) break;
        const activeService = expectedService ?? this.getTrackedService(replicaId);
        const alreadyVoter = isVoterRaftRole(this.getTrackedReplicaRole(replicaId));
        await waitForReadinessEventOrTimeout(
          this, replicaId, activeService,
          Math.min(VOTER_READY_CHECK_INTERVAL_MS, remainingMs),
          {
            watchConsensus: !alreadyVoter,
            shouldWakeOnConsensus: () =>
              isVoterRaftRole(this.getTrackedReplicaRole(replicaId)),
            watchServicesCache: true,
            matchesServicesRow: (row) => matchesVoterReadyServicesRow(
              replicaId, row, options.createAdmissionEvidence),
            shouldWakeOnAdmissionSettled: () =>
              isReplicaAdmissionRefused(activeService) ||
              (!alreadyVoter &&
                isVoterRaftRole(this.getTrackedReplicaRole(replicaId))),
          },
        );
        nowMs = readHandlerNowMs(this);
      }
      reportVoterReadyActivationSpent(this, {
        replicaId,
        partitionId,
        startedAtMs,
        polls,
      });
      throw Object.assign(new Error(
        `Replica ${replicaId} did not become voter-ready within ${this.syncTimeoutMs}ms`,
      ), {code: CREATE_ADMISSION_ERROR_CODE.DEFERRED});
    }
    /**
     * Check whether this ReplicaHandler is running with real Raft services.
     * @param {string|null} [replicaId=null] - Optional replica ID.
     * @return {boolean}
     * @private
     */
    isRealRaftMode(replicaId = null) {
      if (this.realRaftMode === false || !this.messageRouter) {
        return false;
      }
      if (!replicaId) {
        return true;
      }
      const service = this.getTrackedService(replicaId);
      return Boolean(service?.raft);
    }
    /**
     * Wait for a learner joining an existing Raft group to be admitted and
     * discover the group leader before releasing fresh-create activation.
     * @param {string} replicaId - Replica ID.
     * @param {string} _partitionId - Partition ID.
     * @param {Object} [options={}] - Wait options ({deadlineAtMs}).
     * @return {Promise<{ready: boolean, outcome: string, remainingBudgetMs: number}>}
     * @private
     */
    async waitForLearnerAdmissionActivation(
      replicaId,
      _partitionId,
      options = {},
    ) {
      const initialNowMs = readHandlerNowMs(this);
      const deadline = Number.isFinite(options?.deadlineAtMs) ?
        options.deadlineAtMs :
        initialNowMs + this.syncTimeoutMs;
      if (!this.isRealRaftMode()) {
        return buildLearnerAdmissionWaitOutcome(
          true,
          LEARNER_ADMISSION_WAIT_OUTCOME.NOT_APPLICABLE,
          deadline,
          initialNowMs,
        );
      }
      this.throwIfShuttingDown();
      const expectedService = this.getTrackedService(replicaId);
      if (!expectedService || expectedService.isShutdown === true) {
        return buildLearnerAdmissionWaitOutcome(
          false,
          LEARNER_ADMISSION_WAIT_OUTCOME.SERVICE_DISAPPEARED,
          deadline,
          readHandlerNowMs(this),
        );
      }
      if (!expectedService.raft) {
        return buildLearnerAdmissionWaitOutcome(
          true,
          LEARNER_ADMISSION_WAIT_OUTCOME.NOT_APPLICABLE,
          deadline,
          readHandlerNowMs(this),
        );
      }
      while (true) {
        this.throwIfShuttingDown();
        const service = this.getTrackedService(replicaId);
        if (
          !service ||
          service !== expectedService ||
          service.isShutdown === true
        ) {
          return buildLearnerAdmissionWaitOutcome(
            false,
            LEARNER_ADMISSION_WAIT_OUTCOME.SERVICE_DISAPPEARED,
            deadline,
            readHandlerNowMs(this),
          );
        }
        const requestState = readLowerStateField(
          service.replicaAdmissionRequest?.state,
        );
        const nowBeforeDriveMs = readHandlerNowMs(this);
        if (nowBeforeDriveMs >= deadline) {
          return buildLearnerAdmissionWaitOutcome(
            false,
            LEARNER_ADMISSION_WAIT_OUTCOME.DEADLINE_EXCEEDED,
            deadline,
            deadline,
          );
        }
        if (isReplicaAdmissionRefused(service)) {
          return buildLearnerAdmissionWaitOutcome(
            false,
            LEARNER_ADMISSION_WAIT_OUTCOME.ADMISSION_REFUSED,
            deadline,
            readHandlerNowMs(this),
          );
        }
        if (
          isLearnerAdmittedToGroup(service, replicaId) ||
          this.isReplicaVoterReady(replicaId)
        ) {
          return buildLearnerAdmissionWaitOutcome(
            true,
            LEARNER_ADMISSION_WAIT_OUTCOME.READY,
            deadline,
            nowBeforeDriveMs,
          );
        }
        if (
          requestState === LEARNER_ADMISSION_WAIT_TOKEN.STATE_PENDING &&
          !service.learnerPromotionTimer &&
          !service.learnerPromotionWake?.checkInFlight
        ) {
          await awaitBoundedReplicaAdmission(
            this,
            () => service.driveReplicaAdmission(),
            deadline,
          );
          this.throwIfShuttingDown();
          const currentService = this.getTrackedService(replicaId);
          if (
            !currentService ||
            currentService !== expectedService ||
            currentService.isShutdown === true
          ) {
            return buildLearnerAdmissionWaitOutcome(
              false,
              LEARNER_ADMISSION_WAIT_OUTCOME.SERVICE_DISAPPEARED,
              deadline,
              readHandlerNowMs(this),
            );
          }
          const nowAfterDriveMs = readHandlerNowMs(this);
          if (nowAfterDriveMs >= deadline) {
            return buildLearnerAdmissionWaitOutcome(
              false,
              LEARNER_ADMISSION_WAIT_OUTCOME.DEADLINE_EXCEEDED,
              deadline,
              deadline,
            );
          }
          if (isReplicaAdmissionRefused(currentService)) {
            return buildLearnerAdmissionWaitOutcome(
              false,
              LEARNER_ADMISSION_WAIT_OUTCOME.ADMISSION_REFUSED,
              deadline,
              readHandlerNowMs(this),
            );
          }
          if (
            isLearnerAdmittedToGroup(currentService, replicaId) ||
            this.isReplicaVoterReady(replicaId)
          ) {
            return buildLearnerAdmissionWaitOutcome(
              true,
              LEARNER_ADMISSION_WAIT_OUTCOME.READY,
              deadline,
              nowAfterDriveMs,
            );
          }
        }
        const nowAfterCheckMs = readHandlerNowMs(this);
        if (nowAfterCheckMs >= deadline) {
          return buildLearnerAdmissionWaitOutcome(
            false,
            LEARNER_ADMISSION_WAIT_OUTCOME.DEADLINE_EXCEEDED,
            deadline,
            deadline,
          );
        }
        const sleepMs = Math.min(
          VOTER_READY_CHECK_INTERVAL_MS,
          Math.max(1, deadline - nowAfterCheckMs),
        );
        await waitForReadinessEventOrTimeout(
          this,
          replicaId,
          expectedService,
          sleepMs,
          {
            shouldWakeOnConsensus: () =>
              isLearnerAdmittedToGroup(expectedService, replicaId) ||
              isVoterRaftRole(this.getTrackedReplicaRole(replicaId)),
          },
        );
      }
    }
    /**
     * Check if a local replica is voter-ready and routable.
     * @param {string} replicaId - Replica ID.
     * @param {Object} [options] - Exact observed service and CREATE admission.
     * @return {boolean} True when replica is non-learner with routable address.
     * @private
     */
    isReplicaVoterReady(replicaId, {expectedService, createAdmissionEvidence} = {}) {
      const normalizedRole = this.getTrackedReplicaRole(replicaId);
      if (!isVoterRaftRole(normalizedRole)) {
        return false;
      }
      const serviceRow = this.systemTableCache.get(
        SYSTEM_TABLE_NAME.SERVICES,
        replicaId,
      );
      if (!serviceRow || !serviceRow.address ||
          (createAdmissionEvidence && (this.getTrackedService(replicaId) !== expectedService ||
            !isExactCreateVoterRow(serviceRow, expectedService, createAdmissionEvidence)))) {
        return false;
      }
      if (
        serviceRow.status === ReplicaStatus.FAILED ||
        serviceRow.status === ReplicaStatus.REMOVING ||
        serviceRow.status === ReplicaStatus.REMOVED
      ) {
        return false;
      }
      return true;
    }
  }
  for (const methodName of Object.getOwnPropertyNames(
    ReplicaHandlerVoterReadinessMethods.prototype,
  )) {
    if (methodName === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    Object.defineProperty(
      ReplicaHandler.prototype,
      methodName,
      Object.getOwnPropertyDescriptor(
        ReplicaHandlerVoterReadinessMethods.prototype,
        methodName,
      ),
    );
  }
}

function isLearnerFirstGrowthAdd(
  handler,
  partitionId,
  operationRow,
  operationType,
) {
  if (operationType && operationType !== OperationType.ADD) {
    return false;
  }
  if (operationRow?.as_learner === true || handler?.learnerFirstAdmission === true) {
    return true;
  }
  let placementEnabled =
    handler?.rebalanceCoordinator?.placementAdmissionEnabled === true ||
    Boolean(
      typeof operationRow?.steps_history === 'string' &&
      operationRow.steps_history.includes(LOCAL_STR_PLACEMENT_ADMISSION_KEY),
    );
  if (handler?.localServices instanceof Map) {
    for (const service of handler.localServices.values()) {
      if (service?.partitionId !== partitionId) continue;
      if (service.learnerFirstAdmission === true) {
        return true;
      }
      if (service?.rebalanceCoordinator?.placementAdmissionEnabled === true) {
        placementEnabled = true;
      }
    }
  }
  if (!placementEnabled) {
    return false;
  }
  const cache = handler?.systemTableCache;
  if (!cache?.getAll) {
    return true;
  }
  const allServices = cache.getAll(SYSTEM_TABLE_NAME.SERVICES) || [];
  const serviceRows = allServices.filter(
    (row) => row?.partition_id === partitionId,
  );
  const activeVoterCount = serviceRows.filter(
    (row) =>
      row?.status !== ReplicaStatus.FAILED &&
      row?.status !== ReplicaStatus.REMOVING &&
      row?.status !== ReplicaStatus.REMOVED &&
      isVoterRaftRole(row?.raft_role),
  ).length;
  const partitionRow = cache.get ?
    cache.get(SYSTEM_TABLE_NAME.PARTITIONS, partitionId) :
    null;
  const targetRf =
    Number(partitionRow?.replica_count ?? DEFAULT_TARGET_REPLICATION_FACTOR) ||
    DEFAULT_TARGET_REPLICATION_FACTOR;
  return (
    activeVoterCount === 0 ||
    (activeVoterCount % 2 === 1 && activeVoterCount < targetRf)
  );
}

export {
  LEARNER_ADMISSION_WAIT_OUTCOME,
  hasDecidedCreateReadiness,
  learnerAdmissionWaitError,
  assignReplicaHandlerVoterReadinessMethods,
  awaitBoundedReplicaAdmission,
  readHandlerNowMs,
};

import {
  INITIAL_PARTITION_IDS,
} from '../bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {
  resolveControlPlaneQueryTimeoutMs,
} from '../control-plane/timeout-budget.js';
import {REBALANCE_COORDINATOR_SHARED} from './rebalance-coordinator-shared.js';
import {
  OPERATION_RESERVATION_ATTEMPT_OUTCOME,
} from './operation-reservation-attempt-outcome.js';
import {
  STORAGE_RESERVATION_AUTHORITY_ERROR,
  activeStorageReservationMatchesOperation,
  storageReservationOperationIdentityMatches,
} from './storage-reservation-authority.js';

const {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  DEFAULT_AMPLIFICATION_FACTOR,
  REBALANCE_COORDINATOR_LOG_MSG,
  RESERVATION_STATUS,
  SQL,
  STORAGE_RESERVATION_READ_QUERY_OPTIONS,
  SYSTEM_TABLE_NAME,
  readAuthoritativeControlPlaneRows,
} = REBALANCE_COORDINATOR_SHARED;
const STORAGE_RESERVATIONS_PARTITION_ID =
  INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS];
const RESERVATION_VISIBILITY_READ_CONCURRENCY = 6;
const SETTLED_STATUS_FULFILLED = 'fulfilled';
const SETTLED_STATUS_REJECTED = 'rejected';
const UNKNOWN_RESERVATION_ERROR = 'unknown';
const NO_STORAGE_RESERVATIONS_POSITION = Object.freeze({
  partitionId: STORAGE_RESERVATIONS_PARTITION_ID,
  index: 0,
  term: 0,
});

function isLocalStorageReservationsLeader(service) {
  if (!service || typeof service !== 'object' || service.isShutdown === true) {
    return false;
  }
  const raftRole = service.raft?.readStatus?.()?.role;
  if (raftRole !== undefined && raftRole !== null) {
    return raftRole === RAFT_ROLE.LEADER;
  }
  if (service.isLeader === false) {
    return false;
  }
  return service.isLeader === true || service.role === RAFT_ROLE.LEADER;
}

function readNonEmptyNodeId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isActiveStorageReservationsReplicaService(service) {
  return Boolean(service) &&
    service.isShutdown !== true &&
    service.partitionId === STORAGE_RESERVATIONS_PARTITION_ID;
}

function inspectLocalStorageReservationsLeadership(partitionServices) {
  let hostedLocally = false;
  let anyLocalLeader = false;
  if (!(partitionServices instanceof Map)) {
    return {hostedLocally, anyLocalLeader};
  }
  for (const service of partitionServices.values()) {
    if (!isActiveStorageReservationsReplicaService(service)) {
      continue;
    }
    hostedLocally = true;
    if (isLocalStorageReservationsLeader(service)) {
      anyLocalLeader = true;
      break;
    }
  }
  return {hostedLocally, anyLocalLeader};
}

function isRemoteStorageReservationsLeaderCached(owner) {
  const localNodeId = readNonEmptyNodeId(owner?.nodeId);
  if (!localNodeId) {
    return false;
  }
  const partitionRow = owner?.systemTableCache?.get?.(
    SYSTEM_TABLE_NAME.PARTITIONS,
    STORAGE_RESERVATIONS_PARTITION_ID,
  );
  const leaderNodeId = readNonEmptyNodeId(partitionRow?.leader_node_id);
  return Boolean(leaderNodeId && leaderNodeId !== localNodeId);
}

/**
 * Return true when this node is known NOT to lead `storage_reservations-p1`
 * and should therefore skip periodic sweeps (without stamping the throttle
 * clock, so failover to leader sweeps immediately).
 * Production `partitionServices` Maps are keyed by `replicaId` (e.g.
 * `storage_reservations-p1-r1`), and multiple local replicas can coexist
 * during moves, so scan non-shutdown values by `service.partitionId` first
 * before consulting `TABLES.PARTITIONS` only when not hosted locally.
 * @param {Object} owner
 * @return {boolean}
 */
function shouldSkipPeriodicReservationReconcile(owner) {
  const partitionServices =
    owner?.cdcIntegrationService?.partitionServicesProvider?.();
  const localLeadership =
    inspectLocalStorageReservationsLeadership(partitionServices);
  if (localLeadership.hostedLocally) {
    return !localLeadership.anyLocalLeader;
  }
  return isRemoteStorageReservationsLeaderCached(owner);
}

/**
 * Fetch reservation operation visibility observations with bounded concurrency
 * and per-item isolation (`Promise.allSettled`): never unbounded `Promise.all`
 * and never fail-fast aborting sibling reservations on one rejected read.
 * @param {Array<Object>} rows
 * @param {Function} readVisibilityForOperation
 * @param {number} [concurrency]
 * @return {Promise<Map<string, {status: string, value?: *, reason?: *}>>}
 */
async function readReservationVisibilityObservationsBounded(
  rows,
  readVisibilityForOperation,
  concurrency = RESERVATION_VISIBILITY_READ_CONCURRENCY,
) {
  const uniqueOperationIds = [];
  const seenOperationIds = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const operationId = rows[index]?.operation_id;
    if (typeof operationId === 'string' &&
        operationId.length > 0 &&
        !seenOperationIds.has(operationId)) {
      seenOperationIds.add(operationId);
      uniqueOperationIds.push(operationId);
    }
  }
  const resultsByOperationId = new Map();
  if (uniqueOperationIds.length === 0) {
    return resultsByOperationId;
  }
  const workerCount = Math.max(
    1,
    Math.min(concurrency, uniqueOperationIds.length),
  );
  let nextIndex = 0;
  const workers = Array.from({length: workerCount}, async () => {
    while (nextIndex < uniqueOperationIds.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      const operationId = uniqueOperationIds[currentIndex];
      try {
        const value = await readVisibilityForOperation(operationId);
        resultsByOperationId.set(operationId, {
          status: SETTLED_STATUS_FULFILLED,
          value,
        });
      } catch (reason) {
        resultsByOperationId.set(operationId, {
          status: SETTLED_STATUS_REJECTED,
          reason,
        });
      }
    }
  });
  await Promise.allSettled(workers);
  return resultsByOperationId;
}

function readBoundedVisibilityOutcomeOrLogFailure(owner, row, outcomesByOp) {
  const outcome = outcomesByOp.get(row.operation_id);
  if (outcome && outcome.status === SETTLED_STATUS_FULFILLED) {
    return {ok: true, value: outcome.value};
  }
  owner.logger.warn(
    REBALANCE_COORDINATOR_LOG_MSG.RESERVATION_RELEASE_FAILED,
    {
      operationId: row.operation_id,
      reservationId: row.reservation_id,
      error: outcome?.reason?.message ||
        String(outcome?.reason || UNKNOWN_RESERVATION_ERROR),
    },
  );
  return {ok: false, value: null};
}

function buildFailedReservationAdoption(
  owner,
  operation,
  error,
  options = {},
) {
  const reservationId = `res-${operation.operationId}`;
  owner.logger.warn(
    REBALANCE_COORDINATOR_LOG_MSG.RESERVATION_CREATE_FAILED,
    {operationId: operation.operationId, reservationId, error},
  );
  return Object.freeze({
    outcome: OPERATION_RESERVATION_ATTEMPT_OUTCOME.FAILED,
    reservationId,
    error,
    authoritativeOperation: options.authoritativeOperation || null,
    authorityUnavailable:
      options.authorityUnavailable === true ||
      error ===
        STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_AUTHORITY_UNAVAILABLE ||
      error ===
        STORAGE_RESERVATION_AUTHORITY_ERROR.RESERVATION_AUTHORITY_UNAVAILABLE,
  });
}

function classifyOperationAdoptionError(owner, operation, observation) {
  if (observation?.deferredOutcome) {
    return STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_AUTHORITY_UNAVAILABLE;
  }
  const authoritativeOperation = observation?.operation || null;
  if (!authoritativeOperation) {
    return STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_ABSENT;
  }
  if (owner.isOperationTerminal(authoritativeOperation)) {
    return STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_TERMINAL;
  }
  if (!storageReservationOperationIdentityMatches(
    operation,
    authoritativeOperation,
  )) {
    return STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_MISMATCH;
  }
  return null;
}

function reconcileAuthoritativeTerminalOperation(
  owner,
  operation,
  authoritativeOperation,
) {
  if (authoritativeOperation && typeof authoritativeOperation === 'object') {
    Object.assign(operation, authoritativeOperation);
    if (
      typeof owner?.repository?.applyLocalPriorityOperationProgressRow ===
      'function'
    ) {
      owner.repository.applyLocalPriorityOperationProgressRow(
        authoritativeOperation,
      );
    }
  }
  if (typeof owner?.clearTerminalOperationRetryState === 'function') {
    owner.clearTerminalOperationRetryState(operation);
  }
}

async function observeAuthoritativeOperationObservationForReservation(
  owner,
  operation,
  options = {},
) {
  const operationObservation =
    await owner.queryAuthoritativeOperationVisibilityObservation(
      operation.operationId,
      {
        authoritativeReadMode:
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
        ownerFact: true,
        allowOwnerPersistedTransitionDeferredVisibility: false,
        requireAbsenceConfirmation: true,
        timeoutBudget: options.timeoutBudget,
      },
    );
  const error = classifyOperationAdoptionError(
    owner,
    operation,
    operationObservation,
  );
  return {
    error,
    authoritativeOperation: operationObservation?.operation || null,
  };
}

async function observeAuthoritativeOperationForReservation(
  owner,
  operation,
  options = {},
) {
  const {error} =
    await observeAuthoritativeOperationObservationForReservation(
      owner,
      operation,
      options,
    );
  return error;
}

function buildReservationRowAdoption(
  owner,
  operation,
  rows,
  options,
  authoritativeOperation = null,
) {
  const reservationId = `res-${operation.operationId}`;
  if (rows.length === 0 && options.allowConfirmedAbsentReservation === true) {
    return Object.freeze({
      outcome: OPERATION_RESERVATION_ATTEMPT_OUTCOME.FAILED,
      reservationId,
      error: STORAGE_RESERVATION_AUTHORITY_ERROR.RESERVATION_ABSENT,
      reservationAbsent: true,
    });
  }
  if (rows.length === 0) {
    return buildFailedReservationAdoption(
      owner,
      operation,
      STORAGE_RESERVATION_AUTHORITY_ERROR.RESERVATION_ABSENT,
    );
  }
  const rowMatches = rows.length === 1 &&
    activeStorageReservationMatchesOperation(rows[0], operation, {
      activeStatus: RESERVATION_STATUS.ACTIVE,
      amplificationFactor: DEFAULT_AMPLIFICATION_FACTOR,
      reasonCode: owner.getReservationReasonCode(operation.type),
      reservationId,
    });
  if (!rowMatches) {
    return buildFailedReservationAdoption(
      owner,
      operation,
      STORAGE_RESERVATION_AUTHORITY_ERROR.RESERVATION_MISMATCH,
    );
  }
  return Object.freeze({
    outcome: OPERATION_RESERVATION_ATTEMPT_OUTCOME.ALREADY_ACTIVE,
    reservationId,
    authoritativeOperation,
  });
}

async function adoptAuthoritativeReservationForOperation(
  owner,
  operation,
  options = {},
) {
  const timeoutMs = resolveControlPlaneQueryTimeoutMs({
    requestedTimeoutMs: STORAGE_RESERVATION_READ_QUERY_OPTIONS.timeoutMs,
    timeoutBudget: options.timeoutBudget,
    now: owner.timeSource ? () => owner.timeSource.now() : undefined,
  });
  const activeAnswer = await readOwnerFact(
    (tableName, sql, params, readOptions) => readAuthoritativeControlPlaneRows(
      owner.controlPlaneSystemTableGateway,
      tableName,
      sql,
      params,
      {
        ...STORAGE_RESERVATION_READ_QUERY_OPTIONS,
        ...readOptions,
        timeoutBudget: options.timeoutBudget,
      },
    ),
    {
      tableName: SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS,
      sql: SQL.SELECT_ACTIVE_RESERVATIONS_BY_OPERATION,
      params: [operation.operationId, RESERVATION_STATUS.ACTIVE],
      floor: NO_STORAGE_RESERVATIONS_POSITION,
      deadline: {timeoutMs},
      routingReadinessDimension:
        STORAGE_RESERVATION_READ_QUERY_OPTIONS.routingReadinessDimension,
    },
  );
  if (activeAnswer.state !== OWNER_FACT_STATE.READY) {
    return buildFailedReservationAdoption(
      owner,
      operation,
      activeAnswer.reason ||
        STORAGE_RESERVATION_AUTHORITY_ERROR.RESERVATION_AUTHORITY_UNAVAILABLE,
      {authorityUnavailable: true},
    );
  }
  const rows = ownerFactRows(activeAnswer);
  // Observe the operation after the awaited reservation read so a stale live
  // observation cannot authorize adoption after the operation has completed.
  const {error: operationError, authoritativeOperation} =
    await observeAuthoritativeOperationObservationForReservation(
      owner,
      operation,
      options,
    );
  if (operationError) {
    if (
      operationError === STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_TERMINAL
    ) {
      reconcileAuthoritativeTerminalOperation(
        owner,
        operation,
        authoritativeOperation,
      );
    }
    return buildFailedReservationAdoption(
      owner,
      operation,
      operationError,
      {authoritativeOperation},
    );
  }
  return buildReservationRowAdoption(
    owner,
    operation,
    rows,
    options,
    authoritativeOperation,
  );
}

export {
  RESERVATION_VISIBILITY_READ_CONCURRENCY,
  adoptAuthoritativeReservationForOperation,
  buildFailedReservationAdoption,
  observeAuthoritativeOperationForReservation,
  readBoundedVisibilityOutcomeOrLogFailure,
  readReservationVisibilityObservationsBounded,
  shouldSkipPeriodicReservationReconcile,
};

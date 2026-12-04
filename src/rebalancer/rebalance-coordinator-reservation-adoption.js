import {
  INITIAL_PARTITION_IDS,
} from '../bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {readStateField} from '../utils/state-field-read.js';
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
const NO_STORAGE_RESERVATIONS_POSITION = Object.freeze({
  partitionId: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS],
  index: 0,
  term: 0,
});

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

function buildReservationRowAdoption(owner, operation, rows, options) {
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
  return buildReservationRowAdoption(owner, operation, rows, options);
}

function isHostedStorageReservationLeader(service) {
  const role = readStateField(service.raft?.readStatus?.()?.role, service.role);
  return role === RAFT_ROLE.LEADER;
}

function shouldSkipPeriodicReservationReconcile(owner) {
  const services = owner?.cdcIntegrationService?.partitionServicesProvider?.();
  if (!(services instanceof Map) || services.size === 0) return false;
  const partitionId = INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS];
  let hostedLocally = false;
  for (const service of services.values()) {
    if (!service || service.partitionId !== partitionId || service.isShutdown) continue;
    hostedLocally = true;
    if (isHostedStorageReservationLeader(service)) return false;
  }
  return hostedLocally;
}

export {
  adoptAuthoritativeReservationForOperation,
  buildFailedReservationAdoption,
  observeAuthoritativeOperationForReservation,
  shouldSkipPeriodicReservationReconcile,
};

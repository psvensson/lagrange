// Authoritative SERVICES guard before admitting a fresh FOUND on an UNFOUNDED
// partition: prevents minting doomed generations over un-removed SERVICES rows
// that target ReplicaHandlers will refuse with GENESIS_REFUSED_GROUP_EXISTS.
import {OWNER_FACT_STATE} from '../control-plane/control-plane-owner-fact-read.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../control-plane/control-plane-readiness-constants.js';
import {buildControlPlaneQueryOptions} from '../control-plane/timeout-budget.js';
import {
  FOUNDING_STATE,
  censusRowOf,
  isFoundingRefusalAdoptable,
  readFoundingAnswer,
} from '../partition/partition-placement-admission-decision.js';
import {
  PLACEMENT_OUTCOME,
  PLACEMENT_REFUSAL,
} from '../rebalancer/replica-placement-owner-constants.js';
import {
  ownerFactEntityServiceRows,
  readEntityServiceRowsOwnerFact,
} from '../rebalancer/entity-service-row-read.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';

const {QUERY_ERROR_CODE, SERVICE_TYPE} = SQL_QUERY_ENGINE_SHARED;
const PLACEMENT_FOUND_REFUSED_CODE = 'PLACEMENT_FOUND_REFUSED';
const SERVICE_ID_LIST_SEPARATOR = ', ';
const FOUNDING_SERVICES_QUERY_OPTIONS = Object.freeze({
  ...buildControlPlaneQueryOptions(),
  routingReadinessDimension:
    CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
});

// A live generation this attempt may not adopt (a competing or partial set) defers the attempt and
// names its live operations. It clears when those rows leave the live census (a FAILED step) or
// when the existing routable replicas already meet the minimum (the partition needs no FOUND). An
// ACTIVE generation never leaves the census, so an unservable one holds the deferral without bound
// (the declared out-of-scope class), unless the partition already serves its routable minimum.
// Every other refusal keeps its code and meaning.
function isUnadoptableFoundingRefusal(result, foundingIntentId) {
  return result?.outcome === PLACEMENT_OUTCOME.REFUSED &&
    result.reason === PLACEMENT_REFUSAL.ALREADY_FOUNDED &&
    !isFoundingRefusalAdoptable(result, foundingIntentId);
}

function throwFoundingPlacementError(partitionId, answer, result, foundingIntentId) {
  const failureCode = result?.reason || PLACEMENT_FOUND_REFUSED_CODE;
  const unadoptable = isUnadoptableFoundingRefusal(result, foundingIntentId);
  const liveIds = unadoptable && Array.isArray(result.operationIds) ? [...result.operationIds] : [];
  const liveSuffix = unadoptable ? ` (live founders ${liveIds})` : '';
  const error = new Error(
    `Founding placement admission refused for ${partitionId}: ${failureCode}${liveSuffix}`);
  error.code = failureCode;
  error.failureCode = failureCode;
  error.entryId = answer?.entryId || null;
  error.placementResult = result || null;
  error.admissionAnswer = answer || null;
  if (unadoptable) {
    error.retryable = true;
    error.deferRetry = true;
    error.operationIds = liveIds;
  }
  throw error;
}

function buildFoundingServicesDeferralError(message, details = {}) {
  const error = new Error(message);
  error.code = QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE;
  error.retryable = true;
  error.deferRetry = true;
  if (typeof details.reason === 'string' && details.reason.length > 0) {
    error.reasonCode = details.reason;
  }
  if (Number.isSafeInteger(details.retryAfterMs) && details.retryAfterMs > 0) {
    error.retryAfterMs = details.retryAfterMs;
  }
  if (Array.isArray(details.blockingServiceIds) && details.blockingServiceIds.length > 0) {
    error.blockingServiceIds = Object.freeze([...details.blockingServiceIds]);
  }
  if (Array.isArray(details.operationIds) && details.operationIds.length > 0) {
    error.operationIds = Object.freeze([...details.operationIds]);
  }
  return error;
}

function priorFounderOperationIdsOf(censusRows) {
  return censusRows.filter((row) => row.founder).map((row) => row.operationId);
}

/**
 * Verify via the authoritative SERVICES owner fact that an UNFOUNDED partition
 * has no non-REMOVED partition service rows awaiting failed-create cleanup.
 * @param {Object} input - {partitionId, coordinator, priorFounderOperationIds}.
 * @return {Promise<void>}
 */
async function assertUnfoundedPartitionServicesClear({
  partitionId,
  coordinator,
  priorFounderOperationIds = [],
}) {
  const gateway = coordinator?.controlPlaneSystemTableGateway;
  if (!gateway) {
    return;
  }
  const identity = {
    entityType: SERVICE_TYPE.PARTITION,
    entityId: partitionId,
  };
  const fact = await readEntityServiceRowsOwnerFact(
    gateway,
    identity,
    FOUNDING_SERVICES_QUERY_OPTIONS,
  );
  if (fact.state !== OWNER_FACT_STATE.READY) {
    throw buildFoundingServicesDeferralError(
      `Founding deferred for ${partitionId}: authoritative SERVICES unavailable (${fact.reason})`,
      {
        reason: fact.reason,
        retryAfterMs: fact.retryAfterMs,
        operationIds: priorFounderOperationIds,
      },
    );
  }
  const blockingRows = ownerFactEntityServiceRows(fact, identity)
    .filter((row) => readLowerStateField(row.status) !== ReplicaStatus.REMOVED);
  if (blockingRows.length > 0) {
    const blockingServiceIds = blockingRows
      .map((row) => row.service_id)
      .filter((serviceId) => typeof serviceId === 'string' && serviceId.length > 0);
    const label = blockingServiceIds.length > 0 ?
      blockingServiceIds.join(SERVICE_ID_LIST_SEPARATOR) :
      `${blockingRows.length} row(s)`;
    throw buildFoundingServicesDeferralError(
      `Founding deferred for ${partitionId}: awaiting cleanup of non-removed services (${label})`,
      {
        blockingServiceIds,
        operationIds: priorFounderOperationIds,
      },
    );
  }
}

/**
 * Re-check the authoritative ledger founding answer and SERVICES inventory
 * right before submitting FOUND (closes stale-precheck windows such as W5).
 * @param {Object} input - {partitionId, foundingIntentId, coordinator}.
 * @return {Promise<void>}
 */
async function assertUnfoundedPartitionClearBeforeFounding({
  partitionId,
  foundingIntentId,
  coordinator,
}) {
  const repository = coordinator?.repository;
  if (!repository || !coordinator?.controlPlaneSystemTableGateway) {
    return;
  }
  const rows = await repository.readRequiredEntityOperationRows(
    SERVICE_TYPE.PARTITION,
    partitionId,
  );
  const censusRows = rows.map(censusRowOf);
  const answer = readFoundingAnswer(censusRows, {
    partitionId,
    entityType: SERVICE_TYPE.PARTITION,
    entityId: partitionId,
    foundingIntentId,
  });
  if (answer.state !== FOUNDING_STATE.UNFOUNDED) {
    return;
  }
  await assertUnfoundedPartitionServicesClear({
    partitionId,
    coordinator,
    priorFounderOperationIds: priorFounderOperationIdsOf(censusRows),
  });
}

export {
  assertUnfoundedPartitionClearBeforeFounding,
  assertUnfoundedPartitionServicesClear,
  isUnadoptableFoundingRefusal,
  priorFounderOperationIdsOf,
  throwFoundingPlacementError,
};

/**
 * Canonical contract owner for single-shard ephemeral Call Cell reduce fusion:
 * wire mode/status vocabularies, wire spec and delivery validation, canonical
 * partial admission + paged-outcome gating before guest reduce entry, SHA-256
 * resolved-partials digest, and fail-closed fused result consumption (R01, R08, R11).
 */

import {createHash} from 'node:crypto';
import {
  PARTIAL_CODEC_ERROR_CODE,
  encodeCanonicalPartialValue,
} from './call-canonical-partial-codec.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  createCallRoutingFailure,
  normalizeCallComponentResult,
  normalizeEmittedPartialEntriesWithCanonicalWire,
  parseCallInvocationIdentity,
} from './call-cell-routing-contract.js';
import {
  parsePagedComponentOutcome,
  resolvePagedSlotLimits,
} from './call-shard-paged-execution.js';
import {
  CALL_CELL_REDUCE_INCOMPLETE_REASON,
} from '../runtime/call-cell-reduce-coordinator.js';
import {
  PARTIAL_ENTRY_SHAPE,
  admitAndOrderContributions,
  buildAdmittedContribution,
  encodeResolvedPartialsForReduce,
  entryAdmissionFailureReason,
  isAuthenticAdmittedMetadata,
  normalizeEntryGroupKey,
  serializeCanonicalPartialEntries,
} from '../runtime/call-cell-reduce-partial-admission.js';

const CALL_CELL_REDUCE_MODE = Object.freeze({
  FUSED_SINGLE_SHARD: 'fused_single_shard',
  SEPARATE: 'separate',
});

const CALL_CELL_FUSED_REDUCE_STATUS = Object.freeze({
  COMPLETED: 'completed',
  DEFERRED_NON_FINAL_PAGE: 'deferred_non_final_page',
});

const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const BYTE_ENCODING = 'utf8';
const RUN_EXPORT_NAME = 'run';
const DEFAULT_FUSED_PARTIAL_BYTE_LIMIT = 16777216;
const DEFAULT_SINGLE_SHARD_SLOT_ID = 1;
const MIN_POSITIVE_INTEGER = 1;
const EMPTY_JSON_OBJECT = '{}';

const FUSED_REDUCE_MESSAGE = Object.freeze({
  DIGEST_MISMATCH:
    'Call Cell fused reduce inputPartialsDigest does not match resolved partials',
  INVALID_DELIVERY:
    'Call Cell fused reduce delivery outcome is missing or malformed',
  INVALID_SPEC:
    'Call Cell fusedReduce wire specification is invalid',
  PARTIAL_ADMISSION_FAILED:
    'Call Cell fused reduce partial admission refused before guest reduce',
  PARTIAL_UNBOUNDED:
    'Call Cell fused reduce partials exceeded declared partial count or byte limit',
  PREMATURE_DEFER:
    'Call Cell fused reduce returned deferred_non_final_page on a final or non-paged turn',
  REPLICA_MISMATCH:
    'Call Cell fused reduce executed on a replica that does not match the shard replica',
  UNEXPECTED_COMPLETED_ON_NON_FINAL:
    'Call Cell fused reduce must return deferred_non_final_page when pageMeta.hasMore is true',
});

const OVERFLOW_CODEC_CODES = Object.freeze(new Set([
  PARTIAL_CODEC_ERROR_CODE.BYTE_OVERFLOW,
  PARTIAL_CODEC_ERROR_CODE.DEPTH_OVERFLOW,
  PARTIAL_CODEC_ERROR_CODE.ELEMENT_COUNT_OVERFLOW,
]));

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= MIN_POSITIVE_INTEGER;
}

function markPreserveReplicaStateOnError(error) {
  if (error instanceof CallCellRoutingError) {
    error.invoked = true;
    error.preserveReplicaState = true;
  }
  return error;
}

function createFusedInvalidResultFailure(message, cause = undefined) {
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.INVALID_COMPONENT_RESULT,
    message,
    {
      ...(cause !== undefined ? {cause} : {}),
      classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      invoked: true,
    },
  );
}

function createFusedReduceIncompleteFailure(reason, message, options = {}) {
  const error = createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE,
    message,
    {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      invoked: options.invoked === true,
      preserveReplicaState: options.preserveReplicaState === true,
    },
  );
  error.reason = reason;
  return error;
}

function normalizeFusedComponentResult(value, {preserveReplicaState = false} = {}) {
  try {
    return normalizeCallComponentResult(value);
  } catch (error) {
    if (error instanceof CallCellRoutingError) {
      error.invoked = true;
      if (preserveReplicaState) error.preserveReplicaState = true;
    }
    throw error;
  }
}

function buildFusedReduceWireSpec({pagedLimits, partialByteLimit, partialLimit} = {}) {
  return Object.freeze({
    mode: CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD,
    ...(pagedLimits !== undefined ? {pagedLimits: Object.freeze({...pagedLimits})} : {}),
    ...(partialByteLimit !== undefined ? {partialByteLimit} : {}),
    ...(partialLimit !== undefined ? {partialLimit} : {}),
  });
}

function validateOptionalPagedLimits(pagedLimits) {
  if (pagedLimits === undefined) return undefined;
  if (!isPlainRecord(pagedLimits)) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      FUSED_REDUCE_MESSAGE.INVALID_SPEC,
    );
  }
  if (pagedLimits.maxStateBytes !== undefined &&
      !isPositiveSafeInteger(pagedLimits.maxStateBytes)) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      FUSED_REDUCE_MESSAGE.INVALID_SPEC,
    );
  }
  return Object.freeze({...pagedLimits});
}

function assertOptionalPositiveLimit(value) {
  if (value !== undefined && !isPositiveSafeInteger(value)) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      FUSED_REDUCE_MESSAGE.INVALID_SPEC,
    );
  }
}

function buildValidatedFusedReduceSpec(fusedReduce, pagedLimits) {
  const spec = {mode: CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD};
  if (pagedLimits !== undefined) spec.pagedLimits = pagedLimits;
  if (fusedReduce.partialByteLimit !== undefined) {
    spec.partialByteLimit = fusedReduce.partialByteLimit;
  }
  if (fusedReduce.partialLimit !== undefined) {
    spec.partialLimit = fusedReduce.partialLimit;
  }
  return Object.freeze(spec);
}

function validateFusedReduceWireSpec(fusedReduce, exportName = RUN_EXPORT_NAME) {
  if (fusedReduce === undefined) return null;
  if (exportName !== RUN_EXPORT_NAME ||
      !isPlainRecord(fusedReduce) ||
      fusedReduce.mode !== CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      FUSED_REDUCE_MESSAGE.INVALID_SPEC,
    );
  }
  assertOptionalPositiveLimit(fusedReduce.partialLimit);
  assertOptionalPositiveLimit(fusedReduce.partialByteLimit);
  const pagedLimits = validateOptionalPagedLimits(fusedReduce.pagedLimits);
  return buildValidatedFusedReduceSpec(fusedReduce, pagedLimits);
}

function validateFusedReduceDeliveryOutcome(fusedReduce, pageMeta = null) {
  if (!isPlainRecord(fusedReduce)) {
    throw createFusedInvalidResultFailure(FUSED_REDUCE_MESSAGE.INVALID_DELIVERY);
  }
  if (pageMeta?.hasMore === true) {
    if (fusedReduce.status !== CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE) {
      throw createFusedInvalidResultFailure(
        FUSED_REDUCE_MESSAGE.UNEXPECTED_COMPLETED_ON_NON_FINAL,
      );
    }
    return Object.freeze({
      status: CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE,
    });
  }
  if (fusedReduce.status === CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE) {
    throw createFusedInvalidResultFailure(FUSED_REDUCE_MESSAGE.PREMATURE_DEFER);
  }
  if (fusedReduce.status !== CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED ||
      !isNonEmptyString(fusedReduce.inputPartialsDigest) ||
      !isNonEmptyString(fusedReduce.replicaId)) {
    throw createFusedInvalidResultFailure(FUSED_REDUCE_MESSAGE.INVALID_DELIVERY);
  }
  const componentResult = normalizeFusedComponentResult(fusedReduce.componentResult);
  return Object.freeze({
    componentResult,
    inputPartialsDigest: fusedReduce.inputPartialsDigest,
    replicaId: fusedReduce.replicaId,
    status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
  });
}

function computeResolvedPartialsDigest(partials, admittedMetadata = null) {
  const trustedMeta = isAuthenticAdmittedMetadata(admittedMetadata, partials) ?
    admittedMetadata :
    null;
  const canonicalPayload = trustedMeta ?
    serializeCanonicalPartialEntries(
      trustedMeta.orderedContributions,
      trustedMeta.canonicalValueJsons,
    ).partialJson :
    encodeCanonicalPartialValue(
      partials.map(([groupKey, aggValue]) => ({aggValue, groupKey})),
    );
  return createHash(HASH_ALGORITHM)
    .update(canonicalPayload, BYTE_ENCODING)
    .digest(HASH_ENCODING);
}

function buildSingleShardContributions(entries, canonicalValueJsons, slotId) {
  const row = {slot_id: slotId};
  const contributions = [];
  for (let ordinal = 0; ordinal < entries.length; ordinal += 1) {
    const entry = entries[ordinal];
    const failureReason = entryAdmissionFailureReason(
      entry, undefined, CALL_CELL_REDUCE_INCOMPLETE_REASON,
    );
    if (failureReason !== null) {
      throw createFusedReduceIncompleteFailure(
        failureReason,
        `${FUSED_REDUCE_MESSAGE.PARTIAL_ADMISSION_FAILED} (${failureReason})`,
        {invoked: true, preserveReplicaState: true},
      );
    }
    const groupKey = normalizeEntryGroupKey(entry[PARTIAL_ENTRY_SHAPE.KEY_FIELD]);
    contributions.push(buildAdmittedContribution(
      entry,
      row,
      ordinal,
      groupKey,
      entry[PARTIAL_ENTRY_SHAPE.VALUE_FIELD],
      canonicalValueJsons[ordinal],
    ));
  }
  return {contributions, row};
}

const ADMIT_PARTIAL_INCOMPLETE_REASONS = new Set([
  CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
  CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
  CALL_CELL_REDUCE_INCOMPLETE_REASON.SHARD_OVERLAP,
  CALL_CELL_REDUCE_INCOMPLETE_REASON.STALE_DELIVERY,
]);

function resolvePositiveLimitOrDefault(explicitLimit, defaultLimit) {
  return isPositiveSafeInteger(explicitLimit) ? explicitLimit : defaultLimit;
}

function resolveErrorMessageOrDefault(error, defaultMessage) {
  const text = error?.message;
  return typeof text === 'string' && text.length > 0 ? text : defaultMessage;
}

function encodeNormalizedEntriesOrThrow(entries, canonicalValueJsons) {
  try {
    return serializeCanonicalPartialEntries(entries, canonicalValueJsons);
  } catch (error) {
    if (OVERFLOW_CODEC_CODES.has(error?.code)) {
      throw createFusedReduceIncompleteFailure(
        CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
        `${FUSED_REDUCE_MESSAGE.PARTIAL_UNBOUNDED}: ${error.message}`,
        {invoked: true, preserveReplicaState: true},
      );
    }
    const failure = createFusedInvalidResultFailure(
      resolveErrorMessageOrDefault(error, FUSED_REDUCE_MESSAGE.PARTIAL_ADMISSION_FAILED),
      error,
    );
    failure.preserveReplicaState = true;
    throw failure;
  }
}

function rethrowAdmitContributionsError(error) {
  const reason = error?.message;
  if (ADMIT_PARTIAL_INCOMPLETE_REASONS.has(reason)) {
    throw createFusedReduceIncompleteFailure(
      reason,
      `${FUSED_REDUCE_MESSAGE.PARTIAL_ADMISSION_FAILED} (${reason})`,
      {invoked: true, preserveReplicaState: true},
    );
  }
  throw error;
}

function normalizeFormattedPartialsOrThrow(formattedPartials, invocationId, partitionId, slotId) {
  try {
    return normalizeEmittedPartialEntriesWithCanonicalWire(formattedPartials, {
      invocationId,
      shardId: partitionId,
      slotId,
    });
  } catch (error) {
    throw markPreserveReplicaStateOnError(error);
  }
}

function admitSingleShardPartials({
  formattedPartials,
  invocationId,
  partitionId,
  spec,
}) {
  const {baseInvocationId, slotOrdinal} = parseCallInvocationIdentity(invocationId);
  const slotId = slotOrdinal > 0 ? slotOrdinal : DEFAULT_SINGLE_SHARD_SLOT_ID;
  const {canonicalValueJsons, entries} = normalizeFormattedPartialsOrThrow(
    formattedPartials, baseInvocationId, partitionId, slotId,
  );
  const {byteLength, partialJson} = encodeNormalizedEntriesOrThrow(
    entries, canonicalValueJsons,
  );
  const byteLimit = resolvePositiveLimitOrDefault(
    spec?.partialByteLimit, DEFAULT_FUSED_PARTIAL_BYTE_LIMIT,
  );
  if (byteLength > byteLimit) {
    throw createFusedReduceIncompleteFailure(
      CALL_CELL_REDUCE_INCOMPLETE_REASON.PARTIAL_UNBOUNDED,
      FUSED_REDUCE_MESSAGE.PARTIAL_UNBOUNDED,
      {invoked: true, preserveReplicaState: true},
    );
  }
  const {contributions, row} = buildSingleShardContributions(
    entries, canonicalValueJsons, slotId,
  );
  const countLimit = resolvePositiveLimitOrDefault(
    spec?.partialLimit, Number.MAX_SAFE_INTEGER,
  );
  try {
    const admitted = admitAndOrderContributions(
      [{partial: {contributions}, row}],
      countLimit,
      CALL_CELL_REDUCE_INCOMPLETE_REASON,
    );
    return {
      admittedMetadata: admitted.admittedMetadata,
      partialJson,
      partials: admitted.partials,
    };
  } catch (error) {
    rethrowAdmitContributionsError(error);
  }
}

function validateRunOutcomeForFusedReduce(rawRunResult, pageMeta, route, spec) {
  if (pageMeta) {
    const maxStateBytes = resolvePositiveLimitOrDefault(
      spec?.pagedLimits?.maxStateBytes,
      resolvePagedSlotLimits({}).maxStateBytes,
    );
    try {
      parsePagedComponentOutcome(rawRunResult, route?.stateSchema, maxStateBytes);
    } catch (error) {
      throw markPreserveReplicaStateOnError(error);
    }
  }
  return normalizeFusedComponentResult(rawRunResult, {preserveReplicaState: true});
}

function prepareFusedReduceInputs({
  formattedPartials,
  invocationId,
  pageMeta = null,
  partitionId = null,
  rawRunResult,
  route,
  spec,
  userArgumentsJson = EMPTY_JSON_OBJECT,
}) {
  validateRunOutcomeForFusedReduce(rawRunResult, pageMeta, route, spec);
  const {admittedMetadata, partialJson, partials} = admitSingleShardPartials({
    formattedPartials,
    invocationId,
    partitionId,
    spec,
  });
  const inputPartialsDigest = createHash(HASH_ALGORITHM)
    .update(partialJson, BYTE_ENCODING)
    .digest(HASH_ENCODING);
  const encodedPartials = encodeResolvedPartialsForReduce(partials, admittedMetadata);
  const args = typeof route?.handlerId === 'string' ?
    [route.handlerId, encodedPartials, userArgumentsJson] :
    [encodedPartials, userArgumentsJson];
  return Object.freeze({
    args,
    encodedPartials,
    inputPartialsDigest,
    partials,
    replicaId: route?.replicaId ?? null,
  });
}

function consumeVerifiedFusedReduceResult({
  admittedMetadata = null,
  fusedReduce,
  partials,
  shardReplicaId,
}) {
  if (!isPlainRecord(fusedReduce) ||
      fusedReduce.status !== CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED ||
      !isNonEmptyString(fusedReduce.replicaId) ||
      !isNonEmptyString(fusedReduce.inputPartialsDigest)) {
    throw createFusedInvalidResultFailure(FUSED_REDUCE_MESSAGE.INVALID_DELIVERY);
  }
  if (fusedReduce.replicaId !== shardReplicaId) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      FUSED_REDUCE_MESSAGE.REPLICA_MISMATCH,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        invoked: true,
      },
    );
  }
  const expectedDigest = computeResolvedPartialsDigest(partials, admittedMetadata);
  if (fusedReduce.inputPartialsDigest !== expectedDigest) {
    throw createFusedReduceIncompleteFailure(
      CALL_CELL_REDUCE_INCOMPLETE_REASON.DELIVERY_CONFLICT,
      FUSED_REDUCE_MESSAGE.DIGEST_MISMATCH,
      {invoked: true},
    );
  }
  return normalizeFusedComponentResult(fusedReduce.componentResult);
}

export {
  CALL_CELL_FUSED_REDUCE_STATUS,
  CALL_CELL_REDUCE_MODE,
  buildFusedReduceWireSpec,
  computeResolvedPartialsDigest,
  consumeVerifiedFusedReduceResult,
  normalizeFusedComponentResult,
  prepareFusedReduceInputs,
  validateFusedReduceDeliveryOutcome,
  validateFusedReduceWireSpec,
};

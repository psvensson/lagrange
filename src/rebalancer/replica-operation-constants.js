/**
 * Replica operation message schema constants.
 */

import {FIELD, MESSAGE_TYPE, WORKFLOW_STEP} from '../constants/index.js';
import {COMMITTED_MEMBERSHIP_STAMP_KIND} from
  '../raft/raft-committed-membership-constants.js';
import {OPERATION_METADATA_KEY, OperationType} from './replica-operation-progress.js';

const ReplicaOperationMessageType = Object.freeze({
  CREATE_REPLICA: MESSAGE_TYPE.CREATE_REPLICA,
  REMOVE_REPLICA: MESSAGE_TYPE.REMOVE_REPLICA,
  STEP_DOWN_REPLICA: MESSAGE_TYPE.STEP_DOWN_REPLICA,
  // The REPLACE owner's reads and proposals through the witness (target)
  // replica's handler (quest replace-source-removal-owner, amendment-1
  // step 3): its committed configuration and leadership, and a REMOVE_PEER
  // of the source through its port.
  READ_REPLICA_MEMBERSHIP: MESSAGE_TYPE.READ_REPLICA_MEMBERSHIP,
  RETIRE_REPLICA_PEER: MESSAGE_TYPE.RETIRE_REPLICA_PEER,
  // The creation owner's read of a partition's committed configuration,
  // answered by the node hosting its leader (owner decision O1, committed-
  // read amendment 1, section 3.1).
  READ_COMMITTED_MEMBERSHIP: MESSAGE_TYPE.READ_COMMITTED_MEMBERSHIP,
  CLAIM_FAILED_CREATE_CLEANUP: MESSAGE_TYPE.CLAIM_FAILED_CREATE_CLEANUP,
  EVALUATE_LEARNER_CATCH_UP: 'EVALUATE_LEARNER_CATCH_UP',
  PROPOSE_GROWTH_PROMOTE: 'PROPOSE_GROWTH_PROMOTE',
  WITHDRAW_PROMOTION: 'WITHDRAW_PROMOTION',
  REMOVE_LEARNER: 'REMOVE_LEARNER',
  MATERIALIZE_RECOVERY_LEARNER: 'MATERIALIZE_RECOVERY_LEARNER',
  OBSERVE_RECOVERY_LEARNER: 'OBSERVE_RECOVERY_LEARNER',
});

const ReplicaOperationReason = Object.freeze({
  REPLACE_SOURCE_LEADER_HANDOFF: 'replace_source_leader_handoff',
  REPLACE_TARGET_LEADER_ELECTION: 'replace_target_leader_election',
  REPLACE_SOURCE_REMOVAL: 'replace_source_removal',
});

// What delivering a request to the REPLACE witness replica produced: the
// handler's answer, no witness identity to address, or a transport failure
// (whose reason is the error's own message).
const ReplaceWitnessDeliveryOutcome = Object.freeze({
  DELIVERED: 'witness_delivered',
  DELIVERY_DEFERRED: 'witness_delivery_deferred',
  IDENTITY_UNAVAILABLE: 'witness_identity_unavailable',
  DELIVERY_FAILED: 'witness_delivery_failed',
});

// How an owner's copy of an operation was obtained (BR12): a deferred
// authoritative read hands the owner its previous snapshot, which may be
// behind the durable row and is never grounds for an effect.
const ReplicaOperationVisibilityClass = Object.freeze({
  DEFERRED_SNAPSHOT: 'deferred_snapshot',
});

const ReplicaOperationField = Object.freeze({
  TYPE: FIELD.TYPE,
  MEMBERSHIP_PUBLICATION_EPOCH: 'membershipPublicationEpoch',
  OPERATION_ID: FIELD.OPERATION_ID,
  OPERATION_TYPE: FIELD.OPERATION_TYPE,
  PARTITION_ID: FIELD.PARTITION_ID,
  REPLICA_ID: FIELD.REPLICA_ID,
  REPLICA_STATUS: 'replicaStatus',
  REPLICA_IDS: FIELD.REPLICA_IDS,
  PEER_ADDRESSES: FIELD.PEER_ADDRESSES,
  BOOTSTRAP_TABLE_METADATA: FIELD.BOOTSTRAP_TABLE_METADATA,
  BOOTSTRAP_PARTITION_METADATA: FIELD.BOOTSTRAP_PARTITION_METADATA,
  BOOTSTRAP_MEMBERSHIP: FIELD.BOOTSTRAP_MEMBERSHIP,
  SOURCE_NODE_ID: FIELD.SOURCE_NODE_ID,
  ENTITY_TYPE: FIELD.ENTITY_TYPE,
  ENTITY_ID: FIELD.ENTITY_ID,
  REASON: FIELD.REASON,
  SOURCE_REPLICA_ID: 'sourceReplicaId',
  // Exact authoritative FAILED lifecycle generation which authorized a
  // failed-create target cleanup. It is a precondition carried to the
  // lifecycle owner; the value never authorizes a mutation by itself.
  FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION:
    'failedCreateTargetLifecyclePrecondition',
  // Durable late-CREATE admission binding carried by the workflow owner to
  // the partition handler. The handler CASes the same replica_operations row
  // before any lifecycle or physical CREATE effect.
  CREATE_ADMISSION_TOKEN: 'createAdmissionToken',
  CREATE_ADMISSION_WORKFLOW_UPDATED_AT:
    'createAdmissionWorkflowUpdatedAt',
  CREATE_ADMISSION_ATTEMPT_TOKEN: 'createAdmissionAttemptToken',
  CREATE_ADMISSION_ATTEMPT_SEQ: 'createAdmissionAttemptSeq',
  // A message-group CREATE's join route (kind, group, target, peer). The
  // handler binds it to the recorded learner identity; it is never evidence.
  MESSAGE_GROUP_JOIN_PACKAGE: 'messageGroupJoinPackage',
  // A REPLACE handoff attempt's sequence, echoed by the handler so a late
  // answer of an earlier attempt is dropped.
  ATTEMPT_SEQ: 'attemptSeq',
  MEMBERSHIP: 'membership',
  // Exact historical learner query; never a proposal or CREATE capability.
  MEMBERSHIP_QUERY: 'membershipQuery',
  // In-memory only (never persisted): ReplicaOperationVisibilityClass.
  VISIBILITY_CLASS: 'visibilityClass',
  PROPOSAL: 'proposal',
  LEARNER_RETIREMENT: 'learnerRetirement',
  VOTER_RETIREMENT: 'voterRetirement',
  LEARNER_RETIREMENT_SCOPE: 'learnerRetirementScope',
  LEARNER_RETIREMENT_CUSTODY: 'learnerRetirementCustody',
  // A REMOVE that retires its replica's whole group as a unit carries the
  // workflow's evidence (partition/group-retirement-evidence.js).
  GROUP_RETIREMENT: 'groupRetirement',
  // A committed-membership read's purpose when it is not a bootstrap read
  // (COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT only).
  READ_PURPOSE: 'readPurpose',
  PROMOTE_REPLICA_IDS: 'promoteReplicaIds',
  EXPECTED_BASE_CONFIG: 'expectedBaseConfig',
  CATCH_UP: 'catchUp',
});

const ReplicaOperationResponseStatus = Object.freeze({
  INITIATED: 'initiated',
  ALREADY_EXISTS: 'already_exists',
  IN_PROGRESS: 'in_progress',
  NOT_FOUND: 'not_found',
  COMPLETED: 'completed',
  ERROR: 'error',
});

const REMOVE_DISPATCH_RECEIPT_STATUSES = new Set([
  ReplicaOperationResponseStatus.INITIATED,
  ReplicaOperationResponseStatus.IN_PROGRESS,
  ReplicaOperationResponseStatus.ALREADY_EXISTS,
  ReplicaOperationResponseStatus.COMPLETED,
  ReplicaOperationResponseStatus.NOT_FOUND,
]);

// The source accepted removal, has work in progress, or already satisfied
// the stop request. The workflow still needs its own completion authority.
function isRemoveDispatchReceipt(answer) {
  return REMOVE_DISPATCH_RECEIPT_STATUSES.has(answer?.status);
}

// A replica-operation answer that completed: COMPLETED without an error text.
// A completed status carrying an error is not a completion; this is the
// answer's own rule, never a transport decision (design finding F-C).
function isCompletedReplicaOperationAnswer(answer) {
  return answer?.status === ReplicaOperationResponseStatus.COMPLETED &&
    !(typeof answer.error === 'string' && answer.error.length > 0);
}

// A founding create: an ADD that opens a new group from the GENESIS stamp the
// initial provisioner (or the seed) wrote. Every other partition ADD carries
// the creation owner's COMMITTED stamp, so the stamp's kind, not its
// presence, names a founding create. The stamp is read as carried on the
// record, never re-derived.
function isGenesisFoundingCreateOperation(operation) {
  return operation?.type === OperationType.ADD &&
    operation[ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]?.kind ===
      COMMITTED_MEMBERSHIP_STAMP_KIND.GENESIS;
}

const LEARNER_MEMBERSHIP_CLEARED_REASON = 'placement_learner_membership_cleared';

const BOOTSTRAP_ENRICHED_FIRST_STEP_KEYS = Object.freeze(new Set([
  OPERATION_METADATA_KEY.REPLICA_IDS,
  OPERATION_METADATA_KEY.PEER_ADDRESSES,
  OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP,
]));

const LEARNER_RETIREMENT_OUTCOME = Object.freeze({
  NOT_APPLICABLE: 'not_applicable',
  DEFERRED: 'learner_membership_deferred',
  SUPERSEDED: 'learner_retirement_superseded',
  CLEARED: 'learner_membership_cleared',
  CLEANUP_OWNED: 'learner_membership_cleared_cleanup_owned',
  INTENT_UNSCOPED: 'placement_remove_intent_unscoped',
});

// Static schema/table fields consumed by ReplicaHandler when bootstrapping a
// partition replica before CDC metadata visibility. Transition columns
// (partition_transition_metadata, pending_partition_version,
// partition_transition_state, partition_transition_generation) are volatile
// workflow blobs (~20 KB during splits) and must never enter replica_operations.
const BOOTSTRAP_TABLE_METADATA_FIELDS = Object.freeze([
  'table_id',
  'table_name',
  'schema_definition',
  'partition_key',
  'table_policies',
  'active_partition_version',
  'created_at',
  'updated_at',
]);

/**
 * Project a tables row down to the static schema/table metadata fields that
 * ReplicaHandler consumes during initial partition bootstrap, excluding
 * volatile split/merge transition blobs such as partition_transition_metadata.
 *
 * @param {Object|null|undefined} tableRow - Raw tables row or metadata object.
 * @return {Object|null} Projected static table metadata, or null if empty.
 */
function pickBootstrapTableMetadataFields(tableRow) {
  if (!tableRow || typeof tableRow !== 'object' || Array.isArray(tableRow)) {
    return null;
  }
  const projected = {};
  for (const field of BOOTSTRAP_TABLE_METADATA_FIELDS) {
    if (Object.hasOwn(tableRow, field) && tableRow[field] !== undefined) {
      projected[field] = tableRow[field];
    }
  }
  return Object.keys(projected).length > 0 ? projected : null;
}

const TRANSIENT_TERMINAL_STEPS_HISTORY_KEYS = Object.freeze([
  OPERATION_METADATA_KEY.BOOTSTRAP_TABLE_METADATA,
  OPERATION_METADATA_KEY.BOOTSTRAP_PARTITION_METADATA,
  OPERATION_METADATA_KEY.PEER_ADDRESSES,
]);
const TRANSIENT_TERMINAL_OPERATION_FIELDS = Object.freeze([
  ReplicaOperationField.BOOTSTRAP_TABLE_METADATA,
  ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA,
  ReplicaOperationField.PEER_ADDRESSES,
]);

/**
 * Strip transient bootstrap delivery blobs (bootstrapTableMetadata,
 * bootstrapPartitionMetadata, peerAddresses) and superseded readinessSnapshot
 * entries when an operation reaches a terminal state, while strictly preserving
 * placementAdmission, bootstrapMembership, replicaIds, lifecycle preconditions,
 * step progression timestamps, and (for FAILED terminals) the final step's
 * compact readinessSnapshot.
 *
 * @param {Array<Object>|*} stepsHistory - Operation steps history array.
 * @param {Object} [options={}]
 * @param {boolean} [options.keepFinalReadinessSnapshot=false] - Preserve the
 *   final entry's bounded readinessSnapshot (used for FAILED terminals).
 * @return {Array<Object>|*} Compacted steps history.
 */
function compactTerminalStepsHistory(stepsHistory, options = {}) {
  if (!Array.isArray(stepsHistory)) {
    return stepsHistory;
  }
  const keepFinalReadinessSnapshot = options.keepFinalReadinessSnapshot === true;
  const lastIndex = stepsHistory.length - 1;
  return stepsHistory.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const stripReadiness = (!keepFinalReadinessSnapshot || index < lastIndex) &&
      Object.hasOwn(entry, OPERATION_METADATA_KEY.READINESS_SNAPSHOT);
    const stripTransient = TRANSIENT_TERMINAL_STEPS_HISTORY_KEYS.some(
      (key) => Object.hasOwn(entry, key),
    );
    if (!stripTransient && !stripReadiness) {
      return entry;
    }
    const compacted = {...entry};
    for (const key of TRANSIENT_TERMINAL_STEPS_HISTORY_KEYS) {
      delete compacted[key];
    }
    if (stripReadiness) {
      delete compacted[OPERATION_METADATA_KEY.READINESS_SNAPSHOT];
    }
    return compacted;
  });
}

/**
 * Delete transient bootstrap delivery fields in-place from an operation object
 * once it has reached a terminal state.
 *
 * @param {Object|null|undefined} operation - Terminal operation object.
 * @return {Object|null|undefined} The mutated operation object.
 */
function stripTransientTerminalOperationFields(operation) {
  if (!operation || typeof operation !== 'object') {
    return operation;
  }
  for (const field of TRANSIENT_TERMINAL_OPERATION_FIELDS) {
    delete operation[field];
  }
  return operation;
}

/**
 * Return a shallow copy of a terminal projected operation with transient
 * bootstrap delivery blobs stripped from both stepsHistory and top-level
 * fields.
 *
 * @param {Object|null|undefined} projectedOperation - Terminal projection.
 * @return {Object|null|undefined} Compacted terminal projection.
 */
function compactTerminalOperationForPersistence(projectedOperation) {
  if (!projectedOperation || typeof projectedOperation !== 'object') {
    return projectedOperation;
  }
  const compacted = {
    ...projectedOperation,
    stepsHistory: compactTerminalStepsHistory(projectedOperation.stepsHistory, {
      keepFinalReadinessSnapshot:
        projectedOperation.workflowStep === WORKFLOW_STEP.FAILED,
    }),
  };
  return stripTransientTerminalOperationFields(compacted);
}

export {
  BOOTSTRAP_ENRICHED_FIRST_STEP_KEYS,
  LEARNER_MEMBERSHIP_CLEARED_REASON,
  LEARNER_RETIREMENT_OUTCOME,
  compactTerminalOperationForPersistence,
  isCompletedReplicaOperationAnswer,
  isGenesisFoundingCreateOperation,
  isRemoveDispatchReceipt,
  pickBootstrapTableMetadataFields,
  stripTransientTerminalOperationFields,
  ReplicaOperationMessageType,
  ReplicaOperationReason,
  ReplaceWitnessDeliveryOutcome,
  ReplicaOperationField,
  ReplicaOperationVisibilityClass,
  ReplicaOperationResponseStatus,
};

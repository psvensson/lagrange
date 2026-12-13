import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
/**
 * Query Executor - Executes queries across partitions in parallel.
 * Implements parallel query execution and result aggregation.
 * All queries route through message router using service addresses from system cache.
 * Requirements: 7.2, 7.4, 22.1, 22.2, 22.3, 22.4, 22.5, 22.6, 22.7
 */

import {LoggingService} from '../logging/logging-service.js';
import {HLCClockService} from '../hlc/hlc-clock-service.js';
import {ConfigurationManager} from '../config/configuration-manager.js';
import {
  COLUMN,
  ERRORS,
  LOG_MSG,
  METRICS_LOG_TAG,
  NUM,
  SQL,
  TABLES,
  SERVICE_STATUS,
  SERVICE_TYPE,
} from '../constants/index.js';
import {TRANSPORT_ERROR_MSG} from '../constants/transport.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  QUERY_AST_TYPE,
  QUERY_CONFIG_KEY,
  QUERY_DEFAULTS,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_JOIN_TYPE,
  QUERY_LOG_MSG,
  QUERY_MESSAGE_TYPE,
  QUERY_OPERATOR,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
  QUERY_ROUTING_REPAIR_REASON,
  QUERY_AST_NODE,
  QUERY_RESPONSE_TYPE,
  QUERY_SUBSYSTEM,
} from './query-constants.js';
import {PG_EXPR_TYPE} from './pg/pg-compat-constants.js';
// The one participant failure entry every statement kind is reported with.
import {
  buildDistributedFailureSummary,
  buildParticipantFailureEntry,
  normalizeParticipantFailureString,
  normalizeParticipantRetryAfterMs,
  resolveParticipantBackpressureState,
} from './query-execution-budget.js';
import {DistributedMergeEngine} from './distributed/distributed-merge-engine.js';
import {ParallelQueryCoordinator} from './distributed/parallel-query-coordinator.js';
import {MIGRATION_PARTITION_OPERATION} from '../migration/migration-constants.js';
import {
  CONTROL_PLANE_PARTICIPATION_KIND,
  CONTROL_PLANE_PRIORITY_RECOVERY_REASON,
  CONTROL_PLANE_READINESS_DIMENSION,
  CONTROL_PLANE_READINESS_REASON,
  CONTROL_PLANE_READ_PURPOSE,
  READINESS_SNAPSHOT_KEY,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  compactEligibilitySnapshot,
  evaluateEligibilityDecision,
  resolveReadinessObservedAgeMs,
} from '../control-plane/eligibility-snapshot.js';
import {isDeferredReadinessPlanningSnapshot} from
  '../control-plane/readiness-planning-version-contract.js';
import {isRetryableControlPlaneError} from '../control-plane/control-plane-error-classification.js';
import {CONTROL_PLANE_READ_LEADER_MODE} from
  '../control-plane/control-plane-system-table-gateway-constants.js';
import {isPriorityControlPlanePartition} from '../bootstrap/system-partition-classification.js';
import {
  CANONICAL_LEADER_IDENTITY_SOURCE,
  CANONICAL_LEADER_IDENTITY_STATE,
  CANONICAL_LEADER_ROUTING_GAP_STATE,
  resolveCanonicalLeaderIdentitySnapshot,
  resolveCanonicalLeaderRoutingGapState,
  resolveCanonicalPartitionLeaderObservation,
} from './canonical-leader-routing.js';
import {resolveBootstrapLeaderSelection} from './bootstrap-leader-selection.js';
const QUERY_EXECUTOR_LITERAL = Object.freeze({
  STRING_OBJECT: 'object',
  STRING_VALUE: '',
  STRING_VALUE_2: '|',
  STRING_STRING: 'string',
  STRING_BOOLEAN: 'boolean',
  STRING_PINNED: 'pinned',
  STRING_UNPINNED: 'unpinned',
  STRING_LEFT: 'left',
  STRING_RIGHT: 'right',
  STRING_SELECT: 'SELECT ',
  STRING_DISTINCT: 'DISTINCT ',
  STRING_VALUE_3: '*',
  STRING_FUNCTION: 'function',
  STRING_ROUTER_CONNECTION_CLOSED: 'ROUTER_CONNECTION_CLOSED',
  STRING_CONNECTION_TO_NODE: 'Connection to node',
  STRING_CLOSED: 'closed',
  STRING_RECONNECTING: 'reconnecting',
  STRING_DISCONNECTED: 'disconnected',
  STRING_NO_CONNECTION_TO_NODE: 'No connection to node',
  STRING_FAILED_TO_FORWARD_WRITE_TO_LEADER: 'Failed to forward write to leader',
  STRING_AGGREGATE: 'aggregate',
  STRING_COLUMN_REF: 'column_ref',
  STRING_STAR: 'star',
  STRING_VALUE_4: '?',
  STRING_COUNT: 'COUNT',
  STRING_SUM: 'SUM',
  STRING_AVG: 'AVG',
  STRING_MIN: 'MIN',
  STRING_MAX: 'MAX',
  STRING_BINARY: 'binary',
  STRING_UNARY: 'unary',
  STRING_IN: 'in',
  STRING_BETWEEN: 'between',
  STRING_LIKE: 'like',
  STRING_LITERAL: 'literal',
  STRING_AND: 'AND',
  STRING_OR: 'OR',
  STRING_VALUE_5: '=',
  STRING_VALUE_6: '!=',
  STRING_VALUE_7: '<>',
  STRING_VALUE_8: '<',
  STRING_VALUE_9: '<=',
  STRING_VALUE_10: '>',
  STRING_VALUE_11: '>=',
  STRING_IS_NULL: 'IS NULL',
  STRING_IS_NOT_NULL: 'IS NOT NULL',
  STRING_NOT: 'NOT',
  STRING_VALUE_12: '+',
  STRING_VALUE_13: '-',
  STRING_VALUE_14: ', ',
  STRING_NULL: 'NULL',
  STRING_NOT_LIKE: 'NOT LIKE',
  STRING_LIKE_2: 'LIKE',
  STRING_PARAMETER: 'parameter',
  STRING_CASE: 'CASE',
  STRING_VALUE_15: ' ',
  STRING_WHEN: ' WHEN ',
  STRING_THEN: ' THEN ',
  STRING_ELSE: ' ELSE ',
  STRING_END: ' END',
  STRING_EXECUTING_INSERT: 'Executing INSERT',
  STRING_INSERT: 'INSERT',
  STRING_NUMBER: 'number',
  STRING_EXECUTING_UPDATE: 'Executing UPDATE',
  STRING_EXECUTING_DELETE: 'Executing DELETE',
});
const QUERY_MESSAGE_FIELD_SPLIT_MIRROR_ORIGIN = 'splitMirrorOrigin';
const QUERY_MESSAGE_FIELD_SNAPSHOT_TARGET_PARTITION_VERSION =
  'snapshotTargetPartitionVersion';
const QUERY_MESSAGE_FIELD_MIGRATION_OPERATION = 'migrationOperation';
const QUERY_MESSAGE_FIELD_MIGRATION_ID = 'migrationId';
const QUERY_MESSAGE_FIELD_SESSION_ID = 'sessionId';
const QUERY_MESSAGE_FIELD_ENTRY_ID = 'entryId';
const QUERY_MESSAGE_FIELD_OPERATION_ID = 'operationId';
const QUERY_MESSAGE_FIELD_IDEMPOTENCY_KEY = 'idempotencyKey';
// Write-path epoch fencing: the partition epoch the routed write was
// planned against; handleRemoteQuery rejects a mismatch with the
// locally authoritative epoch as a typed stale-epoch outcome.
const QUERY_MESSAGE_FIELD_EXPECTED_PARTITION_VERSION =
  'expectedPartitionVersion';
const LEADER_GAP_REASON_OWNER_MISSING = 'owner_missing';
const LEADER_GAP_REASON_SERVICE_MISSING = 'service_missing';
const SYSTEM_TABLE_NAMES = new Set(Object.values(TABLES));
const CONTROL_PLANE_WRITE_RETRY_DECISION_STATE = Object.freeze({
  NONE: 'none',
  DEFER_PARTITION_RETRY: 'defer_partition_retry',
  WIDEN_TO_RECOVERY_CANDIDATE: 'widen_to_recovery_candidate',
});
const QUERY_EXECUTOR_ROUTING_OPTION_FIELD = Object.freeze({
  FOR_READ: 'forRead',
  POST_ADMISSION_SETTLEMENT: 'postAdmissionSettlement',
  READ_AUTHORITY: 'readAuthority',
});
// A state field in the witness fingerprint: the first present spelling, or
// the empty text that names an absent state in the fingerprint.
// The fingerprint's text for a state: the state, or the fingerprint's own
// marker for a service that states none.
function signatureStateText(state) {
  return state === STATE_ABSENT ? QUERY_EXECUTOR_LITERAL.STRING_VALUE : state;
}

function buildPartitionServiceWitnessFingerprint(service) {
  if (!service || typeof service !== QUERY_EXECUTOR_LITERAL.STRING_OBJECT) {
    return null;
  }
  const serviceId = String(
    service.service_id ||
      service.replica_id ||
      service.serviceId ||
      service.replicaId ||
      '',
  );
  const address = String(service.address || '');
  if (serviceId.length === 0 && address.length === 0) {
    return null;
  }
  const updatedAt =
    service.updated_at ??
    service.updatedAt ??
    service.created_at ??
    service.createdAt ??
    null;
  return [
    serviceId,
    address,
    String(
      service.node_id || service.nodeId || QUERY_EXECUTOR_LITERAL.STRING_VALUE,
    ),
    signatureStateText(readStateField(service.raft_role, service.raftRole)),
    signatureStateText(readStateField(service.status)),
    Number.isFinite(updatedAt) ?
      String(Math.floor(updatedAt)) :
      QUERY_EXECUTOR_LITERAL.STRING_VALUE,
  ].join(QUERY_EXECUTOR_LITERAL.STRING_VALUE_2);
}
/**
 * QueryExecutor handles parallel query execution across partitions
 * and aggregates results while preserving SQL semantics.
 * Supports distributed read-only queries with cross-partition JOINs
 * and aggregate functions (COUNT, SUM, AVG, MIN, MAX).
 * Routes ALL queries through message router - no local vs remote distinction.
 */

// A failure refused because its target member is fenced for removal or retired.
function isRemovalFencedWriteFailure(failure) {
  return failure?.failureCode === ERRORS.MEMBERSHIP_RECOVERY_REMOVED_MEMBER_FENCED ||
    (typeof failure?.error === QUERY_EXECUTOR_LITERAL.STRING_STRING &&
      (failure.error.includes(ERRORS.SERVING_ADMISSION_FENCED_FOR_REMOVAL) ||
        failure.error.includes(
          ERRORS.MEMBERSHIP_RECOVERY_REMOVED_MEMBER_FENCED,
        )));
}

export const QUERY_EXECUTOR_SHARED = {
  CANONICAL_LEADER_IDENTITY_SOURCE,
  CANONICAL_LEADER_IDENTITY_STATE,
  CANONICAL_LEADER_ROUTING_GAP_STATE,
  COLUMN,
  CONTROL_PLANE_PARTICIPATION_KIND,
  CONTROL_PLANE_PRIORITY_RECOVERY_REASON,
  CONTROL_PLANE_READINESS_DIMENSION,
  CONTROL_PLANE_READINESS_REASON,
  CONTROL_PLANE_READ_PURPOSE,
  CONTROL_PLANE_READ_LEADER_MODE,
  CONTROL_PLANE_WRITE_RETRY_DECISION_STATE,
  ConfigurationManager,
  DistributedMergeEngine,
  ERRORS,
  HLCClockService,
  LEADER_GAP_REASON_OWNER_MISSING,
  LEADER_GAP_REASON_SERVICE_MISSING,
  LOG_MSG,
  LoggingService,
  METRICS_LOG_TAG,
  MIGRATION_PARTITION_OPERATION,
  NUM,
  PG_EXPR_TYPE,
  ParallelQueryCoordinator,
  QUERY_AST_NODE,
  QUERY_AST_TYPE,
  QUERY_CONFIG_KEY,
  QUERY_DEFAULTS,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_EXECUTOR_LITERAL,
  QUERY_EXECUTOR_ROUTING_OPTION_FIELD,
  QUERY_JOIN_TYPE,
  QUERY_LOG_MSG,
  QUERY_MESSAGE_FIELD_ENTRY_ID,
  QUERY_MESSAGE_FIELD_EXPECTED_PARTITION_VERSION,
  QUERY_MESSAGE_FIELD_IDEMPOTENCY_KEY,
  QUERY_MESSAGE_FIELD_MIGRATION_ID,
  QUERY_MESSAGE_FIELD_MIGRATION_OPERATION,
  QUERY_MESSAGE_FIELD_OPERATION_ID,
  QUERY_MESSAGE_FIELD_SESSION_ID,
  QUERY_MESSAGE_FIELD_SNAPSHOT_TARGET_PARTITION_VERSION,
  QUERY_MESSAGE_FIELD_SPLIT_MIRROR_ORIGIN,
  QUERY_MESSAGE_TYPE,
  QUERY_OPERATOR,
  QUERY_RESPONSE_TYPE,
  QUERY_ROUTING_DIAGNOSTIC_REASON,
  QUERY_ROUTING_REPAIR_REASON,
  QUERY_SUBSYSTEM,
  READINESS_SNAPSHOT_KEY,
  RAFT_ROLE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  SQL,
  SYSTEM_TABLE_NAMES,
  TABLES,
  TRANSPORT_ERROR_MSG,
  buildDistributedFailureSummary,
  buildParticipantFailureEntry,
  buildPartitionServiceWitnessFingerprint,
  compactEligibilitySnapshot,
  evaluateEligibilityDecision,
  isDeferredReadinessPlanningSnapshot,
  isPriorityControlPlanePartition,
  isRemovalFencedWriteFailure,
  isRetryableControlPlaneError,
  normalizeParticipantFailureString,
  normalizeParticipantRetryAfterMs,
  resolveCanonicalLeaderIdentitySnapshot,
  resolveCanonicalLeaderRoutingGapState,
  resolveCanonicalPartitionLeaderObservation,
  resolveBootstrapLeaderSelection,
  resolveParticipantBackpressureState,
  resolveReadinessObservedAgeMs,
};

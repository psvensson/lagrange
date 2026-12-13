// TX1 v10 release-interaction refinement, accepted 2026-10-11. The release
// sequence owns volatile execution admission; durable origin, membership,
// applied progress and lifecycle identity remain with their existing owners.
import {TABLES} from '../constants/tables.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {classifySystemPartition} from '../bootstrap/system-partition-classification.js';

const PARTICIPANT_RELEASE_TYPE = 'PARTICIPANT_RELEASE';
const PARTICIPANT_RELEASE_RESULT_FIELD = 'releaseResult';
// Release answer fields that observers read by name.
const PARTICIPANT_RELEASE_ANSWER_FIELD = Object.freeze({
  OUTCOME: 'outcome', MISSING_FACT: 'missingFact',
});
const PARTICIPANT_RELEASE_VERSION = 1;
const PARTICIPANT_RELEASE_ACTION = Object.freeze({
  RELEASE: 'release', INSPECT: 'inspect', PAUSE: 'pause', ENABLE: 'enable',
  OBSERVE_APPLIED_POSITION: 'observe_applied_position', RESUME: 'resume',
});
const PARTICIPANT_CUTOVER_PHASE = Object.freeze({
  INSPECT: 'inspect', PAUSE: 'pause',
  ROWID_CENSUS: 'rowid_census', ENABLE: 'enable', REPLICA_CENSUS: 'replica_census',
  RESUME: 'resume',
});
const PARTICIPANT_CUTOVER_OUTCOME = Object.freeze({
  CUT_OVER: 'cut_over', OBSERVED: 'observed', PAUSED: 'paused',
  DRAINED: 'drained', RESUMED: 'resumed',
  NOT_LEADER: 'not_leader', UNAVAILABLE: 'release_fact_unavailable',
  INVALID: 'release_request_invalid', STALE: 'release_generation_changed',
  BUILD_MISMATCH: 'release_build_mismatch', DRAIN_PENDING: 'release_drain_pending',
  TOPOLOGY_PENDING: 'release_topology_pending', OPERATOR_REQUIRED: 'release_operator_required',
  ROWID_CEILING_REACHED: 'rowid_ceiling_reached', ENABLE_REFUSED: 'enable_refused',
  ORIGIN_REPLICATION_PENDING: 'origin_replication_pending',
  QUERY_DRAIN_PENDING: 'query_transaction_drain_pending',
  CENSUS_REFUSED: 'release_census_refused',
});
const PARTICIPANT_RELEASE_ADMISSION = Object.freeze({CLOSED: 'closed', OPEN: 'open'});
const PARTICIPANT_RELEASE_REASON = Object.freeze({
  CLEANUP_INCOMPLETE: 'participant_release_cleanup_incomplete',
});
const PARTICIPANT_RELEASE_MISSING_FACT = Object.freeze({
  COMMITTED_MEMBERSHIP: 'committed_membership',
  COMMITTED_REPLICA_ROUTES: 'committed_replica_routes',
  CREATE_ADMISSION_AUTHORITY: 'create_admission_authority',
  CURRENT_REPLICA_GENERATION: 'current_replica_generation',
  CURRENT_CONTROL_OWNER: 'current_control_owner_fact',
  FRESH_STORAGE_OR_OPERATOR_AUTHORITY: 'fresh_storage_or_operator_authority',
  HOSTED_PARTITION: 'hosted_partition',
  HOSTED_REPLICA: 'hosted_replica',
  RELEASE_DEADLINE: 'release_deadline',
  REPLICA_RELEASE_REPLY: 'replica_release_reply',
});
const PARTICIPANT_CUTOVER_BOUND = Object.freeze({
  // ends-on: the current release attempt returns its canonical outcome
  DRAIN_DEADLINE_MS: 30000,
  // ends-on: n/a dead (no consumer in src/)
  REPLICA_CENSUS_DEADLINE_MS: 30000,
  // ends-on: the release request receives its transport answer
  REQUEST_TIMEOUT_MS: 5000,
  POLL_INTERVAL_MS: 20, QUIET_POLLS: 2,
  PAUSE_RETRY_AFTER_MS: 100, RECOVERY_RETRY_MS: 1000,
  CONTROL_REFUSAL_TEXT_MAX_LENGTH: 512,
});
const PARTICIPANT_RELEASE_ROUTE_SUFFIX = '/service/replica-handler';
const PARTICIPANT_RELEASE_PRIORITY = 'critical';
const PARTICIPANT_RELEASE_TRIGGER = Object.freeze({
  OPERATOR: 'operator', EXISTING_ORIGIN: 'existing-origin',
  FRESH_SEED: 'fresh-seed', FRESH_CREATE: 'fresh-create',
});
const PARTICIPANT_RELEASE_LOG = 'Participant release recovery';
// The lifecycle receiver's record of a release request answered after REQUEST_TIMEOUT_MS.
const PARTICIPANT_RELEASE_SLOW_RESPONSE_LOG = 'Slow participant release response';
const PRIORITY_RELEASE_PARTITION_ORDER = Object.freeze([
  INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS],
  INITIAL_PARTITION_IDS[TABLES.NODES],
  INITIAL_PARTITION_IDS[TABLES.REPLICA_OPERATIONS],
  INITIAL_PARTITION_IDS[TABLES.SERVICES],
  INITIAL_PARTITION_IDS[TABLES.PARTITIONS],
  INITIAL_PARTITION_IDS[TABLES.TABLES],
  INITIAL_PARTITION_IDS[TABLES.SCHEMA_OPERATIONS],
  INITIAL_PARTITION_IDS[TABLES.SERVICE_ENDPOINTS],
  INITIAL_PARTITION_IDS[TABLES.NODE_ENDPOINTS],
  INITIAL_PARTITION_IDS[TABLES.STORAGE_RESERVATIONS],
]);
const PRIORITY_RELEASE_PARTITION_SET = new Set(PRIORITY_RELEASE_PARTITION_ORDER);

function isPriorityReleasePartition(partitionId) {
  if (typeof partitionId !== 'string' || partitionId.length === 0) return false;
  if (PRIORITY_RELEASE_PARTITION_SET.has(partitionId)) return true;
  return classifySystemPartition({partitionId}).priorityControlPlane === true;
}

export {
  PARTICIPANT_CUTOVER_BOUND, PARTICIPANT_CUTOVER_OUTCOME, PARTICIPANT_CUTOVER_PHASE,
  PARTICIPANT_RELEASE_ACTION, PARTICIPANT_RELEASE_ADMISSION, PARTICIPANT_RELEASE_ANSWER_FIELD,
  PARTICIPANT_RELEASE_PRIORITY,
  PARTICIPANT_RELEASE_RESULT_FIELD, PARTICIPANT_RELEASE_ROUTE_SUFFIX, PARTICIPANT_RELEASE_TRIGGER,
  PARTICIPANT_RELEASE_TYPE, PARTICIPANT_RELEASE_VERSION, PARTICIPANT_RELEASE_LOG,
  PARTICIPANT_RELEASE_MISSING_FACT, PARTICIPANT_RELEASE_REASON,
  PARTICIPANT_RELEASE_SLOW_RESPONSE_LOG,
  PRIORITY_RELEASE_PARTITION_ORDER, PRIORITY_RELEASE_PARTITION_SET,
  isPriorityReleasePartition,
};

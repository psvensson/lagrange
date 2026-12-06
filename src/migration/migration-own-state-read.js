// The migration coordinator's reads of its own decided state: its
// schema_migrations rows and its schema_migration_partitions rows, read as
// owner facts (readOwnerFact, control-plane-owner-fact-read.js) and never as
// the node's projection or a local replica (Quest
// migration-reaches-terminal-without-external-event, one-committed-read-route).
// The floor of a read is the coordinator's own last durable commit witness on
// that partition (or 0 / 0: no prior knowledge). Two readers:
// - the DRIVER reads the record (schema_migrations) with its node's own
//   replica expected to serve: only the node hosting the record's leader
//   drives a migration, and a read anywhere else is UNAVAILABLE;
// - every other read (the admission's lost-answer resolution, the driver's
//   partition rows, a different raft group) is leader-served, with no replica
//   expected.
// An UNAVAILABLE answer throws the typed OWN_STATE_UNAVAILABLE naming its
// reason: never "not found", never terminal, never a failure of the
// migration. Neither reader authorises an effect: every effect stays the
// migration's own compare-and-set.
import {TABLES} from '../constants/index.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../control-plane/control-plane-readiness-constants.js';
import {readAuthoritativeControlPlaneRows} from
  '../control-plane/control-plane-system-table-gateway.js';
import {resolveControlPlaneQueryTimeoutMs} from '../control-plane/timeout-budget.js';
import {resolveEngineLocalPartitionReplicas} from '../query/sql-query-engine-local-replicas.js';
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../control-plane/control-plane-owner-fact-read-contract.js';
import {MIGRATION_ERROR_CODE, MIGRATION_ERROR_MSG} from './migration-constants.js';

const MIGRATION_OWN_STATE_READER = Object.freeze({
  DRIVER: 'driver',
  LEADER_SERVED: 'leader_served',
});
const RECORD_PARTITION_ID = INITIAL_PARTITION_IDS[TABLES.SCHEMA_MIGRATIONS];
const OWN_STATE_PARTITION_IDS = new Set([RECORD_PARTITION_ID,
  INITIAL_PARTITION_IDS[TABLES.SCHEMA_MIGRATION_PARTITIONS]]);
// The driver's node hosts no replica of the record: it never drives.
const NO_LOCAL_RECORD_REPLICA = 'migration_no_local_record_replica';
const OWN_STATE_UNAVAILABLE_PREFIX = 'Migration own state unavailable: ';
// The typed refusals of a leader-qualified read. Any other failure (the read
// threw, or failed without one: no candidate, transport, deadline) is the
// storage failure every statement of the coordinator answers, as before.
const TYPED_REFUSALS = new Set(Object.values(OWNER_FACT_UNAVAILABLE_REASON)
  .filter((reason) => reason !== OWNER_FACT_UNAVAILABLE_REASON.READ_FAILED));

/**
 * The coordinator's error for a statement its engine did not answer.
 * @param {Object|null} result - The engine's answer.
 * @return {Error} STORAGE_UNAVAILABLE, retryable, with the answer's error.
 */
function storageUnavailableError(result) {
  const detail = typeof result?.error === 'string' && result.error.length > 0 ?
    result.error : MIGRATION_ERROR_MSG.READ_UNAVAILABLE;
  const error = new Error(detail);
  error.code = MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE;
  if (typeof result?.errorCode === 'string') {
    error.sourceErrorCode = result.errorCode;
  }
  error.retryable = true;
  return error;
}

function ownStateUnavailable(reason) {
  const error = new Error(`${OWN_STATE_UNAVAILABLE_PREFIX}${reason}`);
  error.code = MIGRATION_ERROR_CODE.OWN_STATE_UNAVAILABLE;
  error.reason = reason;
  error.retryable = true;
  return error;
}

/**
 * Whether an error is the typed answer of an unavailable own-state read.
 * @param {*} error
 * @return {boolean}
 */
function isOwnStateUnavailable(error) {
  return error?.code === MIGRATION_ERROR_CODE.OWN_STATE_UNAVAILABLE;
}

/**
 * Keep a committed write's witness as the floor of the coordinator's later
 * reads of that partition (the highest log index seen).
 * @param {Object} coordinator - The MigrationCoordinator.
 * @param {Object} result - A successful write's engine result.
 */
function recordOwnCommit(coordinator, result) {
  const witness = result?.durableCommitWitness;
  if (!OWN_STATE_PARTITION_IDS.has(witness?.partitionId) ||
      !Number.isSafeInteger(witness.logIndex) || !Number.isSafeInteger(witness.term)) {
    return;
  }
  const known = coordinator.ownCommitFloors.get(witness.partitionId);
  if (!known || witness.logIndex > known.index) {
    coordinator.ownCommitFloors.set(witness.partitionId, Object.freeze({
      partitionId: witness.partitionId, index: witness.logIndex, term: witness.term}));
  }
}

/**
 * The node's replicas of the migration record, as the engine resolves the
 * replicas the node hosts (its hosted-replica owner, present and future).
 * @param {Object} coordinator - The migration coordinator.
 * @return {Object[]} The hosted record replicas.
 */
function localRecordReplicasOf(coordinatorOrEngine) {
  const engine = coordinatorOrEngine?.sqlCore ?? coordinatorOrEngine;
  return engine ? resolveEngineLocalPartitionReplicas(engine, RECORD_PARTITION_ID) : [];
}

// The node's own replica of the record: {nodeId, replicaId}, or null.
function localRecordReplicaOf(coordinator) {
  const [service] = localRecordReplicasOf(coordinator);
  return service === undefined ? null :
    {nodeId: String(service.nodeId), replicaId: String(service.replicaId)};
}

/**
 * Read rows of the migration's own state as an owner fact.
 * @param {Object} coordinator - The MigrationCoordinator.
 * @param {Object} read - {tableName, sql, params, reader: MIGRATION_OWN_STATE_READER}.
 * @return {Promise<Array<Object>>} The READY rows.
 * @throws {Error} OWN_STATE_UNAVAILABLE with its reason.
 */
async function readOwnState(coordinator, {tableName, sql, params, reader}) {
  const partitionId = INITIAL_PARTITION_IDS[tableName];
  const draft = {tableName, sql, params,
    floor: coordinator.ownCommitFloors.get(partitionId) ?? {partitionId, index: 0, term: 0},
    deadline: {timeoutMs: resolveControlPlaneQueryTimeoutMs()},
    routingReadinessDimension:
      CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE};
  if (reader === MIGRATION_OWN_STATE_READER.DRIVER) {
    const expectedReplica = localRecordReplicaOf(coordinator);
    if (expectedReplica === null) {
      throw ownStateUnavailable(NO_LOCAL_RECORD_REPLICA);
    }
    draft.expectedReplica = expectedReplica;
  }
  // A read that threw, or failed with no typed refusal, is a storage failure
  // (its own error, as every other statement's); only a typed refusal or a
  // witness that does not qualify is UNAVAILABLE.
  const readerErrors = [];
  const answer = await readOwnerFact(async (table, statement, values, readOptions) => {
    try {
      const result = await readAuthoritativeControlPlaneRows(
        coordinator.sqlCore.getControlPlaneSystemTableGateway(), table, statement, values,
        readOptions);
      if (result?.success !== true && !TYPED_REFUSALS.has(result?.failureCode)) {
        throw storageUnavailableError(result);
      }
      return result;
    } catch (error) {
      readerErrors.push(error);
      throw error;
    }
  }, draft);
  if (readerErrors.length > 0) {
    throw readerErrors[0];
  }
  if (answer.state !== OWNER_FACT_STATE.READY) {
    throw ownStateUnavailable(answer.reason);
  }
  return ownerFactRows(answer);
}

export {
  isOwnStateUnavailable,
  localRecordReplicasOf,
  MIGRATION_OWN_STATE_READER,
  readOwnState,
  recordOwnCommit,
  storageUnavailableError,
};

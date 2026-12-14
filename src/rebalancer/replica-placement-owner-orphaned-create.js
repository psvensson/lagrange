// Public entry: readOrphanedFailedCreateAttemptsByPartition, matchesOrphanedPreActiveFailedCreateRow.
// Required collaborators: ledgerPartitionService.db (replica_operations-p1 SQLite db).
// Durable authority / commit point: committed terminal FAILED ADD/REPLACE rows in replica_operations.
// Permitted post-commit work: none (read-only stamped SQLite census).
// Recovery / wake entry: re-evaluated automatically whenever the SQLite data_version / total_changes advances.
// Representative production tests: test/rebalancer/post-restart-convergence-progress.test.js.
import {COLUMN, SERVICE_STATUS} from '../constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {isVoterRaftRole} from '../raft/replica-voter-readiness.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {
  isOrphanedPreActiveCreateStatus,
  matchesTerminalFailedCreateAttemptToken,
} from './failed-create-cleanup-token.js';
import {OperationType} from './replica-operation-progress.js';
import {ReplicaStatus} from './replica-status.js';

const ORPHANED_CREATE_FACT = 'placement-orphaned-failed-creates';
const ORPHANED_CREATE_STAMP_SQL = 'SELECT total_changes() AS tc, ' +
  '(SELECT data_version FROM pragma_data_version) AS dv, ' +
  '(SELECT schema_version FROM pragma_schema_version) AS sv';
const ORPHANED_CREATE_SQL =
  'SELECT o.operation_id, o.partition_id, o.replica_id, o.target_node_id, ' +
  'o.create_admission_state, o.create_admission_attempt_token, ' +
  'o.create_admission_previous_attempt_token, o.create_admission_replica_created_at ' +
  'FROM replica_operations o ' +
  'WHERE o.entity_type = ? AND o.type IN (?, ?) ' +
  'AND o.workflow_step = ? AND o.status = ? AND o.completed_at IS NOT NULL ' +
  'AND o.create_admission_attempt_token IS NOT NULL ' +
  'AND o.create_admission_replica_created_at IS NOT NULL ' +
  'AND NOT EXISTS (' +
  'SELECT 1 FROM replica_operations live ' +
  'WHERE live.entity_type = o.entity_type AND live.entity_id = o.entity_id ' +
  'AND live.replica_id = o.replica_id AND live.completed_at IS NULL' +
  ')';

function queryOrphanedFailedCreateAttempts(statements) {
  const rows = statements.statement(ORPHANED_CREATE_SQL).all(
    UNIFIED_SERVICE_TYPE.PARTITION,
    OperationType.ADD,
    OperationType.REPLACE,
    WORKFLOW_STEP.FAILED,
    ReplicaStatus.FAILED,
  );
  const byPartition = new Map();
  for (const row of rows) {
    const partitionId = row.partition_id;
    const replicaId = row.replica_id;
    const createdAt = Number(row.create_admission_replica_created_at);
    if (typeof partitionId !== 'string' || typeof replicaId !== 'string' ||
        !Number.isSafeInteger(createdAt)) {
      continue;
    }
    let byReplica = byPartition.get(partitionId);
    if (!byReplica) {
      byReplica = new Map();
      byPartition.set(partitionId, byReplica);
    }
    const list = byReplica.get(replicaId) || [];
    list.push(Object.freeze({
      operationId: row.operation_id,
      partitionId,
      replicaId,
      targetNodeId: row.target_node_id,
      admissionState: row.create_admission_state,
      attemptToken: row.create_admission_attempt_token,
      previousAttemptToken: row.create_admission_previous_attempt_token,
      createdAt,
    }));
    byReplica.set(replicaId, list);
  }
  return byPartition;
}

function readOrphanedFailedCreateAttemptsByPartition(db) {
  if (!db || db.open !== true) return new Map();
  const statements = sqliteConnectionState(db);
  const stamp = statements.statement(ORPHANED_CREATE_STAMP_SQL).get();
  return statements.applicationStampedFact(
    ORPHANED_CREATE_FACT,
    stamp,
    () => queryOrphanedFailedCreateAttempts(statements),
  );
}

function hasOrphanedCreateAttemptMetadata(row) {
  const noCleanupToken = row.cleanup_token === null || row.cleanup_token === undefined;
  const hasAttemptToken = typeof row.create_attempt_token === 'string' &&
    row.create_attempt_token.length > 0;
  return noCleanupToken && hasAttemptToken && Number.isSafeInteger(row[COLUMN.CREATED_AT]);
}

function matchesOrphanedPreActiveBaseShape(row) {
  if (!row) return false;
  const status = readLowerStateField(row[COLUMN.STATUS]);
  if (!isOrphanedPreActiveCreateStatus(status)) return false;
  if (readLowerStateField(row.previous_state) === SERVICE_STATUS.ACTIVE) return false;
  return hasOrphanedCreateAttemptMetadata(row);
}

function matchesOrphanedFailedCreateAttempt(row, orphanedAttemptsByReplica) {
  if (!orphanedAttemptsByReplica) return false;
  const replicaId = row[COLUMN.REPLICA_ID];
  const attempts = typeof replicaId === 'string' ?
    orphanedAttemptsByReplica.get(replicaId) : null;
  if (!Array.isArray(attempts) || attempts.length === 0) return false;
  return attempts.some((attempt) =>
    attempt.partitionId === row[COLUMN.PARTITION_ID] &&
    attempt.replicaId === replicaId &&
    attempt.targetNodeId === row[COLUMN.NODE_ID] &&
    attempt.createdAt === row[COLUMN.CREATED_AT] &&
    matchesTerminalFailedCreateAttemptToken({
      terminalFailed: true,
      admissionState: attempt.admissionState,
      attemptToken: attempt.attemptToken,
      previousAttemptToken: attempt.previousAttemptToken,
    }, row.create_attempt_token),
  );
}

function matchesOrphanedPreActiveFailedCreateRow(row, orphanedAttemptsByReplica) {
  if (!matchesOrphanedPreActiveBaseShape(row)) return false;
  if (isVoterRaftRole(readLowerStateField(row[COLUMN.RAFT_ROLE]))) return false;
  return matchesOrphanedFailedCreateAttempt(row, orphanedAttemptsByReplica);
}

function matchesOrphanedPreActiveVoterFailedCreateRow(row, orphanedAttemptsByReplica) {
  if (!matchesOrphanedPreActiveBaseShape(row)) return false;
  if (!isVoterRaftRole(readLowerStateField(row[COLUMN.RAFT_ROLE]))) return false;
  return matchesOrphanedFailedCreateAttempt(row, orphanedAttemptsByReplica);
}

export {
  matchesOrphanedPreActiveFailedCreateRow,
  matchesOrphanedPreActiveVoterFailedCreateRow,
  readOrphanedFailedCreateAttemptsByPartition,
};

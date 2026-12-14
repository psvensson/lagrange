/**
 * Read-only on-disk durable Raft voter and membership-recovery inspection.
 *
 * Opens a partition replica's SQLite file with `{readonly: true, fileMustExist: true}`
 * (zero DDL, zero sidecar creation) to determine whether the local durable
 * `confState` still commits this replica as a voter, whether it is locally
 * excluded-fenced, and whether it was promoted by autonomous membership recovery.
 */

import fs from 'node:fs';
import Database from 'better-sqlite3';
import {RaftRsDurableStore} from '../raft/raft-rs-durable-store.js';
import {raftRsLifecycleAdministration} from '../raft/raft-rs-lifecycle-administration.js';
import {deriveRaftRsPeerId} from '../raft/raft-rs-peer-identity.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_SQL as SQL,
} from './partition-membership-recovery-constants.js';

const RECOVERY_TABLE_NAME = '_partition_membership_recovery';
const LOCAL_FENCE_TABLE_NAME = '_partition_membership_local_fence';
const SELECT_EXISTING_RECOVERY_TABLES_SQL =
  'SELECT name FROM sqlite_master WHERE type = \'table\' ' +
  `AND name IN ('${RECOVERY_TABLE_NAME}', '${LOCAL_FENCE_TABLE_NAME}')`;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function unreadableInspection(errorCode = null) {
  return Object.freeze({
    readable: false,
    committedVoter: false,
    locallyExcludedFenced: false,
    lifecycleClosed: false,
    recoveryTargetRecord: null,
    errorCode,
  });
}

function readExistingRecoveryTableSet(db) {
  const rows = db.prepare(SELECT_EXISTING_RECOVERY_TABLES_SQL).all();
  return new Set(rows.map((row) => row.name));
}

function readLatestRecoveryTargetRecord(db, replicaId) {
  const rows = db.prepare(SQL.SELECT_ALL_RECOVERIES).all();
  let latest = null;
  for (const row of rows) {
    if (row.target_replica_id === replicaId) {
      latest = row;
    }
  }
  if (!latest) return null;
  const createdAt = Number(latest.target_replica_created_at);
  return Object.freeze({
    decisionId: latest.decision_id,
    partitionId: latest.partition_id,
    targetReplicaId: latest.target_replica_id,
    targetNodeId: latest.target_node_id,
    targetReplicaCreatedAt: Number.isSafeInteger(createdAt) && createdAt > 0 ?
      createdAt : null,
  });
}

function readRecoveryFactsIn(db, replicaId, activeVoters) {
  const existingTables = readExistingRecoveryTableSet(db);
  let locallyExcludedFenced = false;
  if (existingTables.has(LOCAL_FENCE_TABLE_NAME) &&
      db.prepare(SQL.SELECT_LOCAL_FENCE).get(replicaId) !== undefined) {
    locallyExcludedFenced = true;
  }
  let recoveryTargetRecord = null;
  if (existingTables.has(RECOVERY_TABLE_NAME)) {
    const asSource = db.prepare(SQL.SELECT_BY_SOURCE_REPLICA_ID).get(replicaId);
    if (asSource !== undefined && activeVoters.size > 0 &&
        !activeVoters.has(String(asSource.source_peer_id))) {
      locallyExcludedFenced = true;
    }
    recoveryTargetRecord = readLatestRecoveryTargetRecord(db, replicaId);
  }
  return {locallyExcludedFenced, recoveryTargetRecord};
}

function readActiveVotersIn(db, partitionId) {
  const durableRecord = RaftRsDurableStore.readDurableMetadataIn(db, partitionId);
  const confState = durableRecord?.confState;
  return new Set([
    ...(confState?.voters || []).map(String),
    ...(confState?.votersOutgoing || []).map(String),
  ]);
}

function hasReadableInspectionInputs(dbPath, partitionId, replicaId) {
  return isNonEmptyString(dbPath) && isNonEmptyString(partitionId) &&
    isNonEmptyString(replicaId) && fs.existsSync(dbPath);
}

function closeReadOnlyDatabase(db) {
  if (db && db.open !== false) {
    db.close();
  }
}

function inspectOnDiskDurableReplicaVoter(dbPath, partitionId, replicaId) {
  if (!hasReadableInspectionInputs(dbPath, partitionId, replicaId)) {
    return unreadableInspection();
  }
  let db = null;
  try {
    db = new Database(dbPath, {readonly: true, fileMustExist: true});
    const activeVoters = readActiveVotersIn(db, partitionId);
    const peerId = String(deriveRaftRsPeerId(replicaId));
    const committedVoter = activeVoters.size > 0 && activeVoters.has(peerId);
    const {locallyExcludedFenced, recoveryTargetRecord} = readRecoveryFactsIn(
      db, replicaId, activeVoters);
    closeReadOnlyDatabase(db);
    db = null;
    const lifecycle = raftRsLifecycleAdministration.readReplicaLifecycle(
      dbPath, partitionId, replicaId);
    const lifecycleClosed = raftRsLifecycleAdministration.isRetired(lifecycle);
    return Object.freeze({
      readable: true,
      committedVoter,
      locallyExcludedFenced,
      lifecycleClosed,
      recoveryTargetRecord,
      errorCode: null,
    });
  } catch (error) {
    return unreadableInspection(error?.code ?? null);
  } finally {
    closeReadOnlyDatabase(db);
  }
}

export {inspectOnDiskDurableReplicaVoter};

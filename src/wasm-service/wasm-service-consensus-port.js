// How a WASM service replica runs on its raft-rs semantic operation port
// (design R4 §2(b)): one durable database holds the group's consensus record
// and the session KV store, the request states the group's own requirements,
// a port its runtime owner refused is the replica's typed startup refusal,
// and both handles are released. The port's runtime owner makes every Raft
// decision; nothing here reproduces one.

import {requireInstance} from '../control-plane/owners/service-instance-contract.js';
import {
  assertConsensusNotHeldAtOpen,
  assertRaftOperationSucceeded,
  consensusOpeningFailure,
} from '../raft/raft-operation-port.js';
import {ENTITY_TYPE} from '../constants/addresses.js';
import {CONSENSUS_CREATION_OPENING as OPENING} from '../service/service-consensus-creation-intent.js';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {COLUMN, TABLES} from '../constants/index.js';
import {SERVICE_TYPE, isPartitionCleanupServiceRow} from
  '../constants/service.js';
import {sendRaftEnvelope} from '../raft/raft-packet-utils.js';
import {genesisStamp} from '../raft/raft-committed-membership-stamp.js';
import {
  RAFT_COMMITTED_ENTRY_APPLY_MODE,
  RAFT_OPERATION_PORT_REQUEST,
  hostedConsensusSubstrate,
} from '../raft/raft-operation-port-request.js';
import {
  awaitPortBackgroundMaintenanceIdle,
  createRaftRsOperationPort,
} from '../raft/raft-rs-operation-port.js';
import {resolveReplicaRaftTiming} from '../raft/replica-raft-timing.js';
import {REPLICA_DB_PRAGMA} from '../storage/storage-constants.js';
import {
  WASM_SERVICE_ERROR_MSG,
  WASM_SERVICE_FOUNDING_REFUSAL,
} from './wasm-service-constants.js';

const LOCAL_STR_STRING = 'string';
const SQLITE_MEMORY_PATH = ':memory:';
const STORAGE_FILE_MISSING = 'ENOENT';

/**
 * Refuse a replica without its own durable consensus file.
 * @param {string} dbPath - The configured database path.
 */
function assertDurableDbPath(dbPath) {
  if (typeof dbPath !== LOCAL_STR_STRING || dbPath.length === 0) {
    throw new Error(WASM_SERVICE_ERROR_MSG.MISSING_DB_PATH);
  }
  if (dbPath === SQLITE_MEMORY_PATH) {
    throw new Error(WASM_SERVICE_ERROR_MSG.IN_MEMORY_DB_PATH_REFUSED);
  }
}

/**
 * A typed founding-identity refusal.
 * @param {string} code - Its WASM_SERVICE_FOUNDING_REFUSAL code.
 * @param {string} message - Its message.
 * @return {Error} The error, carrying the code.
 */
function foundingRefusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * @param {*} value - A candidate replica identity.
 * @return {boolean} Whether it is a non-empty identity string.
 */
function isReplicaIdentity(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0;
}

/**
 * Refuse a replica without its explicit founding replica set: the distinct
 * replica identities founding the group, the replica itself among them.
 * Nothing infers a one-member group from the local identity.
 * @param {string} replicaId - The founding replica's identity.
 * @param {Array<string>} replicaIds - The founding replica set.
 */
function assertFoundingReplicaSet(replicaId, replicaIds) {
  if (!Array.isArray(replicaIds) || replicaIds.length === 0) {
    throw foundingRefusal(WASM_SERVICE_FOUNDING_REFUSAL.REPLICA_SET_REQUIRED,
      WASM_SERVICE_ERROR_MSG.REPLICA_SET_REQUIRED);
  }
  const identities = new Set(replicaIds.filter(isReplicaIdentity));
  if (identities.size !== replicaIds.length) {
    throw foundingRefusal(WASM_SERVICE_FOUNDING_REFUSAL.REPLICA_SET_INVALID,
      WASM_SERVICE_ERROR_MSG.REPLICA_SET_INVALID);
  }
  if (!identities.has(replicaId)) {
    throw foundingRefusal(WASM_SERVICE_FOUNDING_REFUSAL.REPLICA_NOT_IN_SET,
      WASM_SERVICE_ERROR_MSG.REPLICA_NOT_IN_SET);
  }
}

/**
 * The Raft group the replica's port is opened for: its creation's group, or
 * - without one - its service definition.
 * @param {Object} replica - The WASM service replica.
 * @return {string} The group id.
 */
function wasmServiceConsensusGroupId(replica) {
  if (replica.consensusCreation === null) {
    return replica.serviceDefinitionId;
  }
  return replica.consensusCreation.identity.groupId;
}

// The replica's opening: the WASM-service domain, for the group the port was
// opened for. Its typed startup refusal is the port's one refusal.
function wasmServiceConsensusOpening(replica) {
  return {domain: ENTITY_TYPE.WASM_SERVICE,
    identity: {groupId: wasmServiceConsensusGroupId(replica),
      replicaId: replica.replicaId}};
}

/**
 * The address of a replica identity: the node its services row places it
 * on. A peer without a placing row is unresolved - the port records the
 * failed delivery and resolves again on the next send, so a row that
 * appears later is used at once. Nothing guesses a peer's node.
 * @param {Object} replica - The WASM service replica.
 * @param {string} replicaIdentity - The identity to place.
 * @return {string} Its unified address.
 * @throws {Error} When no services row places the peer.
 */
function resolveWasmServicePeerAddress(replica, replicaIdentity) {
  if (replicaIdentity === replica.replicaId) {
    return replica.unifiedAddress;
  }
  if (replica.consensusCreation !== null) {
    const peer = replica.consensusCreation.identity.peers.find((candidate) =>
      candidate.physicalReplicaId === replicaIdentity);
    if (!peer) throw new Error(`${WASM_SERVICE_ERROR_MSG.PEER_UNPLACED}: ${replicaIdentity}`);
    return replica.addressManager.format(peer.nodeId, SERVICE_TYPE.WASM_SERVICE, replicaIdentity);
  }
  const row = replica.systemTableCache?.get(TABLES.SERVICES, replicaIdentity);
  const placedNodeId = row && !isPartitionCleanupServiceRow(row) ?
    row[COLUMN.NODE_ID] : null;
  if (!placedNodeId) {
    throw new Error(
      `${WASM_SERVICE_ERROR_MSG.PEER_UNPLACED}: ${replicaIdentity}`,
    );
  }
  return replica.addressManager.format(
    placedNodeId,
    SERVICE_TYPE.WASM_SERVICE,
    replicaIdentity,
  );
}

/**
 * The group's own requirements, stated once (the port request boundary).
 * @param {Object} replica - The WASM service replica.
 * @return {Object} Its RAFT_OPERATION_PORT_REQUEST.
 */
function wasmServiceConsensusRequest(replica) {
  return {
    [RAFT_OPERATION_PORT_REQUEST.GROUP_ID]: wasmServiceConsensusGroupId(replica),
    [RAFT_OPERATION_PORT_REQUEST.PEER_ID]: replica.replicaId,
    [RAFT_OPERATION_PORT_REQUEST.PEER_ADDRESS]: replica.unifiedAddress,
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS]: replica.replicaIds,
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_MEMBERSHIP]:
      // No founding placement is committed for a WASM service group: its
      // peers are addressed by its own resolver (follow-up of C3).
      genesisStamp(replica.replicaIds, {}),
    [RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE]: replica.db,
    [RAFT_OPERATION_PORT_REQUEST.TIMING]: resolveReplicaRaftTiming(replica),
    [RAFT_OPERATION_PORT_REQUEST.SUBSTRATE]: hostedConsensusSubstrate(replica),
    [RAFT_OPERATION_PORT_REQUEST.DEFER_ELECTION]: false,
    [RAFT_OPERATION_PORT_REQUEST.SEND_TO_PEER]: (peerAddress, envelope) =>
      sendRaftEnvelope(replica.transport, peerAddress, envelope),
    [RAFT_OPERATION_PORT_REQUEST.RESOLVE_PEER_ADDRESS]: (replicaIdentity) =>
      resolveWasmServicePeerAddress(replica, replicaIdentity),
    // Runs inside the transaction that also advances the applied state.
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY]: (committed) =>
      replica.applyCommittedEntry(committed),
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY_MODE]:
      RAFT_COMMITTED_ENTRY_APPLY_MODE.SYNCHRONOUS,
  };
}

/**
 * Open the replica's durable database, creating its service directory.
 * @param {Object} replica - The WASM service replica.
 * @return {Object} The open connection, also held as replica.db.
 */
function openWasmServiceDatabase(replica) {
  if (replica.creationOpening?.outcome === OPENING.RETAINED) {
    try {
      fs.statSync(replica.dbPath);
    } catch (error) {
      requireInstance(error.code !== STORAGE_FILE_MISSING, OPENING.STORAGE_MISSING);
      throw error;
    }
  } else {
    fs.mkdirSync(path.dirname(replica.dbPath), {recursive: true});
  }
  replica.db = new Database(replica.dbPath, {
    fileMustExist: replica.creationOpening?.outcome === OPENING.RETAINED,
  });
  replica.db.pragma(REPLICA_DB_PRAGMA.AUTO_VACUUM);
  replica.db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  replica.db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  replica.db.pragma(REPLICA_DB_PRAGMA.WAL_AUTOCHECKPOINT);
  return replica.db;
}

/**
 * Open the replica's operation port over its open database. A port the
 * runtime owner refused, or one that opened its group held by its host
 * failure, is the typed startup refusal; the caller releases what was
 * acquired.
 * @param {Object} replica - The WASM service replica.
 * @return {Object} The port, also held as replica.raft.
 */
function openWasmServiceConsensusPort(replica) {
  try {
    replica.raft = createRaftRsOperationPort(
      wasmServiceConsensusRequest(replica));
  } catch (error) {
    throw consensusOpeningFailure(error, wasmServiceConsensusOpening(replica));
  }
  assertConsensusNotHeldAtOpen(replica.raft.readStatus(),
    wasmServiceConsensusOpening(replica));
  return replica.raft;
}

/**
 * Release the port, then the database it ran over.
 * @param {Object} replica - The WASM service replica.
 * @return {Promise<void>}
 */
function closeWasmServiceConsensus(replica) {
  if (replica.consensusCloseSettlement) {
    return replica.consensusCloseSettlement;
  }
  // Install the in-flight identity before a close callback can re-enter.
  const {promise, resolve, reject} = Promise.withResolvers();
  replica.consensusCloseSettlement = promise;
  const port = replica.raft;
  const db = replica.db;
  const kvStore = replica.kvStore;
  const release = async () => {
    if (port) {
      try {
        assertRaftOperationSucceeded(await port.close());
      } finally {
        await awaitPortBackgroundMaintenanceIdle(port);
      }
    }
    if (replica.raft === port) {
      replica.raft = null;
    }
    if (kvStore) {
      await kvStore.close();
      if (replica.kvStore === kvStore) {
        replica.kvStore = null;
      }
    }
    if (db?.open) {
      db.close();
    }
    if (replica.db === db) {
      replica.db = null;
    }
  };
  release().then(() => {
    replica.consensusCloseSettlement = null;
    resolve();
  }, (error) => {
    replica.consensusCloseSettlement = null;
    reject(error);
  });
  return promise;
}

export {
  assertDurableDbPath,
  assertFoundingReplicaSet,
  closeWasmServiceConsensus,
  openWasmServiceConsensusPort,
  openWasmServiceDatabase,
};

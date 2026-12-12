// How a message-group replica runs on its raft-rs semantic operation port
// (design R3): the durable replica database that holds its consensus record,
// the request that states the group's own requirements, the typed startup
// refusal of a port its runtime owner refused, a lone replica's leadership,
// the replica's own committed configuration, and the release of both
// handles. The port's runtime owner makes every Raft decision; nothing here
// reproduces one.

import {
  assertConsensusNotHeldAtOpen,
  assertRaftOperationSucceeded,
  consensusInitRefusedError,
  consensusOpeningFailure,
} from '../raft/raft-operation-port.js';
import {ENTITY_TYPE} from '../constants/addresses.js';
import {COLUMN, SERVICE_TYPE, TABLES} from '../constants/index.js';
import {ConfigurationManager} from '../config/configuration-manager.js';
import {CONFIG_KEY} from '../config/config-constants.js';
import {bindTimeSourceScheduling} from '../time/time-source.js';
import {isPeerRowStatusAdmissible} from '../rebalancer/replica-status.js';
import {awaitPortBackgroundMaintenanceIdle} from '../raft/raft-rs-operation-port.js';
import {MESSAGE_GROUP_COMMAND_TYPE} from './constants.js';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {sendRaftEnvelope} from '../raft/raft-packet-utils.js';
import {
  COMMITTED_MEMBERSHIP_READ_PURPOSE,
  COMMITTED_MEMBERSHIP_REFUSAL,
} from '../raft/raft-committed-membership-constants.js';
import {durableRecordBootstrap, genesisStamp} from
  '../raft/raft-committed-membership-stamp.js';
import {
  RAFT_OPERATION,
  RAFT_OPERATION_OUTCOME,
} from '../raft/raft-operation-port-constants.js';
import {
  RAFT_COMMITTED_ENTRY_APPLY_MODE,
  RAFT_OPERATION_PORT_REQUEST,
  hostedConsensusSubstrate,
} from '../raft/raft-operation-port-request.js';
import {committedMembershipRefusal} from
  '../raft/raft-rs-committed-membership-read.js';
import {committedPeerAddress} from '../raft/raft-rs-committed-peer-address.js';
import {RAFT_COMPACTION_OUTCOME} from '../raft/compaction-policy.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {RaftRsDurableStore} from '../raft/raft-rs-durable-store.js';
import {
  SNAPSHOT_WORKER_TASK,
  runSingleWriterIncrementalVacuumAsync,
  runSnapshotWorkerTask,
} from '../raft/snapshot-io-worker.js';
import {REPLICA_DB_PRAGMA} from '../storage/storage-constants.js';
import {retireCdcCommitWaiters} from './message-group-cdc-committed-acceptance.js';
import {turnChainValue} from '../raft/raft-rs-turn-answer.js';

const MESSAGE_GROUP_COMPACTION_MIB = 1024 * 1024;
const MESSAGE_GROUP_COMPACTION_DEFAULT = Object.freeze({
  ENTRY_THRESHOLD: 500,
  BYTE_THRESHOLD_BYTES: 4 * MESSAGE_GROUP_COMPACTION_MIB,
  INTERVAL_MS: 5000,
  REQUIRED_REPLICA_COUNT: 3,
});
const MESSAGE_GROUP_COMPACTION_OUTCOME = Object.freeze({
  COMPACTED: 'compacted',
  BELOW_THRESHOLD: 'below_threshold',
  ALREADY_IN_FLIGHT: 'already_in_flight',
  NOT_READY: 'not_ready',
  PEER_LAGGING: 'peer_lagging',
  TICK_FAILED: 'tick_failed',
});
const NO_MIRROR_EFFECTS_PRUNE = () => {};

// The replica's opening: the message-group domain, for its group. Its typed
// startup refusal is the port's one refusal - the runtime owner refused to
// open the group, the port opened it held by its host failure, or a lone
// replica's campaign was refused.
function messageGroupConsensusOpening(service) {
  return {domain: ENTITY_TYPE.MESSAGE_GROUP,
    identity: {groupId: service.groupId, replicaId: service.replicaId}};
}

/**
 * Whether the replica opens without scheduling its own ticks: elections are
 * deferred until every replica of the group is registered, or the replica
 * joins an existing group and takes part only once its join converged.
 * @param {Object} service - The message-group replica.
 * @return {boolean} True when the port must not schedule at open.
 */
function shouldDeferConsensusScheduling(service) {
  return service.deferElection === true ||
    service.isJoiningExistingGroup === true ||
    service.deferElectionUntilJoinConvergence === true;
}

/**
 * The address of a replica identity: this replica's own address, or the
 * unified address on the node the group's committed configuration placed the
 * peer (the port's second argument). Status-free by construction: the
 * runtime resolves addresses while it computes a status. A peer without a
 * committed node refuses typed (peer_not_in_configuration); no row or hint
 * list stands in for it.
 * @param {Object} service - The message-group replica.
 * @param {string} replicaIdentity - The identity to place.
 * @param {string|null} committedNodeId - Its committed node, or null.
 * @return {string} Its unified address.
 */
function resolveConsensusPeerAddress(service, replicaIdentity, committedNodeId) {
  if (replicaIdentity === service.replicaId) {
    return service.unifiedAddress;
  }
  return committedPeerAddress(ENTITY_TYPE.MESSAGE_GROUP, replicaIdentity,
    committedNodeId);
}

/**
 * The group's own requirements, stated once (the port request boundary).
 * @param {Object} service - The message-group replica.
 * @return {Object} Its RAFT_OPERATION_PORT_REQUEST.
 */
function messageGroupConsensusRequest(service, cdcCommitLifetime) {
  return {
    [RAFT_OPERATION_PORT_REQUEST.GROUP_ID]: service.groupId,
    [RAFT_OPERATION_PORT_REQUEST.PEER_ID]: service.replicaId,
    [RAFT_OPERATION_PORT_REQUEST.PEER_ADDRESS]: service.unifiedAddress,
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_PEER_IDS]: service.replicaIds,
    // The founders a replica without a durable record opens from; a
    // replica with one reopens from that record alone. A replica handed its
    // own bootstrap (a fresh learner: its installed image only) opens from it.
    [RAFT_OPERATION_PORT_REQUEST.BOOTSTRAP_MEMBERSHIP]:
      service.bootstrapMembership ?? (
        service.identityExisted === true ?
          durableRecordBootstrap() :
          // The founding placement commits each founder's node.
          genesisStamp(service.replicaIds, service.founderNodeIds)
      ),
    // A replica that joins an existing group under that stamp holds no
    // founder's history: with no record it is refused (O4).
    [RAFT_OPERATION_PORT_REQUEST.JOINING_EXISTING_GROUP]:
      service.isJoiningExistingGroup === true,
    // The seed's durable services row proves this founder opened before
    // (the open-time rule): without its record it is refused reseed-required.
    [RAFT_OPERATION_PORT_REQUEST.IDENTITY_EXISTED]:
      service.identityExisted === true,
    // A first opening whose services row is not yet durable steps nothing
    // until that write is confirmed (the partition create's identity record).
    ...(service.identityRecorded === null ? {} : {
      [RAFT_OPERATION_PORT_REQUEST.IDENTITY_RECORDED]:
        service.identityRecorded,
    }),
    [RAFT_OPERATION_PORT_REQUEST.DURABLE_STORAGE]: service.db,
    [RAFT_OPERATION_PORT_REQUEST.TIMING]: service.raftTimingConfig,
    [RAFT_OPERATION_PORT_REQUEST.SUBSTRATE]: hostedConsensusSubstrate(service),
    [RAFT_OPERATION_PORT_REQUEST.DEFER_ELECTION]:
      shouldDeferConsensusScheduling(service),
    [RAFT_OPERATION_PORT_REQUEST.SEND_TO_PEER]: (peerAddress, envelope) =>
      sendRaftEnvelope(service.transport, peerAddress, envelope),
    [RAFT_OPERATION_PORT_REQUEST.RESOLVE_PEER_ADDRESS]:
      (replicaIdentity, committedNodeId) =>
        resolveConsensusPeerAddress(service, replicaIdentity, committedNodeId),
    // Runs inside the transaction that also advances the applied state.
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY]: (committed) =>
      service.applyCommittedEntry(committed, cdcCommitLifetime),
    [RAFT_OPERATION_PORT_REQUEST.APPLY_COMMITTED_ENTRY_MODE]:
      RAFT_COMMITTED_ENTRY_APPLY_MODE.SYNCHRONOUS,
  };
}

/**
 * Open the replica's durable database (creating its group directory, as a
 * partition replica creates its own) and its operation port over it. A
 * port the runtime owner refused, or one that opened its group held by its
 * host failure, is the replica's typed startup refusal; the caller releases
 * what was acquired.
 * @param {Object} service - The message-group replica.
 * @return {Object} The port, also held as service.raft.
 */
function openMessageGroupConsensusPort(service) {
  retireCdcCommitWaiters(service);
  fs.mkdirSync(path.dirname(service.dbPath), {recursive: true});
  service.db = new Database(service.dbPath);
  service.db.pragma(REPLICA_DB_PRAGMA.AUTO_VACUUM);
  service.db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  service.db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  service.db.pragma(REPLICA_DB_PRAGMA.WAL_AUTOCHECKPOINT);
  service.cdcCommitLifetime = Object.freeze({});
  try {
    service.raft = service.createOperationPort(
      messageGroupConsensusRequest(service, service.cdcCommitLifetime));
  } catch (error) {
    throw consensusOpeningFailure(error, messageGroupConsensusOpening(service));
  }
  assertConsensusNotHeldAtOpen(service.raft.readStatus(),
    messageGroupConsensusOpening(service));
  return service.raft;
}

/**
 * A lone replica leads its own group: it campaigns once through its port,
 * and a refused campaign is a group that can never serve a write, so it is
 * the typed startup refusal. Below its participation gate it campaigns
 * nothing; its scheduling is armed for the gate's opening instead.
 * @param {Object} service - The message-group replica.
 * @return {Promise<void>}
 */
async function leadLoneMessageGroup(service) {
  if (service.raft.readStatus()?.gateOpen === false) {
    service.raft.startScheduling();
    return;
  }
  const campaign = await turnChainValue(service.raft.campaign());
  if (campaign?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    throw consensusInitRefusedError({...messageGroupConsensusOpening(service),
      answer: campaign});
  }
}

/**
 * This replica's own committed configuration, read through its port's one
 * committed-membership read: by default a witness read (what this replica
 * applied, whether it leads or not); the BOOTSTRAP purpose asks a replica
 * that leads for the configuration a new learner joins (the native owner
 * refuses it anywhere but on the leader, for a joint configuration and for
 * an unreserved identity).
 * @param {Object} service - The message-group replica ({raft}).
 * @param {string} [purpose] - A COMMITTED_MEMBERSHIP_READ_PURPOSE.
 * @return {Object} The port's frozen COMMITTED or REFUSED answer.
 */
function readMessageGroupCommittedMembership(service,
  purpose = COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS) {
  const read = service.raft?.[RAFT_OPERATION.READ_COMMITTED_MEMBERSHIP];
  if (typeof read !== 'function') {
    return committedMembershipRefusal(COMMITTED_MEMBERSHIP_REFUSAL.NOT_HOSTED);
  }
  return read({purpose});
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function resolvePositiveIntOption(value, defaultValue) {
  return isPositiveSafeInt(value) ? value : defaultValue;
}

function readConfiguredMessageGroupReplicaCount() {
  const config = ConfigurationManager.getInstance();
  const configured = config.isInitialized?.() === true ?
    config.get(CONFIG_KEY.MESSAGE_GROUP_REPLICA_COUNT) :
    null;
  return isPositiveSafeInt(configured) ?
    configured :
    MESSAGE_GROUP_COMPACTION_DEFAULT.REQUIRED_REPLICA_COUNT;
}

function resolveRequiredReplicaCount(service, options) {
  if (isPositiveSafeInt(options.requiredReplicaCount)) {
    return options.requiredReplicaCount;
  }
  const groupRow = service.systemTableCache?.get?.(
    TABLES.MESSAGE_GROUPS,
    service.groupId,
  );
  if (isPositiveSafeInt(groupRow?.replica_count)) {
    return groupRow.replica_count;
  }
  return readConfiguredMessageGroupReplicaCount();
}

function hasUnadmittedGroupServiceRows(service, status) {
  const rows = service.systemTableCache?.filter?.(
    TABLES.SERVICES,
    (row) => row?.[COLUMN.GROUP_ID] === service.groupId &&
      row?.[COLUMN.SERVICE_TYPE] === SERVICE_TYPE.MESSAGE_GROUP,
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    return false;
  }
  const committed = new Set([service.replicaId]);
  for (const peer of Array.isArray(status.peers) ? status.peers : []) {
    if (peer?.replicaIdentity) {
      committed.add(peer.replicaIdentity);
    }
  }
  return rows.some((row) => {
    const replicaId = row?.[COLUMN.SERVICE_ID];
    return Boolean(replicaId) &&
      isPeerRowStatusAdmissible(row?.[COLUMN.STATUS]) &&
      !committed.has(replicaId);
  });
}

function evaluateMembershipGate(service, status, options) {
  const peers = Array.isArray(status.peers) ? status.peers : [];
  const committedMemberCount = peers.length + 1;
  const requiredReplicaCount = resolveRequiredReplicaCount(service, options);
  if (committedMemberCount < requiredReplicaCount) {
    return {admitted: false, outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY};
  } else if (hasUnadmittedGroupServiceRows(service, status)) {
    return {admitted: false, outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.PEER_LAGGING};
  }
  return {admitted: true};
}

function compactTargetReady(toIndex) {
  return {ready: true, toIndex};
}

function compactTargetUnavailable(outcome) {
  return {ready: false, outcome};
}

function resolveLeaderSafeCompactIndex(status, upperBound) {
  const peers = Array.isArray(status.peers) ? status.peers : [];
  const progress = status.followerProgress || {};
  let minMatched = upperBound;
  let lagging = false;
  for (const peer of peers) {
    const id = peer?.replicaIdentity;
    const matched = id && Object.hasOwn(progress, id) ? Number(progress[id]) : NaN;
    if (!isPositiveSafeInt(matched)) {
      lagging = true;
      break;
    }
    if (matched < minMatched) {
      minMatched = matched;
    }
  }
  return lagging ?
    compactTargetUnavailable(MESSAGE_GROUP_COMPACTION_OUTCOME.PEER_LAGGING) :
    compactTargetReady(minMatched);
}

function resolveFollowerSafeCompactIndex(service, upperBound) {
  const floor = service.certifiedCompactFloorIndex;
  if (!isPositiveSafeInt(floor)) {
    return compactTargetUnavailable(MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY);
  }
  return compactTargetReady(Math.min(upperBound, floor));
}

function resolveMessageGroupCompactTarget(service, status, appliedIndex, commitIndex, options) {
  const upperBound = Math.min(appliedIndex, commitIndex);
  if (!(upperBound > 0) || status.confChangePending === true) {
    return compactTargetUnavailable(MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY);
  }
  const membershipGate = evaluateMembershipGate(service, status, options);
  if (!membershipGate.admitted) {
    return compactTargetUnavailable(membershipGate.outcome);
  }
  if (status.role === RAFT_ROLE.LEADER) {
    return resolveLeaderSafeCompactIndex(status, upperBound);
  }
  if (status.role === RAFT_ROLE.FOLLOWER) {
    return resolveFollowerSafeCompactIndex(service, upperBound);
  }
  return compactTargetUnavailable(MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY);
}

function isMessageGroupCompactionOpen(service) {
  return Boolean(
    service &&
    !service.isShutdown &&
    !service.startupFailure &&
    !service.shutdownSettlement &&
    !service.consensusCloseSettlement &&
    service.db?.open &&
    service.raft,
  );
}

async function checkpointMessageGroupCompactedWalAsync(service, compaction, options = {}) {
  if (compaction?.outcome !== RAFT_COMPACTION_OUTCOME.COMPACTED ||
      compaction.logDrainComplete === false ||
      !(compaction.removedEntryCount > 0) ||
      !isMessageGroupCompactionOpen(service) ||
      typeof service.dbPath !== 'string' || service.dbPath.length === 0) {
    return null;
  }
  const runWorkerTask = options.runWorkerTask ?? runSnapshotWorkerTask;
  await runSingleWriterIncrementalVacuumAsync(service.db, {
    shouldContinue: () => isMessageGroupCompactionOpen(service),
    timeSource: service.providedTimeSource,
  });
  if (!isMessageGroupCompactionOpen(service)) {
    return null;
  }
  return runWorkerTask(SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE, {
    sourceDbPath: path.resolve(service.dbPath),
    allowTruncate: true,
  });
}

async function drainPendingMessageGroupLogAsync(service, compactedIndex, options) {
  const store = new RaftRsDurableStore(service.db);
  const compaction = await store.drainCompactedLogPrefixAsync(service.groupId, {
    deleteChunkSize: options.deleteChunkSize,
    scheduling: bindTimeSourceScheduling(service.providedTimeSource),
  });
  await checkpointMessageGroupCompactedWalAsync(service, compaction, options);
  return Object.freeze({
    outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.COMPACTED,
    compactedIndex,
    compaction,
  });
}

const COMPACTION_PLAN_ACTION = Object.freeze({
  COMPACT: 'compact',
  DRAIN: 'drain',
  SKIP: 'skip',
});

function buildCompactionDrainOrSkipPlan(hasPendingDrain, compactedIndex, outcome, details) {
  const plan = {
    action: hasPendingDrain ? COMPACTION_PLAN_ACTION.DRAIN : COMPACTION_PLAN_ACTION.SKIP,
    compactedIndex,
    outcome,
  };
  return details ? {...plan, details} : plan;
}

function evaluateMessageGroupCompactionPlan(service, status, options) {
  const entryThreshold = resolvePositiveIntOption(
    options.entryThreshold,
    MESSAGE_GROUP_COMPACTION_DEFAULT.ENTRY_THRESHOLD,
  );
  const byteThresholdBytes = resolvePositiveIntOption(
    options.byteThresholdBytes,
    MESSAGE_GROUP_COMPACTION_DEFAULT.BYTE_THRESHOLD_BYTES,
  );
  const compactedIndex = Number(
    RaftRsDurableStore.readSnapshotIndexIn(service.db, service.groupId),
  );
  const metadata = RaftRsDurableStore.readDurableMetadataIn(service.db, service.groupId);
  const hasPendingDrain = compactedIndex > 0 &&
    RaftRsDurableStore.hasCompactedLogRowsIn(service.db, service.groupId, compactedIndex);
  const target = resolveMessageGroupCompactTarget(
    service, status, Number(metadata.appliedIndex), Number(metadata.hardState?.commit ?? 0),
    options,
  );
  if (!target.ready || target.toIndex <= compactedIndex) {
    return buildCompactionDrainOrSkipPlan(
      hasPendingDrain,
      compactedIndex,
      target.ready ? MESSAGE_GROUP_COMPACTION_OUTCOME.BELOW_THRESHOLD : target.outcome,
    );
  }
  const pendingEntries = target.toIndex - compactedIndex;
  const pendingBytes = RaftRsDurableStore.readLogDataBytesInRangeIn(
    service.db, service.groupId, compactedIndex, target.toIndex,
  );
  if (pendingEntries < entryThreshold && pendingBytes < byteThresholdBytes) {
    return buildCompactionDrainOrSkipPlan(
      hasPendingDrain,
      compactedIndex,
      MESSAGE_GROUP_COMPACTION_OUTCOME.BELOW_THRESHOLD,
      {pendingEntries, pendingBytes, entryThreshold, byteThresholdBytes},
    );
  }
  return {
    action: COMPACTION_PLAN_ACTION.COMPACT,
    toIndex: target.toIndex,
    pendingEntries,
    pendingBytes,
  };
}

async function proposeLeaderCompactFloorIfNeeded(service, status, compactedIndex) {
  if (status.role !== RAFT_ROLE.LEADER ||
      !(Array.isArray(status.peers) && status.peers.length > 0) ||
      !isMessageGroupCompactionOpen(service)) {
    return;
  }
  const currentFloor = isPositiveSafeInt(service.certifiedCompactFloorIndex) ?
    service.certifiedCompactFloorIndex : 0;
  if (compactedIndex <= currentFloor) {
    return;
  }
  await turnChainValue(service.raft.propose({
    type: MESSAGE_GROUP_COMMAND_TYPE.COMPACT_FLOOR,
    safeCompactIndex: compactedIndex,
  }));
}

async function executeMessageGroupCompactionTick(service, options = {}) {
  if (!isMessageGroupCompactionOpen(service) ||
      !RaftRsDurableStore.hasDurableRecordIn(service.db, service.groupId)) {
    return Object.freeze({outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY});
  }
  const status = service.raft.readStatus();
  if (status?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    return Object.freeze({outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY});
  }
  const plan = evaluateMessageGroupCompactionPlan(service, status, options);
  if (plan.action === COMPACTION_PLAN_ACTION.DRAIN) {
    return drainPendingMessageGroupLogAsync(service, plan.compactedIndex, options);
  }
  if (plan.action === COMPACTION_PLAN_ACTION.SKIP) {
    return Object.freeze({
      outcome: plan.outcome,
      compactedIndex: plan.compactedIndex,
      ...(plan.details || {}),
    });
  }
  const store = new RaftRsDurableStore(service.db);
  const compaction = await store.compactCommittedPrefixAsync(
    service.groupId,
    {
      toIndex: plan.toIndex,
      retentionFloorIndex: plan.toIndex,
      deleteChunkSize: options.deleteChunkSize,
      scheduling: bindTimeSourceScheduling(service.providedTimeSource),
    },
    NO_MIRROR_EFFECTS_PRUNE,
  );
  await checkpointMessageGroupCompactedWalAsync(service, compaction, options);
  if (compaction.outcome === RAFT_COMPACTION_OUTCOME.COMPACTED) {
    await proposeLeaderCompactFloorIfNeeded(service, status, plan.toIndex);
  }
  return Object.freeze({
    outcome: compaction.outcome === RAFT_COMPACTION_OUTCOME.COMPACTED ?
      MESSAGE_GROUP_COMPACTION_OUTCOME.COMPACTED :
      MESSAGE_GROUP_COMPACTION_OUTCOME.BELOW_THRESHOLD,
    compactedIndex: plan.toIndex,
    pendingEntries: plan.pendingEntries,
    pendingBytes: plan.pendingBytes,
    compaction,
  });
}

/**
 * Evaluate and compact the message-group replica's durable `_raft_rs_log`
 * prefix once its applied log exceeds the entry or byte ceiling (respecting
 * every peer's `followerProgress` matchIndex on leaders), then drain WAL and
 * reclaim freelist pages off-thread.
 * @param {Object} service - MessageGroupService instance.
 * @param {Object} [options] - Threshold/worker overrides.
 * @return {Promise<Object>} Frozen typed compaction tick result.
 */
function compactMessageGroupRaftLogOnce(service, options = {}) {
  if (service.raftLogCompactionInFlight) {
    return Promise.resolve(
      Object.freeze({outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.ALREADY_IN_FLIGHT}),
    );
  }
  const run = (async () => {
    try {
      return await executeMessageGroupCompactionTick(service, options);
    } catch (error) {
      return Object.freeze({
        outcome: MESSAGE_GROUP_COMPACTION_OUTCOME.TICK_FAILED,
        error: error?.message || String(error),
      });
    }
  })();
  const tracked = run.finally(() => {
    if (service.raftLogCompactionInFlight === tracked) {
      service.raftLogCompactionInFlight = null;
    }
  });
  service.raftLogCompactionInFlight = tracked;
  return tracked;
}

function startMessageGroupLogCompaction(service) {
  if (service.raftLogCompactionTimer != null) {
    return;
  }
  const intervalMs = resolvePositiveIntOption(
    service.raftLogCompactionIntervalMs,
    MESSAGE_GROUP_COMPACTION_DEFAULT.INTERVAL_MS,
  );
  const timer = {timeSource: service.timeSource};
  timer.handle = timer.timeSource.setInterval(() => {
    if (service.raftLogCompactionTimer === timer) {
      compactMessageGroupRaftLogOnce(service);
    }
  }, intervalMs);
  service.raftLogCompactionTimer = timer;
  timer.handle.unref?.();
}

function clearMessageGroupLogCompactionTimer(service) {
  const timer = service.raftLogCompactionTimer;
  if (timer != null) {
    service.raftLogCompactionTimer = null;
    timer.timeSource.clearInterval(timer.handle);
  }
}

/**
 * Release the port, then the database it ran over.
 * @param {Object} service - The message-group replica.
 * @return {Promise<void>}
 */
function closeMessageGroupConsensus(service) {
  clearMessageGroupLogCompactionTimer(service);
  retireCdcCommitWaiters(service);
  service.cdcCommitLifetime = null;
  if (service.consensusCloseSettlement) {
    return service.consensusCloseSettlement;
  }
  // Install the in-flight identity before a close callback can re-enter.
  const {promise, resolve, reject} = Promise.withResolvers();
  service.consensusCloseSettlement = promise;
  const port = service.raft;
  const db = service.db;
  const release = async () => {
    if (service.raftLogCompactionInFlight) {
      await Promise.allSettled([service.raftLogCompactionInFlight]);
    }
    if (port) {
      try {
        assertRaftOperationSucceeded(await port.close());
      } finally {
        await awaitPortBackgroundMaintenanceIdle(port);
      }
    }
    if (service.raft === port) {
      service.raft = null;
    }
    if (db?.open) {
      db.close();
    }
    if (service.db === db) {
      service.db = null;
    }
  };
  release().then(() => {
    service.consensusCloseSettlement = null;
    resolve();
  }, (error) => {
    service.consensusCloseSettlement = null;
    reject(error);
  });
  return promise;
}

export {
  MESSAGE_GROUP_COMPACTION_DEFAULT,
  MESSAGE_GROUP_COMPACTION_OUTCOME,
  closeMessageGroupConsensus,
  compactMessageGroupRaftLogOnce,
  leadLoneMessageGroup,
  openMessageGroupConsensusPort,
  readMessageGroupCommittedMembership,
  startMessageGroupLogCompaction,
};

// Raft snapshot compacted-follower catch-up orchestrator (quest
// raft-snapshot-compacted-follower-catchup, spec
// solve/specs/raft-snapshot-transfer-install/compacted-follower-catchup-
// design.md, S4). Leader side: turn one typed install_snapshot decision
// (emitted by the consensus catch-up decision owner) into a served snapshot transfer — resolve the
// follower nodeId and replica identity from the unified address, select the
// NEWEST eligible sealed generation (index >= the leader boundary; anything
// older is an unbounded install-dispatch loop, not benign) whose raft
// configuration record names the follower under the receiver's own predicate
// (quest snapshot-generation-names-follower: an image that does not name the
// follower is refused by its receiver), create one via S1 creation when none
// exists (an installed leader re-checkpoints at its own boundary thanks to the
// S2 fallback), and serve it over an injected channel with per-follower
// single-flight. Follower side: drive the received generation
// through the established closed-handle boundary — shutdown, install,
// recreate via the injected PartitionService factory, and hand the
// replacement to the caller's registry callback (this module NEVER mutates
// replica registries itself; production wiring is S6 scope). Every refusal
// or failure is a typed frozen outcome.

import path from 'node:path';

import {AddressManager} from '../address/address-manager.js';
import {buildReplacementServiceOptions} from '../partition/partition-reopen-options.js';
import {ConfigurationManager} from '../config/configuration-manager.js';
import {CONFIG_KEY} from '../config/config-key-constants.js';
import {ENTITY_TYPE} from '../constants/addresses.js';
import {TABLES} from '../constants/tables.js';
import {
  CLUSTER_ID_CONFIG_KEY,
} from '../bootstrap/cluster-identity-constants.js';
import {
  selectLatestPublishedMembershipEpoch,
} from '../control-plane/membership-epoch-contract.js';

import {
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
} from './snapshot-checkpoint-constants.js';
import {
  createSqliteStateMachineCheckpoint,
  listCheckpointGenerations,
  readCheckpointDescriptor,
} from './snapshot-checkpoint-store.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME,
  RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
} from './snapshot-catchup-constants.js';
import {requestSnapshotInstall} from './snapshot-install.js';
import {snapshotImageNamesReceiver} from './snapshot-receiver-admission.js';
import {
  pinCatchupInstallRoot,
  pinGenerationInProcess,
} from './snapshot-retention.js';
import {RAFT_SNAPSHOT_INSTALL_OUTCOME} from './snapshot-install-constants.js';
import {
  RAFT_SNAPSHOT_TRANSFER_ABORT_REASON,
  RAFT_SNAPSHOT_TRANSFER_OUTCOME,
} from './snapshot-transfer-constants.js';
import {
  snapshotTransferAborted,
} from './snapshot-transfer-receiver.js';
import {
  receiveSnapshotTransfer,
  serveSnapshotTransfer,
} from './snapshot-transfer.js';

const DISPATCH = RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME;
const INSTALL_ORCHESTRATION = RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME;
const CATCHUP_TYPEOF = Object.freeze({
  FUNCTION: 'function',
  OBJECT: 'object',
});
const SERVICE_SHUTDOWN_DURING_CATCHUP_DETAIL = 'service_shutdown_during_catchup';
// A dispatched image only ever feeds a follower-catchup install, whose
// receiver admits an established voter as well as a learner
// (snapshot-install.js passes allowEstablishedReceiver for that arm).
const FOLLOWER_CATCHUP_RECEIVER = true;
const TRANSFER_ID_PREFIX = 'snapshot-catchup';
const TRANSFER_ID_SEPARATOR = '-';

// Per-service catch-up lifecycle owner field: lets PartitionService.shutdown()
// abort and await every active leader dispatch or follower install before
// closing storage and releasing control to replica cleanup.
const SNAPSHOT_CATCHUP_LIFECYCLE_FIELD = Symbol('snapshotCatchupLifecycle');

function isServiceObject(service) {
  return Boolean(service) && typeof service === CATCHUP_TYPEOF.OBJECT;
}

function ensureSnapshotCatchupLifecycle(service) {
  let lifecycle = service[SNAPSHOT_CATCHUP_LIFECYCLE_FIELD];
  if (!lifecycle) {
    lifecycle = {
      abortController: new AbortController(),
      activeTransfers: new Set(),
    };
    service[SNAPSHOT_CATCHUP_LIFECYCLE_FIELD] = lifecycle;
  }
  return lifecycle;
}

function trackServiceSnapshotCatchup(service, work) {
  if (!isServiceObject(service)) {
    return Promise.resolve().then(() => work({
      signal: undefined,
      markDrivingShutdown() {},
    }));
  }
  const lifecycle = ensureSnapshotCatchupLifecycle(service);
  const entry = {
    drivingShutdown: false,
    promise: undefined,
  };
  let promise;
  try {
    promise = Promise.resolve(work({
      signal: lifecycle.abortController.signal,
      markDrivingShutdown() {
        entry.drivingShutdown = true;
      },
    }));
  } catch (error) {
    promise = Promise.reject(error);
  }
  entry.promise = promise;
  lifecycle.activeTransfers.add(entry);
  const cleanup = () => {
    lifecycle.activeTransfers.delete(entry);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

async function abortAndDrainServiceSnapshotCatchup(service) {
  if (!isServiceObject(service)) {
    return;
  }
  const lifecycle = ensureSnapshotCatchupLifecycle(service);
  if (!lifecycle.abortController.signal.aborted) {
    lifecycle.abortController.abort();
  }
  const pending = [];
  for (const entry of [...lifecycle.activeTransfers]) {
    if (entry.drivingShutdown !== true && entry.promise) {
      pending.push(entry.promise);
    }
  }
  if (pending.length > 0) {
    await Promise.allSettled(pending);
  }
}

function resolveCatchupAbortSignal(callerSignal, serviceSignal) {
  const signals = [];
  if (callerSignal) {
    signals.push(callerSignal);
  }
  if (serviceSignal && serviceSignal !== callerSignal) {
    signals.push(serviceSignal);
  }
  if (signals.length === 0) {
    return undefined;
  }
  if (signals.length === 1) {
    return signals[0];
  }
  return globalThis.AbortSignal.any(signals);
}

// Default per-process single-flight registry (nodeId -> in-flight value).
// The value starts as the SELECTION_PENDING placeholder and becomes the
// resolved generationIndex the moment a generation is selected or created
// (recorded synchronously with selection — no await in between), so the S5
// retention sweep can pin every generation currently being served. Tests may
// inject their own map through options.inflightByFollower.
const DEFAULT_INFLIGHT_BY_FOLLOWER = new Map();
const INFLIGHT_SELECTION_PENDING = true;

/**
 * Generation indexes currently pinned by in-flight snapshot dispatches
 * (the S5 retention in-process pin source). Entries still awaiting
 * generation selection carry the boolean placeholder and are excluded.
 * @param {Map} [inflightMap] injected single-flight registry (defaults to
 *   the per-process registry)
 * @return {number[]} frozen in-flight generation indexes
 */
function listInFlightGenerationIndexes(
  inflightMap = DEFAULT_INFLIGHT_BY_FOLLOWER) {
  return Object.freeze([...inflightMap.values()]
    .filter((value) => Number.isSafeInteger(value)));
}

function dispatchResult(outcome, extra = {}) {
  return Object.freeze({outcome, ...extra});
}

function orchestrationResult(outcome, extra = {}) {
  return Object.freeze({outcome, ...extra});
}

/**
 * Compose the checkpoint identity this deployment pins snapshots to:
 * clusterId from the durable cluster identity (the replicated CONFIG-row
 * singleton, threaded in as options.clusterId by the cache-backed builder),
 * falling back to deployment configuration
 * (CONFIG_KEY.RAFT_SNAPSHOT_CLUSTER_ID, defaulted) only while the durable
 * identity is not yet visible; raftGroupId = partitionId, entity from the
 * owning partition service, and membershipEpoch from the latest PUBLISHED
 * membership publication epoch in the cached control_plane_publications rows
 * (0 at bootstrap).
 * @param {Object} options identity facts
 * @param {string} options.partitionId owning partition (raft group) id
 * @param {string} options.tableName partition entity (state table) name
 * @param {Array<Object>} [options.publicationRows] cached
 *   control_plane_publications rows
 * @param {string} [options.clusterId] durable cluster identity (CONFIG row)
 * @return {Object} frozen identity
 *   ({clusterId, raftGroupId, entity, membershipEpoch})
 */
function buildSnapshotCatchupIdentity(options) {
  const configuredClusterId = ConfigurationManager.getInstance()
    .get(CONFIG_KEY.RAFT_SNAPSHOT_CLUSTER_ID);
  return Object.freeze({
    clusterId: options.clusterId || configuredClusterId ||
      RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
    raftGroupId: options.partitionId,
    entity: Object.freeze({
      kind: ENTITY_TYPE.PARTITION,
      id: options.tableName,
    }),
    membershipEpoch: selectLatestPublishedMembershipEpoch(
      options.publicationRows),
  });
}

// Cached control_plane_publications rows from a system-table cache (either
// cache API surface), or the empty bootstrap view when no cache is wired.
function readCachedPublicationRows(systemTableCache) {
  if (typeof systemTableCache?.getAll === CATCHUP_TYPEOF.FUNCTION) {
    return systemTableCache.getAll(TABLES.CONTROL_PLANE_PUBLICATIONS) || [];
  }
  if (typeof systemTableCache?.filter === CATCHUP_TYPEOF.FUNCTION) {
    return systemTableCache.filter(
      TABLES.CONTROL_PLANE_PUBLICATIONS, () => true) || [];
  }
  return [];
}

// Durable cluster identity from the replicated CONFIG-row singleton, read
// through the same cache the publication rows come from. Absent row
// (pre-identity cluster or pre-hydration cache) reads as null, leaving the
// configured/default fallback in buildSnapshotCatchupIdentity untouched.
function readCachedClusterId(systemTableCache) {
  if (typeof systemTableCache?.get !== CATCHUP_TYPEOF.FUNCTION) {
    return null;
  }
  const row = systemTableCache.get(TABLES.CONFIG, CLUSTER_ID_CONFIG_KEY);
  const clusterId = row?.config_value;
  return typeof clusterId === 'string' && clusterId.length > 0 ?
    clusterId :
    null;
}

/**
 * Build the snapshot catch-up identity for one partition service straight
 * from the cached control-plane publication rows (the S6 production wiring
 * shape shared by the checkpoint cadence, the dispatcher seam, and the
 * follower offer router — one author for the identity-from-cache rule).
 * @param {Object} options identity facts
 * @param {string} options.partitionId owning partition (raft group) id
 * @param {string} options.tableName partition entity (state table) name
 * @param {Object} [options.systemTableCache] cached system tables
 * @return {Object} frozen identity
 */
function buildSnapshotCatchupIdentityFromCache(options) {
  return buildSnapshotCatchupIdentity({
    partitionId: options.partitionId,
    tableName: options.tableName,
    publicationRows: readCachedPublicationRows(options.systemTableCache),
    clusterId: readCachedClusterId(options.systemTableCache),
  });
}

// The follower's nodeId and replica identity. A partition peer's unified
// address is {committed node}/partition/{replica identity}
// (raft-rs-committed-peer-address.js): its service id is the identity the
// receiver looks for in the image.
function resolveFollowerNodeId(followerAddress) {
  try {
    const address = AddressManager.getInstance().parse(followerAddress);
    return {resolved: true, nodeId: address.nodeId,
      replicaIdentity: address.serviceId};
  } catch (error) {
    return {resolved: false, detail: error.message};
  }
}

// Whether one sealed generation names the follower under the receiver's own
// predicate. Reads that generation's descriptor only, never its payload.
function generationNamesFollower(checkpointsRoot, generationIndex, replicaIdentity) {
  const read = readCheckpointDescriptor(
    path.join(checkpointsRoot, String(generationIndex)));
  return read.outcome === RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID &&
    snapshotImageNamesReceiver(
      read.descriptor.raftRs, replicaIdentity, FOLLOWER_CATCHUP_RECEIVER);
}

// Newest sealed generation whose index is at or above the leader boundary
// (strictly `index >= leaderBoundary`: pre-install generations below the
// boundary can exist while retention is S5 scope, and serving one dispatches
// an install the follower immediately outgrows — an unbounded loop) and whose
// raft configuration record names the follower. Searched newest first,
// stopping at the first that names it: at most the retained generations at or
// above the boundary are read, one descriptor each.
function selectNewestEligibleGeneration(
  checkpointsRoot, leaderBoundary, replicaIdentity) {
  const generationIndex = listCheckpointGenerations(checkpointsRoot)
    .filter((index) => index >= leaderBoundary)
    .reverse()
    .find((index) =>
      generationNamesFollower(checkpointsRoot, index, replicaIdentity));
  return generationIndex === undefined ?
    {found: false} :
    {found: true, generationIndex};
}

async function resolveServableGeneration(options) {
  const {checkpointsRoot, leaderBoundary, identity, db} = options;
  const existing = selectNewestEligibleGeneration(
    checkpointsRoot, leaderBoundary, options.replicaIdentity);
  if (existing.found) {
    // Recorded synchronously with selection (no await between select and
    // set): the S5 sweep must never observe a served generation unpinned.
    options.recordInFlightGeneration(existing.generationIndex);
    return {ok: true, generationIndex: existing.generationIndex};
  }
  // The create-if-none fallback threads the OTHER dispatches' in-flight
  // generation pins into creation so its opportunistic retention sweep
  // cannot remove a generation mid-serve.
  const created = await createSqliteStateMachineCheckpoint({
    db,
    identity,
    checkpointsRoot,
    raftRsGroupId: identity?.raftGroupId,
    inProcessPins: listInFlightGenerationIndexes(options.inflightByFollower),
    isPublishFenced: () => Boolean(options.signal?.aborted),
    ...(options.runWorkerTask ? {runWorkerTask: options.runWorkerTask} : {}),
  });
  if (created.outcome !== RAFT_CHECKPOINT_CREATION_OUTCOME.CREATED) {
    return {ok: false, creation: created};
  }
  // The fresh seal records the leader's applied configuration. One that does
  // not name the follower (it left the configuration after the decision) is
  // neither served nor recorded in flight.
  if (!snapshotImageNamesReceiver(created.descriptor.raftRs,
    options.replicaIdentity, FOLLOWER_CATCHUP_RECEIVER)) {
    return {ok: false,
      unnamedGenerationIndex: created.descriptor.lastIncludedIndex};
  }
  options.recordInFlightGeneration(created.descriptor.lastIncludedIndex);
  return {ok: true, generationIndex: created.descriptor.lastIncludedIndex};
}

// No generation can be served: its creation failed, or the fresh seal does
// not name the follower.
function generationRefusal(follower, generation) {
  return generation.unnamedGenerationIndex === undefined ?
    dispatchResult(DISPATCH.CHECKPOINT_CREATION_FAILED, {
      followerNodeId: follower.nodeId,
      creation: generation.creation,
    }) :
    dispatchResult(DISPATCH.FOLLOWER_NOT_IN_IMAGE, {
      followerNodeId: follower.nodeId,
      generationIndex: generation.unnamedGenerationIndex,
    });
}

function socketAcquisitionRefusal(follower, generationIndex, detail) {
  const extra = detail === undefined ?
    {followerNodeId: follower.nodeId, generationIndex} :
    {followerNodeId: follower.nodeId, generationIndex, detail};
  return Object.freeze({
    ok: false,
    result: dispatchResult(DISPATCH.SOCKET_UNAVAILABLE, extra),
  });
}

function cancelledDispatchResult(follower, generationIndex) {
  const extra = generationIndex === undefined ?
    {
      followerNodeId: follower.nodeId,
      transfer: snapshotTransferAborted(
        RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_CANCELLED),
    } :
    {
      followerNodeId: follower.nodeId,
      generationIndex,
      transfer: snapshotTransferAborted(
        RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_CANCELLED),
    };
  return dispatchResult(DISPATCH.TRANSFER_ABORTED, extra);
}

// Acquire the serving channel from the injected provider; a dial rejection
// (e.g. TCP ECONNREFUSED in createBulkSocketProvider) or falsy channel is the
// typed SOCKET_UNAVAILABLE refusal so callers never see an untyped catch null.
async function acquireDispatchSocket(
  socketProvider, follower, decision, generationIndex, signal,
) {
  let socket;
  try {
    socket = await socketProvider({
      followerNodeId: follower.nodeId,
      followerAddress: decision.followerAddress,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      return Object.freeze({
        ok: false,
        result: cancelledDispatchResult(follower, generationIndex),
      });
    }
    return socketAcquisitionRefusal(
      follower, generationIndex,
      error instanceof Error ? error.message : String(error));
  }
  if (signal?.aborted) {
    socket?.close?.();
    return Object.freeze({
      ok: false,
      result: cancelledDispatchResult(follower, generationIndex),
    });
  }
  if (!socket) {
    return socketAcquisitionRefusal(follower, generationIndex);
  }
  return Object.freeze({ok: true, socket});
}

/**
 * Leader-side dispatch of one typed install_snapshot catch-up decision:
 * resolve the follower nodeId, select (or create) the newest eligible
 * generation, and serve it via serveSnapshotTransfer over the injected
 * socket. Per-follower single-flight; every refusal is typed. A
 * catchup_range_empty decision is refused outright — it marks log
 * corruption and must never mint or serve a checkpoint.
 * @param {Object} options dispatch request
 * @param {Object} options.decision typed decision from consensus catch-up
 * @param {string} options.checkpointsRoot leader durable checkpoint root
 * @param {Object} options.identity leader checkpoint identity
 * @param {Object} options.db live better-sqlite3 handle (creation fallback)
 * @param {Function} options.socketProvider async ({followerNodeId,
 *   followerAddress}) -> socket-like serving channel
 * @param {string} [options.transferId] override transfer id
 * @param {number} [options.chunkSizeBytes] chunk geometry override
 * @param {Object} [options.tokenBucket] sender pacing bucket
 * @param {AbortSignal} [options.signal] cancellation signal
 * @param {Map} [options.inflightByFollower] injected single-flight registry
 * @return {Promise<Object>} typed frozen dispatch result
 */
async function serveResolvedGeneration(options, follower, generationIndex) {
  const {decision, checkpointsRoot} = options;
  const acquired = await acquireDispatchSocket(
    options.socketProvider, follower, decision, generationIndex,
    options.signal);
  if (!acquired.ok) {
    return acquired.result;
  }
  const transferId = options.transferId || [
    TRANSFER_ID_PREFIX,
    follower.nodeId,
    String(generationIndex),
  ].join(TRANSFER_ID_SEPARATOR);
  try {
    const transfer = await serveSnapshotTransfer({
      socket: acquired.socket,
      checkpointsRoot,
      generationIndex,
      transferId,
      chunkSizeBytes: options.chunkSizeBytes,
      handshakeTimeoutMs: options.handshakeTimeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      tokenBucket: options.tokenBucket,
      signal: options.signal,
    });
    const served =
      transfer.outcome === RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED;
    return dispatchResult(
      served ? DISPATCH.SERVED : DISPATCH.TRANSFER_ABORTED, {
        followerNodeId: follower.nodeId,
        generationIndex,
        transfer,
      });
  } finally {
    acquired.socket?.close?.();
  }
}

async function executePinnedSnapshotDispatch(options, follower, inflightByFollower) {
  const {decision, checkpointsRoot, identity, db} = options;
  let releaseGenerationPin = null;
  const pinResolvedGeneration = (generationIndex) => {
    inflightByFollower.set(follower.nodeId, generationIndex);
    releaseGenerationPin?.();
    releaseGenerationPin = pinGenerationInProcess(checkpointsRoot, generationIndex);
  };
  try {
    if (options.signal?.aborted) {
      return cancelledDispatchResult(follower);
    }
    const generation = await resolveServableGeneration({
      checkpointsRoot,
      leaderBoundary: decision.leaderBoundary,
      identity,
      db,
      inflightByFollower,
      replicaIdentity: follower.replicaIdentity,
      recordInFlightGeneration: pinResolvedGeneration,
      signal: options.signal,
      runWorkerTask: options.runWorkerTask,
    });
    if (!generation.ok) {
      return generationRefusal(follower, generation);
    }
    if (!releaseGenerationPin) {
      pinResolvedGeneration(generation.generationIndex);
    }
    if (options.signal?.aborted) {
      return cancelledDispatchResult(follower, generation.generationIndex);
    }
    return await serveResolvedGeneration(
      options, follower, generation.generationIndex);
  } finally {
    releaseGenerationPin?.();
    inflightByFollower.delete(follower.nodeId);
  }
}

async function dispatchSnapshotCatchup(options) {
  const {decision} = options;
  if (decision?.outcome !==
      RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT) {
    return dispatchResult(DISPATCH.NOT_INSTALL_DECISION, {
      decisionOutcome: decision?.outcome ?? null,
    });
  }
  const follower = resolveFollowerNodeId(decision.followerAddress);
  if (!follower.resolved) {
    return dispatchResult(DISPATCH.FOLLOWER_ADDRESS_INVALID, {
      followerAddress: decision.followerAddress,
      detail: follower.detail,
    });
  }
  const inflightByFollower =
    options.inflightByFollower || DEFAULT_INFLIGHT_BY_FOLLOWER;
  if (inflightByFollower.has(follower.nodeId)) {
    return dispatchResult(DISPATCH.ALREADY_IN_FLIGHT, {
      followerNodeId: follower.nodeId,
    });
  }
  inflightByFollower.set(follower.nodeId, INFLIGHT_SELECTION_PENDING);
  return executePinnedSnapshotDispatch(options, follower, inflightByFollower);
}

function resolveExpectedIdentityValue(expectedIdentity) {
  return typeof expectedIdentity === CATCHUP_TYPEOF.FUNCTION ?
    expectedIdentity() :
    expectedIdentity;
}


/**
 * Follower-side install orchestration: receive the offered generation, shut
 * the running PartitionService down (the established closed-handle
 * boundary), install atomically, then construct a NEW PartitionService over
 * the same dbPath via the injected factory and hand it to
 * registerReplacementService. A shutdown instance is never re-initialized
 * (isShutdown is one-way) and the remove path (which deletes the db) is
 * never used. On install rejection the old state boots per the S2 marker
 * semantics — no blind recreate. Every stage failure is typed.
 * @param {Object} options orchestration request
 * @param {Object} options.service the running (compacted-behind) service
 * @param {Object} options.receiveOptions receiveSnapshotTransfer options
 *   ({socket, checkpointsRoot, expectedIdentity, ...})
 * @param {Function} options.createPartitionService async factory receiving
 *   the frozen replacement options derived from the old service
 * @param {Function} options.registerReplacementService callback receiving
 *   the new service (registry handoff — the caller swaps its own maps)
 * @return {Promise<Object>} typed frozen orchestration result
 */
async function executeCatchupInstallOrchestration(
  options, pinGeneration, signal, markDrivingShutdown,
) {
  const {service, receiveOptions} = options;
  const transfer = await receiveSnapshotTransfer({
    ...receiveOptions,
    signal,
  });
  if (transfer.outcome !== RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED) {
    return orchestrationResult(INSTALL_ORCHESTRATION.RECEIVE_FAILED,
      {transfer});
  }
  if (signal?.aborted || service?.removalServingAdmissionFenced === true ||
      service?.isShutdown === true) {
    return orchestrationResult(INSTALL_ORCHESTRATION.SHUTDOWN_FAILED, {
      transfer,
      detail: SERVICE_SHUTDOWN_DURING_CATCHUP_DETAIL,
    });
  }
  pinGeneration(transfer.descriptor.lastIncludedIndex);
  markDrivingShutdown();
  try {
    await service.shutdown();
  } catch (error) {
    return orchestrationResult(INSTALL_ORCHESTRATION.SHUTDOWN_FAILED, {
      transfer,
      detail: error.message,
    });
  }
  const install = await requestSnapshotInstall({
    replicaDbPath: service.dbPath,
    checkpointsRoot: receiveOptions.checkpointsRoot,
    generationIndex: transfer.descriptor.lastIncludedIndex,
    expectedIdentity: resolveExpectedIdentityValue(
      receiveOptions.expectedIdentity),
    expectedReplicaIdentity: service.replicaId,
  });
  if (install.outcome !== RAFT_SNAPSHOT_INSTALL_OUTCOME.INSTALLED) {
    return orchestrationResult(INSTALL_ORCHESTRATION.INSTALL_REJECTED,
      {transfer, install});
  }
  let replacement;
  try {
    replacement = await options.createPartitionService(
      buildReplacementServiceOptions(service));
  } catch (error) {
    return orchestrationResult(INSTALL_ORCHESTRATION.RECREATE_FAILED, {
      transfer,
      install,
      detail: error.message,
    });
  }
  try {
    await options.registerReplacementService(replacement);
  } catch (error) {
    return orchestrationResult(INSTALL_ORCHESTRATION.REGISTER_FAILED, {
      transfer,
      install,
      service: replacement,
      detail: error.message,
    });
  }
  return orchestrationResult(INSTALL_ORCHESTRATION.INSTALLED_AND_RECREATED, {
    transfer,
    install,
    service: replacement,
  });
}

async function orchestrateSnapshotCatchupInstall(options) {
  const {checkpointsRoot} = options.receiveOptions;
  return trackServiceSnapshotCatchup(
    options.service,
    async ({signal: serviceSignal, markDrivingShutdown}) => {
      const effectiveSignal = resolveCatchupAbortSignal(
        options.receiveOptions?.signal, serviceSignal);
      const releaseRootPin = pinCatchupInstallRoot(checkpointsRoot);
      const generationPins = [];
      const pinGeneration = (generationIndex) => {
        generationPins.push(
          pinGenerationInProcess(checkpointsRoot, generationIndex));
      };
      try {
        return await executeCatchupInstallOrchestration(
          options, pinGeneration, effectiveSignal, markDrivingShutdown);
      } finally {
        queueMicrotask(() => {
          options.receiveOptions?.socket?.close?.();
        });
        for (const release of generationPins) {
          release();
        }
        releaseRootPin();
      }
    },
  );
}

export {
  abortAndDrainServiceSnapshotCatchup,
  buildSnapshotCatchupIdentity,
  buildSnapshotCatchupIdentityFromCache,
  dispatchSnapshotCatchup,
  listInFlightGenerationIndexes,
  orchestrateSnapshotCatchupInstall,
  trackServiceSnapshotCatchup,
};

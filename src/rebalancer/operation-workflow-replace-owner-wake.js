import {COLUMN, TABLES} from '../constants/index.js';
import {SERVE_ELIGIBILITY_STATE} from '../control-plane/serve-eligibility-owner.js';
import {isScopedPlacementLearnerRetirement} from
  './operation-workflow-placement-learner-retirement.js';
import {readStateField} from '../utils/state-field-read.js';
import {copyDenseOwnDataRecordArray} from '../utils/strict-own-data.js';
import {
  hasCommittedNodeFloorDegraded,
  sampleCommittedNodeFloor,
  serializeCommittedNodeFloorLevel,
} from './operation-workflow-committed-node-floor.js';
/**
 * Owner contract:
 * Owner: the single level-triggered wake of the REPLACE owner (quest
 * replace-source-removal-owner: R-2 as amended by challengers BR1, BR2 and
 * A9, generalised by amendment-1 step 0 to every level the owner waits on).
 * Inputs (wakes only, never authority):
 *  - the readiness owner's snapshot and committed-eligibility publications;
 *  - the node's replicated services rows (a REPLACE source's row change);
 *  - the node's partition consensus relay (the replica handler's tracked
 *    services): the applied ConfState announcement and the leader/term
 *    announcements of every local replica.
 * Canonical output: a re-run of the SAME deferred owner body the 1 s
 * fallback timer runs (runDeferredSafetyReentryTurn), which re-reads the
 * operation and decides again from authoritative reads; and, on the node
 * hosting a REPLACE's target, a wake of that REPLACE's remote owner through
 * the existing remote-owner ingress.
 * Prohibited fallbacks: an event's payload never decides anything; no token
 * dedupe (a same-token republication or another build variant still wakes);
 * no event ledger; a wake never decides that removal is safe or complete.
 *
 * The level, not a generation. The owner's waited-on inputs are compared as
 * one level key:
 *  - readiness: per node, the owner's own participation read
 *    (isNodeReadyForRouting with the remove-safety dimension and owner-read
 *    participation kind, which is getControlPlaneParticipationSync) and
 *    the full committed-node semantic level at one owner-clock instant.
 *    This includes authoritative-only peers and availability, never raw
 *    lease renewals or epoch tokens. A refresh-pending placeholder can flip
 *    under an UNCHANGED planning identity (BR1/A9); compare the answer;
 *  - consensus: the last applied ConfState, leader and term the local relay
 *    announced for the operation's partition;
 *  - concurrency: the other non-terminal operations cached for the
 *    partition;
 *  - source-row class: the REPLACE source replica's lifecycle row as the
 *    cache holds it (a change wakes the owner through
 *    wakeReplaceOwnersForReplicaRow, from the node's cache-change feed);
 *  Attempt state is deliberately NOT in the level: it is the owner's own
 *  output, changed inside the owner's turn, so an entry level captured
 *  before a decision that issues an attempt would always differ and the
 *  owner would wake itself (a self-redrive that joins the next entry's lane).
 *  Attempt resolution is an answer (the handoff's E11 continuation decides
 *  again at once; an R-1f answer is recorded in the same turn) or elapsed
 *  time (the transfer window / backstop, reached by the 1 s fallback).
 *
 * Lost-wakeup rule. The level is captured BEFORE the owner's reads. When the
 * owner waits it subscribes (once, permanently), registers the waiter with
 * that entry level, and only then re-reads the level: any change since entry
 * wakes at once. Registration is a synchronous map write and events run in
 * their own turns, so an event either precedes the recheck (the level shows
 * it) or follows the registration (the listener sees the waiter).
 *
 * No lost edges (BR2). A wake takes the owner's retained turn
 * (OPERATION_OWNER_TURN_POLICY.RETAIN), which waits for a holder and
 * resubmits; and the per-operation rerun-on-dirty loop runs again after each
 * turn while the level the owner last waited on differs from the current
 * level, until the waiter is gone (the operation progressed or left the
 * waiting phase) or the run bound hands liveness back to the armed 1 s
 * fallback.
 */
import {OPERATION_WORKFLOW_OWNER_SHARED} from './operation-workflow-owner-shared.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  runDeferredSafetyReentryTurn,
} from './operation-workflow-dispatch-rearm-evidence.js';

const {
  OPERATION_WORKFLOW_OWNER_LITERAL,
  OperationType,
  REMOVE_SAFETY_OWNER_PARTICIPATION_KIND,
  REMOVE_SAFETY_READINESS_DIMENSION,
} = OPERATION_WORKFLOW_OWNER_SHARED;

const REPLACE_OWNER_WAKE_BOUNDARY = 'replace_owner_wake';
// Bounded resubmission: a level that keeps changing is re-evaluated at most
// this many times per wake; the 1 s fallback timer stays armed meanwhile.
const REPLACE_OWNER_WAKE_MAX_RUNS = 16;
const REPLACE_OWNER_WAKE_RUNS_WAIT = Object.freeze({
  wait: 'REPLACE_OWNER_WAKE_MAX_RUNS',
  awaited: 'REPLACE owner waited-on level stable after a re-drive',
});
const LEVEL_NODE_SEPARATOR = '|';
const LEVEL_FIELD_SEPARATOR = ':';
const LEVEL_PART_SEPARATOR = '#';
const LEVEL_TRUE = '1';
const LEVEL_FALSE = '0';
const NO_CONSENSUS_OBSERVATION = '';

// Owner-scoped state, keyed by the owner instance (released with it and
// cleared at shutdown).
const WAKE_STATE_BY_OWNER = new WeakMap();

function readWakeState(owner) {
  let state = WAKE_STATE_BY_OWNER.get(owner);
  if (!state) {
    state = {
      waiterByOperationId: new Map(),
      redriveInFlightOperationIds: new Set(),
      consensusLevelByPartitionId: new Map(),
      observedNodeIdsByPartitionId: new Map(),
      lastCapturedByOperationId: new Map(),
      // Entry levels augmented by later-observed replica nodes, keyed by the
      // captured entry-level record (released with it).
      augmentedEntryLevelByEntry: new WeakMap(),
      // Structured baseline details keyed by captured entryLevel object.
      entryDetailByEntry: new WeakMap(),
      // Planning, committed-node and consensus subscriptions share this lifetime.
      unsubscribes: [],
      readinessSubscribed: false,
      committedSubscribed: false,
      consensusSubscribed: false,
    };
    WAKE_STATE_BY_OWNER.set(owner, state);
  }
  return state;
}

function addNodeId(nodeIds, nodeId) {
  if (typeof nodeId === 'string' && nodeId.length > 0) {
    nodeIds.add(nodeId);
  }
}

function collectReplaceOwnerNodeIds(owner, operation) {
  const nodeIds = new Set();
  addNodeId(nodeIds, operation?.sourceNodeId);
  addNodeId(nodeIds, operation?.targetNodeId);
  const rows = typeof owner.getCachedCriticalReplicaRows === 'function' ?
    owner.getCachedCriticalReplicaRows(operation?.partitionId) :
    [];
  for (const row of Array.isArray(rows) ? rows : []) {
    addNodeId(nodeIds, row?.node_id);
  }
  for (const nodeId of operation?.waitedPeerNodeIds || []) {
    addNodeId(nodeIds, nodeId);
  }
  const observed = WAKE_STATE_BY_OWNER.get(owner)
    ?.observedNodeIdsByPartitionId.get(operation?.partitionId);
  for (const nodeId of observed || []) {
    addNodeId(nodeIds, nodeId);
  }
  return [...nodeIds].sort();
}

function buildReadinessOptions(operation) {
  return {
    partitionId: operation?.partitionId || null,
    decisionDimension: REMOVE_SAFETY_READINESS_DIMENSION,
    participationKind: REMOVE_SAFETY_OWNER_PARTICIPATION_KIND,
  };
}

function readNodeLevel(owner, nodeId, readinessOptions) {
  const ready = owner.isNodeReadyForRouting(nodeId, readinessOptions) === true;
  return nodeId + LEVEL_FIELD_SEPARATOR + (ready ? LEVEL_TRUE : LEVEL_FALSE);
}

// These values only change the waiter's level. The next owner turn reads
// the committed node and exact service lifecycle again before an effect.
function scopedLearnerNodeLevel(owner, operation) {
  const committed = owner.controlPlaneReadinessService.answerCommittedNodes();
  if (committed?.state !== SERVE_ELIGIBILITY_STATE.READY) return NO_CONSENSUS_OBSERVATION;
  const node = committed.nodeRows.find((row) => row[COLUMN.NODE_ID] === operation.targetNodeId);
  return node ? JSON.stringify([node[COLUMN.BOOT_INCARNATION], node[COLUMN.STATUS],
    node[COLUMN.CONNECTION_STATE], node[COLUMN.READY_LEASE_EXPIRES_AT] === null]) :
    NO_CONSENSUS_OBSERVATION;
}

function consensusLevelForOperation(level, operation) {
  if (!level || isScopedPlacementLearnerRetirement(operation)) return level;
  const {confKey, leaderReplicaId, term} = JSON.parse(level);
  return JSON.stringify({confKey, leaderReplicaId, term});
}

function readReplaceOwnerNonFloorTailParts(owner, operation) {
  const consensusLevel = WAKE_STATE_BY_OWNER.get(owner)
    ?.consensusLevelByPartitionId.get(operation?.partitionId) ??
    NO_CONSENSUS_OBSERVATION;
  return [
    consensusLevelForOperation(consensusLevel, operation),
    concurrentOperationLevel(owner, operation),
    sourceRowLevel(owner, operation),
    ...(isScopedPlacementLearnerRetirement(operation) ?
      [scopedLearnerNodeLevel(owner, operation)] : []),
  ];
}

function readReplaceOwnerTailParts(owner, operation) {
  return [
    serializeCommittedNodeFloorLevel(sampleCommittedNodeFloor(owner)),
    ...readReplaceOwnerNonFloorTailParts(owner, operation),
  ];
}

function readReplaceOwnerLevel(owner, operation, nodeIds) {
  const readinessOptions = buildReadinessOptions(operation);
  const readinessLevel = nodeIds
    .map((nodeId) => readNodeLevel(owner, nodeId, readinessOptions))
    .join(LEVEL_NODE_SEPARATOR);
  return [
    readinessLevel,
    ...readReplaceOwnerTailParts(owner, operation),
  ].join(LEVEL_PART_SEPARATOR);
}

// The REPLACE source replica's lifecycle row as the cache holds it.
function sourceRowLevel(owner, operation) {
  if (isScopedPlacementLearnerRetirement(operation)) {
    const row = owner.repository.systemTableCache.get(TABLES.SERVICES, operation.replicaId);
    return row ? JSON.stringify([row[COLUMN.CREATED_AT], row[COLUMN.NODE_ID],
      row[COLUMN.STATUS], row[COLUMN.RAFT_ROLE]]) : NO_CONSENSUS_OBSERVATION;
  }
  const sourceReplicaId = operation?.type === OperationType.REPLACE ?
    owner.repository?.getReplaceSourceReplicaId?.(operation) : null;
  if (!sourceReplicaId ||
      typeof owner.repository?.getObservedReplicaStatusFromCache !==
        'function') {
    return NO_CONSENSUS_OBSERVATION;
  }
  return String(owner.repository.getObservedReplicaStatusFromCache(
    sourceReplicaId, operation.partitionId, operation.sourceNodeId) ??
      NO_CONSENSUS_OBSERVATION);
}

/**
 * A replicated services row changed: wake every waiting REPLACE whose source
 * replica it is (the source-row part of the level).
 * @param {Object} owner
 * @param {Object|null} record - The services row.
 */
function wakeReplaceOwnersForReplicaRow(owner, record) {
  const state = WAKE_STATE_BY_OWNER.get(owner);
  const replicaId = record?.replica_id || record?.service_id;
  if (!state || typeof replicaId !== 'string' || owner.isShuttingDown) {
    return;
  }
  wakeWaiters(owner, state, ({operation}) =>
    isScopedPlacementLearnerRetirement(operation) ? operation.replicaId === replicaId :
      owner.repository?.getReplaceSourceReplicaId?.(operation) === replicaId);
}

// The other non-terminal operations the cache holds for the partition: a
// REMOVE created or dispatched while the owner decided (A12 check 5) moves
// the level.
function concurrentOperationLevel(owner, operation) {
  if (typeof owner.repository?.filterReplicaOperationRowsFromCache !==
      'function') {
    return NO_CONSENSUS_OBSERVATION;
  }
  const rows = owner.repository.filterReplicaOperationRowsFromCache((row) =>
    row?.partition_id === operation?.partitionId &&
    row?.operation_id !== operation?.operationId &&
    (row?.completed_at === null || row?.completed_at === undefined)) || [];
  return rows.map((row) => row.operation_id).sort()
    .join(LEVEL_NODE_SEPARATOR);
}

/**
 * Capture the REPLACE owner's waited-on level before a decision reads it.
 * Only a deferrable remove phase (ACTIVE or STOPPING, or a REMOVE's initial
 * dispatch) is captured; anything else returns null.
 * @param {Object} owner
 * @param {Object} operation
 * @return {Object|null} Frozen {nodeIds, levelKey}.
 */
function captureReplaceOwnerLevel(owner, operation) {
  if (
    !operation?.operationId ||
    owner.isSafetyDeferredRetryableOperation(operation) !== true
  ) {
    return null;
  }
  const nodeIds = collectReplaceOwnerNodeIds(owner, operation);
  const readinessOptions = buildReadinessOptions(operation);
  const nodeLevelById = new Map(
    nodeIds.map((nodeId) => [
      nodeId,
      readNodeLevel(owner, nodeId, readinessOptions),
    ]),
  );
  const committedNodeFloor = sampleCommittedNodeFloor(owner);
  const nonFloorTailParts = readReplaceOwnerNonFloorTailParts(owner, operation);
  const tailParts = [
    serializeCommittedNodeFloorLevel(committedNodeFloor),
    ...nonFloorTailParts,
  ];
  const readinessLevel = nodeIds
    .map((nodeId) => nodeLevelById.get(nodeId))
    .join(LEVEL_NODE_SEPARATOR);
  const entryLevel = Object.freeze({
    nodeIds: Object.freeze(nodeIds),
    levelKey: [readinessLevel, ...tailParts].join(LEVEL_PART_SEPARATOR),
  });
  const detail = {
    nodeLevelById: new Map(nodeLevelById),
    committedNodeFloor,
    evaluatedCommittedNodeFloor: null,
    nonFloorTailParts,
  };
  const wakeState = readWakeState(owner);
  wakeState.entryDetailByEntry.set(entryLevel, detail);
  wakeState.lastCapturedByOperationId.set(operation.operationId, {
    entryLevel,
    nodeLevelById,
    tailParts,
    detail,
  });
  return entryLevel;
}

function recordObservedReplicaNodes(owner, operation, safeReplicaRows) {
  const observed = new Set(operation?.waitedPeerNodeIds || []);
  for (let index = 0; index < safeReplicaRows.length; index += 1) {
    addNodeId(observed, safeReplicaRows[index].node_id);
  }
  if (observed.size === 0) {
    return null;
  }
  const sortedObserved = Object.freeze([...observed].sort());
  operation.waitedPeerNodeIds = sortedObserved;
  const partitionId = operation.partitionId;
  if (typeof partitionId === 'string' && partitionId.length > 0) {
    readWakeState(owner).observedNodeIdsByPartitionId.set(
      partitionId,
      sortedObserved,
    );
  }
  return sortedObserved;
}

function noteReplaceOwnerObservedReplicaRows(owner, operation, replicaRows) {
  if (!owner || !operation) {
    return;
  }
  const safeReplicaRows = copyDenseOwnDataRecordArray(replicaRows);
  if (!safeReplicaRows || safeReplicaRows.length === 0) {
    return;
  }
  const sortedObserved = recordObservedReplicaNodes(
    owner,
    operation,
    safeReplicaRows,
  );
  const captured = WAKE_STATE_BY_OWNER.get(owner)
    ?.lastCapturedByOperationId.get(operation.operationId);
  if (!sortedObserved || !captured) {
    return;
  }
  const readinessOptions = buildReadinessOptions(operation);
  let added = false;
  for (const nodeId of sortedObserved) {
    if (!captured.nodeLevelById.has(nodeId)) {
      captured.nodeLevelById.set(
        nodeId,
        readNodeLevel(owner, nodeId, readinessOptions),
      );
      added = true;
    }
  }
  if (!added) {
    return;
  }
  const nodeIds = Object.freeze([...captured.nodeLevelById.keys()].sort());
  const readinessLevel = nodeIds
    .map((nodeId) => captured.nodeLevelById.get(nodeId))
    .join(LEVEL_NODE_SEPARATOR);
  const levelKey = [readinessLevel, ...captured.tailParts]
    .join(LEVEL_PART_SEPARATOR);
  const augmentedEntry = Object.freeze({nodeIds, levelKey});
  const wakeState = readWakeState(owner);
  wakeState.augmentedEntryLevelByEntry.set(captured.entryLevel, augmentedEntry);
  if (captured.detail) {
    captured.detail.nodeLevelById = new Map(captured.nodeLevelById);
    wakeState.entryDetailByEntry.set(augmentedEntry, captured.detail);
  }
}

function noteReplaceOwnerEvaluatedCommittedNodeFloor(owner, operation, committedNodeFloor) {
  if (!owner || !operation?.operationId || !committedNodeFloor) return;
  const captured = WAKE_STATE_BY_OWNER.get(owner)
    ?.lastCapturedByOperationId.get(operation.operationId);
  if (captured?.detail) {
    captured.detail.evaluatedCommittedNodeFloor = committedNodeFloor;
  }
}

function areTailPartsEqual(left, right) {
  return Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length &&
    left.every((part, index) => part === right[index]);
}

function isNodeLevelReady(level) {
  return typeof level === 'string' && level.endsWith(LEVEL_FIELD_SEPARATOR + LEVEL_TRUE);
}

function hasNodeReadinessDegraded(preMap, curMap) {
  for (const [nodeId, preLevel] of preMap) {
    if (isNodeLevelReady(preLevel) && !isNodeLevelReady(curMap.get(nodeId))) return true;
  }
  for (const [nodeId, curLevel] of curMap) {
    if (!preMap.has(nodeId) && !isNodeLevelReady(curLevel)) return true;
  }
  return false;
}

function beginReplaceOwnerEvaluation(owner, operation) {
  if (operation?.operationId) {
    WAKE_STATE_BY_OWNER.get(owner)?.waiterByOperationId.delete(operation.operationId);
  }
  return captureReplaceOwnerLevel(owner, operation);
}

function isPostSafeDetailDegraded(preDetail, curDetail) {
  if (!preDetail || !curDetail) return true;
  if (!areTailPartsEqual(preDetail.nonFloorTailParts, curDetail.nonFloorTailParts)) return true;
  if (hasNodeReadinessDegraded(preDetail.nodeLevelById, curDetail.nodeLevelById)) return true;
  if (curDetail.committedNodeFloor?.state !== SERVE_ELIGIBILITY_STATE.READY) return true;
  return hasCommittedNodeFloorDegraded(
    preDetail.committedNodeFloor, curDetail.committedNodeFloor) ||
    hasCommittedNodeFloorDegraded(
      preDetail.evaluatedCommittedNodeFloor, curDetail.committedNodeFloor);
}

function resolvePostSafeReplaceOwnerLevel(owner, operation, entryLevel) {
  const preEval = resolveReplaceOwnerEntryLevel(owner, entryLevel);
  if (!preEval) return null;
  const current = captureReplaceOwnerLevel(owner, operation);
  if (!current || current.levelKey === preEval.levelKey) return current || preEval;
  const wakeState = WAKE_STATE_BY_OWNER.get(owner);
  const preDetail = wakeState?.entryDetailByEntry.get(preEval);
  const curDetail = wakeState?.entryDetailByEntry.get(current);
  return isPostSafeDetailDegraded(preDetail, curDetail) ? preEval : current;
}

function resolvePostStoppingEffectWaitLevel(owner, operation, result, entryLevel) {
  return result?.skipped === true ?
    (entryLevel || null) :
    captureReplaceOwnerLevel(owner, operation);
}

function resolveReplaceOwnerEntryLevel(owner, entryLevel) {
  return (entryLevel &&
    WAKE_STATE_BY_OWNER.get(owner)?.augmentedEntryLevelByEntry.get(entryLevel)) ||
    entryLevel;
}

function wakeWaiters(owner, state, matches) {
  for (const [operationId, waiter] of state.waiterByOperationId) {
    if (matches(waiter)) {
      // Leave the publisher's notify loop before re-reading anything.
      Promise.resolve().then(() =>
        redriveReplaceOwnerWake(owner, operationId));
    }
  }
}

function handleReadinessPublication(owner, event) {
  const nodeId = event?.ownerKey;
  const state = WAKE_STATE_BY_OWNER.get(owner);
  if (!state || typeof nodeId !== 'string' || owner.isShuttingDown) {
    return;
  }
  wakeWaiters(owner, state, (waiter) => waiter.nodeIds.includes(nodeId));
}

function sortedIds(ids) {
  return [...(ids || [])].map(String).sort();
}

// An event carries one of membership, leader or term; the others keep
// their previous observation.
function carriedObservation(eventValue, previousValue) {
  return eventValue !== undefined ? eventValue : previousValue ?? null;
}

function consensusLevelOf(event, previous) {
  const confState = event?.confState;
  const confKey = confState ?
    JSON.stringify([
      sortedIds(confState.voters),
      sortedIds(confState.votersOutgoing),
    ]) :
    previous?.confKey ?? NO_CONSENSUS_OBSERVATION;
  return {
    confKey,
    learnerKey: confState ? JSON.stringify([
      sortedIds(confState.learners), sortedIds(confState.learnersNext),
    ]) : previous?.learnerKey ?? NO_CONSENSUS_OBSERVATION,
    leaderReplicaId: carriedObservation(
      event?.leaderReplicaId, previous?.leaderReplicaId),
    term: carriedObservation(event?.term, previous?.term),
  };
}

// Forward consensus wakes to remote operation owners through their existing
// ingress. A scoped learner retirement can settle on a surviving replica.
function wakeRemoteReplaceOwners(owner, partitionId, replicaId) {
  if (typeof owner.repository?.filterReplicaOperationRowsFromCache !==
      'function' ||
      typeof owner.wakeCoordinatorCreatedRemoteOwner !== 'function') {
    return;
  }
  const rows = owner.repository.filterReplicaOperationRowsFromCache((row) =>
    row?.partition_id === partitionId &&
    (row.type === OperationType.REPLACE || row.type === OperationType.REMOVE) &&
    (row?.completed_at === null || row?.completed_at === undefined));
  for (const row of rows || []) {
    const operation = owner.repository.rowToOperation?.(row) || null;
    if (!operation || owner.repository.isOperationLocallyOwned(operation)) continue;
    if (owner.repository.getReplaceTargetReplicaId?.(operation) === replicaId ||
        isScopedPlacementLearnerRetirement(operation)) {
      owner.wakeCoordinatorCreatedRemoteOwner(operation).catch(() => false);
    }
  }
}

function isUnresolvedGrowthPromoteRow(row, partitionId) {
  return row?.partition_id === partitionId &&
    row.type === OperationType.GROWTH_PROMOTE &&
    (row.completed_at === null || row.completed_at === undefined);
}

function wakeSingleGrowthPromoteOwner(owner, row) {
  const operation = owner.repository.rowToOperation(row);
  if (!operation) return;
  if (owner.repository.isOperationLocallyOwned(operation)) {
    owner.scheduleObservedProgressRetry?.(
      operation.operationId,
      TABLES.SERVICES,
      OPERATION_WORKFLOW_OWNER_LITERAL.SYNTHETIC_UPSERT,
      1,
    );
    return;
  }
  void owner.wakeCoordinatorCreatedRemoteOwner(operation);
}

function wakeGrowthPromoteOwners(owner, partitionId, confState) {
  const hasOutgoingVoters = Array.isArray(confState?.votersOutgoing) &&
    confState.votersOutgoing.length > 0;
  if (!confState || hasOutgoingVoters || !owner.repository) {
    return;
  }
  const rows = owner.repository.filterReplicaOperationRowsFromCache((row) =>
    isUnresolvedGrowthPromoteRow(row, partitionId));
  for (const row of rows || []) {
    wakeSingleGrowthPromoteOwner(owner, row);
  }
}

function handleConsensusObservation(owner, event) {
  const partitionId = event?.partitionId;
  const state = WAKE_STATE_BY_OWNER.get(owner);
  if (!state || typeof partitionId !== 'string' || owner.isShuttingDown) {
    return;
  }
  const previous = state.consensusLevelByPartitionId.get(partitionId);
  const next = consensusLevelOf(event, previous && JSON.parse(previous));
  state.consensusLevelByPartitionId.set(partitionId, JSON.stringify(next));
  wakeWaiters(owner, state,
    (waiter) => waiter.operation?.partitionId === partitionId);
  Promise.resolve().then(() => {
    wakeRemoteReplaceOwners(owner, partitionId, event?.replicaId);
    wakeGrowthPromoteOwners(owner, partitionId, event?.confState);
  });
}

function ensureWakeSubscriptions(owner, state) {
  const service = owner.controlPlaneReadinessService;
  if (!state.readinessSubscribed &&
      typeof service?.subscribeReadinessPlanningSnapshots === 'function') {
    state.readinessSubscribed = true;
    state.unsubscribes.push(service.subscribeReadinessPlanningSnapshots(
      (event) => handleReadinessPublication(owner, event),
    ));
  }
  if (!state.committedSubscribed) {
    state.committedSubscribed = true;
    state.unsubscribes.push(service.subscribeServeEligibility(() => {
      if (!owner.isShuttingDown) wakeWaiters(owner, state, () => true);
    }));
  }
  attachReplicaConsensusEvents(owner, owner.replicaConsensusEvents);
}

/**
 * Subscribe the owner to the node's partition consensus relay (the replica
 * handler's tracked services). Idempotent; the subscription is permanent
 * until shutdown.
 * @param {Object} owner
 * @param {Object|null} source - {subscribe(listener)}.
 * @return {boolean} Whether the owner is subscribed.
 */
function attachReplicaConsensusEvents(owner, source) {
  if (typeof source?.subscribe !== 'function' || owner.isShuttingDown) {
    return false;
  }
  owner.replicaConsensusEvents = source;
  const state = readWakeState(owner);
  if (state.consensusSubscribed) {
    return true;
  }
  state.consensusSubscribed = true;
  state.unsubscribes.push(source.subscribe(
    (event) => handleConsensusObservation(owner, event),
  ));
  return true;
}

/**
 * Register a REPLACE-owner wait with the wake: subscribe, register, then
 * recheck the level (subscribe-before-recheck).
 * @param {Object} owner
 * @param {Object} operation
 * @param {Object|null} entryLevel - captureReplaceOwnerLevel result taken
 *   before the waiting decision read its inputs.
 * @return {boolean} Whether a waiter was registered.
 */
function registerReplaceOwnerWaiter(owner, operation, entryLevel) {
  const operationId = operation?.operationId;
  const resolvedEntry = resolveReplaceOwnerEntryLevel(owner, entryLevel);
  if (!resolvedEntry || !operationId || owner.isShuttingDown) {
    return false;
  }
  const state = readWakeState(owner);
  ensureWakeSubscriptions(owner, state);
  state.waiterByOperationId.set(operationId, Object.freeze({
    operation,
    nodeIds: resolvedEntry.nodeIds,
    levelKey: resolvedEntry.levelKey,
  }));
  if (
    readReplaceOwnerLevel(owner, operation, resolvedEntry.nodeIds) !==
    resolvedEntry.levelKey
  ) {
    redriveReplaceOwnerWake(owner, operationId);
  }
  return true;
}

function isWaiterLevelCurrent(owner, waiter) {
  return readReplaceOwnerLevel(
    owner,
    waiter.operation,
    waiter.nodeIds,
  ) === waiter.levelKey;
}

/**
 * The wake re-drive spent its run bound with the waited-on level still
 * changing: one wait_bound_spent ERROR (re-fires per wake, so the operation
 * is the subject); liveness stays with the armed 1 s fallback, unchanged.
 * @param {Object} owner
 * @param {Object} state
 * @param {string} operationId
 * @param {number} startedAtMs - Date.now() when the re-drive started.
 * @return {void}
 */
function reportReplaceOwnerWakeRunsSpent(
  owner, state, operationId, startedAtMs) {
  const waiter = state.waiterByOperationId.get(operationId);
  if (!waiter || isWaiterLevelCurrent(owner, waiter)) {
    // The last permitted run settled the level: nothing was spent.
    return;
  }
  reportWaitBoundSpent(owner.logger, {
    ...REPLACE_OWNER_WAKE_RUNS_WAIT,
    boundMs: null,
    startedAtMs,
    lastObserved: {
      runs: REPLACE_OWNER_WAKE_MAX_RUNS,
      workflowStep: readStateField(waiter.operation?.workflowStep),
      waitedNodeIds: waiter.nodeIds || null,
      waitedLevelKey: waiter.levelKey || null,
    },
    scope: {
      nodeId: owner.nodeId || null,
      partitionId: waiter.operation?.partitionId || null,
      operationId,
    },
    subject: operationId,
  });
}

function runWaiterInOwnerTurn(owner, state, operationId, waiter) {
  // Consumed when its turn starts; the run re-registers a fresh waiter (with
  // its own entry level) if it waits again.
  return runDeferredSafetyReentryTurn(owner, waiter.operation, {
    boundary: REPLACE_OWNER_WAKE_BOUNDARY,
    onAdmitted: () => {
      if (state.waiterByOperationId.get(operationId) === waiter) {
        state.waiterByOperationId.delete(operationId);
      }
    },
  });
}

/**
 * Re-drive one waiting operation while its level differs from the level it
 * last waited on. Joined holders and runs that decided on a stale read are
 * followed by a resubmission, so no wake edge is lost.
 * @param {Object} owner
 * @param {string} operationId
 * @return {Promise<void>}
 */
async function redriveReplaceOwnerWake(owner, operationId) {
  const state = WAKE_STATE_BY_OWNER.get(owner);
  if (!state || state.redriveInFlightOperationIds.has(operationId)) {
    return;
  }
  state.redriveInFlightOperationIds.add(operationId);
  const startedAtMs = Date.now();
  try {
    for (let run = 0; run < REPLACE_OWNER_WAKE_MAX_RUNS; run++) {
      if (owner.isShuttingDown || !owner.isInitialized) {
        return;
      }
      const waiter = state.waiterByOperationId.get(operationId);
      if (!waiter || isWaiterLevelCurrent(owner, waiter)) {
        return;
      }
      await runWaiterInOwnerTurn(owner, state, operationId, waiter);
    }
    reportReplaceOwnerWakeRunsSpent(owner, state, operationId, startedAtMs);
  } finally {
    state.redriveInFlightOperationIds.delete(operationId);
  }
}

/**
 * The operation left the wait (progress, a transition, or terminal).
 * @param {Object} owner
 * @param {string} operationId
 */
function clearReplaceOwnerWaiter(owner, operationId) {
  const state = WAKE_STATE_BY_OWNER.get(owner);
  state?.waiterByOperationId.delete(operationId);
  state?.lastCapturedByOperationId.delete(operationId);
}

/**
 * Release the subscriptions and every waiter (R13).
 * @param {Object} owner
 */
function shutdownReplaceOwnerWake(owner) {
  const state = WAKE_STATE_BY_OWNER.get(owner);
  if (!state) {
    return;
  }
  for (const unsubscribe of state.unsubscribes.splice(0)) {
    if (typeof unsubscribe === 'function') {
      unsubscribe();
    }
  }
  state.readinessSubscribed = false;
  state.committedSubscribed = false;
  state.consensusSubscribed = false;
  state.waiterByOperationId.clear();
  state.consensusLevelByPartitionId.clear();
  state.observedNodeIdsByPartitionId.clear();
  state.lastCapturedByOperationId.clear();
}

export {
  attachReplicaConsensusEvents,
  beginReplaceOwnerEvaluation,
  wakeReplaceOwnersForReplicaRow,
  captureReplaceOwnerLevel,
  clearReplaceOwnerWaiter,
  noteReplaceOwnerEvaluatedCommittedNodeFloor,
  noteReplaceOwnerObservedReplicaRows,
  registerReplaceOwnerWaiter,
  resolvePostSafeReplaceOwnerLevel,
  resolvePostStoppingEffectWaitLevel,
  resolveReplaceOwnerEntryLevel,
  shutdownReplaceOwnerWake,
};

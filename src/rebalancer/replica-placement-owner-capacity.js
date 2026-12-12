// Public entry: summarizeCopyOccupancy, saturatedTargetsOf, decideCopyCapacity, recordAdmittedCopyOccupancy, classifyNodeStorageExclusion, COPY_MOVE_TYPES, buildTargetCapacityRanker, computeCopyWaitingDemand, buildPassOrderedCandidates, evaluatePassBudgetsForController, createControlPlanePlacementNodeObservationReader.
// Required collaborators: none (pure functions of the census and the candidate).
// Durable authority / commit point: none - the ledger's apply arbitrates copy capacity.
// Permitted post-commit work: none.
// Recovery / wake entry: none.
// Representative production tests: test/rebalancer/replica-placement-owner-core.test.js.
//
// The replica placement owner's copy-capacity view of one pass (owner
// decision D2: K_src copies per source, K_tgt per target): the copy-phase
// occupancy of the census, the saturated targets, whether a copy candidate
// fits, the occupancy after an admission, and a node's storage exclusion.
import {
  decodeResourceSample,
  PLACEMENT_RESOURCE_COLUMNS,
  resourceSampleFields,
} from '../diagnostics/placement-resource-sample.js';
import {COLUMN, TABLES} from '../constants/index.js';
import {SERVE_ELIGIBILITY_STATE} from '../control-plane/serve-eligibility-record-decision.js';
import {
  isOccupyingCopy,
  readPlacementCensus,
} from '../partition/partition-placement-admission-decision.js';
import {OperationType} from './replica-operation-progress.js';
import {PRESSURE_STATE} from './storage-capacity-constants.js';
import {resolveSourceCapacityForClass} from './replica-placement-owner-admission-statement.js';
import {isFunction} from './replica-placement-owner-collaborators.js';
import {
  PLACEMENT_COPY_CAPACITY,
  PLACEMENT_DEFICIT_KIND,
  PLACEMENT_WAITING_REASON,
} from './replica-placement-owner-constants.js';
import {PLACEMENT_DEFICIT_STATE, evaluatePartitionDeficit, readPlacementNodeInputs,
  repairSourceNodeIdsOf} from './replica-placement-owner-deficits.js';
import {formationWaitingReasonOf, orderPlacementCandidates} from
  './replica-placement-owner-order.js';

const COPY_MOVE_TYPES = Object.freeze(new Set([OperationType.ADD, OperationType.REPLACE]));
const TARGET_CAPACITY_SCORE_WEIGHT = 1_000;
const ZERO_BUDGET_CAPACITY_SCORE = -1;
const PERCENT_DIVISOR = 100;
const BYTES_PER_MIB = 1024 * 1024;
const ROLE_SOURCE = 'source';
const ROLE_TARGET = 'target';
const HARD_MEMORY_REASON = 'HARD_MEMORY_LIMIT_REACHED';
const PLACEMENT_OWNER_UNAVAILABLE_REASON = 'placement_owner_unavailable';
const TELEMETRY_SAMPLED_AT_COLUMN = 'telemetry_sampled_at';
const TELEMETRY_SAMPLE_ID_COLUMN = 'telemetry_sample_id';
const DIAGNOSTIC_DISPOSITION = Object.freeze({
  FORMATION_WAIT: 'formation_wait',
  ADMISSION_UNEXAMINED: 'admission_unexamined',
  SUBMITTED: 'submitted',
  CAPACITY_ALLOWED: 'capacity_allowed',
  CAPACITY_DENIED: 'capacity_denied',
});
const COPY_CHECK_KIND = Object.freeze({
  REPAIR: 'repair',
  ORDINARY: 'ordinary',
});

function targetCapacityScoreOf(budgetSnapshot, nodeId) {
  return (budgetSnapshot.targetRemainingCapacityScore(nodeId) * TARGET_CAPACITY_SCORE_WEIGHT) +
    budgetSnapshot.targetRemainingSlots(nodeId);
}

function shouldReevaluateCopyTarget(candidate, saturatedTargets, occupancy) {
  if (!COPY_MOVE_TYPES.has(candidate.move.type)) return false;
  const targetNodeId = candidate.move.targetNodeId;
  return saturatedTargets.has(targetNodeId) || Boolean(occupancy?.byTarget.get(targetNodeId));
}

function reevaluateCopyCandidateTarget(candidate, context) {
  const {inputsByPartition, nodeInput, saturatedTargets, storageExcludedTargets,
    targetCapacityRanker, occupancy, budgetSnapshot, hostedReplicaCountsByNode} = context;
  if (!shouldReevaluateCopyTarget(candidate, saturatedTargets, occupancy)) return candidate;
  const ranker = buildTargetCapacityRanker(
    budgetSnapshot, nodeInput.eligibility.eligibleNodeIds) || targetCapacityRanker || null;
  const input = inputsByPartition.get(candidate.partitionId);
  const reevaluated = evaluatePartitionDeficit({
    partitionId: candidate.partitionId, replicationFactor: input.replicationFactor,
    replicaRows: input.replicaRows, cleanupOnly: input.cleanupOnly === true,
    eligibility: nodeInput.eligibility,
    saturatedTargetNodeIds: saturatedTargets, storageExcludedTargets,
    targetCapacityRanker: ranker, hostedReplicaCountsByNode,
  });
  return reevaluated.state === PLACEMENT_DEFICIT_STATE.CANDIDATE ? reevaluated.candidate : null;
}

function buildTargetCapacityRanker(budgetSnapshot, eligibleNodeIds = []) {
  if (!budgetSnapshot) return null;
  const scores = eligibleNodeIds.map((id) => targetCapacityScoreOf(budgetSnapshot, id));
  const hasHeterogeneousScores =
    scores.length > 1 && scores.some((s) => s !== scores[0]);
  if (!hasHeterogeneousScores) return null;
  return (nodeId) => targetCapacityScoreOf(budgetSnapshot, nodeId);
}

function incrementWaitingMapCount(waitingMap, nodeId) {
  if (typeof nodeId === 'string' && nodeId.length > 0) {
    waitingMap.set(nodeId, (waitingMap.get(nodeId) ?? 0) + 1);
  }
}

// Before final target selection, a learner deficit has not yet chosen one
// target node; attribute potential waiting demand to every eligible non-source
// target so budget evaluation accounts for candidate target pressure prior to
// final placement feasibility and slot reservation.
function recordLearnerDeficitTargets(
  waitingByTarget,
  copySourceNodeId,
  eligibleNodeIds,
  storageExcludedTargets,
) {
  if (!Array.isArray(eligibleNodeIds) || eligibleNodeIds.length === 0) return false;
  const targetIds = eligibleNodeIds.filter(
    (nodeId) => nodeId !== copySourceNodeId && !storageExcludedTargets?.has?.(nodeId),
  );
  for (const nodeId of targetIds) {
    incrementWaitingMapCount(waitingByTarget, nodeId);
  }
  return targetIds.length > 0;
}

function recordTargetWaitingDemand(
  waitingByTarget,
  candidate,
  eligibleNodeIds,
  storageExcludedTargets,
) {
  const isLearnerDeficit =
    candidate.deficitKind === PLACEMENT_DEFICIT_KIND.LEARNER_DEFICIT;
  if (isLearnerDeficit && recordLearnerDeficitTargets(
    waitingByTarget,
    candidate.move.copySourceNodeId,
    eligibleNodeIds,
    storageExcludedTargets,
  )) {
    return;
  }
  incrementWaitingMapCount(waitingByTarget, candidate.move.targetNodeId);
}

function computeCopyWaitingDemand(
  evaluations,
  formation,
  eligibleNodeIds = [],
  storageExcludedTargets = null,
) {
  const waitingBySource = new Map();
  const waitingByTarget = new Map();
  for (const {isBusy, evaluation} of evaluations) {
    if (isBusy || evaluation.state !== PLACEMENT_DEFICIT_STATE.CANDIDATE) continue;
    const {candidate} = evaluation;
    if (formationWaitingReasonOf(candidate.placementClass, formation) !== null) continue;
    if (!COPY_MOVE_TYPES.has(candidate.move.type)) continue;
    const src = candidate.move.copySourceNodeId;
    if (typeof src === 'string' && src.length > 0) {
      waitingBySource.set(src, (waitingBySource.get(src) ?? 0) + 1);
    }
    recordTargetWaitingDemand(
      waitingByTarget,
      candidate,
      eligibleNodeIds,
      storageExcludedTargets,
    );
  }
  return {waitingBySource, waitingByTarget};
}

function summarizeCopyOccupancy(census, diagnostics) {
  const copies = census.filter(isOccupyingCopy);
  const bySource = new Map();
  const byTarget = new Map();
  let unrecordedSourceCopies = 0;
  for (const row of copies) {
    diagnostics?.recordActiveCopy(row);
    if (row.copySourceNodeId === null) {
      unrecordedSourceCopies += 1;
    } else {
      bySource.set(row.copySourceNodeId, (bySource.get(row.copySourceNodeId) ?? 0) + 1);
    }
    byTarget.set(row.targetNodeId, (byTarget.get(row.targetNodeId) ?? 0) + 1);
  }
  return {copies, bySource, byTarget, unrecordedSourceCopies};
}

function sourceLimitOf(nodeId, budgetSnapshot = null) {
  const limit = budgetSnapshot?.sourceBudgetOf?.(nodeId);
  return Number.isSafeInteger(limit) && limit >= 0 ?
    limit :
    PLACEMENT_COPY_CAPACITY.K_SRC;
}

function targetLimitOf(nodeId, budgetSnapshot = null) {
  const limit = budgetSnapshot?.targetBudgetOf?.(nodeId);
  return Number.isSafeInteger(limit) && limit >= 0 ?
    limit :
    PLACEMENT_COPY_CAPACITY.K_TGT;
}

function saturatedTargetsOf(byTarget, budgetSnapshot = null, eligibleNodeIds = []) {
  const saturated = new Set();
  const candidates = new Set([
    ...byTarget.keys(),
    ...(Array.isArray(eligibleNodeIds) ? eligibleNodeIds : []),
  ]);
  for (const nodeId of candidates) {
    const count = byTarget.get(nodeId) ?? 0;
    if (count >= targetLimitOf(nodeId, budgetSnapshot)) saturated.add(nodeId);
  }
  return saturated;
}

function decideCopyCapacity(
  candidate,
  repairWaitingSourceNodeIds,
  occupancy,
  budgetSnapshot = null,
) {
  const kSrc = sourceLimitOf(candidate.move.copySourceNodeId, budgetSnapshot);
  const kTgt = targetLimitOf(candidate.move.targetNodeId, budgetSnapshot);
  const kSrcForClass = kSrc <= 0 || kTgt <= 0 ? null : resolveSourceCapacityForClass({
    placementClass: candidate.placementClass,
    repair: candidate.repair,
    copySourceNodeId: candidate.move.copySourceNodeId,
    repairWaitingSourceNodeIds,
    kSrc,
  });
  const sourceOcc = occupancy.unrecordedSourceCopies +
    (occupancy.bySource.get(candidate.move.copySourceNodeId) ?? 0);
  const targetOcc = occupancy.byTarget.get(candidate.move.targetNodeId) ?? 0;
  const sourceAllowed = kSrcForClass === null ? null : sourceOcc < kSrcForClass;
  const targetAllowed = targetOcc < kTgt;
  return Object.freeze({
    partitionId: candidate.partitionId, placementClass: candidate.placementClass,
    repair: candidate.repair, sourceNodeId: candidate.move.copySourceNodeId,
    targetNodeId: candidate.move.targetNodeId, sourceOcc, targetOcc, kSrc, kSrcForClass, kTgt,
    sourceAllowed, targetAllowed, allowed: sourceAllowed === true && targetAllowed,
  });
}

function recordAdmittedCopyOccupancy(
  candidate,
  occupancy,
  saturatedTargets,
  budgetSnapshot = null,
  hostedReplicaCountsByNode = null,
) {
  if (!COPY_MOVE_TYPES.has(candidate.move.type)) return 0;
  const targetNodeId = candidate.move.targetNodeId;
  occupancy.bySource.set(
    candidate.move.copySourceNodeId,
    (occupancy.bySource.get(candidate.move.copySourceNodeId) ?? 0) + 1,
  );
  const nextTargetOcc = (occupancy.byTarget.get(targetNodeId) ?? 0) + 1;
  occupancy.byTarget.set(targetNodeId, nextTargetOcc);
  if (hostedReplicaCountsByNode) {
    hostedReplicaCountsByNode.set(
      targetNodeId, (hostedReplicaCountsByNode.get(targetNodeId) ?? 0) + 1,
    );
  }
  if (nextTargetOcc >= targetLimitOf(targetNodeId, budgetSnapshot)) {
    saturatedTargets.add(targetNodeId);
  }
  return 1;
}

function classifyNodeStorageExclusion(identity) {
  const capacity = identity?.projection?.capacity;
  if (!capacity || capacity.budgetBytes === null) {
    return PLACEMENT_WAITING_REASON.TARGET_STORAGE_UNKNOWN;
  }
  if (capacity.pressureState === PRESSURE_STATE.HARD ||
      capacity.pressureState === PRESSURE_STATE.EXHAUSTED) {
    return PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED;
  }
  return null;
}

function buildPassOrderedCandidates(evaluations, inputsByPartition, formation, diagnostics) {
  const repairWaitingSourceNodeIds = repairSourceNodeIdsOf(
    evaluations.filter((e) => !e.isBusy).map((e) => e.evaluation),
  );
  const admissible = [];
  const formationWaiting = [];
  for (const {partitionId, evaluation} of evaluations) {
    if (evaluation.state !== PLACEMENT_DEFICIT_STATE.CANDIDATE) {
      diagnostics?.recordEvaluation(partitionId, evaluation, null);
      continue;
    }
    const waitReason = formationWaitingReasonOf(
      evaluation.candidate.placementClass,
      formation,
    );
    diagnostics?.recordEvaluation(partitionId, evaluation, waitReason);
    if (waitReason === null) admissible.push(evaluation.candidate);
    else formationWaiting.push({partitionId, reason: waitReason});
  }
  return {
    ordered: orderPlacementCandidates(admissible),
    inputsByPartition,
    repairWaitingSourceNodeIds,
    evaluations,
    formationWaiting,
  };
}

function countLogicalNodesPerHost(eligibility) {
  const counts = new Map();
  if (!eligibility?.declaredHosts) return counts;
  for (const hostId of eligibility.declaredHosts.values()) {
    counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
  }
  return counts;
}

function resolveHostLogicalNodeCount(nodeId, declaredHosts, nodesPerHost) {
  const hostId = declaredHosts?.get?.(nodeId);
  return hostId ? (nodesPerHost.get(hostId) ?? 1) : 1;
}

function buildEffectiveTargetObservation(obs, storageConstrained, nowMs) {
  if (!storageConstrained) return obs;
  return obs ?
    {...obs, storageHardConstrained: true} :
    {storageHardConstrained: true, sampledAtMs: nowMs};
}

// Synchronous local process-sample timestamp capture for the active decision read:
// a live sample collected mid-pass via getSharedProcessPressureSample() can stamp
// sampledAtMs slightly ahead of the pass-start nowMs; remote samples stay unaffected.
let activeLocalSampleRead = null;

function readDecisionObservation(getObservationFor, nodeId, role, nowMs) {
  const prior = activeLocalSampleRead;
  activeLocalSampleRead = {nodeId, sampledAtMs: null};
  try {
    const sample = getObservationFor(nodeId, role, nowMs);
    const localSampledAtMs = activeLocalSampleRead.sampledAtMs;
    const effectiveNowMs = Number.isFinite(localSampledAtMs) &&
        sample?.sampledAtMs === localSampledAtMs ?
      Math.max(nowMs, localSampledAtMs) : nowMs;
    return {sample, effectiveNowMs};
  } finally {
    activeLocalSampleRead = prior;
  }
}

function evaluateSourceNodeDecision({
  nodeId, sourceStates, getObservationFor, occupancy, waitingBySource,
  nodeBoots, declaredHosts, nodesPerHost, nowMs, sourceConfig, decideWindow, recordWindow,
}) {
  const sourceOcc = (occupancy?.unrecordedSourceCopies ?? 0) +
    (occupancy?.bySource?.get(nodeId) ?? 0);
  const {sample, effectiveNowMs} =
    readDecisionObservation(getObservationFor, nodeId, ROLE_SOURCE, nowMs);
  const demand = {
    occupancy: sourceOcc, waitingDemandCount: waitingBySource.get(nodeId) ?? 0,
    nowMs: effectiveNowMs, expectedBootIncarnation: nodeBoots.get(nodeId) ?? null,
    hostLogicalNodeCount: resolveHostLogicalNodeCount(nodeId, declaredHosts, nodesPerHost),
  };
  const decision = decideWindow(sourceStates.get(nodeId) || null, sample, demand, sourceConfig);
  recordWindow?.(nodeId, ROLE_SOURCE, sample, demand, decision);
  sourceStates.set(nodeId, decision.nextState);
  return decision;
}

function evaluateTargetNodeDecision({
  nodeId, targetStates, getObservationFor, occupancy, waitingByTarget,
  storageExcludedTargets, hardExcludedTargets, nodeBoots, declaredHosts,
  nodesPerHost, nowMs, targetConfig, decideWindow, recordWindow,
}) {
  const {sample: rawSample, effectiveNowMs} =
    readDecisionObservation(getObservationFor, nodeId, ROLE_TARGET, nowMs);
  const sample = buildEffectiveTargetObservation(
    rawSample, storageExcludedTargets.has(nodeId), effectiveNowMs,
  );
  const demand = {
    occupancy: occupancy?.byTarget?.get(nodeId) ?? 0,
    waitingDemandCount: waitingByTarget.get(nodeId) ?? 0,
    nowMs: effectiveNowMs, expectedBootIncarnation: nodeBoots.get(nodeId) ?? null,
    hostLogicalNodeCount: resolveHostLogicalNodeCount(nodeId, declaredHosts, nodesPerHost),
  };
  const decision = decideWindow(targetStates.get(nodeId) || null, sample, demand, targetConfig);
  recordWindow?.(nodeId, ROLE_TARGET, sample, demand, decision);
  targetStates.set(nodeId, decision.nextState);
  if (!decision.hardAdmissionAllowed && !hardExcludedTargets.has(nodeId)) {
    const exclusionReason = decision.reason === HARD_MEMORY_REASON ?
      PLACEMENT_WAITING_REASON.TARGET_MEMORY_CONSTRAINED :
      PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED;
    hardExcludedTargets.set(nodeId, exclusionReason);
  }
  return decision;
}

function buildPassBudgetSnapshot({
  sourceDecisions, targetDecisions, hardExcludedTargets, occupancy,
  currentSourceBudgetOf, currentTargetBudgetOf,
}) {
  return Object.freeze({
    sourceDecisions,
    targetDecisions,
    hardExcludedTargets,
    sourceBudgetOf(nodeId) {
      const decision = sourceDecisions.get(nodeId);
      if (!decision) return currentSourceBudgetOf(nodeId);
      return decision.hardAdmissionAllowed ? decision.limit : 0;
    },
    targetBudgetOf(nodeId) {
      const decision = targetDecisions.get(nodeId);
      if (!decision) return currentTargetBudgetOf(nodeId);
      return decision.hardAdmissionAllowed ? decision.limit : 0;
    },
    targetRemainingCapacityScore(nodeId) {
      const budget = this.targetBudgetOf(nodeId);
      if (budget <= 0) return ZERO_BUDGET_CAPACITY_SCORE;
      const occ = occupancy?.byTarget?.get(nodeId) ?? 0;
      return Math.max(0, budget - occ) / budget;
    },
    targetRemainingSlots(nodeId) {
      const budget = this.targetBudgetOf(nodeId);
      if (budget <= 0) return 0;
      const occ = occupancy?.byTarget?.get(nodeId) ?? 0;
      return Math.max(0, budget - occ);
    },
  });
}

function collectRoleNodeIds(eligibleIds, occupancyMap, waitingMap) {
  const keys = occupancyMap ? occupancyMap.keys() : [];
  return new Set([...eligibleIds, ...keys, ...waitingMap.keys()]);
}

function normalizePassEligibility(nodeInput) {
  const eligibility = nodeInput ? nodeInput.eligibility : null;
  if (!eligibility) {
    return {
      nodeBoots: new Map(),
      declaredHosts: new Map(),
      nodesPerHost: new Map(),
      eligibleIds: [],
    };
  }
  return {
    nodeBoots: eligibility.nodeBoots || new Map(),
    declaredHosts: eligibility.declaredHosts || new Map(),
    nodesPerHost: countLogicalNodesPerHost(eligibility),
    eligibleIds: eligibility.eligibleNodeIds || [],
  };
}

function evaluatePassBudgetsForController(state, {
  nodeInput, occupancy, waitingBySource = new Map(), waitingByTarget = new Map(),
  storageExcludedTargets = new Map(), nowMs = 0, recordWindow,
}) {
  const {nodeBoots, declaredHosts, nodesPerHost, eligibleIds} =
    normalizePassEligibility(nodeInput);
  const bySource = occupancy ? occupancy.bySource : null;
  const byTarget = occupancy ? occupancy.byTarget : null;
  const allSourceNodes = collectRoleNodeIds(eligibleIds, bySource, waitingBySource);
  const allTargetNodes = collectRoleNodeIds(eligibleIds, byTarget, waitingByTarget);
  const sourceDecisions = new Map();
  const targetDecisions = new Map();
  const hardExcludedTargets = new Map(storageExcludedTargets);
  const ctx = {
    ...state, occupancy, waitingBySource, waitingByTarget, storageExcludedTargets,
    hardExcludedTargets, nodeBoots, declaredHosts, nodesPerHost, nowMs,
  };
  for (const nodeId of allSourceNodes) {
    sourceDecisions.set(nodeId, evaluateSourceNodeDecision({
      ...ctx, nodeId, recordWindow,
    }));
  }
  for (const nodeId of allTargetNodes) {
    targetDecisions.set(nodeId, evaluateTargetNodeDecision({
      ...ctx, nodeId, recordWindow,
    }));
  }
  return buildPassBudgetSnapshot({
    sourceDecisions, targetDecisions, hardExcludedTargets, occupancy,
    currentSourceBudgetOf: state.currentSourceBudgetOf,
    currentTargetBudgetOf: state.currentTargetBudgetOf,
  });
}

function hasExplicitFiniteMetric(rawValue) {
  return rawValue !== null &&
    rawValue !== undefined &&
    typeof rawValue !== 'boolean' &&
    Number.isFinite(Number(rawValue));
}

function readNodeRowAvailableMemoryBytes(nodeRow) {
  if (!nodeRow ||
      !hasExplicitFiniteMetric(nodeRow.memory_mb) ||
      !hasExplicitFiniteMetric(nodeRow.memory_usage_percent)) {
    return undefined;
  }
  const memoryMb = Number(nodeRow.memory_mb);
  const usagePct = Number(nodeRow.memory_usage_percent);
  if (memoryMb <= 0 || usagePct < 0) return undefined;
  const totalBytes = memoryMb * BYTES_PER_MIB;
  return Math.max(0, Math.floor(totalBytes * (1 - (usagePct / PERCENT_DIVISOR))));
}

function buildPlacementObservation(nodeRow, sampledAtMs, sampleId, fields) {
  const availableMemoryBytes = readNodeRowAvailableMemoryBytes(nodeRow);
  const validSample = Number.isSafeInteger(sampleId) && Number.isFinite(sampledAtMs) &&
    fields.sampleIntervalMs > 0;
  return {
    sampledAtMs,
    sampleId,
    congestionEpochId: sampleId,
    bootIncarnation: nodeRow?.[COLUMN.BOOT_INCARNATION],
    ...(validSample ? fields : resourceSampleFields(null)),
    pressureSensorsComplete: validSample && availableMemoryBytes !== undefined &&
      [fields.mainThreadCpuPercent, fields.eventLoopUtilizationPercent, fields.eventLoopDelayMs]
        .some(Number.isFinite),
    ...(availableMemoryBytes !== undefined ? {availableMemoryBytes} : {}),
  };
}

function readRemoteHeartbeatObservation(nodeRow) {
  if (!nodeRow) return null;
  return buildPlacementObservation(nodeRow, nodeRow[TELEMETRY_SAMPLED_AT_COLUMN],
    nodeRow[TELEMETRY_SAMPLE_ID_COLUMN], decodeResourceSample(nodeRow));
}

function createControlPlanePlacementNodeObservationReader({
  localNodeId,
  resourceDiagnosticsSampler,
  systemTableCache,
}) {
  return (targetNodeId, _role, _nowMs, nodeRowOverride = null) => {
    const nodeRow = nodeRowOverride ?? (systemTableCache ?
      systemTableCache.get(TABLES.NODES, targetNodeId) :
      null);
    if (targetNodeId === localNodeId && resourceDiagnosticsSampler) {
      const latest = resourceDiagnosticsSampler.getSharedProcessPressureSample();
      if (activeLocalSampleRead?.nodeId === targetNodeId && Number.isFinite(latest?.timestamp)) {
        activeLocalSampleRead.sampledAtMs = latest.timestamp;
      }
      return buildPlacementObservation(nodeRow, latest.timestamp, latest.sampleId,
        resourceSampleFields(latest.process));
    }
    return readRemoteHeartbeatObservation(nodeRow);
  };
}

function isNonEmptyNodeId(nodeId) {
  return typeof nodeId === 'string' && nodeId.length > 0;
}

function pickExcludedTargetOrSourceValue(
  targetNodeId, hardExcludedTargets, sourceDecision, targetDecision,
) {
  if (targetDecision && targetDecision.hardAdmissionAllowed === false) {
    return hardExcludedTargets.get(targetNodeId) || targetDecision.reason || null;
  }
  return sourceDecision && sourceDecision.hardAdmissionAllowed === false ?
    (sourceDecision.reason || null) :
    null;
}

function summarizeMoveCopyDecisions(
  state, targetNodeId, hardExcludedTargets, sourceDecision, targetDecision,
) {
  const sourceAllowed = sourceDecision ? sourceDecision.hardAdmissionAllowed : true;
  const targetAllowed = targetDecision ? targetDecision.hardAdmissionAllowed : true;
  return Object.freeze({
    kSrc: sourceDecision ? sourceDecision.limit : state.sourceConfig.initialLimit,
    kTgt: targetDecision ? targetDecision.limit : state.targetConfig.initialLimit,
    hardAdmissionAllowed: sourceAllowed && targetAllowed,
    reason: pickExcludedTargetOrSourceValue(
      targetNodeId, hardExcludedTargets, sourceDecision, targetDecision,
    ),
    sourceDecision,
    targetDecision,
  });
}

function resolveMoveCopyLimitsForController(state, {
  copySourceNodeId, targetNodeId, nodeInput = null, occupancy = null,
  storageExcludedTargets = new Map(), nowMs = 0,
}) {
  const {nodeBoots, declaredHosts, nodesPerHost} = normalizePassEligibility(nodeInput);
  const hardExcludedTargets = new Map(storageExcludedTargets);
  const waitingBySource = isNonEmptyNodeId(copySourceNodeId) ?
    new Map([[copySourceNodeId, 1]]) : new Map();
  const waitingByTarget = isNonEmptyNodeId(targetNodeId) ?
    new Map([[targetNodeId, 1]]) : new Map();
  const ctx = {
    ...state, occupancy, waitingBySource, waitingByTarget, storageExcludedTargets,
    hardExcludedTargets, nodeBoots, declaredHosts, nodesPerHost, nowMs,
  };
  const sourceDecision = isNonEmptyNodeId(copySourceNodeId) ?
    evaluateSourceNodeDecision({...ctx, nodeId: copySourceNodeId}) : null;
  const targetDecision = isNonEmptyNodeId(targetNodeId) ?
    evaluateTargetNodeDecision({...ctx, nodeId: targetNodeId}) : null;
  return summarizeMoveCopyDecisions(
    state, targetNodeId, hardExcludedTargets, sourceDecision, targetDecision,
  );
}

function readOwnerReadyNodeInput(owner, nowMs) {
  const nodeInput = owner?.nodeAuthority ?
    readPlacementNodeInputs(owner.nodeAuthority, nowMs) :
    null;
  return nodeInput?.state === SERVE_ELIGIBILITY_STATE.READY ? nodeInput : null;
}

function readOwnerStorageExclusionsForMove(owner, readyNodeInput, targetNodeId, nowMs) {
  const excluded = readyNodeInput && isFunction(owner?.readStorageExcludedTargets) ?
    owner.readStorageExcludedTargets(readyNodeInput, nowMs) :
    new Map();
  if (!excluded.has(targetNodeId) && owner?.storageAccountingService &&
      typeof targetNodeId === 'string') {
    const reason = classifyNodeStorageExclusion(
      owner.storageAccountingService.getCapacitySemanticIdentity(targetNodeId, nowMs),
    );
    if (reason !== null) excluded.set(targetNodeId, reason);
  }
  return excluded;
}

function readOwnerCommittedCopyOccupancy(owner) {
  const db = owner?.ledgerPartitionService?.db;
  if (!db || db.open === false) return null;
  return summarizeCopyOccupancy(readPlacementCensus(db));
}

function resolveOwnerMoveCopyLimits(owner, move, nowMs) {
  if (!move || !COPY_MOVE_TYPES.has(move.type)) {
    return Object.freeze({
      kSrc: PLACEMENT_COPY_CAPACITY.K_SRC,
      kTgt: PLACEMENT_COPY_CAPACITY.K_TGT,
      hardAdmissionAllowed: true,
      reason: null,
    });
  }
  const controller = owner?.adaptiveBudgetController;
  if (!isFunction(controller?.resolveMoveCopyLimits)) {
    return Object.freeze({
      kSrc: null,
      kTgt: null,
      hardAdmissionAllowed: false,
      reason: PLACEMENT_OWNER_UNAVAILABLE_REASON,
    });
  }
  const readyNodeInput = readOwnerReadyNodeInput(owner, nowMs);
  const storageExcludedTargets = readOwnerStorageExclusionsForMove(
    owner, readyNodeInput, move.targetNodeId, nowMs,
  );
  const occupancy = readOwnerCommittedCopyOccupancy(owner);
  return controller.resolveMoveCopyLimits({
    copySourceNodeId: move.copySourceNodeId,
    targetNodeId: move.targetNodeId,
    nodeInput: readyNodeInput,
    occupancy,
    storageExcludedTargets,
    nowMs,
  });
}

const SAMPLE_FIELDS = Object.freeze([
  ...Object.keys(PLACEMENT_RESOURCE_COLUMNS), 'sampleId', 'sampledAtMs', 'bootIncarnation',
  'congestionEpochId', 'pressureSensorsComplete', 'availableMemoryBytes',
  'requiredMemoryReserveBytes', 'memoryHardConstrained', 'storageHardConstrained',
  'backpressured', 'congestionAttributed', 'congestionReason', 'initQueueDelayMs',
  'transferQueueDelayMs', 'writeLatencyMs', 'stageDurationMs', 'operationBytes',
]);

const MAX_DIAGNOSTIC_PARTITIONS = 128;

function evaluationDispositionOf(evaluation, formationReason) {
  if (formationReason) return DIAGNOSTIC_DISPOSITION.FORMATION_WAIT;
  return evaluation.candidate ? DIAGNOSTIC_DISPOSITION.ADMISSION_UNEXAMINED : evaluation.state;
}

function evaluationReasonOf(waiting, formationReason) {
  return formationReason ?? waiting?.reason ?? null;
}

function evaluationPlacementClassOf(candidate, waiting) {
  return (candidate ?? waiting)?.placementClass ?? null;
}

// One budget pass. Repeated candidate checks replace the source/class entry.
// An unexamined class has no check, including candidates excluded before the gate.
function createPlacementDecisionDiagnostics(pass, evaluatedAtMs) {
  const nodes = Object.create(null);
  const node = (id) => nodes[id] ??= {source: null, target: null, copyChecks: Object.create(null)};
  const partitions = Object.create(null);
  let retained = 0;
  const snapshot = {
    partitions, omittedPartitionCount: 0, orderedCount: 0, admissionExamined: 0, stopReason: null,
    passSequence: pass.sequence, tenureTerm: pass.tenureTerm, evaluatedAtMs, nodes,
    lastCopyProposal: null, activeCopies: [], omittedActiveCopyCount: 0,
  };
  return {
    snapshot,
    recordActiveCopy(row) {
      if (snapshot.activeCopies.length >= MAX_DIAGNOSTIC_PARTITIONS) {
        snapshot.omittedActiveCopyCount++;
        return;
      }
      snapshot.activeCopies.push({partitionId: row.partitionId, operationId: row.operationId,
        sourceNodeId: row.copySourceNodeId, targetNodeId: row.targetNodeId,
        workflowStep: row.step});
    },
    observePartition(partitionId, disposition, busy) {
      if (retained >= MAX_DIAGNOSTIC_PARTITIONS) {
        snapshot.omittedPartitionCount++;
        return;
      }
      retained++;
      partitions[partitionId] = {partitionId, disposition, busy, copyCheck: null};
    },
    recordEvaluation(partitionId, evaluation, formationReason) {
      const row = partitions[partitionId];
      if (!row) return;
      const {candidate, waiting} = evaluation;
      const move = candidate?.move;
      Object.assign(row, {
        disposition: evaluationDispositionOf(evaluation, formationReason),
        reason: evaluationReasonOf(waiting, formationReason),
        placementClass: evaluationPlacementClassOf(candidate, waiting),
        sourceNodeId: move?.copySourceNodeId ?? null,
        targetNodeId: move?.targetNodeId ?? null,
      });
    },
    disposition(partitionId, disposition, reason = null) {
      const row = partitions[partitionId];
      if (row) Object.assign(row, {disposition, reason});
    },
    recordProposal(entryId, body, move) {
      const partition = partitions[body.partitionId];
      if (partition) {
        Object.assign(partition, {disposition: DIAGNOSTIC_DISPOSITION.SUBMITTED, entryId});
      }
      snapshot.lastCopyProposal = {
        entryId, partitionId: body.partitionId, placementClass: body.placementClass,
        repair: body.repair, sourceNodeId: move.copySourceNodeId, targetNodeId: move.targetNodeId,
        kSrc: body.kSrc, kSrcForClass: body.kSrcForClass, kTgt: body.kTgt,
      };
    },
    recordWindow(nodeId, role, sample, demand, decision) {
      const inputs = sample ? Object.fromEntries(SAMPLE_FIELDS.filter((key) =>
        Object.hasOwn(sample, key)).map((key) => [key, sample[key]])) : null;
      const {action, reason, previousLimit, limit, hardAdmissionAllowed,
        observationState} = decision;
      node(nodeId)[role] = {
        sample: inputs, demand, action, reason, previousLimit, limit, hardAdmissionAllowed,
        observationState,
      };
    },
    recordAdmissionLimits(budgets) {
      for (const [nodeId, roles] of Object.entries(nodes)) {
        if (roles.source) roles.source.admissionLimit = budgets.sourceBudgetOf(nodeId);
        if (roles.target) roles.target.admissionLimit = budgets.targetBudgetOf(nodeId);
      }
    },
    recordCopyCheck(check) {
      const partition = partitions[check.partitionId];
      if (partition) {
        Object.assign(partition, {
          copyCheck: check, sourceNodeId: check.sourceNodeId, targetNodeId: check.targetNodeId,
          disposition: check.allowed ?
            DIAGNOSTIC_DISPOSITION.CAPACITY_ALLOWED :
            DIAGNOSTIC_DISPOSITION.CAPACITY_DENIED,
        });
      }
      const checks = node(check.sourceNodeId).copyChecks;
      const byRepair = checks[check.placementClass] ??= Object.create(null);
      byRepair[check.repair ? COPY_CHECK_KIND.REPAIR : COPY_CHECK_KIND.ORDINARY] = check;
    },
  };
}

export {
  COPY_MOVE_TYPES, buildPassOrderedCandidates, buildTargetCapacityRanker,
  classifyNodeStorageExclusion, computeCopyWaitingDemand,
  createControlPlanePlacementNodeObservationReader, createPlacementDecisionDiagnostics,
  evaluatePassBudgetsForController, decideCopyCapacity, readOwnerCommittedCopyOccupancy,
  readRemoteHeartbeatObservation, recordAdmittedCopyOccupancy, reevaluateCopyCandidateTarget,
  resolveMoveCopyLimitsForController, resolveOwnerMoveCopyLimits, saturatedTargetsOf,
  sourceLimitOf, summarizeCopyOccupancy, targetLimitOf,
};

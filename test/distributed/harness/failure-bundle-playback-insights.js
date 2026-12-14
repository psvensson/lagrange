import {
  PLAYBACK_EVENTS_FILENAME,
  PLAYBACK_SNAPSHOTS_FILENAME,
  PLAYBACK_EVENT_TYPE_CLUSTER_STAGE,
  PLAYBACK_EVENT_TYPE_NODE_RESTART_BOUNDARY,
  PLAYBACK_STAGE_SETUP_CLUSTER_WAITING_ACTIVE,
  PLAYBACK_STAGE_LOAD_READINESS_WAITING,
  PLAYBACK_STAGE_LOAD_READINESS_STABLE,
  UTF8_ENCODING,
  ZERO,
  UNKNOWN_VALUE,
  toWorkspaceRelative,
  isRecord,
  normalizeNonNegativeCount,
} from './failure-bundle-artifact-foundation.js';
import {
  buildPriorityRecoveryCorrelationKey,
} from './failure-bundle-priority-recovery-decision-snapshots.js';
import {cloneJsonValue} from './failure-bundle-priority-recovery-diagnostics-summary.js';
import {
  resolvePlaybackPublicationConvergence,
  resolvePlaybackPublishedMembershipObservation,
  scorePlaybackActiveGateDetails,
  buildPlaybackEventSummary,
  buildFirstFaultTimelineFromPlaybackEvents,
  buildReadinessFromPlaybackEvents,
} from './failure-bundle-playback-classification.js';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {
  OWNER_CONTRACT_STATE,
} from '../../../src/control-plane/owner-contract-outcome.js';
import {buildPriorityRecoveryDecisionSnapshots as buildSharedPriorityRecoveryDecisionSnapshots} from '../../../src/control-plane/priority-recovery-snapshot.js';
import {
  PRIORITY_RECOVERY_ACTUATION_STATE,
  PRIORITY_RECOVERY_BLOCKING_BOUNDARY,
  PRIORITY_RECOVERY_NEXT_REQUIRED_ACTION,
  PRIORITY_RECOVERY_PROGRESS_OWNER,
  PRIORITY_RECOVERY_SEMANTIC_STATE,
  PRIORITY_RECOVERY_WAIT_MODE,
  PRIORITY_RECOVERY_WORKFLOW_PROGRESS_PHASE,
} from '../../../src/control-plane/priority-recovery-diagnostics-constants.js';
import {
  derivePriorityRecoveryActiveGateReportFields,
  normalizePriorityRecoveryActiveGateSnapshot,
} from './active-gate-contract.js';
import {
  resolveControlPlaneDiagnostics,
  toIsoTimestamp,
} from './failure-bundle-control-plane-diagnostics.js';

const PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD = Object.freeze({
  REPLICA_OPERATIONS: 'replicaOperations',
  ROWS: 'rows',
  SERVICES: 'services',
  TIMESTAMP: 'timestamp',
});
const PLAYBACK_STAGE_SETUP_CLUSTER_ACTIVE = 'setup.cluster.active';
const PLAYBACK_STARTUP_STAGE_IDS = Object.freeze(new Set([
  PLAYBACK_STAGE_SETUP_CLUSTER_WAITING_ACTIVE,
  PLAYBACK_STAGE_SETUP_CLUSTER_ACTIVE,
]));
const PLAYBACK_CONTROL_PLANE_FALLBACK_STAGE_IDS = Object.freeze(new Set([
  PLAYBACK_STAGE_SETUP_CLUSTER_WAITING_ACTIVE,
  PLAYBACK_STAGE_SETUP_CLUSTER_ACTIVE,
  PLAYBACK_STAGE_LOAD_READINESS_WAITING,
  PLAYBACK_STAGE_LOAD_READINESS_STABLE,
]));
const TERMINAL_REPLICA_OPERATION_STATUS_SET = Object.freeze(new Set([
  'cancelled',
  'completed',
  'failed',
  'removed',
]));
const TERMINAL_NON_REPLACE_OPERATION_STATUS = 'active';
const TERMINAL_NON_REPLACE_OPERATION_WORKFLOW_STEP = 'ACTIVE';
const REPLACE_OPERATION_TYPE = 'REPLACE';
const ACTIVE_VOTER_SERVICE_STATUS = 'active';
const PARTITION_SERVICE_TYPE = 'partition';
const ACTIVE_VOTER_RAFT_ROLES = Object.freeze(new Set([
  'leader',
  'follower',
  'candidate',
]));
const TERMINAL_REPLICA_OPERATION_WORKFLOW_STEP_SET = Object.freeze(new Set([
  'CANCELLED',
  'COMPLETED',
  'FAILED',
  'REMOVED',
]));
const PRIORITY_RECOVERY_LOG_OPERATION_STATUS_RETRY_DEFERRED =
  'retry_deferred';
const PRIORITY_RECOVERY_LOG_EVIDENCE_SOURCE_OPERATION_DISPATCH =
  'operation_dispatch_retry_log';
const DECISION_ARTIFACT_OPERATION_DISPATCH_RETRY_DEFERRALS_FIELD =
  'operationDispatchRetryDeferrals';
const DECISION_ARTIFACT_OPERATION_ID_FIELD = 'operationId';
const DECISION_ARTIFACT_PARTITION_ID_FIELD = 'partitionId';
const DECISION_ARTIFACT_WORKFLOW_STEP_FIELD = 'workflowStep';
const DECISION_ARTIFACT_DELAY_MS_FIELD = 'delayMs';
const DECISION_ARTIFACT_BOUNDARY_FIELD = 'boundary';
const PRIORITY_RECOVERY_LOG_DISPATCH_RETRY_BOUNDARY = Object.freeze({
  COORDINATOR_CREATED_REMOTE_HANDOFF: 'coordinator_created_remote_handoff',
  PRIORITY_ACTIVE_REPLACE_RESUME: 'priority_active_replace_resume',
});
const PRIORITY_RECOVERY_LOG_DISPATCH_RETRY_BOUNDARY_WITNESS_BY_BOUNDARY =
  Object.freeze({
    [PRIORITY_RECOVERY_LOG_DISPATCH_RETRY_BOUNDARY
      .COORDINATOR_CREATED_REMOTE_HANDOFF]: Object.freeze({
      blockingBoundary:
        PRIORITY_RECOVERY_BLOCKING_BOUNDARY.REBALANCER_HANDOFF,
      waitMode: PRIORITY_RECOVERY_WAIT_MODE.RETRY_SCHEDULED,
      nextRequiredAction:
        PRIORITY_RECOVERY_NEXT_REQUIRED_ACTION.WAIT_FOR_OPERATION_PROGRESS,
      workflowProgressPhaseId:
        PRIORITY_RECOVERY_WORKFLOW_PROGRESS_PHASE.DISPATCH_PENDING,
    }),
    [PRIORITY_RECOVERY_LOG_DISPATCH_RETRY_BOUNDARY
      .PRIORITY_ACTIVE_REPLACE_RESUME]: Object.freeze({
      blockingBoundary:
        PRIORITY_RECOVERY_BLOCKING_BOUNDARY.WORKFLOW_PROGRESS,
      waitMode: PRIORITY_RECOVERY_WAIT_MODE.RETRY_SCHEDULED,
      nextRequiredAction:
        PRIORITY_RECOVERY_NEXT_REQUIRED_ACTION.ADVANCE_EXISTING_OPERATION,
      workflowProgressPhaseId:
        PRIORITY_RECOVERY_WORKFLOW_PROGRESS_PHASE.SOURCE_REMOVAL,
    }),
  });
const EMPTY_STRING = '';
const NEWLINE = '\n';
const stringTrim = Function.call.bind(String.prototype.trim);
const stringToLowerCase = Function.call.bind(String.prototype.toLowerCase);
const stringToUpperCase = Function.call.bind(String.prototype.toUpperCase);
const FAILURE_BUNDLE_SEGMENT_TYPE = Object.freeze({
  OBJECT: 'object',
  STRING: 'string',
});
function buildPlaybackControlPlaneFallback(events) {
  const sortedEvents = [...(Array.isArray(events) ? events : [])]
    .filter((event) => isRecord(event))
    .sort(
      (left, right) =>
        Number(left.timestamp || ZERO) - Number(right.timestamp || ZERO),
    );
  let selectedActiveGateDetails = null;
  let selectedActiveGateTimestampMs = null;
  let selectedActiveGateScore = Number.NEGATIVE_INFINITY;

  for (const event of sortedEvents) {
    if (event.type !== PLAYBACK_EVENT_TYPE_CLUSTER_STAGE) {
      continue;
    }
    const details =
      event?.details && typeof event.details === 'object' ?
        event.details :
        null;
    if (
      !details ||
      !PLAYBACK_CONTROL_PLANE_FALLBACK_STAGE_IDS.has(details.stage)
    ) {
      continue;
    }
    const hasSnapshotCoverage =
      details.snapshotCoverage && typeof details.snapshotCoverage === 'object';
    const hasPublicationGate =
      details.publicationConvergenceGate &&
      typeof details.publicationConvergenceGate === 'object';
    if (!hasSnapshotCoverage && !hasPublicationGate) {
      continue;
    }
    const candidateTimestampMs = normalizeNonNegativeCount(event.timestamp);
    const candidateScore = scorePlaybackActiveGateDetails(details);
    const shouldSelectCandidate =
      !selectedActiveGateDetails ||
      candidateScore > selectedActiveGateScore ||
      (candidateScore === selectedActiveGateScore &&
        candidateTimestampMs >
          normalizeNonNegativeCount(selectedActiveGateTimestampMs));
    if (!shouldSelectCandidate) {
      continue;
    }
    selectedActiveGateDetails = details;
    selectedActiveGateTimestampMs = candidateTimestampMs;
    selectedActiveGateScore = candidateScore;
  }

  if (!selectedActiveGateDetails) {
    return null;
  }

  const selectedActiveGateStage =
    typeof selectedActiveGateDetails.stage === 'string' &&
    stringTrim(selectedActiveGateDetails.stage).length > ZERO ?
      stringTrim(selectedActiveGateDetails.stage) :
      null;
  const latestEventTimestampMs = sortedEvents.length > ZERO ?
    normalizeNonNegativeCount(sortedEvents[sortedEvents.length - 1]?.timestamp) :
    null;
  const activeGateSnapshotHistorical = Boolean(
    selectedActiveGateStage &&
    PLAYBACK_STARTUP_STAGE_IDS.has(selectedActiveGateStage) &&
    Number.isFinite(latestEventTimestampMs) &&
    Number.isFinite(selectedActiveGateTimestampMs) &&
    latestEventTimestampMs > selectedActiveGateTimestampMs,
  );

  const publicationConvergence = resolvePlaybackPublicationConvergence(
    selectedActiveGateDetails,
  );
  const publishedMembershipObservation =
    resolvePlaybackPublishedMembershipObservation(selectedActiveGateDetails);
  const publicationConvergenceGate =
    selectedActiveGateDetails.publicationConvergenceGate &&
    typeof selectedActiveGateDetails.publicationConvergenceGate === 'object' ?
      cloneJsonValue(selectedActiveGateDetails.publicationConvergenceGate) :
      null;
  const snapshotCoverage =
    selectedActiveGateDetails.snapshotCoverage &&
    typeof selectedActiveGateDetails.snapshotCoverage === 'object' ?
      cloneJsonValue(selectedActiveGateDetails.snapshotCoverage) :
      null;
  const activeGate = normalizePriorityRecoveryActiveGateSnapshot(
    selectedActiveGateDetails,
  );
  const activeGateReportFields = derivePriorityRecoveryActiveGateReportFields(
    activeGate,
  );
  const priorityRecoveryDecisionSnapshots =
    selectedActiveGateDetails?.snapshotCoverage &&
    typeof selectedActiveGateDetails.snapshotCoverage === 'object' &&
    isRecord(
      selectedActiveGateDetails.snapshotCoverage
        .selectedPriorityRecoveryDecisionSnapshots,
    ) ?
      cloneJsonValue(
        selectedActiveGateDetails.snapshotCoverage
          .selectedPriorityRecoveryDecisionSnapshots,
      ) :
      null;
  const priorityRecoveryInvariants =
    selectedActiveGateDetails.priorityRecoveryInvariants &&
    typeof selectedActiveGateDetails.priorityRecoveryInvariants === 'object' ?
      cloneJsonValue(selectedActiveGateDetails.priorityRecoveryInvariants) :
      null;

  const readinessByNodeId = {};
  const nodeDiagnostics = Array.isArray(
    selectedActiveGateDetails.nodeDiagnostics,
  ) ?
    selectedActiveGateDetails.nodeDiagnostics :
    [];
  for (const nodeDiagnostic of nodeDiagnostics) {
    const nodeId = String(nodeDiagnostic?.nodeId || '').trim();
    if (nodeId.length === ZERO) {
      continue;
    }
    const reasonCodes = Array.isArray(nodeDiagnostic?.reasons) ?
      nodeDiagnostic.reasons
        .map((reason) => String(reason || '').trim())
        .filter((reason) => reason.length > ZERO) :
      [];
    readinessByNodeId[nodeId] = {
      nodeId,
      reasons: reasonCodes.map((code) => ({code})),
    };
  }

  const controlPlaneFallback = {
    publicationConvergence,
    publicationConvergenceGate,
    publishedMembershipObservation,
    activeGateSnapshotCoverage: snapshotCoverage,
    ...(activeGate ? {activeGate} : {}),
    ...activeGateReportFields,
    priorityRecoveryDecisionSnapshots,
    priorityRecoveryInvariants,
    readinessByNodeId:
      Object.keys(readinessByNodeId).length > ZERO ? readinessByNodeId : null,
    activeGateObservedAtMs: selectedActiveGateTimestampMs,
    activeGateObservedAt: toIsoTimestamp(selectedActiveGateTimestampMs),
    activeGateSnapshotStage: selectedActiveGateStage,
    activeGateSnapshotHistorical,
  };

  const selectedSnapshotNodeId = String(
    snapshotCoverage?.selectedNodeId || '',
  ).trim();
  const selectedCapturedAtMs = normalizeNonNegativeCount(
    snapshotCoverage?.selectedCapturedAtMs,
  );
  const observedNodeIds = Array.isArray(
    snapshotCoverage?.selectedObservedNodeIds,
  ) ?
    snapshotCoverage.selectedObservedNodeIds
      .map((nodeId) => String(nodeId || '').trim())
      .filter((nodeId) => nodeId.length > ZERO) :
    [];
  const controlSnapshotByNodeId =
    selectedSnapshotNodeId.length > ZERO ?
      {
        [selectedSnapshotNodeId]: {
          nodeId: selectedSnapshotNodeId,
          capturedAtMs: selectedCapturedAtMs,
          capturedAt: toIsoTimestamp(selectedCapturedAtMs),
          observedNodeIds,
          source: 'playback_active_gate',
          activeGateStage: selectedActiveGateStage,
          historicalStartupSnapshot: activeGateSnapshotHistorical,
          controlPlaneDiagnostics: {
            publicationConvergence,
            publishedMembershipObservation,
            priorityRecoveryDecisionSnapshots,
            priorityRecoveryInvariants,
          },
        },
      } :
      null;

  return {
    controlPlaneFallback,
    controlSnapshotByNodeId,
  };
}

function resolveDecisionArtifactProgressAtMs(artifact = null) {
  const timestampMs = Date.parse(artifact?.timestamp);
  return Number.isFinite(timestampMs) ? timestampMs : null;
}

function resolvePriorityRecoveryLogDispatchRetryBoundaryWitness(artifact = null) {
  const boundary = String(
    artifact?.[DECISION_ARTIFACT_BOUNDARY_FIELD] || EMPTY_STRING,
  ).trim();
  return boundary.length > ZERO ?
    PRIORITY_RECOVERY_LOG_DISPATCH_RETRY_BOUNDARY_WITNESS_BY_BOUNDARY[
      boundary
    ] || null :
    null;
}

function buildPriorityRecoveryLogWitnessFromDispatchRetryDeferral(artifact) {
  if (!isRecord(artifact)) {
    return null;
  }
  const boundaryWitness =
    resolvePriorityRecoveryLogDispatchRetryBoundaryWitness(artifact);
  if (!boundaryWitness) {
    return null;
  }
  const partitionId = String(
    artifact[DECISION_ARTIFACT_PARTITION_ID_FIELD] || EMPTY_STRING,
  ).trim();
  const operationId = String(
    artifact[DECISION_ARTIFACT_OPERATION_ID_FIELD] || EMPTY_STRING,
  ).trim();
  if (partitionId.length === ZERO || operationId.length === ZERO) {
    return null;
  }
  const workflowStep = String(
    artifact[DECISION_ARTIFACT_WORKFLOW_STEP_FIELD] || EMPTY_STRING,
  ).trim();
  const retryAfterMs = normalizeNonNegativeCount(
    artifact[DECISION_ARTIFACT_DELAY_MS_FIELD],
  );
  const lastProgressAtMs = resolveDecisionArtifactProgressAtMs(artifact);
  return {
    partitionId,
    semanticStateId: PRIORITY_RECOVERY_SEMANTIC_STATE.RECOVERING_IN_FLIGHT,
    progressContractState: OWNER_CONTRACT_STATE.PENDING,
    actuationState:
      PRIORITY_RECOVERY_ACTUATION_STATE.DISPATCHED_WAITING_PROGRESS,
    currentOwner: PRIORITY_RECOVERY_PROGRESS_OWNER.OPERATION_WORKFLOW_OWNER,
    actuationOwner: PRIORITY_RECOVERY_PROGRESS_OWNER.OPERATION_WORKFLOW_OWNER,
    blockingBoundary: boundaryWitness.blockingBoundary,
    waitMode: boundaryWitness.waitMode,
    nextRequiredAction: boundaryWitness.nextRequiredAction,
    workflowProgressPhaseId: boundaryWitness.workflowProgressPhaseId,
    operationIds: [operationId],
    witnessIds: [operationId],
    correlationKey: buildPriorityRecoveryCorrelationKey({
      partitionId,
      operationId,
    }),
    progressEvidenceSourceIds: [
      PRIORITY_RECOVERY_LOG_EVIDENCE_SOURCE_OPERATION_DISPATCH,
    ],
    ...(retryAfterMs !== null ? {retryAfterMs} : {}),
    ...(lastProgressAtMs !== null ? {lastProgressAtMs} : {}),
    ...(workflowStep.length > ZERO ?
      {latestOperationWorkflowStep: workflowStep} :
      {}),
    latestOperationStatus:
      PRIORITY_RECOVERY_LOG_OPERATION_STATUS_RETRY_DEFERRED,
  };
}

function buildPriorityRecoveryObservationFromDecisionArtifactsByNodeId(
  decisionArtifactsByNodeId,
) {
  if (!isRecord(decisionArtifactsByNodeId)) {
    return null;
  }
  const priorityRecoveryPartitionWitnesses = [];
  for (const decisionArtifacts of Object.values(decisionArtifactsByNodeId)) {
    const retryDeferrals = Array.isArray(
      decisionArtifacts?.[
        DECISION_ARTIFACT_OPERATION_DISPATCH_RETRY_DEFERRALS_FIELD
      ],
    ) ?
      decisionArtifacts[
        DECISION_ARTIFACT_OPERATION_DISPATCH_RETRY_DEFERRALS_FIELD
      ] :
      [];
    for (const retryDeferral of retryDeferrals) {
      const witness =
        buildPriorityRecoveryLogWitnessFromDispatchRetryDeferral(
          retryDeferral,
        );
      if (witness) {
        priorityRecoveryPartitionWitnesses.push(witness);
      }
    }
  }
  return priorityRecoveryPartitionWitnesses.length > ZERO ?
    {priorityRecoveryPartitionWitnesses} :
    null;
}

function mergePriorityRecoveryObservationWitnessLists(
  primaryWitnesses,
  fallbackWitnesses,
) {
  return [
    ...(Array.isArray(primaryWitnesses) ? primaryWitnesses : []),
    ...(Array.isArray(fallbackWitnesses) ? fallbackWitnesses : []),
  ];
}

function mergePlaybackPriorityRecoveryObservation(
  controlPlane,
  priorityRecoveryObservation,
) {
  if (!isRecord(priorityRecoveryObservation)) {
    return controlPlane;
  }
  const mergedControlPlane = isRecord(controlPlane) ? controlPlane : {};
  const existingObservation = isRecord(
    mergedControlPlane.priorityRecoveryObservation,
  ) ?
    mergedControlPlane.priorityRecoveryObservation :
    {};
  return {
    ...mergedControlPlane,
    priorityRecoveryObservation: {
      ...priorityRecoveryObservation,
      ...existingObservation,
      priorityRecoveryPartitionWitnesses:
        mergePriorityRecoveryObservationWitnessLists(
          existingObservation.priorityRecoveryPartitionWitnesses,
          priorityRecoveryObservation.priorityRecoveryPartitionWitnesses,
        ),
    },
  };
}

function buildRestartBoundariesFromPlaybackEvents(events) {
  const restartBoundariesByNodeId = {};
  for (const event of Array.isArray(events) ? events : []) {
    if (
      !isRecord(event) ||
      event.type !== PLAYBACK_EVENT_TYPE_NODE_RESTART_BOUNDARY
    ) {
      continue;
    }
    const nodeId = String(
      event?.entityId || event?.details?.snapshot?.nodeId || '',
    ).trim();
    if (nodeId.length === ZERO) {
      continue;
    }
    if (!Array.isArray(restartBoundariesByNodeId[nodeId])) {
      restartBoundariesByNodeId[nodeId] = [];
    }
    restartBoundariesByNodeId[nodeId].push({
      timestampMs: normalizeNonNegativeCount(event?.timestamp),
      timestamp: toIsoTimestamp(normalizeNonNegativeCount(event?.timestamp)),
      phase:
        typeof event?.details?.phase === FAILURE_BUNDLE_SEGMENT_TYPE.STRING ?
          event.details.phase :
          UNKNOWN_VALUE,
      snapshot: isRecord(event?.details?.snapshot) ?
        event.details.snapshot :
        null,
      error:
        typeof event?.details?.error === FAILURE_BUNDLE_SEGMENT_TYPE.STRING ?
          event.details.error :
          null,
    });
  }
  return Object.keys(restartBoundariesByNodeId).length > ZERO ?
    restartBoundariesByNodeId :
    null;
}

async function collectPlaybackEventInsights(scenarioDir, workspaceRoot) {
  const playbackEventsAbsolutePath = join(
    scenarioDir,
    PLAYBACK_EVENTS_FILENAME,
  );
  try {
    const content = await readFile(playbackEventsAbsolutePath, UTF8_ENCODING);
    const events = String(content || EMPTY_STRING)
      .split(NEWLINE)
      .map((line) => String(line || EMPTY_STRING).trim())
      .filter((line) => line.length > ZERO)
      .map((line) => {
        try {
          const parsed = JSON.parse(line);
          return isRecord(parsed) ? parsed : null;
        } catch (_error) {
          return null;
        }
      })
      .filter((event) => event !== null);
    if (events.length === ZERO) {
      return null;
    }
    const controlPlaneFallback = buildPlaybackControlPlaneFallback(events);
    return {
      playbackEventsPath: toWorkspaceRelative(
        playbackEventsAbsolutePath,
        workspaceRoot,
      ),
      playbackEventSummary: buildPlaybackEventSummary(events),
      firstFaultTimeline: buildFirstFaultTimelineFromPlaybackEvents(events),
      readiness: buildReadinessFromPlaybackEvents(events),
      restartBoundariesByNodeId:
        buildRestartBoundariesFromPlaybackEvents(events),
      controlPlaneFallback: controlPlaneFallback?.controlPlaneFallback || null,
      controlSnapshotByNodeId:
        controlPlaneFallback?.controlSnapshotByNodeId || null,
    };
  } catch (_error) {
    return null;
  }
}

function parsePlaybackSnapshotStates(rawContent) {
  return String(rawContent || EMPTY_STRING)
    .split(NEWLINE)
    .map((line) => String(line || EMPTY_STRING).trim())
    .filter((line) => line.length > ZERO)
    .map((line) => {
      try {
        const parsed = JSON.parse(line);
        return isRecord(parsed) ? parsed : null;
      } catch (_error) {
        return null;
      }
    })
    .filter((snapshot) => snapshot !== null);
}

function selectLatestPlaybackSnapshot(snapshotStates = []) {
  const snapshots = Array.isArray(snapshotStates) ? snapshotStates : [];
  if (snapshots.length === ZERO) {
    return null;
  }
  return snapshots.slice().sort((left, right) => {
    return (
      normalizeNonNegativeCount(
        right?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.TIMESTAMP],
      ) -
      normalizeNonNegativeCount(
        left?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.TIMESTAMP],
      )
    );
  })[ZERO] || null;
}

function isTerminalPlaybackOperationRow(row) {
  const status = stringToLowerCase(
    stringTrim(String(row.status || EMPTY_STRING)),
  );
  const workflowStep = stringToUpperCase(
    stringTrim(String(row.workflow_step || row.workflowStep || EMPTY_STRING)),
  );
  if (
    TERMINAL_REPLICA_OPERATION_STATUS_SET.has(status) ||
    TERMINAL_REPLICA_OPERATION_WORKFLOW_STEP_SET.has(workflowStep)
  ) {
    return true;
  }
  const type = stringToUpperCase(
    stringTrim(String(row.type || row.operation_type || EMPTY_STRING)),
  );
  return type !== REPLACE_OPERATION_TYPE && (
    status === TERMINAL_NON_REPLACE_OPERATION_STATUS ||
    workflowStep === TERMINAL_NON_REPLACE_OPERATION_WORKFLOW_STEP
  );
}

function collectTerminalPlaybackOperationIds(replicaOperationRows = []) {
  const terminalIds = new Set();
  for (const row of Array.isArray(replicaOperationRows) ?
    replicaOperationRows :
    []) {
    if (!isRecord(row)) {
      continue;
    }
    const operationId = stringTrim(
      String(row.operation_id || row.operationId || EMPTY_STRING),
    );
    if (operationId.length === ZERO) {
      continue;
    }
    if (isTerminalPlaybackOperationRow(row)) {
      terminalIds.add(operationId);
    }
  }
  return [...terminalIds];
}

function readNormalizedField(row, primaryKey, secondaryKey, toUpper = false) {
  const raw = row[primaryKey] ?? (secondaryKey ? row[secondaryKey] : null);
  const trimmed = stringTrim(String(raw ?? EMPTY_STRING));
  return toUpper ? stringToUpperCase(trimmed) : stringToLowerCase(trimmed);
}

function readTrimmedIdField(row, primaryKey, secondaryKey) {
  const raw = row[primaryKey] ?? (secondaryKey ? row[secondaryKey] : null);
  return stringTrim(String(raw ?? EMPTY_STRING));
}

function isActivePartitionVoterRow(row) {
  if (!isRecord(row)) return false;
  return readNormalizedField(row, 'service_type', 'serviceType') ===
      PARTITION_SERVICE_TYPE &&
    readNormalizedField(row, 'status', null) === ACTIVE_VOTER_SERVICE_STATUS &&
    ACTIVE_VOTER_RAFT_ROLES.has(
      readNormalizedField(row, 'raft_role', 'raftRole'),
    );
}

function collectActiveVoterNodeIdsByPartition(serviceRows = []) {
  const byPartition = new Map();
  for (const row of Array.isArray(serviceRows) ? serviceRows : []) {
    if (!isActivePartitionVoterRow(row)) continue;
    const partitionId = readTrimmedIdField(row, 'partition_id', 'partitionId');
    const nodeId = readTrimmedIdField(row, 'node_id', 'nodeId');
    if (partitionId.length === ZERO || nodeId.length === ZERO) continue;
    let nodes = byPartition.get(partitionId);
    if (!nodes) {
      nodes = new Set();
      byPartition.set(partitionId, nodes);
    }
    nodes.add(nodeId);
  }
  return byPartition;
}

function collectLiveOperationPartitionIds(replicaOperationRows = []) {
  const livePartitions = new Set();
  for (const row of Array.isArray(replicaOperationRows) ? replicaOperationRows : []) {
    if (!isRecord(row)) continue;
    const partitionId = readTrimmedIdField(row, 'partition_id', 'partitionId');
    if (partitionId.length > ZERO) livePartitions.add(partitionId);
  }
  return livePartitions;
}

function isHistoricalPartitionClosedInSnapshot(
  partitionId,
  requiredCount,
  defaultRequired,
  activeVotersByPartition,
  liveOpPartitions,
) {
  const required = Number.isFinite(requiredCount) && requiredCount > ZERO ?
    requiredCount : defaultRequired;
  if (!Number.isFinite(required) || required <= ZERO) return false;
  if (liveOpPartitions.has(partitionId)) return false;
  const activeNodes = activeVotersByPartition.get(partitionId);
  return Boolean(activeNodes && activeNodes.size >= required);
}

function computeSpreadGapTotals(remainingBlocked) {
  let largestSpreadGap = ZERO;
  let totalSpreadGap = ZERO;
  for (const partition of remainingBlocked) {
    const gap = normalizeNonNegativeCount(partition?.spreadGap);
    if (gap > largestSpreadGap) largestSpreadGap = gap;
    totalSpreadGap += gap;
  }
  return {largestSpreadGap, totalSpreadGap};
}

function applyClosedHistoricalSpreadState(nextConvergence) {
  nextConvergence.prioritySpreadPending = false;
  if (nextConvergence.recoveryProtocolState === 'priority_spread_pending') {
    nextConvergence.recoveryProtocolState = 'steady_published';
  }
  if (Array.isArray(nextConvergence.priorityRecoveryReasonCodes)) {
    const filtered = [];
    for (const code of nextConvergence.priorityRecoveryReasonCodes) {
      if (code !== 'priority_partitions_not_spread') filtered.push(code);
    }
    nextConvergence.priorityRecoveryReasonCodes = filtered;
  }
}

function collectRemainingBlockedIds(remainingBlocked) {
  const ids = [];
  for (const partition of remainingBlocked) {
    const pid = readTrimmedIdField(partition || {}, 'partitionId', null);
    if (pid.length > ZERO) ids.push(pid);
  }
  return ids;
}

function buildReconciledHistoricalConvergence(
  publicationConvergence,
  summary,
  remainingBlocked,
  remainingMissing,
) {
  const remainingBlockedIds = collectRemainingBlockedIds(remainingBlocked);
  const {largestSpreadGap, totalSpreadGap} =
    computeSpreadGapTotals(remainingBlocked);
  const allClosed =
    remainingBlocked.length === ZERO && remainingMissing.length === ZERO;
  const nextConvergence = {
    ...publicationConvergence,
    priorityPartitionSummary: {
      ...summary,
      blockedPartitions: remainingBlocked,
      blockedPartitionIds: remainingBlockedIds,
      blockedPartitionCount: remainingBlocked.length,
      missingPartitionIds: remainingMissing,
      missingPartitionCount: remainingMissing.length,
      largestSpreadGap,
      totalSpreadGap,
      satisfied: allClosed,
      ready: allClosed,
    },
  };
  if (allClosed) applyClosedHistoricalSpreadState(nextConvergence);
  return nextConvergence;
}

function filterOpenBlockedPartitions(
  blockedPartitions,
  defaultRequired,
  activeVoters,
  liveOpPartitions,
) {
  const open = [];
  for (const partition of blockedPartitions) {
    const pid = readTrimmedIdField(partition || {}, 'partitionId', null);
    const req = normalizeNonNegativeCount(partition?.requiredDistinctNodeCount);
    if (pid.length === ZERO || !isHistoricalPartitionClosedInSnapshot(
      pid, req, defaultRequired, activeVoters, liveOpPartitions,
    )) {
      open.push(partition);
    }
  }
  return open;
}

function filterOpenMissingPartitionIds(
  missingIds,
  defaultRequired,
  activeVoters,
  liveOpPartitions,
) {
  const open = [];
  for (const pid of missingIds) {
    const normalized = stringTrim(String(pid || EMPTY_STRING));
    if (normalized.length === ZERO || !isHistoricalPartitionClosedInSnapshot(
      normalized, defaultRequired, defaultRequired, activeVoters, liveOpPartitions,
    )) {
      open.push(pid);
    }
  }
  return open;
}

function collectPartitionIdsIntoSet(targetSet, blockedPartitions, missingIds) {
  for (const partition of blockedPartitions) {
    const pid = readTrimmedIdField(partition || {}, 'partitionId', null);
    if (pid.length > ZERO) targetSet.add(pid);
  }
  for (const pid of missingIds) {
    const normalized = stringTrim(String(pid || EMPTY_STRING));
    if (normalized.length > ZERO) targetSet.add(normalized);
  }
}

function collectClosedHistoricalPartitionIds(
  blockedPartitions,
  remainingBlocked,
  missingIds,
  remainingMissing,
) {
  const openSet = new Set();
  collectPartitionIdsIntoSet(openSet, remainingBlocked, remainingMissing);
  const allSet = new Set();
  collectPartitionIdsIntoSet(allSet, blockedPartitions, missingIds);
  const closed = [];
  for (const pid of allSet) {
    if (!openSet.has(pid)) closed.push(pid);
  }
  return closed;
}

function reconcileHistoricalPublicationConvergenceWithSnapshot(
  publicationConvergence,
  serviceRows,
  liveReplicaOperationRows,
) {
  const summary = isRecord(publicationConvergence?.priorityPartitionSummary) ?
    publicationConvergence.priorityPartitionSummary :
    null;
  if (!summary || !Array.isArray(serviceRows) || serviceRows.length === ZERO) {
    return {publicationConvergence, reconciled: false, closedPartitionIds: []};
  }
  const activeVoters = collectActiveVoterNodeIdsByPartition(serviceRows);
  const liveOpPartitions = collectLiveOperationPartitionIds(liveReplicaOperationRows);
  const defaultRequired = normalizeNonNegativeCount(summary.requiredDistinctNodeCount);
  const blockedPartitions = Array.isArray(summary.blockedPartitions) ?
    summary.blockedPartitions : [];
  const remainingBlocked = filterOpenBlockedPartitions(
    blockedPartitions, defaultRequired, activeVoters, liveOpPartitions,
  );
  const missingIds = Array.isArray(summary.missingPartitionIds) ?
    summary.missingPartitionIds : [];
  const remainingMissing = filterOpenMissingPartitionIds(
    missingIds, defaultRequired, activeVoters, liveOpPartitions,
  );
  if (remainingBlocked.length === blockedPartitions.length &&
      remainingMissing.length === missingIds.length) {
    return {publicationConvergence, reconciled: false, closedPartitionIds: []};
  }
  return {
    publicationConvergence: buildReconciledHistoricalConvergence(
      publicationConvergence, summary, remainingBlocked, remainingMissing,
    ),
    reconciled: true,
    closedPartitionIds: collectClosedHistoricalPartitionIds(
      blockedPartitions, remainingBlocked, missingIds, remainingMissing,
    ),
  };
}

function maybeReconcileHistoricalPublicationConvergence(
  controlPlaneDiagnostics,
  rawPublicationConvergence,
  serviceRows,
  replicaOperationRows,
) {
  if (controlPlaneDiagnostics?.activeGateSnapshotHistorical !== true) {
    return {
      publicationConvergence: rawPublicationConvergence,
      reconciledConvergence: null,
      closedPartitionIds: [],
    };
  }
  const result = reconcileHistoricalPublicationConvergenceWithSnapshot(
    rawPublicationConvergence,
    serviceRows,
    replicaOperationRows,
  );
  return {
    publicationConvergence: result.publicationConvergence,
    reconciledConvergence: result.reconciled ? result.publicationConvergence : null,
    closedPartitionIds: result.closedPartitionIds,
  };
}

function buildPlaybackPriorityRecoveryDecisionSnapshots(
  entry,
  latestSnapshot,
  fallbackControlPlaneDiagnostics = null,
) {
  if (!isRecord(latestSnapshot)) {
    return {decisionSnapshots: null, reconciledPublicationConvergence: null};
  }
  const controlPlaneDiagnostics =
    resolveControlPlaneDiagnostics(entry) ||
    (isRecord(fallbackControlPlaneDiagnostics) ?
      fallbackControlPlaneDiagnostics :
      null);
  const rawPublicationConvergence = isRecord(
    controlPlaneDiagnostics?.publicationConvergence,
  ) ?
    controlPlaneDiagnostics.publicationConvergence :
    null;
  if (!isRecord(rawPublicationConvergence)) {
    return {decisionSnapshots: null, reconciledPublicationConvergence: null};
  }
  const rawReplicaOperationRows = Array.isArray(
    latestSnapshot?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.REPLICA_OPERATIONS],
  ) ?
    latestSnapshot[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.REPLICA_OPERATIONS] :
    [];
  const terminalOperationIdSet = new Set(
    collectTerminalPlaybackOperationIds(rawReplicaOperationRows),
  );
  const replicaOperationRows = [];
  for (const row of rawReplicaOperationRows) {
    if (!isRecord(row)) {
      continue;
    }
    const operationId = stringTrim(
      String(row.operation_id || row.operationId || EMPTY_STRING),
    );
    if (operationId.length === ZERO || !terminalOperationIdSet.has(operationId)) {
      replicaOperationRows.push(row);
    }
  }
  const serviceRows = Array.isArray(
    latestSnapshot?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.SERVICES],
  ) ?
    latestSnapshot[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.SERVICES] :
    [];
  if (rawReplicaOperationRows.length === ZERO && serviceRows.length === ZERO) {
    return {decisionSnapshots: null, reconciledPublicationConvergence: null};
  }
  const historicalReconcile = maybeReconcileHistoricalPublicationConvergence(
    controlPlaneDiagnostics,
    rawPublicationConvergence,
    serviceRows,
    replicaOperationRows,
  );
  const publicationConvergence = historicalReconcile.publicationConvergence;
  const decisionSnapshots = buildSharedPriorityRecoveryDecisionSnapshots({
    capturedAt: normalizeNonNegativeCount(
      latestSnapshot?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.TIMESTAMP],
    ),
    publicationConvergence,
    readinessByNodeId:
      isRecord(controlPlaneDiagnostics?.readinessByNodeId) ?
        controlPlaneDiagnostics.readinessByNodeId :
        {},
    workflowAdmissionsByWorkflowId:
      isRecord(controlPlaneDiagnostics?.workflowAdmissionsByWorkflowId) ?
        controlPlaneDiagnostics.workflowAdmissionsByWorkflowId :
        {},
    replicaOperationRows,
    replicaOperations: {
      [PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.ROWS]: replicaOperationRows,
    },
    serviceRows,
    logsTable: isRecord(controlPlaneDiagnostics?.logsTable) ?
      controlPlaneDiagnostics.logsTable :
      null,
  });
  return {
    decisionSnapshots,
    reconciledPublicationConvergence: historicalReconcile.reconciledConvergence,
    closedHistoricalPartitionIds: historicalReconcile.closedPartitionIds,
  };
}

async function collectPlaybackSnapshotInsights(
  scenarioDir,
  entry,
  fallbackControlPlaneDiagnostics = null,
) {
  const playbackSnapshotsAbsolutePath = join(
    scenarioDir,
    PLAYBACK_SNAPSHOTS_FILENAME,
  );
  try {
    const content = await readFile(playbackSnapshotsAbsolutePath, UTF8_ENCODING);
    const latestSnapshot = selectLatestPlaybackSnapshot(
      parsePlaybackSnapshotStates(content),
    );
    const {
      decisionSnapshots: priorityRecoveryDecisionSnapshots,
      reconciledPublicationConvergence,
      closedHistoricalPartitionIds,
    } = buildPlaybackPriorityRecoveryDecisionSnapshots(
      entry,
      latestSnapshot,
      fallbackControlPlaneDiagnostics,
    );
    if (!priorityRecoveryDecisionSnapshots && !reconciledPublicationConvergence) {
      return null;
    }
    const replicaOperationRows = Array.isArray(
      latestSnapshot?.[
        PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.REPLICA_OPERATIONS
      ],
    ) ?
      latestSnapshot[
        PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.REPLICA_OPERATIONS
      ] :
      [];
    return {
      controlPlaneFallback: {
        priorityRecoveryDecisionSnapshots,
        ...(reconciledPublicationConvergence ?
          {publicationConvergence: reconciledPublicationConvergence} :
          {}),
      },
      historicalPrioritySpreadReconciled:
        reconciledPublicationConvergence !== null,
      closedHistoricalPartitionIds,
      terminalOperationIds: collectTerminalPlaybackOperationIds(
        replicaOperationRows,
      ),
      latestSnapshotTimestampMs: normalizeNonNegativeCount(
        latestSnapshot?.[PLAYBACK_PRIORITY_RECOVERY_SNAPSHOT_FIELD.TIMESTAMP],
      ),
    };
  } catch (_error) {
    return null;
  }
}

export {
  buildPlaybackControlPlaneFallback,
  buildPriorityRecoveryObservationFromDecisionArtifactsByNodeId,
  mergePlaybackPriorityRecoveryObservation,
  buildRestartBoundariesFromPlaybackEvents,
  collectPlaybackEventInsights,
  collectPlaybackSnapshotInsights,
};

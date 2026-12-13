// Explicit-context functions for ReplicaHandler's permanent member loss
// recovery orchestration across surviving voters and the replacement target.

import {TRANSPORT_EVENT} from '../constants/transport.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_DEFAULT as DEFAULT_VALUE,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as ERROR,
  PARTITION_MEMBERSHIP_RECOVERY_OUTCOME as OUTCOME,
  PARTITION_MEMBERSHIP_RECOVERY_STAGE as STAGE,
} from '../partition/partition-membership-recovery-constants.js';
import {
  readCommittedMembershipRecoveryByIdIn,
  stagePartitionMembershipRecoveryIntent,
} from '../partition/partition-membership-recovery.js';
import {
  admitPartitionRaftLearner,
  evaluatePartitionLearnerCatchUp,
  proposePartitionReplacePromote,
  readPartitionCommittedMembership,
  reservePartitionRaftPeerIdentity,
  retirePartitionRaftPeer,
} from '../partition/partition-service-raft-membership-administration.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from '../partition/partition-service-constants.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
  COMMITTED_MEMBERSHIP_READ_PURPOSE,
} from '../raft/raft-committed-membership-constants.js';
import {
  committedStampOfAnswer,
} from '../raft/raft-committed-membership-stamp.js';
import {
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME,
  RAFT_OPERATION_OUTCOME,
} from '../raft/raft-operation-port-constants.js';
import {
  COMMITTED_REPLICA_ROLE,
  projectPeerRole,
} from '../raft/raft-rs-committed-membership-read.js';
import {turnChainValue} from '../raft/raft-rs-turn-answer.js';
import {
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../rebalancer/replica-operation-constants.js';
import {
  deliveryAnswerOf,
  deliveryTransportOf,
  isDeliveredTransportDeliveryOutcome,
} from '../transport/transport-semantic-outcome.js';
import {RUNTIME_BUILD_STATE, runtimeBuildProvenance} from
  '../diagnostics/runtime-build-provenance.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME,
  PARTICIPANT_RELEASE_ROUTE_SUFFIX,
  isPriorityReleasePartition,
} from '../partition/partition-participant-transaction-cutover-constants.js';
import {MESSAGE_ROUTER_LITERAL} from '../transport/message-router-shared-vocabulary.js';
import {
  participantCutoverPauseOf,
} from '../partition/partition-participant-transaction-pause.js';
import {
  handleMaterializeRecoveryLearner,
  handleObserveRecoveryLearner,
  planAutonomousPermanentLossRecovery,
  recordReportedTargetBootAndCheckSupersession,
  recoveryMaterializePayload,
} from './replica-handler-membership-recovery-decision.js';
import {
  canRetireExcludedVoterDirectly,
  collectUnsettledSupersededRecoveries,
  committedVoterPeerIds,
  hasUnpublishedCompletedMembershipRecovery,
  notifyExcludedSourceFence,
  persistRecoveredServicesRowsAsync,
  reconcileCompletedMembershipRecoveryPublications,
} from './replica-handler-membership-recovery-publication.js';

// ends-on: committed membership recovery completes source removal
const DEFAULT_RECOVERY_TIMEOUT_MS = 20_000;

function nowOf(handler) {
  return handler.timeSource.now();
}

function wallNowMs() {
  return Date.now();
}

function resolveRecoveryWallDeadlineMs(handler, requestedDeadlineAtMs) {
  const budgetMs = Number.isSafeInteger(requestedDeadlineAtMs) ?
    Math.max(1, requestedDeadlineAtMs - nowOf(handler)) :
    DEFAULT_RECOVERY_TIMEOUT_MS;
  return wallNowMs() + budgetMs;
}

function isRecoveryHandlerShuttingDown(handler, signal = null) {
  if (handler?.shuttingDown) return true;
  return signal?.aborted === true;
}

function buildRecoveryDeliveryOptions(targetNodeId, partitionId, timeoutMs, signal) {
  const suffix = isNonEmptyString(partitionId) ?
    partitionId : MESSAGE_ROUTER_LITERAL.STRING_UNKNOWN;
  const prefix = isPriorityReleasePartition(partitionId) ?
    MESSAGE_ROUTER_LITERAL.STRING_MEMBERSHIP_RECOVERY_PRIORITY_PREFIX :
    MESSAGE_ROUTER_LITERAL.STRING_MEMBERSHIP_RECOVERY_TARGET_PREFIX;
  return {targetNodeId, deliveryPriority: DEFAULT_VALUE.DELIVERY_PRIORITY_CRITICAL,
    deliverySource: `${prefix}${suffix}`, timeoutMs, ...(signal ? {signal} : {})};
}

function sleepOf(handler, delayMs) {
  const signal = handler?.shutdownAbortController?.signal || null;
  if (isRecoveryHandlerShuttingDown(handler, signal)) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener(TRANSPORT_EVENT.ABORT, onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
  });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

// The frozen refusal of a recovery run; details follow the four fixed fields.
function memberLossRefusal(partitionId, failureCode, details = {}) {
  return Object.freeze({success: false, committed: false, partitionId, failureCode, ...details});
}

// A phase either ends the run with its answer or hands the run on.
function phaseAnswer(answer) {
  return Object.freeze({terminal: true, answer});
}

function phaseMembership(membership) {
  return Object.freeze({terminal: false, membership});
}

const PHASE_CONTINUES = Object.freeze({terminal: false});

async function deliverRecoveryHandlerMessage(handler, targetNodeId, payload, timeoutMs) {
  const signal = handler?.shutdownAbortController?.signal || null;
  if (isRecoveryHandlerShuttingDown(handler, signal)) return null;
  if (targetNodeId === handler.nodeId) {
    return handler.handleMessage({payload, correlationId: DEFAULT_VALUE.LOCAL_CORRELATION_ID});
  }
  if (!handler.messageRouter?.deliver) return null;
  let delivery;
  try {
    delivery = await handler.messageRouter.deliver(
      `${targetNodeId}${PARTICIPANT_RELEASE_ROUTE_SUFFIX}`,
      payload,
      buildRecoveryDeliveryOptions(targetNodeId, payload?.partitionId, timeoutMs, signal),
    );
  } catch (error) {
    if (isRecoveryHandlerShuttingDown(handler, signal)) return null;
    throw error;
  }
  return isDeliveredTransportDeliveryOutcome(deliveryTransportOf(delivery)) ?
    deliveryAnswerOf(delivery) : null;
}

function isLeaderReadyForMembershipWait(handler, leaderService) {
  if (isRecoveryHandlerShuttingDown(handler, handler?.shutdownAbortController?.signal)) {
    return false;
  }
  if (leaderService.isShutdown) return false;
  return leaderService.raft?.readStatus?.()?.role === RAFT_ROLE.LEADER;
}

async function waitForRecoveryMembershipPredicate(handler, leaderService, deadlineAtMs, predicate) {
  while (wallNowMs() < deadlineAtMs) {
    if (!isLeaderReadyForMembershipWait(handler, leaderService)) return null;
    const status = leaderService.raft.readStatus();
    const membership = await readPartitionCommittedMembership(leaderService);
    if (membership?.kind === COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED &&
        (membership.votersOutgoing || []).length === 0 &&
        (membership.learnersNext || []).length === 0 &&
        status.confChangePending !== true && predicate(membership, status)) {
      return membership;
    }
    await sleepOf(handler, DEFAULT_VALUE.POLL_INTERVAL_MS);
  }
  return null;
}

function directLeaderCandidate(handler, partitionId, leaderReplicaId) {
  if (!isNonEmptyString(leaderReplicaId)) return null;
  const direct = handler.getTrackedService(leaderReplicaId);
  return direct && !direct.isShutdown &&
    (!isNonEmptyString(partitionId) || direct.partitionId === partitionId) ? direct : null;
}

function resolveActiveLocalLeaderService(handler, partitionId, leaderReplicaId) {
  const direct = directLeaderCandidate(handler, partitionId, leaderReplicaId);
  if (direct !== null) {
    return direct;
  }
  let firstActive = null;
  for (const service of handler.localServices.values()) {
    if (!service || service.isShutdown || service.partitionId !== partitionId) {
      continue;
    }
    if (service.raft?.readStatus?.()?.role === RAFT_ROLE.LEADER) {
      return service;
    }
    if (!firstActive) firstActive = service;
  }
  return firstActive;
}

async function stagePermanentMemberLossRecovery(handler, request) {
  const leaderService = resolveActiveLocalLeaderService(
    handler, request?.partitionId, request?.leaderReplicaId);
  if (!leaderService || leaderService.isShutdown) {
    return memberLossRefusal(request?.partitionId ?? null,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER);
  }
  return stagePartitionMembershipRecoveryIntent(leaderService, request);
}

function isAlreadyTransitioning(existing, membershipNow) {
  return existing !== null &&
    membershipNow?.kind === COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED &&
    (membershipNow.configurationKey !== existing.configurationKey ||
      Number(membershipNow.membershipGenerationIndex) !==
        existing.membershipGenerationIndex);
}

function matchesRequestedRecovery(existing, request) {
  const sourceMatches = !isNonEmptyString(request?.sourceReplicaId) ||
    existing?.sourceReplicaId === request.sourceReplicaId;
  const targetMatches = !isNonEmptyString(request?.targetReplicaId) ||
    existing?.targetReplicaId === request.targetReplicaId;
  return sourceMatches && targetMatches;
}

function resolveDecisionIdOf(request) {
  return request?.decisionId ?? request?.entryId ?? null;
}

async function resolveExistingTransitionRecovery(leaderService, decisionId, request) {
  if (!isNonEmptyString(decisionId)) return null;
  const existing = readCommittedMembershipRecoveryByIdIn(leaderService, decisionId);
  if (request?.reconstructOnly === true) return {reconstructed: true, recovery: existing};
  const membershipNow = await readPartitionCommittedMembership(leaderService);
  return isAlreadyTransitioning(existing, membershipNow) &&
      matchesRequestedRecovery(existing, request) ?
    {reconstructed: true, recovery: existing} : null;
}

async function resolveOrStageRecoveryRecord(leaderService, request) {
  if (request?.directSourceRetirement === true) {
    return {staged: null, recovery: request};
  }
  const resolved = await resolveExistingTransitionRecovery(
    leaderService, resolveDecisionIdOf(request), request);
  if (resolved !== null) return {staged: null, recovery: resolved.recovery};
  const staged = await stagePartitionMembershipRecoveryIntent(leaderService, request);
  return {staged, recovery: staged.recovery ?? null};
}

function endsAtStaging(staged, request) {
  return staged !== null && (!staged.success || request?.stageOnly === true);
}

function preparedMembershipRefusalOf(leaderService, recovery, membership) {
  if (membership?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED) {
    return memberLossRefusal(leaderService.partitionId,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER);
  }
  if (recovery.directSourceRetirement === true &&
      !canRetireExcludedVoterDirectly(leaderService, membership)) {
    return memberLossRefusal(leaderService.partitionId, ERROR.CONFIGURATION_STALE);
  }
  return null;
}

// Leader, deadline, recovery record, committed membership and superseded
// cleanup: the run context every later phase reads.
async function prepareMemberLossRun(handler, request) {
  const leaderService = resolveActiveLocalLeaderService(
    handler, request?.partitionId, request?.leaderReplicaId);
  if (!leaderService || leaderService.isShutdown) {
    return phaseAnswer(memberLossRefusal(request?.partitionId ?? null,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER));
  }
  const deadlineAtMs = resolveRecoveryWallDeadlineMs(handler, request?.deadlineAtMs);
  const {staged, recovery} = await resolveOrStageRecoveryRecord(leaderService, request);
  if (endsAtStaging(staged, request)) return phaseAnswer(staged);
  if (!recovery) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId, ERROR.BINDING_ABSENT));
  }
  const membership = await readPartitionCommittedMembership(leaderService);
  const membershipRefusal = preparedMembershipRefusalOf(leaderService, recovery, membership);
  if (membershipRefusal !== null) return phaseAnswer(membershipRefusal);
  await reconcileSupersededRecoveryTargets(handler, leaderService, membership,
    Math.max(DEFAULT_VALUE.MIN_MATERIALIZE_BUDGET_MS, deadlineAtMs - wallNowMs()));
  const materializePayload = isNonEmptyString(recovery.targetReplicaId) ?
    recoveryMaterializePayload(leaderService, recovery, request) : null;
  const run = Object.freeze({handler, request, leaderService, recovery, deadlineAtMs,
    materializePayload});
  return Object.freeze({terminal: false, run, membership});
}

async function refusedMaterialization(run, materialized, superseded) {
  const {handler, request, leaderService, recovery, deadlineAtMs} = run;
  const matCode = isNonEmptyString(materialized?.failureCode) ?
    materialized.failureCode : ERROR.TARGET_INVALID;
  const matError = isNonEmptyString(materialized?.error) ?
    materialized.error : DEFAULT_VALUE.MATERIALIZE_FAILED_MSG;
  if (superseded && request?.allowTargetSupersession !== false && wallNowMs() < deadlineAtMs) {
    const replanned = await planAutonomousPermanentLossRecovery(
      handler, leaderService, recovery.sourceNodeId, recovery.sourceReplicaId);
    if (replanned.plan && replanned.plan.decisionId !== recovery.decisionId) {
      return runPermanentMemberLossRecoveryInternal(handler, {
        ...request, ...replanned.plan, allowTargetSupersession: false,
      });
    }
  }
  return memberLossRefusal(leaderService.partitionId, matCode, {error: matError});
}

async function recoveryLearnerBuildRefusal(partitionId, reportedDigest) {
  const build = await runtimeBuildProvenance();
  if (build.state !== RUNTIME_BUILD_STATE.MEASURED || !isNonEmptyString(build.digest)) {
    return memberLossRefusal(partitionId, PARTICIPANT_CUTOVER_OUTCOME.UNAVAILABLE, {
      error: isNonEmptyString(build.reason) ?
        build.reason : DEFAULT_VALUE.MATERIALIZE_FAILED_MSG,
    });
  }
  if (!isNonEmptyString(reportedDigest) || reportedDigest !== build.digest) {
    return memberLossRefusal(partitionId, PARTICIPANT_CUTOVER_OUTCOME.BUILD_MISMATCH);
  }
  return null;
}

// Target ABSENT, source VOTER: materialize the target and admit it as a learner.
async function admitRecoveryLearner(run) {
  const {handler, leaderService, recovery, deadlineAtMs, materializePayload} = run;
  const stampAnswer = await readPartitionCommittedMembership(
    leaderService,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
  );
  const stamp = committedStampOfAnswer(stampAnswer);
  if (!stamp) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER));
  }
  const materialized = await deliverRecoveryHandlerMessage(
    handler,
    recovery.targetNodeId,
    {...materializePayload, bootstrapMembership: stamp},
    Math.max(DEFAULT_VALUE.MIN_MATERIALIZE_BUDGET_MS, deadlineAtMs - wallNowMs()),
  );
  const superseded = recordReportedTargetBootAndCheckSupersession(
    handler,
    leaderService,
    recovery,
    materialized,
  );
  if (!materialized ||
      materialized.status !== ReplicaOperationResponseStatus.COMPLETED) {
    return phaseAnswer(await refusedMaterialization(run, materialized, superseded));
  }
  const buildRefusal = await recoveryLearnerBuildRefusal(
    leaderService.partitionId,
    materialized.buildDigest,
  );
  if (buildRefusal !== null) {
    return phaseAnswer(buildRefusal);
  }
  reservePartitionRaftPeerIdentity(leaderService, recovery.targetReplicaId);
  const admission = admitPartitionRaftLearner(leaderService, {
    replicaIdentity: recovery.targetReplicaId,
    nodeId: recovery.targetNodeId,
    operationId: recovery.decisionId,
  });
  const settledAdmission = admission.settled ?
    await admission.settled : admission;
  if (![
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.PROPOSED,
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.ALREADY_MEMBER,
    RAFT_MEMBERSHIP_ADMISSION_OUTCOME.IN_FLIGHT,
  ].includes(settledAdmission.outcome)) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      ERROR.CONFIGURATION_IN_TRANSITION));
  }
  const membership = await waitForRecoveryMembershipPredicate(
    handler,
    leaderService,
    deadlineAtMs,
    (m) => {
      const role = projectPeerRole(m, recovery.targetPeerId);
      return role === COMMITTED_REPLICA_ROLE.LEARNER ||
        role === COMMITTED_REPLICA_ROLE.VOTER;
    },
  );
  if (!membership) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.COMMIT_DEADLINE_EXCEEDED));
  }
  return phaseMembership(membership);
}

async function retireSupersededLearner(run) {
  const {handler, request, leaderService, recovery, deadlineAtMs} = run;
  await retirePartitionRaftPeer(leaderService, recovery.targetReplicaId);
  const afterLearnerRetire = await waitForRecoveryMembershipPredicate(
    handler,
    leaderService,
    deadlineAtMs,
    (m) => projectPeerRole(m, recovery.targetPeerId) ===
      COMMITTED_REPLICA_ROLE.ABSENT,
  );
  if (afterLearnerRetire &&
      request?.allowTargetSupersession !== false &&
      wallNowMs() < deadlineAtMs) {
    const replanned = await planAutonomousPermanentLossRecovery(
      handler,
      leaderService,
      recovery.sourceNodeId,
      recovery.sourceReplicaId,
    );
    if (replanned.plan && replanned.plan.decisionId !== recovery.decisionId) {
      return runPermanentMemberLossRecoveryInternal(handler, {
        ...request,
        ...replanned.plan,
        allowTargetSupersession: false,
      });
    }
  }
  return memberLossRefusal(leaderService.partitionId, ERROR.SOURCE_GENERATION_MISMATCH);
}

// Target LEARNER: refresh its materialization; a superseded target boot
// retires the learner and replans.
async function rematerializeRecoveryLearner(run) {
  const {handler, leaderService, recovery, deadlineAtMs, materializePayload} = run;
  const stampAnswer = await readPartitionCommittedMembership(
    leaderService,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP,
  );
  const stamp = committedStampOfAnswer(stampAnswer);
  let reMaterialized = null;
  if (stamp) {
    reMaterialized = await deliverRecoveryHandlerMessage(
      handler,
      recovery.targetNodeId,
      {...materializePayload, bootstrapMembership: stamp},
      Math.max(DEFAULT_VALUE.MIN_MATERIALIZE_BUDGET_MS, deadlineAtMs - wallNowMs()),
    );
  }
  const learnerTargetSuperseded = recordReportedTargetBootAndCheckSupersession(
    handler,
    leaderService,
    recovery,
    reMaterialized,
  );
  if (learnerTargetSuperseded) {
    return phaseAnswer(await retireSupersededLearner(run));
  }
  return PHASE_CONTINUES;
}

function requiredAppliedBoundaryOf(leaderService, recovery, request) {
  const leaderCommitBoundary = Math.max(
    Number(leaderService.raft.readStatus()?.commitIndex ?? 0),
    recovery.intentLogIndex,
  );
  return Number.isSafeInteger(
    request?.requiredAppliedBoundary,
  ) ?
    Math.max(request.requiredAppliedBoundary, recovery.intentLogIndex) :
    leaderCommitBoundary;
}

function shouldFailFastOnCatchUp(request, targetObs, requiredAppliedBoundary) {
  return request?.failFastOnCatchUpBehind === true &&
    targetObs !== null &&
    targetObs.appliedIndex < requiredAppliedBoundary;
}

function isRecoveryTargetAppliedEnough(targetObs, leaderStatus, requiredAppliedBoundary) {
  return targetObs !== null &&
    targetObs.appliedIndex >= requiredAppliedBoundary &&
    targetObs.configurationKey === leaderStatus.configurationKey &&
    targetObs.membershipGenerationIndex === leaderStatus.membershipGenerationIndex;
}

async function awaitRecoveryLearnerCatchUp(run) {
  const {handler, request, leaderService, recovery, deadlineAtMs} = run;
  const requiredAppliedBoundary = requiredAppliedBoundaryOf(leaderService, recovery, request);
  let caughtUpTargetObservation = null;
  while (wallNowMs() < deadlineAtMs) {
    if (!isLeaderReadyForMembershipWait(handler, leaderService)) break;
    const [observed, catchUp] = await Promise.all([
      deliverRecoveryHandlerMessage(handler, recovery.targetNodeId, {
        type: ReplicaOperationMessageType.OBSERVE_RECOVERY_LEARNER,
        partitionId: leaderService.partitionId,
        targetReplicaId: recovery.targetReplicaId,
        targetReplicaCreatedAt: recovery.targetReplicaCreatedAt,
      }, Math.max(DEFAULT_VALUE.MIN_OBSERVE_BUDGET_MS, deadlineAtMs - wallNowMs())),
      turnChainValue(evaluatePartitionLearnerCatchUp(leaderService, {
        operationId: recovery.decisionId, replicaIdentity: recovery.targetReplicaId,
      })),
    ]);
    const targetObs = observed?.targetObservation ?? null;
    if (isRecoveryTargetAppliedEnough(
      targetObs, leaderService.raft.readStatus(), requiredAppliedBoundary,
    ) && catchUp?.caughtUp === true) {
      caughtUpTargetObservation = targetObs;
      break;
    }
    if (shouldFailFastOnCatchUp(request, targetObs, requiredAppliedBoundary)) {
      return phaseAnswer(memberLossRefusal(leaderService.partitionId,
        ERROR.TARGET_CATCHUP_INCOMPLETE,
        {targetAppliedIndex: targetObs.appliedIndex, requiredAppliedBoundary}));
    }
    await sleepOf(handler, DEFAULT_VALUE.POLL_INTERVAL_MS);
  }
  if (caughtUpTargetObservation === null) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      ERROR.TARGET_CATCHUP_INCOMPLETE, {requiredAppliedBoundary}));
  }
  return PHASE_CONTINUES;
}

async function promoteCaughtUpLearner(run, membership) {
  const {handler, leaderService, recovery, deadlineAtMs} = run;
  const voterCount = (membership.voters || []).length;
  const promotion = await turnChainValue(
    proposePartitionReplacePromote(leaderService, {
      operationId: recovery.decisionId,
      targetReplicaIdentity: recovery.targetReplicaId,
      sourceReplicaIdentity: recovery.sourceReplicaId,
      targetVoterCount: voterCount,
    }),
  );
  if (promotion?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      ERROR.CONFIGURATION_IN_TRANSITION));
  }

  const promotedMembership = await waitForRecoveryMembershipPredicate(
    handler,
    leaderService,
    deadlineAtMs,
    (m) => projectPeerRole(m, recovery.targetPeerId) ===
      COMMITTED_REPLICA_ROLE.VOTER,
  );
  if (!promotedMembership) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.COMMIT_DEADLINE_EXCEEDED));
  }
  await deliverRecoveryHandlerMessage(
    handler,
    recovery.targetNodeId,
    {
      type: ReplicaOperationMessageType.OBSERVE_RECOVERY_LEARNER,
      partitionId: leaderService.partitionId,
      targetReplicaId: recovery.targetReplicaId,
      targetReplicaCreatedAt: recovery.targetReplicaCreatedAt,
      promoted: true,
    },
    Math.max(DEFAULT_VALUE.MIN_MATERIALIZE_BUDGET_MS, deadlineAtMs - wallNowMs()),
  );
  persistRecoveredServicesRowsAsync(
    handler,
    recovery,
    `${recovery.targetNodeId}/partition/${recovery.targetReplicaId}`,
    leaderService,
  );
  return phaseMembership(promotedMembership);
}

const RETIRE_ACCEPTED_OUTCOMES = Object.freeze([
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME.PROPOSED,
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME.ALREADY_MEMBER,
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME.IN_FLIGHT,
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME.DEFERRED,
]);

async function retireRecoveryPeer(run, replicaId, peerId) {
  const {handler, leaderService, deadlineAtMs} = run;
  const removal = await retirePartitionRaftPeer(leaderService, replicaId);
  if (!RETIRE_ACCEPTED_OUTCOMES.includes(removal.outcome)) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      ERROR.CONFIGURATION_IN_TRANSITION));
  }
  const membership = await waitForRecoveryMembershipPredicate(
    handler, leaderService, deadlineAtMs,
    (m) => projectPeerRole(m, peerId) === COMMITTED_REPLICA_ROLE.ABSENT);
  if (!membership) {
    return phaseAnswer(memberLossRefusal(leaderService.partitionId,
      PARTITION_WRITE_LEADERSHIP_REFUSAL.COMMIT_DEADLINE_EXCEEDED));
  }
  return phaseMembership(membership);
}

function retireRecoverySource(run) {
  return retireRecoveryPeer(run, run.recovery.sourceReplicaId, run.recovery.sourcePeerId);
}

function retireSurplusRecoveryLearner(run) {
  return retireRecoveryPeer(run, run.recovery.targetReplicaId, run.recovery.targetPeerId);
}

function completeMemberLossRecovery(run, membership) {
  const {handler, leaderService, recovery} = run;
  void notifyExcludedSourceFence(handler, recovery, leaderService);
  const currentVoterReplicaIds = (membership.voters || [])
    .map((peerId) => membership.identities?.[peerId] || String(peerId));
  leaderService.replicaIds = [...currentVoterReplicaIds];
  leaderService.lastCompletedMembershipRecovery = recovery;
  leaderService.lastCompletedMembershipRecoveryPersisted = false;
  const targetAddress = isNonEmptyString(recovery.targetReplicaId) ?
    `${recovery.targetNodeId}/partition/${recovery.targetReplicaId}` : null;
  persistRecoveredServicesRowsAsync(handler, recovery, targetAddress, leaderService);
  leaderService.reassertDurableLeaderNodeId?.();
  leaderService.reassertDurableRaftRole?.();

  return Object.freeze({
    success: true, committed: true, outcome: OUTCOME.COMMITTED, stage: STAGE.SOURCE_RETIRED,
    partitionId: leaderService.partitionId, decisionId: recovery.decisionId, recovery,
    voterReplicaIds: Object.freeze(currentVoterReplicaIds),
  });
}

async function advanceReplacementTargetPhase(run, initialMembership, sourceRoleInitial) {
  let membership = initialMembership;
  let targetRole = isNonEmptyString(run.recovery.targetPeerId) ?
    projectPeerRole(membership, run.recovery.targetPeerId) : COMMITTED_REPLICA_ROLE.ABSENT;
  if (sourceRoleInitial === COMMITTED_REPLICA_ROLE.VOTER &&
      canRetireExcludedVoterDirectly(run.leaderService, membership)) {
    return targetRole === COMMITTED_REPLICA_ROLE.LEARNER ?
      retireSurplusRecoveryLearner(run) : phaseMembership(membership);
  }
  if (targetRole === COMMITTED_REPLICA_ROLE.ABSENT &&
      sourceRoleInitial === COMMITTED_REPLICA_ROLE.VOTER) {
    const admitted = await admitRecoveryLearner(run);
    if (admitted.terminal) return admitted;
    membership = admitted.membership;
    targetRole = projectPeerRole(membership, run.recovery.targetPeerId);
  }
  if (targetRole === COMMITTED_REPLICA_ROLE.LEARNER) {
    const rematerialized = await rematerializeRecoveryLearner(run);
    if (rematerialized.terminal) return rematerialized;
    const caughtUp = await awaitRecoveryLearnerCatchUp(run);
    if (caughtUp.terminal) return caughtUp;
    const promoted = await promoteCaughtUpLearner(run, membership);
    if (promoted.terminal) return promoted;
    membership = promoted.membership;
  }
  return phaseMembership(membership);
}

// Each awaited phase is called exactly where its block stood; a terminal
// phase answer ends the run, otherwise the run continues with its membership.
async function runPermanentMemberLossRecoveryInternal(handler, request) {
  const prepared = await prepareMemberLossRun(handler, request);
  if (prepared.terminal) return prepared.answer;
  const {run} = prepared;
  const sourceRoleInitial = projectPeerRole(prepared.membership, run.recovery.sourcePeerId);
  const targetPhase = await advanceReplacementTargetPhase(
    run, prepared.membership, sourceRoleInitial);
  if (targetPhase.terminal) return targetPhase.answer;
  let membership = targetPhase.membership;
  if (projectPeerRole(membership, run.recovery.sourcePeerId) === COMMITTED_REPLICA_ROLE.VOTER) {
    const sourceRemoval = await retireRecoverySource(run);
    if (sourceRemoval.terminal) return sourceRemoval.answer;
    membership = sourceRemoval.membership;
  }
  return completeMemberLossRecovery(run, membership);
}

async function executePermanentMemberLossRecovery(handler, request) {
  const partitionId = request?.partitionId;
  const inFlight = handler.membershipRecoveryInFlight;
  if (isNonEmptyString(partitionId) && inFlight.has(partitionId)) {
    return inFlight.get(partitionId);
  }
  const task = runPermanentMemberLossRecoveryInternal(handler, request)
    .finally(() => {
      if (isNonEmptyString(partitionId) && inFlight.get(partitionId) === task) {
        inFlight.delete(partitionId);
      }
    });
  if (isNonEmptyString(partitionId)) {
    inFlight.set(partitionId, task);
  }
  return task;
}

function isLeaderEligibleForAutonomousRecovery(handler, leaderService) {
  return Boolean(leaderService && !leaderService.isShutdown && !handler.shuttingDown);
}

function isRecoveryLeaderUnavailable(leaderService) {
  return !leaderService || leaderService.isShutdown || !leaderService.db;
}

function settledSupersededTargetsOf(leaderService) {
  return leaderService.settledSupersededTargetReplicaIds instanceof Set ?
    leaderService.settledSupersededTargetReplicaIds :
    (leaderService.settledSupersededTargetReplicaIds = new Set());
}

async function reconcileSupersededRecoveryTargets(
  handler, leaderService, membership = null, timeoutMs = DEFAULT_VALUE.MIN_MATERIALIZE_BUDGET_MS,
) {
  if (isRecoveryLeaderUnavailable(leaderService)) return false;
  const resolvedMembership = membership ?? await readPartitionCommittedMembership(
    leaderService, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (resolvedMembership?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED) return false;
  const voterPeerIds = committedVoterPeerIds(resolvedMembership);
  const unsettled = collectUnsettledSupersededRecoveries(leaderService, null, voterPeerIds);
  if (unsettled.length === 0) return false;
  const settled = settledSupersededTargetsOf(leaderService);
  let pendingCleanup = false;
  for (const record of unsettled) {
    if (projectPeerRole(resolvedMembership, record.targetPeerId) !==
        COMMITTED_REPLICA_ROLE.ABSENT) continue;
    const cleaned = await deliverRecoveryHandlerMessage(handler, record.targetNodeId, {
      type: ReplicaOperationMessageType.MATERIALIZE_RECOVERY_LEARNER,
      partitionId: leaderService.partitionId, targetNodeId: record.targetNodeId,
      supersededTargetReplicaId: record.targetReplicaId, retireSupersededOnly: true,
    }, timeoutMs);
    if (cleaned?.status === ReplicaOperationResponseStatus.COMPLETED) {
      settled.add(record.targetReplicaId);
    } else {
      pendingCleanup = true;
    }
  }
  return pendingCleanup;
}

function reconcileRecoveryPublicationsForLeader(handler, leaderService) {
  return participantCutoverPauseOf(leaderService) !== null ?
    Promise.resolve(Object.freeze({
      pendingPublication: hasUnpublishedCompletedMembershipRecovery(handler, leaderService),
    })) :
    reconcileCompletedMembershipRecoveryPublications(handler, leaderService);
}

function needsRecoveryPersistenceRetry(leaderService, publication, pendingCleanup) {
  return publication.pendingPublication === true || pendingCleanup === true ||
    Boolean(leaderService.lastCompletedMembershipRecovery &&
      leaderService.lastCompletedMembershipRecoveryPersisted !== true);
}

async function tryAutonomousPermanentMemberLossRecovery(
  handler, leaderService, hintedDeadNodeId = null, hintedDeadReplicaId = null, deadlineAtMs = null,
) {
  if (!isLeaderEligibleForAutonomousRecovery(handler, leaderService)) return null;
  const [publication, pendingCleanup] = await Promise.all([
    reconcileRecoveryPublicationsForLeader(handler, leaderService),
    reconcileSupersededRecoveryTargets(handler, leaderService),
  ]);
  const {plan, pendingExpiry} = await planAutonomousPermanentLossRecovery(
    handler, leaderService, hintedDeadNodeId, hintedDeadReplicaId);
  if (!plan) {
    const needsRetry = pendingExpiry ||
      needsRecoveryPersistenceRetry(leaderService, publication, pendingCleanup);
    return needsRetry ? Object.freeze({success: false, retry: true}) : null;
  }
  return executePermanentMemberLossRecovery(handler, {
    ...plan,
    deadlineAtMs: Number.isSafeInteger(deadlineAtMs) ?
      deadlineAtMs : nowOf(handler) + DEFAULT_RECOVERY_TIMEOUT_MS,
  });
}

export {
  executePermanentMemberLossRecovery,
  handleMaterializeRecoveryLearner,
  handleObserveRecoveryLearner,
  stagePermanentMemberLossRecovery,
  tryAutonomousPermanentMemberLossRecovery,
};

// Read-only quorum verification for an already-OPEN sql_transactions-p1 control
// leader answering a dependent EXISTING_ORIGIN prerequisite check. First-origin
// cutover, OPERATOR/FRESH_SEED/FRESH_CREATE, and CLOSED control partitions keep
// the full N/N PAUSE -> census -> RESUME path in replica-handler-participant-cutover.js.
import {RAFT_ROLE} from '../raft/constants.js';
import {TABLES} from '../constants/tables.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from '../raft/raft-committed-membership-constants.js';
import {
  participantCutoverPauseOf,
  participantReleaseAdmissionOf,
  readParticipantReleaseFacts,
} from '../partition/partition-participant-transaction-pause.js';
import {
  isCurrentOriginRevalidatableQueryCensus,
  isReleaseDrained,
  isTopologyBlockingRelease,
  originEqual,
  participantReleaseGenerationValid,
  releaseAnswer,
  releaseIdentityOf,
  releaseIdentityValid,
  releaseMemberIds,
  rowidValid,
} from '../partition/partition-participant-release-contract.js';
import {askParticipantRelease} from './participant-release-client.js';
import {TRANSACTION_SCHEMA_ENFORCEMENT_STATE} from
  '../query/distributed/distributed-transaction-schema-enforcement.js';
import {
  PARTICIPANT_CUTOVER_BOUND as BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_ACTION as ACTION,
  PARTICIPANT_RELEASE_ADMISSION as ADMISSION,
  PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
} from '../partition/partition-participant-transaction-cutover-constants.js';

const OPEN_CONTROL_REPLY = Object.freeze({
  CONFIRMED: 'confirmed',
  UNAVAILABLE: 'unavailable',
  PARTITIONED_MINORITY: 'partitioned_minority',
  DRAIN_PENDING: 'drain_pending',
  HARD_VETO: 'hard_veto',
});

function quorumOf(voterCount) {
  return Math.floor(voterCount / 2) + 1;
}

function controlReleaseEntryHasValidFacts(release, facts, targetBuildDigest) {
  return facts?.outcome === OUTCOME.OBSERVED &&
    facts.partitionId === release.partitionId &&
    facts.buildDigest === targetBuildDigest &&
    participantReleaseGenerationValid(facts.generation) &&
    originEqual(facts.origin, facts.origin);
}

function controlReleaseEntryHasValidControlState(release, facts) {
  return facts.queryCensus?.enforcement?.state ===
      TRANSACTION_SCHEMA_ENFORCEMENT_STATE.ENFORCED &&
    facts.membership?.configurationKey === release.configurationKey &&
    facts.membership?.membershipGenerationIndex === release.membershipGenerationIndex &&
    facts.confChangePending === false &&
    releaseMemberIds(facts.membership, null) !== null;
}

function controlReleaseCensusEntryValid(release, facts, targetBuildDigest) {
  return controlReleaseEntryHasValidFacts(release, facts, targetBuildDigest) &&
    controlReleaseEntryHasValidControlState(release, facts);
}

function controlReleaseAnswerValid(answer, targetBuildDigest) {
  if (answer?.outcome !== OUTCOME.CUT_OVER ||
      !releaseIdentityValid(answer.release) ||
      answer.release.partitionId !== INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS] ||
      answer.release.targetBuildDigest !== targetBuildDigest ||
      !Array.isArray(answer.census) || answer.census.length === 0) {
    return false;
  }
  const {release, census} = answer;
  if (!census.every((facts) =>
    controlReleaseCensusEntryValid(release, facts, targetBuildDigest))) {
    return false;
  }
  const first = census[0];
  if (!Number.isSafeInteger(first.membership.term) || first.membership.term <= 0) return false;
  const voters = releaseMemberIds(first.membership, null);
  const votersKey = JSON.stringify(voters);
  const voterSet = new Set(voters);
  const distinctVoters = new Set();
  const leaderPresent = census.some((facts) =>
    facts.generation.replicaId === first.leaderReplicaId);
  const sameLineage = census.every((facts) => {
    const replicaId = facts.generation.replicaId;
    if (!voterSet.has(replicaId)) return false;
    distinctVoters.add(replicaId);
    return facts.membership.term === first.membership.term &&
      facts.leaderReplicaId === first.leaderReplicaId &&
      originEqual(facts.origin, first.origin) &&
      JSON.stringify(releaseMemberIds(facts.membership, null)) === votersKey;
  });
  return leaderPresent && sameLineage && distinctVoters.size >= quorumOf(voters.length);
}

function isEligibleOpenControlReadOnlyProbe(service, request) {
  if (service.tableName !== TABLES.SQL_TRANSACTIONS ||
      service.partitionId !== INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS] ||
      request.trigger !== TRIGGER.EXISTING_ORIGIN ||
      participantCutoverPauseOf(service) !== null) {
    return false;
  }
  const admission = participantReleaseAdmissionOf(service);
  return admission.state === ADMISSION.OPEN &&
    admission.sourceCohortComplete === true &&
    admission.buildDigest === request.targetBuildDigest;
}

function isUnchangedOpenControlLeader(service, own, release) {
  if (participantCutoverPauseOf(service) !== null) return false;
  const admission = participantReleaseAdmissionOf(service);
  if (admission.state !== ADMISSION.OPEN ||
      admission.sourceCohortComplete !== true ||
      admission.releaseId !== release.releaseId) {
    return false;
  }
  const status = service.raft?.readStatus();
  return status?.role === RAFT_ROLE.LEADER &&
    status.term === own.membership.term &&
    status.leaderId === own.leaderReplicaId;
}

function hasOpenControlMemberFacts(release, own, facts) {
  return facts?.outcome === OUTCOME.OBSERVED && facts.partitionId === release.partitionId &&
    facts.buildDigest === release.targetBuildDigest && Boolean(facts.membership) &&
    Boolean(facts.connection) && Boolean(facts.work) &&
    participantReleaseGenerationValid(facts.generation) &&
    isCurrentOriginRevalidatableQueryCensus(facts, {originRequired: true}) &&
    originEqual(facts.origin, own.origin);
}

function hasMatchingOpenControlSchema(own, facts) {
  const actual = facts.queryCensus;
  const expected = own.queryCensus;
  return actual.schemaVersion === expected.schemaVersion &&
    actual.semanticVersion === expected.semanticVersion &&
    actual.enforcement?.schemaDigest === expected.enforcement?.schemaDigest &&
    actual.enforcement?.enforcerDigest === expected.enforcement?.enforcerDigest;
}

function hasMatchingOpenControlQueryCensus(own, facts) {
  const actual = facts.queryCensus;
  const expected = own.queryCensus;
  return hasMatchingOpenControlSchema(own, facts) &&
    actual.state === expected.state &&
    actual.rowGenerationDigest === expected.rowGenerationDigest &&
    actual.currentSchemaValid === expected.currentSchemaValid;
}

function hasNoNonTransientOpenControlDefect(release, own, facts) {
  return hasOpenControlMemberFacts(release, own, facts) &&
    !isTopologyBlockingRelease(facts, {originRequired: true}) &&
    Number.isSafeInteger(facts.membership.appliedIndex) &&
    facts.membership.appliedIndex >= facts.origin.originIndex &&
    rowidValid(facts.rowid) &&
    hasMatchingOpenControlSchema(own, facts);
}

function matchesOpenControlMembership(release, expectedMemberIdsKey, facts) {
  return facts.membership.configurationKey === release.configurationKey &&
    facts.membership.membershipGenerationIndex === release.membershipGenerationIndex &&
    facts.confChangePending === false &&
    JSON.stringify(releaseMemberIds(facts.membership, null)) === expectedMemberIdsKey;
}

function classifySyncedOpenControlReply(own, isLeader, facts) {
  if (facts.paused !== false) return OPEN_CONTROL_REPLY.HARD_VETO;
  if (!isReleaseDrained(facts.work)) return OPEN_CONTROL_REPLY.DRAIN_PENDING;
  if (hasMatchingOpenControlQueryCensus(own, facts)) return OPEN_CONTROL_REPLY.CONFIRMED;
  return isLeader ? OPEN_CONTROL_REPLY.HARD_VETO : OPEN_CONTROL_REPLY.PARTITIONED_MINORITY;
}

function hasValidOpenControlBase(release, own, expectedMemberIdsKey, member, facts) {
  return facts?.outcome === OUTCOME.OBSERVED &&
    facts.generation?.replicaId === member.replicaId &&
    hasNoNonTransientOpenControlDefect(release, own, facts) &&
    matchesOpenControlMembership(release, expectedMemberIdsKey, facts);
}

function classifyOpenControlAuthority(own, isLeader, facts) {
  if (facts.membership.term > own.membership.term) return OPEN_CONTROL_REPLY.HARD_VETO;
  if (facts.leaderReplicaId === null) {
    return isLeader ? OPEN_CONTROL_REPLY.HARD_VETO : OPEN_CONTROL_REPLY.PARTITIONED_MINORITY;
  }
  const sameLeaderTerm = facts.leaderReplicaId === own.leaderReplicaId &&
    facts.membership.term === own.membership.term;
  return sameLeaderTerm ?
    classifySyncedOpenControlReply(own, isLeader, facts) :
    OPEN_CONTROL_REPLY.HARD_VETO;
}

function classifyOpenControlReply(release, own, expectedMemberIdsKey, member, facts) {
  const isLeader = member.replicaId === own.generation.replicaId;
  if (facts?.outcome === OUTCOME.UNAVAILABLE) {
    return isLeader ? OPEN_CONTROL_REPLY.HARD_VETO : OPEN_CONTROL_REPLY.UNAVAILABLE;
  }
  if (!hasValidOpenControlBase(release, own, expectedMemberIdsKey, member, facts)) {
    return OPEN_CONTROL_REPLY.HARD_VETO;
  }
  return classifyOpenControlAuthority(own, isLeader, facts);
}

function tailCollectionWaitMs(handler, deadlineAtMs) {
  if (!Number.isSafeInteger(deadlineAtMs)) return BOUND.PAUSE_RETRY_AFTER_MS;
  const remaining = Math.max(0, deadlineAtMs - handler.timeSource.now());
  return Math.min(BOUND.PAUSE_RETRY_AFTER_MS, remaining);
}

function collectOpenControlReplies(
  handler, service, request, release, own, cohort, expectedMemberIdsKey, trace,
) {
  const quorum = quorumOf(cohort.length);
  return new Promise((resolve) => {
    const replies = new Array(cohort.length).fill(null);
    const confirmed = [];
    const drainPending = [];
    let leaderConfirmed = false;
    let settledCount = 0;
    let hardVeto = false;
    let done = false;
    let tailTimer = null;

    const clearTailTimer = () => {
      if (tailTimer !== null) {
        handler.timeSource.clearTimeout(tailTimer);
        tailTimer = null;
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTailTimer();
      resolve({hardVeto, leaderConfirmed, confirmed, drainPending, replies});
    };
    const maybeArmTailTimer = () => {
      if (done || tailTimer !== null || hardVeto || !leaderConfirmed ||
          confirmed.length < quorum || drainPending.length > 0 ||
          settledCount >= cohort.length) {
        return;
      }
      const waitMs = tailCollectionWaitMs(handler, request.deadlineAtMs);
      if (waitMs <= 0) {
        finish();
        return;
      }
      tailTimer = handler.timeSource.setTimeout(finish, waitMs);
    };
    const onReply = (index, member, facts) => {
      if (done) return;
      replies[index] = facts;
      const kind = classifyOpenControlReply(release, own, expectedMemberIdsKey, member, facts);
      settledCount += 1;
      if (kind === OPEN_CONTROL_REPLY.HARD_VETO) {
        hardVeto = true;
        finish();
        return;
      }
      if (kind === OPEN_CONTROL_REPLY.CONFIRMED) {
        confirmed.push(facts);
        if (member.replicaId === service.replicaId) leaderConfirmed = true;
      } else if (kind === OPEN_CONTROL_REPLY.DRAIN_PENDING) {
        drainPending.push(facts);
        clearTailTimer();
      }
      if (settledCount === cohort.length) {
        finish();
        return;
      }
      maybeArmTailTimer();
    };

    cohort.forEach((member, index) => {
      askParticipantRelease(handler, member.nodeId, {
        partitionId: service.partitionId,
        replicaId: member.replicaId,
        action: ACTION.INSPECT,
        deadlineAtMs: request.deadlineAtMs,
      }, trace).then(
        (facts) => onReply(index, member, facts),
        () => onReply(index, member, releaseAnswer(OUTCOME.UNAVAILABLE, {
          partitionId: service.partitionId, action: ACTION.INSPECT,
        })),
      );
    });
  });
}

async function prepareOpenControlProbe(handler, service, request, helpers) {
  if (!isEligibleOpenControlReadOnlyProbe(service, request)) return null;
  const own = await readParticipantReleaseFacts(handler, service,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (own.outcome !== OUTCOME.OBSERVED) return null;
  const release = releaseIdentityOf({partitionId: service.partitionId,
    targetBuildDigest: request.targetBuildDigest,
    configurationKey: own.membership.configurationKey,
    membershipGenerationIndex: own.membership.membershipGenerationIndex});
  if (release === null) return null;
  const cohort = helpers.cohortOf(handler, own, null);
  const expectedMembers = releaseMemberIds(own.membership, null);
  const ready = cohort !== null && expectedMembers !== null &&
    isUnchangedOpenControlLeader(service, own, release) &&
    hasNoNonTransientOpenControlDefect(release, own, own);
  return ready ?
    {own, release, cohort, expectedMemberIdsKey: JSON.stringify(expectedMembers)} :
    null;
}

function resolveOpenControlOutcome(request, release, cohort, collected, helpers) {
  if (collected.drainPending.length > 0) {
    return helpers.attemptRefusal({...request, release}, OUTCOME.DRAIN_PENDING,
      helpers.blockedDrainRefusalFields(collected.drainPending));
  }
  if (collected.leaderConfirmed && collected.confirmed.length >= quorumOf(cohort.length)) {
    return releaseAnswer(OUTCOME.CUT_OVER, {...request, release},
      {release, census: collected.confirmed});
  }
  const unavailable = helpers.unavailableCohortRefusal(
    {...request, release}, collected.replies, cohort, (member) => member?.replicaId);
  return unavailable?.outcome === OUTCOME.UNAVAILABLE ?
    unavailable : helpers.attemptRefusal({...request, release}, OUTCOME.STALE);
}

// When sql_transactions-p1 is already OPEN with sourceCohortComplete for its
// exact current (configurationKey, membershipGenerationIndex, term, leaderId,
// buildDigest, origin, ENFORCED) and serves a dependent EXISTING_ORIGIN check,
// verify committed voters with a live quorum-settling read-only INSPECT. Any
// observed hard veto (BUILD_MISMATCH, schema/origin drift, synced paused voter,
// blocking topology, rowid ceiling, newer term/leader, or leader step-down)
// returns null so runCutoverAttempt enters authoritative PAUSE -> RESUME. Once
// a live defect-free quorum (including the unchanged OPEN leader) confirms,
// CUT_OVER returns without waiting on a blackholed/restarting minority voter.
async function tryReadOnlyCurrentControlCutover(handler, service, request, trace, helpers) {
  const probe = await prepareOpenControlProbe(handler, service, request, helpers);
  if (probe === null) return null;
  const {own, release, cohort, expectedMemberIdsKey} = probe;
  const collected = await collectOpenControlReplies(
    handler, service, request, release, own, cohort, expectedMemberIdsKey, trace,
  );
  if (collected.hardVeto || !isUnchangedOpenControlLeader(service, own, release)) return null;
  return resolveOpenControlOutcome(request, release, cohort, collected, helpers);
}

export {controlReleaseAnswerValid, tryReadOnlyCurrentControlCutover};

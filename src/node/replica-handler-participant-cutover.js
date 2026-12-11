// The release sequence runs at the existing replica lifecycle owner, using
// only per-attempt memory. A retry reconstructs from owners; no phase marker
// grants permission, and an unavailable member keeps admission closed.
import {RAFT_ROLE} from '../raft/constants.js';
import {TABLES} from '../constants/tables.js';
import {INITIAL_PARTITION_IDS} from '../bootstrap/system-table-schemas-constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from '../raft/raft-committed-membership-constants.js';
import {participantCutoverPauseOf, raiseParticipantCutoverPause,
  readParticipantReleaseFacts} from '../partition/partition-participant-transaction-pause.js';
import {readPartitionWriteOrigin} from '../partition/partition-participant-transaction-store.js';
import {isCurrentOriginRevalidatableQueryCensus, isReleaseDrained, originEqual,
  participantReleaseGenerationValid, releaseAnswer, releaseCensusDefect, releaseIdentityOf,
  releaseIdentityValid, releaseMemberIds} from
  '../partition/partition-participant-release-contract.js';
import {TOPOLOGY_TRANSITION_KIND} from
  '../partition/partition-participant-transaction-topology-fence.js';
import {PARTITION_ROWID_LIMIT, PARTITION_STATEMENT_INTEGER_TEXT} from
  '../partition/partition-statement-admission-constants.js';
import {askParticipantRelease, participantReleaseAbsoluteClockValid, participantReleaseWaitRemainingMs,
  releaseNodeOfAddress, requestParticipantRelease} from
  './participant-release-client.js';
import {acceptsRedirectedControlRelease, alternateControlPeerNodeIds, isNonEmptyString,
  resolveControlOwnerDiscovery, selectLocalPartitionLeader,
  shouldRedirectControlRelease} from './participant-cutover-control-discovery.js';
import {captureParticipantControlRefusal, captureParticipantReleaseDiagnosticTrigger,
  participantReleaseAttemptAgeObservation, participantReleaseClockMeasured,
  readParticipantReleaseClock} from './participant-release-diagnostic-observation.js';
import {settleTransactionReleaseRows, transactionReleaseProofOf} from
  '../query/distributed/distributed-transaction-release-settlement.js';
import {TRANSACTION_RELEASE_CENSUS_STATE} from
  '../query/distributed/distributed-transaction-release-census.js';
import {TRANSACTION_SCHEMA_ENFORCEMENT_STATE} from
  '../query/distributed/distributed-transaction-schema-enforcement.js';
import {PARTICIPANT_RELEASE_ACTION as ACTION, PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_CUTOVER_BOUND as BOUND, PARTICIPANT_RELEASE_TRIGGER as TRIGGER,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT} from
  '../partition/partition-participant-transaction-cutover-constants.js';

const RUNS = new WeakMap();
const RETRYABLE_MEMBER_OUTCOMES = new Set([OUTCOME.DRAIN_PENDING, OUTCOME.STALE,
  OUTCOME.CENSUS_REFUSED, OUTCOME.ORIGIN_REPLICATION_PENDING]);
const OPEN_CONTROL_TOPOLOGY_KINDS = Object.freeze(new Set([
  TOPOLOGY_TRANSITION_KIND.SPLIT_HANDLE, TOPOLOGY_TRANSITION_KIND.MERGE_HANDLE,
  TOPOLOGY_TRANSITION_KIND.DURABLE_ROW,
]));
const OPEN_CONTROL_ROWID_KIND = Object.freeze({WITHOUT: 'without_rowid', ROWID: 'rowid'});

function localLeader(handler, request) {
  return selectLocalPartitionLeader(handler, request.partitionId);
}

function freshCreateRequesterOf(request) {
  return request.trigger === TRIGGER.FRESH_CREATE ?
    request.createAdmissionIdentity?.replicaId ?? null : null;
}

function buildCutoverAttempt(service, own, request, requesterReplicaId) {
  return Object.freeze({leaderReplicaId: service.replicaId,
    term: own.membership.term, leaderLifecycleIncarnation: own.generation.lifecycleIncarnation,
    deadlineAtMs: request.deadlineAtMs,
    ...(requesterReplicaId === null ? {} : {requesterReplicaId})});
}

function cohortOf(handler, facts, requesterReplicaId = null) {
  const members = releaseMemberIds(facts.membership, requesterReplicaId);
  if (members === null) return null;
  const routes = members.map((replicaId) => {
    if (replicaId === facts.generation.replicaId) return {replicaId, nodeId: handler.nodeId};
    const peer = facts.peers.find((item) => item.replicaIdentity === replicaId);
    const nodeId = releaseNodeOfAddress(peer?.address);
    return nodeId === null ? null : {replicaId, nodeId};
  });
  return routes.includes(null) ? null : routes;
}

async function readCohort(handler, partitionId, cohort, deadlineAtMs, trace) {
  return Promise.all(cohort.map((member) => askParticipantRelease(handler, member.nodeId,
    {partitionId, replicaId: member.replicaId, action: ACTION.INSPECT,
      deadlineAtMs}, trace)));
}

function requestFor(release, attempt, action, facts, fields = {}) {
  return {partitionId: release.partitionId, replicaId: facts.generation.replicaId,
    release, attempt, action, target: facts.generation,
    deadlineAtMs: attempt.deadlineAtMs, ...fields};
}

function unavailableCensus(census) {
  return census.find((facts) => facts.outcome !== OUTCOME.OBSERVED) ?? null;
}

async function enableAndObserveCohort(handler, release, attempt, trace, census, local,
  queryDrainProof) {
  const enabled = await askParticipantRelease(handler, handler.nodeId,
    requestFor(release, attempt, ACTION.ENABLE, local,
      {census, queryDrainProof}), trace);
  if (enabled.outcome !== OUTCOME.OBSERVED) return enabled;
  const applied = await actOnCohort(handler, release, attempt, trace,
    ACTION.OBSERVE_APPLIED_POSITION, census, {origin: enabled.origin});
  return unavailableCensus(applied);
}

async function actOnCohort(handler, release, attempt, trace, action, census, fields = {}) {
  return Promise.all(census.map((facts) => askParticipantRelease(handler,
    facts.generation.nodeId, requestFor(release, attempt, action, facts, fields), trace)));
}

function attemptRefusal(request, outcome, fields = {}) {
  return releaseAnswer(outcome, request,
    {retryAfterMs: BOUND.PAUSE_RETRY_AFTER_MS, ...fields});
}

function isRetryableMemberRefusal(answer) {
  if (!answer || typeof answer !== 'object') return false;
  if (RETRYABLE_MEMBER_OUTCOMES.has(answer.outcome)) return true;
  return answer.outcome === OUTCOME.UNAVAILABLE &&
    answer.missingFact !== MISSING_FACT.RELEASE_DEADLINE;
}

function normalizeMemberRefusal(request, answer) {
  if (!isRetryableMemberRefusal(answer) ||
      Number.isSafeInteger(answer.retryAfterMs)) {
    return answer;
  }
  return releaseAnswer(answer.outcome, {...request, ...answer},
    {retryAfterMs: BOUND.PAUSE_RETRY_AFTER_MS, ...answer});
}

function unavailableCohortRefusal(request, answers, members, replicaIdOf) {
  const index = answers.findIndex((facts) => facts.outcome !== OUTCOME.OBSERVED);
  if (index === -1) return null;
  const normalized = normalizeMemberRefusal(request, answers[index]);
  const blockedReplicaId = replicaIdOf(members[index]);
  if (!isNonEmptyString(blockedReplicaId) ||
      isNonEmptyString(normalized?.blockedReplicaId)) {
    return normalized;
  }
  return releaseAnswer(normalized.outcome, {...request, ...normalized},
    {...normalized, blockedReplicaId});
}

function blockedDrainRefusalFields(census) {
  const blockedDrain = census.find((facts) => !isReleaseDrained(facts.work));
  if (blockedDrain === undefined) return {};
  return {
    blockedDrain: {generation: blockedDrain.generation, work: blockedDrain.work},
    blockedReplicaId: blockedDrain.generation.replicaId,
  };
}

async function resumeCohort(handler, service, request, release, attempt, trace, census,
  fields = {}) {
  // Both first-origin and current-origin releases must re-establish control
  // authority after their own paused census, before any member can reopen.
  const currentControlOwner = await releaseControlOwnerFirst(handler, service, request);
  if (currentControlOwner !== null) return currentControlOwner;
  const followers = census.filter((facts) =>
    facts.generation.replicaId !== service.replicaId);
  if (followers.length > 0) {
    const followerAnswers = await actOnCohort(handler, release, attempt, trace,
      ACTION.RESUME, followers, fields);
    const followerRefusal = followerAnswers.find((answer) =>
      answer.outcome !== OUTCOME.RESUMED);
    if (followerRefusal !== undefined) {
      await actOnCohort(handler, release, attempt, trace, ACTION.PAUSE, followers);
      return normalizeMemberRefusal({...request, release}, followerRefusal);
    }
  }
  const leaderMembers = census.filter((facts) =>
    facts.generation.replicaId === service.replicaId);
  const leaderAnswers = await actOnCohort(handler, release, attempt, trace,
    ACTION.RESUME, leaderMembers, fields);
  const leaderRefusal = leaderAnswers.find((answer) =>
    answer.outcome !== OUTCOME.RESUMED);
  if (leaderRefusal !== undefined) {
    if (followers.length > 0) {
      await actOnCohort(handler, release, attempt, trace, ACTION.PAUSE, followers);
    }
    return normalizeMemberRefusal({...request, release}, leaderRefusal);
  }
  return releaseAnswer(OUTCOME.CUT_OVER, {...request, release},
    {release, census});
}

function queryDrainRefusalFields(census) {
  if (census === null || typeof census !== 'object') return {};
  return {
    legacyTransactionIds: Array.isArray(census.legacyTransactionIds) ?
      [...census.legacyTransactionIds] : [],
    querySchemaVersion: census.schemaVersion ?? null,
    querySchemaDigest: census.enforcement?.schemaDigest ?? null,
    queryEnforcerDigest: census.enforcement?.enforcerDigest ?? null,
    queryRowGenerationDigest: census.rowGenerationDigest ?? null,
  };
}

function releaseQueryEngine(handler, service) {
  const serviceEngine = service.sqlQueryEngine ?? null;
  const bridgeEngine = handler.cdcIntegrationService?.sqlQueryEngine ?? null;
  return serviceEngine !== null && bridgeEngine !== null && serviceEngine !== bridgeEngine ?
    null : serviceEngine ?? bridgeEngine;
}

async function settleQueryRelease(handler, service, release, attempt, trace, cohort, census) {
  if (service.tableName !== TABLES.SQL_TRANSACTIONS) {
    return {census, transactions: null, queryDrainProof: null};
  }
  const local = census.find((facts) =>
    facts.generation.replicaId === service.replicaId);
  if (local?.queryCensus?.state !== TRANSACTION_RELEASE_CENSUS_STATE.HELD) {
    return {census, transactions: null, queryDrainProof: null};
  }
  const transactions = await settleTransactionReleaseRows({
    engine: releaseQueryEngine(handler, service),
    service,
    census: local.queryCensus,
    now: service.timeSource.now(),
  });
  if (transactions === null) return null;
  const refreshed = await readCohort(handler, service.partitionId, cohort,
    attempt.deadlineAtMs, trace);
  if (unavailableCensus(refreshed) !== null) return null;
  const current = refreshed.find((facts) =>
    facts.generation.replicaId === service.replicaId);
  const queryDrainProof = transactionReleaseProofOf({release, attempt,
    census: current?.queryCensus, transactions});
  return queryDrainProof === null ? null :
    {census: refreshed, transactions, queryDrainProof};
}

function controlReleaseAnswerValid(answer, targetBuildDigest) {
  return answer?.outcome === OUTCOME.CUT_OVER &&
    releaseIdentityValid(answer.release) &&
    answer.release.partitionId === INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS] &&
    answer.release.targetBuildDigest === targetBuildDigest &&
    Array.isArray(answer.census) &&
    answer.census.length > 0 && answer.census.every((facts) =>
    facts?.outcome === OUTCOME.OBSERVED && facts.buildDigest === targetBuildDigest &&
    facts.origin !== null &&
    facts.queryCensus !== null &&
    facts.queryCensus.enforcement?.state ===
      TRANSACTION_SCHEMA_ENFORCEMENT_STATE.ENFORCED);
}

async function releaseControlOwnerFirst(handler, service, request) {
  if (service.tableName === TABLES.SQL_TRANSACTIONS) return null;
  const partitionId = INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
  const discovery = await resolveControlOwnerDiscovery(
    handler, releaseQueryEngine(handler, service), partitionId);
  let nodeId = discovery.nodeId;
  if (!isNonEmptyString(nodeId)) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.CURRENT_CONTROL_OWNER});
  }
  const authorization = handler.participantReleaseAuthorizationOwner
    .authorizeControlFrom(request.authorization, partitionId,
      request.targetBuildDigest);
  const trigger = request.trigger === TRIGGER.FRESH_CREATE ?
    TRIGGER.EXISTING_ORIGIN : request.trigger;
  let answer = await requestParticipantRelease(handler, {partitionId, nodeId,
    targetBuildDigest: request.targetBuildDigest, trigger,
    deadlineAtMs: request.deadlineAtMs, authorization});
  if (shouldRedirectControlRelease(answer)) {
    const alternates = alternateControlPeerNodeIds(handler, partitionId, nodeId,
      discovery.localPeerHints, discovery.excludeLocalNode);
    for (const candidateNodeId of alternates) {
      const redirected = await requestParticipantRelease(handler, {partitionId,
        nodeId: candidateNodeId, targetBuildDigest: request.targetBuildDigest, trigger,
        deadlineAtMs: request.deadlineAtMs, authorization});
      if (acceptsRedirectedControlRelease(redirected, request.targetBuildDigest,
        controlReleaseAnswerValid)) {
        answer = redirected;
        nodeId = candidateNodeId;
        break;
      }
    }
  }
  if (answer?.outcome === OUTCOME.BUILD_MISMATCH) {
    return releaseAnswer(OUTCOME.BUILD_MISMATCH, request,
      {controlPartitionId: partitionId});
  }
  if (!controlReleaseAnswerValid(answer, request.targetBuildDigest)) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.CURRENT_CONTROL_OWNER, controlPartitionId: partitionId,
        controlNodeId: nodeId, controlOutcome: answer?.outcome ?? null,
        ...captureParticipantControlRefusal(answer)});
  }
  return null;
}

// A post-origin cohort whose members have all replicated the current origin
// needs no second ENABLE or origin replication. This is a *fresh*, paused
// current-member proof, not a reused CUT_OVER answer. The normal full release
// remains authoritative for a dirty, unavailable or schema-incomplete cohort.
function cleanCurrentControlCohort(service, release, attempt, census) {
  const local = census.find((facts) =>
    facts?.generation?.replicaId === service.replicaId);
  if (local === undefined) return false;
  if (service.tableName === TABLES.SQL_TRANSACTIONS) {
    if (service.partitionId !== INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS]) {
      return false;
    }
    return census.every((facts) =>
      isCurrentOriginRevalidatableQueryCensus(facts, {originRequired: true})) &&
      releaseCensusDefect(release, census, local, {attempt}) === null;
  }
  return census.every((facts) => facts?.queryCensus === null) &&
    releaseCensusDefect(release, census, local, {attempt}) === null;
}

function isRevalidatableSqlTransactionsCohort(service, census) {
  return service.tableName === TABLES.SQL_TRANSACTIONS &&
    service.partitionId === INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS] &&
    census.every((facts) =>
      isCurrentOriginRevalidatableQueryCensus(facts, {originRequired: true}));
}

async function refreshPausedControlCohort(handler, service, request, release, attempt, trace,
  pausedCensus) {
  const local = pausedCensus.find((facts) =>
    facts?.generation?.replicaId === service.replicaId);
  if (!(local?.work?.appliedIndex > 0) ||
      !Number.isSafeInteger(local?.membership?.term)) {
    return {census: pausedCensus, refusal: null};
  }
  const replicaIdOf = (facts) => facts?.generation?.replicaId;
  const observed = await actOnCohort(handler, release, attempt, trace,
    ACTION.OBSERVE_APPLIED_POSITION, pausedCensus,
    {origin: {originIndex: local.work.appliedIndex, originTerm: local.membership.term}});
  const observedRefusal = unavailableCohortRefusal(
    {...request, release}, observed, pausedCensus, replicaIdOf);
  if (observedRefusal !== null) return {census: pausedCensus, refusal: observedRefusal};
  const refreshed = await actOnCohort(handler, release, attempt, trace, ACTION.PAUSE, pausedCensus);
  const refreshedRefusal = unavailableCohortRefusal(
    {...request, release}, refreshed, pausedCensus, replicaIdOf);
  return refreshedRefusal === null ?
    {census: refreshed, refusal: null} :
    {census: pausedCensus, refusal: refreshedRefusal};
}

function refusedRevalidatableControlCohort(service, request, release, attempt, census) {
  const local = census.find((facts) =>
    facts?.generation?.replicaId === service.replicaId);
  const defect = local ?
    releaseCensusDefect(release, census, local, {attempt}) :
    null;
  return attemptRefusal(
    {...request, release},
    defect ?? OUTCOME.CENSUS_REFUSED,
    defect === OUTCOME.DRAIN_PENDING ? blockedDrainRefusalFields(census) : {},
  );
}

async function proveCurrentControlCohort(handler, service, request,
  release, attempt, trace, pausedCensus) {
  let census = pausedCensus;
  if (!cleanCurrentControlCohort(service, release, attempt, census)) {
    if (!isRevalidatableSqlTransactionsCohort(service, census)) return null;
    const {census: refreshed, refusal} = await refreshPausedControlCohort(
      handler, service, request, release, attempt, trace, census);
    if (refusal !== null) return refusal;
    census = refreshed;
    if (!cleanCurrentControlCohort(service, release, attempt, census)) {
      return isRevalidatableSqlTransactionsCohort(service, census) ?
        refusedRevalidatableControlCohort(service, request, release, attempt, census) :
        null;
    }
  }
  // Each PAUSE recipient has already closed admission and supplied its fresh
  // membership, generation, origin, work and schema facts. RESUME itself
  // obtains newer local facts and fences OPEN on that complete census, so a
  // second caller-side INSPECT cannot authorize anything RESUME would refuse.
  // Any intervening change keeps the affected recipient closed.
  return resumeCohort(handler, service, request, release, attempt, trace, census,
    {census});
}

// The founding facts include the committed configuration, read through the
// release facts owner: a replaced founder leading the group still releases.
async function freshCreateRefusal(handler, service, request, hasWriteOrigin) {
  const own = await readParticipantReleaseFacts(handler, service,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS);
  if (own.outcome !== OUTCOME.OBSERVED) return normalizeMemberRefusal(request, own);
  const memberIds = releaseMemberIds(own.membership);
  if (memberIds === null) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.COMMITTED_MEMBERSHIP});
  }
  return handler.participantReleaseAuthorizationOwner.decideFreshCreateRelease(request,
    {partitionId: service.partitionId, replicaId: service.replicaId, memberIds,
      hasWriteOrigin});
}

// NOT_LEADER first: a non-leader never grants or refuses on authority. A
// fresh CREATE is always decided from its committed create operation, even
// after write origin exists, so a closed or mismatched create never cuts over.
async function localReleaseRefusal(handler, service, request) {
  const status = service.raft.readStatus();
  if (status.role !== RAFT_ROLE.LEADER) {
    return releaseAnswer(OUTCOME.NOT_LEADER, request,
      {leaderAddress: status.leaderAddress, leaderReplicaId: status.leaderId});
  }
  const hasWriteOrigin = readPartitionWriteOrigin(service.db) !== null;
  if (request.trigger === TRIGGER.FRESH_CREATE) {
    return freshCreateRefusal(handler, service, request, hasWriteOrigin);
  }
  if (hasWriteOrigin) return null;
  return handler.participantReleaseAuthorizationOwner.validates(request.authorization,
    {partitionId: service.partitionId, targetBuildDigest: request.targetBuildDigest}) ?
    null : releaseAnswer(OUTCOME.OPERATOR_REQUIRED, request,
      {missingFact: MISSING_FACT.FRESH_STORAGE_OR_OPERATOR_AUTHORITY});
}

// A fresh CREATE is decided per request, before any join: a run shares only the
// cutover work, so a request never inherits another identity's answer and a
// refusal reaches only the request it belongs to.
async function freshCreateRequestRefusal(handler, request) {
  if (request.trigger !== TRIGGER.FRESH_CREATE) return null;
  const service = localLeader(handler, request);
  return service === null ? null : localReleaseRefusal(handler, service, request);
}

function isEligibleOpenControlReadOnlyProbe(service, request) {
  return service.tableName === TABLES.SQL_TRANSACTIONS &&
    service.partitionId === INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS] &&
    request.trigger === TRIGGER.EXISTING_ORIGIN &&
    participantCutoverPauseOf(service) === null;
}

function isUnchangedOpenControlLeader(service, own) {
  if (participantCutoverPauseOf(service) !== null) return false;
  const status = service.raft?.readStatus();
  return status?.role === RAFT_ROLE.LEADER &&
    status.term === own.membership.term &&
    status.leaderId === own.leaderReplicaId;
}

function cohortMatchesOpenLeaderConsensus(release, census, local) {
  return census.every((facts) =>
    facts.membership.configurationKey === release.configurationKey &&
    facts.membership.membershipGenerationIndex === release.membershipGenerationIndex &&
    facts.confChangePending === false &&
    facts.membership.term === local.membership.term &&
    facts.leaderReplicaId === local.leaderReplicaId);
}

function hasValidOpenControlRowid(rowid) {
  if (rowid?.kind === OPEN_CONTROL_ROWID_KIND.WITHOUT) return rowid.maximum === null;
  if (rowid?.kind !== OPEN_CONTROL_ROWID_KIND.ROWID) return false;
  return rowid.maximum === null || (typeof rowid.maximum === 'string' &&
    PARTITION_STATEMENT_INTEGER_TEXT.CANONICAL_DECIMAL.test(rowid.maximum) &&
    BigInt(rowid.maximum) < PARTITION_ROWID_LIMIT.CEILING);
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

function hasNoNonTransientOpenControlDefect(release, own, facts) {
  if (!hasOpenControlMemberFacts(release, own, facts)) return false;
  const topologyOk = facts.topology === null ||
    (typeof facts.topology === 'object' && OPEN_CONTROL_TOPOLOGY_KINDS.has(facts.topology.kind));
  return topologyOk && Number.isSafeInteger(facts.membership.appliedIndex) &&
    facts.membership.appliedIndex >= facts.origin.originIndex &&
    hasValidOpenControlRowid(facts.rowid) && hasMatchingOpenControlSchema(own, facts);
}

function canRefuseUnavailableOpenControl(service, release, own, cohort, census) {
  if (!isUnchangedOpenControlLeader(service, own) || own.paused !== false ||
      !hasNoNonTransientOpenControlDefect(release, own, own)) {
    return false;
  }
  return census.every((facts, index) => facts?.outcome === OUTCOME.UNAVAILABLE ||
    (facts?.paused === false && facts.generation?.replicaId === cohort[index]?.replicaId &&
      hasNoNonTransientOpenControlDefect(release, own, facts)));
}

function isNonDestructiveReadOnlyDefect(release, census, local, defect, allUnpaused) {
  if (!census.every((facts) => hasNoNonTransientOpenControlDefect(release, local, facts))) {
    return false;
  }
  if (defect === OUTCOME.DRAIN_PENDING) return allUnpaused;
  if (defect !== OUTCOME.STALE && defect !== OUTCOME.CENSUS_REFUSED) return false;
  return allUnpaused || !cohortMatchesOpenLeaderConsensus(release, census, local);
}

function readOnlyControlCutoverAnswer(service, request, release, attempt, own, census) {
  const local = census.find((facts) =>
    facts?.generation?.replicaId === service.replicaId);
  if (local === undefined ||
      !isRevalidatableSqlTransactionsCohort(service, census) ||
      !isUnchangedOpenControlLeader(service, own)) {
    return null;
  }
  const defect = releaseCensusDefect(release, census, local,
    {attempt, requirePaused: false});
  const allUnpaused = census.every((facts) => facts.paused === false);
  if (allUnpaused && defect === null) {
    return releaseAnswer(OUTCOME.CUT_OVER, {...request, release}, {release, census});
  }
  if (isNonDestructiveReadOnlyDefect(release, census, local, defect, allUnpaused)) {
    return attemptRefusal({...request, release}, defect,
      defect === OUTCOME.DRAIN_PENDING ? blockedDrainRefusalFields(census) : {});
  }
  return null;
}

// When sql_transactions-p1 is already OPEN with a valid current proof and a
// dependent partition asks for an EXISTING_ORIGIN prerequisite verification,
// verify all committed voters with a fresh read-only INSPECT first. Only when
// every voter is OBSERVED, drained, schema-enforced and defect-free without
// pausing do we answer CUT_OVER without interrupting sql_transactions-p1 writes.
// Transient unavailability (UNAVAILABLE), unpaused drain lag (DRAIN_PENDING), or
// consensus disagreement (STALE / CENSUS_REFUSED) refuses the dependent check
// fail-closed without destructively pausing OPEN sql_transactions-p1; any synced
// paused follower, build/schema mismatch, or leader/state change returns null so
// runCutoverAttempt enters PAUSE.
async function tryReadOnlyCurrentControlCutover(handler, service, request, trace) {
  if (!isEligibleOpenControlReadOnlyProbe(service, request)) return null;
  const own = await readParticipantReleaseFacts(handler, service,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (own.outcome !== OUTCOME.OBSERVED) return null;
  const release = releaseIdentityOf({partitionId: service.partitionId,
    targetBuildDigest: request.targetBuildDigest,
    configurationKey: own.membership.configurationKey,
    membershipGenerationIndex: own.membership.membershipGenerationIndex});
  const cohort = release === null ? null : cohortOf(handler, own, null);
  if (cohort === null) return null;
  const attempt = buildCutoverAttempt(service, own, request, null);
  const census = await readCohort(handler, service.partitionId, cohort,
    request.deadlineAtMs, trace);
  const unavailable = unavailableCohortRefusal(
    {...request, release}, census, cohort, (member) => member?.replicaId);
  if (unavailable !== null) {
    return unavailable.outcome === OUTCOME.UNAVAILABLE &&
      canRefuseUnavailableOpenControl(service, release, own, cohort, census) ?
      unavailable : null;
  }
  return readOnlyControlCutoverAnswer(service, request, release, attempt, own, census);
}

async function runPrePauseCutoverChecks(handler, service, request, trace) {
  const localRefusal = request.trigger === TRIGGER.FRESH_CREATE ? null :
    await localReleaseRefusal(handler, service, request);
  if (localRefusal !== null) return localRefusal;
  const controlOwner = await releaseControlOwnerFirst(handler, service, request);
  if (controlOwner !== null) return controlOwner;
  return tryReadOnlyCurrentControlCutover(handler, service, request, trace);
}

async function runCutoverAttempt(handler, request, trace) {
  if (Number.isSafeInteger(request.deadlineAtMs) &&
      handler.timeSource.now() >= request.deadlineAtMs) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.RELEASE_DEADLINE});
  }
  const service = localLeader(handler, request);
  if (service === null) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.HOSTED_PARTITION});
  }
  const prePause = await runPrePauseCutoverChecks(handler, service, request, trace);
  if (prePause !== null) return prePause;
  // Close the current leader before any awaited remote observation. A
  // missing member cannot leave reachable members open on a failed release.
  raiseParticipantCutoverPause(service);
  const own = await readParticipantReleaseFacts(handler, service,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (own.outcome !== OUTCOME.OBSERVED) return normalizeMemberRefusal(request, own);
  const release = releaseIdentityOf({partitionId: service.partitionId,
    targetBuildDigest: request.targetBuildDigest,
    configurationKey: own.membership.configurationKey,
    membershipGenerationIndex: own.membership.membershipGenerationIndex});
  if (release === null) return releaseAnswer(OUTCOME.INVALID, request);
  const requesterReplicaId = freshCreateRequesterOf(request);
  const attempt = buildCutoverAttempt(service, own, request, requesterReplicaId);
  const cohort = cohortOf(handler, own, requesterReplicaId);
  if (cohort === null) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.COMMITTED_REPLICA_ROUTES});
  }
  let census = await readCohort(handler, service.partitionId, cohort,
    request.deadlineAtMs, trace);
  let unavailable = unavailableCensus(census);
  if (unavailable !== null) {
    await actOnCohort(handler, release, attempt, trace, ACTION.PAUSE,
      census.filter((facts) => facts.outcome === OUTCOME.OBSERVED));
    return normalizeMemberRefusal({...request, release}, unavailable);
  }
  census = await actOnCohort(handler, release, attempt, trace, ACTION.PAUSE, census);
  unavailable = unavailableCensus(census);
  if (unavailable !== null) {
    return normalizeMemberRefusal({...request, release}, unavailable);
  }
  return runPausedCutover(handler, service, request, release, attempt, trace, cohort, census);
}

async function runPausedCutover(handler, service, request, release, attempt, trace, cohort,
  census) {
  const blockedDrain = census.find((facts) => !isReleaseDrained(facts.work));
  if (blockedDrain !== undefined) {
    return attemptRefusal({...request, release}, OUTCOME.DRAIN_PENDING,
      {blockedDrain: {generation: blockedDrain.generation, work: blockedDrain.work}});
  }
  const currentControl = await proveCurrentControlCohort(handler, service,
    request, release, attempt, trace, census);
  if (currentControl !== null) return currentControl;
  const queryRelease = await settleQueryRelease(handler, service, release, attempt, trace,
    cohort, census);
  if (queryRelease === null) {
    const queryCensus = census.find((facts) =>
      facts.generation.replicaId === service.replicaId)?.queryCensus ?? null;
    return attemptRefusal({...request, release}, OUTCOME.QUERY_DRAIN_PENDING,
      queryDrainRefusalFields(queryCensus));
  }
  census = queryRelease.census;
  const local = census.find((facts) => facts.generation.replicaId === service.replicaId);
  const defect = releaseCensusDefect(release, census, local, {originRequired: false,
    attempt, queryDrainProof: queryRelease.queryDrainProof});
  if (defect !== null) return attemptRefusal({...request, release}, defect);
  const application = await enableAndObserveCohort(handler, release, attempt, trace,
    census, local, queryRelease.queryDrainProof);
  if (application !== null) {
    return normalizeMemberRefusal({...request, release}, application);
  }
  return finishEnabledCutover(handler, service, request, release, attempt, trace, cohort,
    queryRelease);
}

async function finishEnabledCutover(handler, service, request, release, attempt, trace, cohort,
  queryRelease) {
  const census = await readCohort(handler, service.partitionId, cohort,
    request.deadlineAtMs, trace);
  const unavailable = unavailableCensus(census);
  if (unavailable !== null) {
    return normalizeMemberRefusal({...request, release}, unavailable);
  }
  const finalLocal = census.find((facts) => facts.generation.replicaId === service.replicaId);
  const finalQueryDrainProof = queryRelease.transactions === null ? null :
    transactionReleaseProofOf({release, attempt, census: finalLocal?.queryCensus,
      transactions: queryRelease.transactions});
  if (queryRelease.transactions !== null && finalQueryDrainProof === null) {
    return attemptRefusal({...request, release}, OUTCOME.QUERY_DRAIN_PENDING,
      queryDrainRefusalFields(finalLocal?.queryCensus ?? null));
  }
  const finalDefect = releaseCensusDefect(release, census, finalLocal,
    {attempt, queryDrainProof: finalQueryDrainProof});
  if (finalDefect !== null) return attemptRefusal({...request, release}, finalDefect);
  return resumeCohort(handler, service, request, release, attempt, trace, census,
    {census, queryDrainProof: finalQueryDrainProof});
}

function joinedReleaseDeadline(request) {
  return releaseAnswer(OUTCOME.UNAVAILABLE, request,
    {missingFact: MISSING_FACT.RELEASE_DEADLINE});
}

async function awaitJoinedCutover(handler, current, request, remainingMs) {
  let timer = null;
  let waiter = null;
  try {
    return await new Promise((resolve) => {
      if (current.settled) {
        resolve(current.answer);
        return;
      }
      waiter = {resolve};
      current.waiters.add(waiter);
      timer = handler.timeSource.setTimeout(() => resolve(joinedReleaseDeadline(request)),
        remainingMs);
    });
  } finally {
    if (waiter !== null) current.waiters.delete(waiter);
    if (timer !== null) handler.timeSource.clearTimeout(timer);
  }
}

function settleCutoverWaiters(record, answer) {
  record.settled = true;
  record.answer = answer;
  for (const waiter of record.waiters) waiter.resolve(answer);
  record.waiters.clear();
  return answer;
}

async function joinParticipantCutover(handler, current, request) {
  const joinObservation = readParticipantReleaseClock(handler.timeSource);
  const remainingMs = participantReleaseClockMeasured(joinObservation) ?
    participantReleaseWaitRemainingMs(joinObservation.value, request.deadlineAtMs) : 0;
  // One shared settlement distribution, with detachable per-caller waiters.
  // An expired join leaves no reaction retained by a never-settling run promise.
  const observedAnswer = remainingMs <= 0 ? joinedReleaseDeadline(request) :
    await awaitJoinedCutover(handler, current, request, remainingMs);
  const terminalObservation = readParticipantReleaseClock(handler.timeSource);
  const answer = !participantReleaseClockMeasured(terminalObservation) ||
      !participantReleaseAbsoluteClockValid(terminalObservation.value) ||
      terminalObservation.value >= request.deadlineAtMs ?
    joinedReleaseDeadline(request) : observedAnswer;
  if (answer.outcome === OUTCOME.CUT_OVER) return answer;
  const joinedAttempt = participantReleaseAttemptAgeObservation(
    current.startObservation,
    joinObservation,
    terminalObservation,
    current.originalTrigger,
  );
  return releaseAnswer(answer.outcome, answer, {...answer, joinedAttempt});
}

function wakePausedLeaderAfterCutover(handler, request, answer) {
  if (answer?.outcome === OUTCOME.CUT_OVER) return;
  const service = localLeader(handler, request);
  if (service !== null &&
      readPartitionWriteOrigin(service.db) !== null &&
      participantCutoverPauseOf(service) !== null) {
    handler.participantReleaseRecovery?.wake?.(
      request.partitionId,
      BOUND.RECOVERY_RETRY_MS,
    );
  }
}

function isOperatorBlockedByReadOnlyRun(current, request) {
  return request.trigger === TRIGGER.OPERATOR &&
    current.originalTrigger !== TRIGGER.OPERATOR &&
    request.partitionId === INITIAL_PARTITION_IDS[TABLES.SQL_TRANSACTIONS];
}

function joinExistingCutoverRun(handler, current, request, trace, requesterReplicaId) {
  if (current.targetBuildDigest !== request.targetBuildDigest) {
    return releaseAnswer(OUTCOME.INVALID, request);
  }
  if (request.trigger === TRIGGER.FRESH_CREATE &&
      current.requesterReplicaId !== requesterReplicaId) {
    return attemptRefusal(request, OUTCOME.UNAVAILABLE,
      {missingFact: MISSING_FACT.REPLICA_RELEASE_REPLY});
  }
  trace.joinedMessageId = current.trace.messageId;
  trace.joinedHops = current.trace.hops;
  return joinParticipantCutover(handler, current, request);
}

async function runParticipantCutover(handler, request, trace) {
  const refusal = await freshCreateRequestRefusal(handler, request).catch((error) =>
    attemptRefusal(request, OUTCOME.UNAVAILABLE, {reason: String(error?.message ?? error)}));
  if (refusal !== null) return refusal;
  let runs = RUNS.get(handler);
  if (runs === undefined) {
    runs = new Map();
    RUNS.set(handler, runs);
  }
  const requesterReplicaId = freshCreateRequesterOf(request);
  let current = runs.get(request.partitionId);
  while (current && isOperatorBlockedByReadOnlyRun(current, request)) {
    await current.promise;
    current = runs.get(request.partitionId);
  }
  if (current) {
    return joinExistingCutoverRun(handler, current, request, trace, requesterReplicaId);
  }
  const originalTrigger = captureParticipantReleaseDiagnosticTrigger(request);
  const startObservation = readParticipantReleaseClock(handler.timeSource);
  // Lifecycle recovery can own the shared run before a routed CREATE joins;
  // its trace then names no transport message.
  const running = runCutoverAttempt(handler, request, trace).catch((error) =>
    attemptRefusal(request, OUTCOME.UNAVAILABLE, {reason: String(error?.message ?? error)}));
  const record = {trace, targetBuildDigest: request.targetBuildDigest, originalTrigger,
    requesterReplicaId,
    startObservation, waiters: new Set(), settled: false, answer: null, promise: null};
  record.promise = running.then((answer) => settleCutoverWaiters(record, answer));
  runs.set(request.partitionId, record);
  try {
    const answer = await record.promise;
    wakePausedLeaderAfterCutover(handler, request, answer);
    return answer;
  } finally {
    if (runs.get(request.partitionId) === record) runs.delete(request.partitionId);
  }
}

export {runParticipantCutover};

import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
import {deepFreeze} from '../utils/deep-freeze.js';
import {CONTROL_PLANE_READINESS_PLANNING_SHARED as SHARED} from './control-plane-readiness-planning-shared.js';
import {readPublishedMembershipEpoch} from './published-membership-epoch-reading.js';
import {
  CONTROL_PLANE_READINESS_COLLABORATOR as COLLABORATOR,
  CONTROL_PLANE_READINESS_COLLABORATOR_UNWIRED as UNWIRED,
  PRIORITY_RECOVERY_PLANNING_PROJECTION,
} from './control-plane-readiness-constants.js';
import {readWiredCollaborator} from './control-plane-readiness-collaborators.js';
import {planningIdentitiesEqual} from
  './readiness-planning-semantic-generation.js';
import {
  beginPriorityRecoveryPlanningAnswer,
  recordPriorityRecoveryPlanningProjectionReuse,
  statePriorityRecoveryPlanningAnswerOrigin,
} from './priority-recovery-planning-answer-origin.js';

const {
  CONTROL_PLANE_PUBLICATION_STATUS,
  buildPublicationRecoveryGateSnapshot,
  buildPublicationRecoveryProtocolSnapshot,
  normalizeDiagnosticTimestampMs,
} = SHARED;

// Named empty-state for the publication epoch/status probe: the service
// exposes no cheap probe surface, so freshness falls back to the legacy
// full-read comparison and memo stores carry this marker instead of a raw
// null runtime state.
const PUBLICATION_EPOCH_STATUS_PROBE_UNAVAILABLE = Object.freeze({
  probeUnavailable: true,
});

// Field separator inside the publication component of the readiness-planning
// memo version key. Neither an epoch nor a status renders this sequence, so
// (epoch, status) pairs map one-to-one onto component text.
const PLANNING_MEMO_VERSION_KEY_SEPARATOR = '#planning-memo#';
// Named key components for the two publication states that are not a live
// (epoch, status) pair. They are key TEXT, not runtime state: a service with
// no probe surface keys every entry identically (freshness is governed by the
// floored generation alone, exactly as the removed live veto did), and an
// absent epoch or status keys distinctly from any real value.
const PLANNING_MEMO_VERSION_KEY_PROBE_UNAVAILABLE = 'publication-probe-unavailable';
const PLANNING_MEMO_VERSION_KEY_ABSENT = 'absent';

function hasMembershipPublicationRecoveryGateEvidence(service, planningSnapshot = null) {
  // A branded (unmodified builder-output) projection already carries every
  // field this predicate reads - matrix-proven equivalent to re-projecting
  // it - so skip the per-call rebuild. Hand-merged snapshots lose the
  // non-enumerable brand via spread and keep the re-projection.
  const priorityRecoveryProjection =
    planningSnapshot?.[PRIORITY_RECOVERY_PLANNING_PROJECTION] === true ?
      planningSnapshot :
      service.buildPriorityRecoveryPlanningProjection(planningSnapshot);
  if (!priorityRecoveryProjection) {
    return false;
  }
  if (priorityRecoveryProjection.priorityRecoveryActive === true) {
    return true;
  }
  if (
    Array.isArray(priorityRecoveryProjection.priorityRecoveryReasonCodes) &&
    priorityRecoveryProjection.priorityRecoveryReasonCodes.length > 0
  ) {
    return true;
  }
  if (
    priorityRecoveryProjection.priorityPartitionSummary &&
    typeof priorityRecoveryProjection.priorityPartitionSummary === 'object'
  ) {
    return true;
  }
  return (
    typeof priorityRecoveryProjection.publicationStatus === 'string' &&
    priorityRecoveryProjection.publicationStatus.length > 0 &&
    priorityRecoveryProjection.publicationStatus.toUpperCase() !==
      CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED
  );
}

function buildRetainedPriorityRecoveryPlanningGate(
  service,
  planningSnapshot = null,
  retainedSnapshot = null,
) {
  if (!retainedSnapshot || typeof retainedSnapshot !== 'object') {
    return service.getMembershipPublicationRecoveryGate(planningSnapshot);
  }
  const planningGate =
    service.getMembershipPublicationRecoveryGate(planningSnapshot);
  const retainedGate =
    service.getMembershipPublicationRecoveryGate(retainedSnapshot);
  const planningReasonCodes = Array.isArray(
    planningSnapshot?.priorityRecoveryReasonCodes,
  ) ?
    planningSnapshot.priorityRecoveryReasonCodes :
    planningGate?.reasonCodes || [];
  const retainedReasonCodes = Array.isArray(
    retainedSnapshot?.priorityRecoveryReasonCodes,
  ) ?
    retainedSnapshot.priorityRecoveryReasonCodes :
    retainedGate?.reasonCodes || [];
  const priorityPartitionSummary =
    planningSnapshot?.priorityPartitionSummary &&
    typeof planningSnapshot.priorityPartitionSummary === 'object' ?
      planningSnapshot.priorityPartitionSummary :
      retainedSnapshot?.priorityPartitionSummary &&
          typeof retainedSnapshot.priorityPartitionSummary === 'object' ?
        retainedSnapshot.priorityPartitionSummary :
        null;
  const recoveryProtocolState =
    typeof planningSnapshot?.recoveryProtocolState === 'string' &&
    planningSnapshot.recoveryProtocolState.length > 0 ?
      planningSnapshot.recoveryProtocolState :
      typeof retainedSnapshot?.recoveryProtocolState === 'string' &&
          retainedSnapshot.recoveryProtocolState.length > 0 ?
        retainedSnapshot.recoveryProtocolState :
        null;
  // Each snapshot names its publication status publicationStatus or
  // status; the planning snapshot answers first, then the retained one, and
  // the gates only when neither states one.
  const planningPublicationStatus = readStateField(
    planningSnapshot?.publicationStatus,
    planningSnapshot?.status,
  );
  const retainedPublicationStatus = readStateField(
    retainedSnapshot?.publicationStatus,
    retainedSnapshot?.status,
  );
  return buildPublicationRecoveryGateSnapshot({
    publicationEpoch: Number.isFinite(planningSnapshot?.publicationEpoch) ?
      planningSnapshot.publicationEpoch :
      Number.isFinite(retainedSnapshot?.publicationEpoch) ?
        retainedSnapshot.publicationEpoch :
        (planningGate?.publicationEpoch ?? retainedGate?.publicationEpoch),
    publicationStatus: planningPublicationStatus !== STATE_ABSENT ?
      planningPublicationStatus :
      retainedPublicationStatus !== STATE_ABSENT ?
        retainedPublicationStatus :
        planningGate?.publicationStatus || retainedGate?.publicationStatus,
    publicationObservationState:
      typeof planningSnapshot?.publicationObservationState ===
        'string' &&
      planningSnapshot.publicationObservationState.length > 0 ?
        planningSnapshot.publicationObservationState :
        typeof retainedSnapshot?.publicationObservationState ===
              'string' &&
            retainedSnapshot.publicationObservationState.length > 0 ?
          retainedSnapshot.publicationObservationState :
          planningGate?.publicationObservationState ||
            retainedGate?.publicationObservationState,
    recoveryProtocolState,
    priorityPartitionSummary,
    requiredAckNodeIds:
      Array.isArray(planningSnapshot?.requiredAckNodeIds) ?
        planningSnapshot.requiredAckNodeIds :
        Array.isArray(retainedSnapshot?.requiredAckNodeIds) ?
          retainedSnapshot.requiredAckNodeIds :
          planningGate?.requiredAckNodeIds ||
            retainedGate?.requiredAckNodeIds,
    acknowledgedNodeIds:
      Array.isArray(planningSnapshot?.acknowledgedNodeIds) ?
        planningSnapshot.acknowledgedNodeIds :
        Array.isArray(retainedSnapshot?.acknowledgedNodeIds) ?
          retainedSnapshot.acknowledgedNodeIds :
          planningGate?.acknowledgedNodeIds ||
            retainedGate?.acknowledgedNodeIds,
    pendingAckNodeIds:
      Array.isArray(planningSnapshot?.pendingAckNodeIds) ?
        planningSnapshot.pendingAckNodeIds :
        Array.isArray(retainedSnapshot?.pendingAckNodeIds) ?
          retainedSnapshot.pendingAckNodeIds :
          planningGate?.pendingAckNodeIds ||
            retainedGate?.pendingAckNodeIds,
    pendingAckCount:
      planningSnapshot?.pendingAckCount ??
      retainedSnapshot?.pendingAckCount ??
      planningGate?.pendingAckCount ??
      retainedGate?.pendingAckCount ??
      0,
    pendingAckEvidenceState: service.resolveRetainedPendingAckEvidenceState(
      planningSnapshot,
      retainedSnapshot,
      planningGate,
      retainedGate,
    ),
    reasonCodes: Object.freeze([
      ...new Set([...planningReasonCodes, ...retainedReasonCodes]),
    ]),
    missingPublishedNodeIds:
      Array.isArray(planningSnapshot?.missingPublishedNodeIds) ?
        planningSnapshot.missingPublishedNodeIds :
        Array.isArray(
          planningSnapshot?.missingPublishedRecoveryActiveNodeIds,
        ) ?
          planningSnapshot.missingPublishedRecoveryActiveNodeIds :
          Array.isArray(planningGate?.missingPublishedNodeIds) ?
            planningGate.missingPublishedNodeIds :
            Array.isArray(retainedSnapshot?.missingPublishedNodeIds) ?
              retainedSnapshot.missingPublishedNodeIds :
              Array.isArray(
                retainedSnapshot?.missingPublishedRecoveryActiveNodeIds,
              ) ?
                retainedSnapshot.missingPublishedRecoveryActiveNodeIds :
                planningGate?.missingPublishedNodeIds ||
                  retainedGate?.missingPublishedNodeIds,
    publicationExcludesTargetNode:
      typeof planningSnapshot?.publicationExcludesTargetNode === 'boolean' ?
        planningSnapshot.publicationExcludesTargetNode :
        typeof planningGate?.publicationExcludesTargetNode === 'boolean' ?
          planningGate.publicationExcludesTargetNode :
          retainedSnapshot?.publicationExcludesTargetNode === true ||
          retainedGate?.publicationExcludesTargetNode === true,
  });
}

function normalizeMembershipPublicationPlanningSnapshot(service, planningSnapshot = null) {
  return service.buildPriorityRecoveryPlanningProjection(planningSnapshot);
}

// CL-033: getNodeReadinessSync is the query-routing hot path (evaluated per
// service row, per query, per ingress/mutation-readiness check). During
// recovery the CL-012/CL-019 stored-snapshot fast path misses on every call
// (publication/membership rows churn faster than its watermark-equality
// reuse), so this priority-recovery planning projection — the deep cluster
// read (deriveMembershipPublicationPlanningSnapshotSync over nodes/services/
// partitions/publications) plus the parse/clone-heavy
// buildPriorityRecoveryPlanningProjection — was rebuilt on every routing
// call, amplifying into the seed event-loop freeze↔leadership-churn spiral.
// The projection is a pure function of publication + node/service/partition
// state for a given publisher node, so memoize it per publisher node and
// reuse only while the cluster-wide planning source revision is unchanged.
// Per-node readiness invalidation is insufficient because a replica row on
// another node still changes this publisher's priority-spread summary. The
// per-node retain/active layers in getPriorityRecoveryPlanningAnswerSync stay
// OUTSIDE this memo and run every call on the (shared, frozen) projection.
// CL-033/CL-034 (regression repair): the wall-time stale-grace bound for the
// readiness planning memos. observedAt on the sync readiness hot path is an ISO
// STRING (getNodeReadinessSync: normalizeIsoTimestamp(now)), so the prior
// `Number(observedAt)` form produced NaN and `NaN <= grace` is ALWAYS false —
// silently disabling both memos in production (and turning their guard tests
// red). Parse via normalizeDiagnosticTimestampMs (handles ISO strings, numeric
// strings, and numbers); when either side is unparseable fall back to reuse and
// rely on the strong guards (the cluster-wide planning-source revision plus
// the epoch/status freshness recheck) rather than a NaN comparison.
function isReadinessPlanningMemoWithinStaleGrace(service, observedAt, capturedAtMs) {
  const observedAtMs = normalizeDiagnosticTimestampMs(observedAt);
  const capturedMs = normalizeDiagnosticTimestampMs(capturedAtMs);
  if (observedAtMs === null || capturedMs === null) {
    return true;
  }
  return (
    (observedAtMs - capturedMs) <=
    service.membershipPublicationPlanningActiveStaleGraceMs
  );
}

// CL-033/CL-034: belt-and-suspenders freshness recheck shared by the readiness
// planning memos — even within the marker-stable + grace window, reject a cached
// projection whose publication epoch/status no longer matches the live publication
// row (an ack/epoch/status advance normally also fires the cluster marker, but this
// catches it directly). Returns true when the cached projection is stale.
// Reads the live publication winner row's (epoch, status) for the memo
// freshness probes. Answers the probe-unavailable state while no publication
// owner is wired — callers treat that as "probe unavailable, not
// stale". Scope-consistent: reads the CLUSTER winner without the
// node-inclusion filter — the inclusion-filtered form returns null for
// excluded (joining/recovering) nodes and made the guard read permanently
// stale; inclusion-list changes invalidate via the planning generation,
// not this probe.
function readLatestMembershipPublicationEpochStatusProbe(service, nodeId) {
  const publicationService =
    readWiredCollaborator(service, COLLABORATOR.MEMBERSHIP_PUBLICATION);
  if (publicationService === UNWIRED) {
    // No publication owner wired: freshness is governed entirely
    // by the floored planning generation. A full-row read here would add
    // an unprofiled publication-lane read to every memo store, breaking
    // the sealed lane-separation contract.
    return PUBLICATION_EPOCH_STATUS_PROBE_UNAVAILABLE;
  }
  const latestPub =
    publicationService.getLatestMembershipPublicationEpochStatusForNodeSync(
      nodeId,
      {requireNodeInclusion: false},
    );
  return Object.freeze({
    epoch: latestPub ?
      (latestPub.publicationEpoch ?? latestPub.publication_epoch ?? null) :
      null,
    status: latestPub ? latestPub.status : null,
  });
}

// The publication component of the readiness-planning memo version key.
// Byte-for-byte the same (epoch, status) pair the removed live veto
// compared, rendered as comparable key TEXT: a service with no probe
// surface renders one fixed marker (freshness then rests entirely on the
// floored generation, exactly as the veto's probe-unavailable branch did),
// and an absent epoch or status renders a named marker rather than a raw
// null.
function buildMembershipPublicationPlanningMemoKeyComponent(service, nodeId) {
  const probe = service.readLatestMembershipPublicationEpochStatusProbe(nodeId);
  if (probe === PUBLICATION_EPOCH_STATUS_PROBE_UNAVAILABLE) {
    return PLANNING_MEMO_VERSION_KEY_PROBE_UNAVAILABLE;
  }
  const status = readStateField(probe.status);
  return (probe.epoch ?? PLANNING_MEMO_VERSION_KEY_ABSENT) +
    PLANNING_MEMO_VERSION_KEY_SEPARATOR +
    (status === STATE_ABSENT ? PLANNING_MEMO_VERSION_KEY_ABSENT : status);
}

// ONE version key for the readiness planning memos, replacing the previous
// (floored generation key) + (live epoch/status staleness VETO) pair. The
// veto was probe-derived: a live read no cached entry could carry, checked
// as a side condition after the key comparison had already passed. Folding
// the same (epoch, status) into the key makes planning freshness
// key-derived — declarative, storable and comparable — with exactly the
// veto's strength: a moved (epoch, status) yields a different key and is
// never served from the memo, and an unmoved one yields an equal key.
function readMembershipPublicationPlanningMemoVersionKey(service, nodeId, observedAt) {
  const planningIdentity =
    service.readPlanningProjectionMemoIdentity(nodeId, observedAt);
  return Object.freeze({
    planningIdentity,
    sourceGeneration: planningIdentity ? null :
      service.readPlanningProjectionSourceGeneration(observedAt),
    publicationComponent: planningIdentity ? null :
      service.buildMembershipPublicationPlanningMemoKeyComponent(nodeId),
  });
}

// The planning identity keys this memo only while current; a saturated
// identity yields null so the key falls back to the floored generation plus
// the publication component (see readCurrentPlanningProjectionIdentity).
function readPlanningProjectionMemoIdentity(service, nodeId, _observedAt) {
  return typeof nodeId === 'string' ?
    service.readCurrentPlanningProjectionIdentity(nodeId) : null;
}

// Key equality, cheap component first. The generation component is a string
// compare; the publication component costs one publications-table winner
// read, so it is derived only once the generation already matches — the
// same short-circuit order (and therefore the same number of publication
// reads per call) the generation-check + live-veto pair had.
function membershipPublicationPlanningMemoVersionKeyMatches(
  service,
  cachedVersionKey,
  nodeId,
  sourceGeneration,
  planningIdentity = null,
) {
  const currencyMatches = planningIdentity ?
    planningIdentitiesEqual(
      cachedVersionKey.planningIdentity,
      planningIdentity,
    ) :
    cachedVersionKey.sourceGeneration === sourceGeneration;
  return currencyMatches && (planningIdentity !== null ||
    cachedVersionKey.publicationComponent ===
      service.buildMembershipPublicationPlanningMemoKeyComponent(nodeId));
}

// Keyed on the shared floored planning generation (the same key the
// derivation memo uses) rather than the raw per-write source revision:
// during formation data load the revision rotated between consecutive
// reads, this memo missed on every call, and each rebuilt projection was
// a fresh identity that defeated every downstream identity memo (gate,
// placement observation, projection retention) — live-measured as the
// dominant content of the residual 3s seed gaps (archived run
// 17-51-37-407Z-natural-manual). Inclusion-list changes now invalidate
// via the floored generation (same tables, latched up to 250ms — well
// inside the CL-033 grace its consumers accept); direct publication
// epoch/status changes still invalidate immediately via the publication
// component of the memo version key above. Caches that cannot version their
// tables keep the exact revision-counter key.
function readPlanningProjectionSourceGeneration(service, observedAt) {
  const flooredGeneration =
    service.readMembershipPlanningDerivationVersionKey(observedAt);
  return flooredGeneration ??
    service.membershipPublicationPlanningSourceRevision;
}

function resolveMemoizedPriorityRecoveryPlanningProjectionSync(service, nodeId, observedAt) {
  const memoKey = nodeId || service.nodeId;
  const memo = service.priorityRecoveryPlanningProjectionMemoByNodeId;
  const planningIdentity =
    service.readPlanningProjectionMemoIdentity(memoKey, observedAt);
  const sourceGeneration = planningIdentity ? null :
    service.readPlanningProjectionSourceGeneration(observedAt);
  if (memo && memoKey) {
    const cached = memo.get(memoKey);
    if (
      cached &&
      cached.fn === service.deriveMembershipPublicationPlanningSnapshotSync &&
      service.isReadinessPlanningMemoWithinStaleGrace(
        observedAt,
        cached.capturedAtMs,
      ) &&
      service.membershipPublicationPlanningMemoVersionKeyMatches(
        cached.versionKey,
        memoKey,
        sourceGeneration,
        planningIdentity,
      )
    ) {
      recordPriorityRecoveryPlanningProjectionReuse(service, memoKey, true);
      return cached.projection;
    }
  }
  const capturedAtMs = service.now();
  // Miss path builds UNCONDITIONALLY (bypassing the input-identity
  // projection memo): the publication component of the version key moves on
  // row changes that arrive without a table write, and a key-forced miss
  // must produce a genuinely fresh projection identity even when the derived
  // input identity is unchanged — the observable
  // projection-planning-identity-memoization pins.
  const projection = service.buildTrackedPriorityRecoveryPlanningProjection(
    service.deriveMembershipPublicationPlanningSnapshotSync(
      nodeId,
      observedAt,
      {rawCandidate: true},
    ),
  );
  recordPriorityRecoveryPlanningProjectionReuse(service, memoKey, false);
  if (memo && memoKey) {
    memo.set(memoKey, {
      projection,
      capturedAtMs,
      versionKey: service.readMembershipPublicationPlanningMemoVersionKey(
        memoKey,
        observedAt,
      ),
      fn: service.deriveMembershipPublicationPlanningSnapshotSync,
    });
  }
  return projection;
}

// The origin is composed PER CALL and stated at every return: the call
// begins by forgetting what any earlier answer observed, so the early
// return below - which never reaches the retention layer - can only ever
// state fresh or memoized (quest learner-promotion-guard-inputs-observed).
function getPriorityRecoveryPlanningAnswerSync(service, nodeId, observedAt) {
  const originNodeId = nodeId || service.nodeId;
  beginPriorityRecoveryPlanningAnswer(service, originNodeId);
  const planningSnapshot =
    service.resolveMemoizedPriorityRecoveryPlanningProjectionSync(
      nodeId,
      observedAt,
    );
  if (service.isPriorityControlPlaneRecoveryActive(planningSnapshot)) {
    service.storeActivePriorityRecoveryPlanningSnapshot(
      nodeId,
      planningSnapshot,
      observedAt,
    );
    return statePriorityRecoveryPlanningAnswerOrigin(
      service,
      originNodeId,
      planningSnapshot,
    );
  }
  const resolvedPlanningSnapshot = service.resolvePriorityRecoveryPlanningAnswer(
    nodeId,
    observedAt,
    planningSnapshot,
  );
  if (
    !service.isPriorityControlPlaneRecoveryActive(resolvedPlanningSnapshot) &&
    !service.shouldRetainMoreRecentActivePriorityRecoveryPlanningSnapshot(
      planningSnapshot,
      resolvedPlanningSnapshot,
    )
  ) {
    service.clearActivePriorityRecoveryPlanningSnapshot(nodeId);
  }
  return statePriorityRecoveryPlanningAnswerOrigin(
    service,
    originNodeId,
    resolvedPlanningSnapshot,
  );
}

/**
 * AVAILABLE planning evidence for this invocation: the canonical
 * synchronous planning answer at the decision boundary.
 *
 * This method used to race the synchronous answer against an asynchronous
 * refresh with a 1000 ms deadline and return whichever arrived first, which
 * meant identical logical state could produce different planning answers
 * purely because one machine ran the Promise chain faster. Consistency mode
 * is now chosen by the caller's contract, never by response latency: a
 * caller that requires the stronger evidence asks for the authoritative
 * owner-read surface explicitly and accepts that wait as part of its own
 * contract.
 * @param {string} nodeId
 * @param {number} observedAt
 * @return {Promise<Object|null>} the available planning answer
 */
async function getPriorityRecoveryPlanningSnapshotBestEffort(service, nodeId, observedAt) {
  return service.getPriorityRecoveryPlanningAnswerSync(nodeId, observedAt);
}

/**
 * AUTHORITATIVE planning evidence: the owner-read surface. It composes the
 * authoritative direct publication row with the authoritative membership
 * candidate and runs the canonical resolution over both.
 *
 * The candidate used to arrive through the best-effort machinery, which
 * meant this authoritative surface inherited that path's latency race. It
 * is now requested explicitly. The direct row stays authoritative for
 * publication epoch and status precedence; the candidate contributes the
 * richer evidence the canonical merge admits, such as required and
 * acknowledged ack node lists in place of count-only debt. If the candidate
 * is unavailable, the direct owner evidence stands; AVAILABLE evidence is
 * never substituted.
 * @param {string} nodeId
 * @param {number} observedAt
 * @return {Promise<Object|null>}
 */
async function getPriorityRecoveryPlanningAnswerForOwnerRead(service, nodeId, observedAt) {
  let membershipPublication = null;
  try {
    membershipPublication = await service.getMembershipPublicationDiagnostics(
      nodeId,
      observedAt,
    );
  } catch (_error) {
    membershipPublication = null;
  }
  let candidate = null;
  try {
    candidate = await service.getMembershipPublicationPlanningSnapshot(
      nodeId,
      observedAt,
    );
  } catch (_error) {
    candidate = null;
  }
  // Order is the contract. The candidate is resolved FIRST so its richer
  // evidence enters the canonical planning state, and the direct
  // authoritative row is resolved LAST so it keeps precedence over the
  // candidate for publication epoch and status. Returning the candidate's
  // answer instead let stale or conflicting same-epoch planning evidence
  // outrank a current publication row, which the owner-read precedence
  // tests catch immediately.
  // The candidate is resolved FIRST so its richer evidence enters canonical
  // planning state, and the direct authoritative row is resolved LAST so it
  // keeps publication epoch and status precedence and can demote stale or
  // conflicting same-epoch planning state. Precedence is not erasure: when
  // there is no direct row to prefer, the candidate-derived answer stands,
  // which is the whole point of having asked for it.
  const candidateAnswer = candidate ?
    service.resolvePriorityRecoveryPlanningAnswer(nodeId, observedAt, candidate) :
    null;
  const directAnswer = service.resolveNodeMembershipPublicationPlanningAnswer(
    nodeId,
    observedAt,
    membershipPublication,
  );
  const finalAnswer = (await directAnswer) || candidateAnswer;
  // The marker belongs on the FINAL answer, with the final direct row this
  // composition actually resolved against.
  return service.markResolvedNodePlanningAnswer(
    nodeId,
    observedAt,
    membershipPublication,
    finalAnswer,
  );
}

function getPriorityRecoveryPlanningAnswerForOwnerReadSync(service, nodeId, observedAt) {
  let membershipPublication = null;
  try {
    membershipPublication = service.getMembershipPublicationDiagnosticsSync(
      nodeId,
      observedAt,
    );
  } catch (_error) {
    membershipPublication = null;
  }
  return service.resolveNodeMembershipPublicationPlanningAnswerSync(
    nodeId,
    observedAt,
    membershipPublication,
  );
}

function getCurrentPublishedMembershipEpochSync(service, nodeId, observedAt) {
  const planningSnapshot = service.getPriorityRecoveryPlanningAnswerSync(
    nodeId,
    observedAt,
  );
  // A planning answer without a PUBLISHED epoch (publication absent or
  // still establishing) is unreadable, never epoch 0.
  return readPublishedMembershipEpoch(
    planningSnapshot?.publishedPlanningEpoch,
  );
}

function buildMembershipPublicationDiagnostics(service, row, observedAt) {
  const protocolSnapshot = buildPublicationRecoveryProtocolSnapshot(row);
  if (!protocolSnapshot) {
    return null;
  }

  const publicationEpoch = readPublishedMembershipEpoch(
    row.publicationEpoch ?? row.publication_epoch,
  );
  const sourceSnapshotVersion = Number(
    row.sourceSnapshotVersion ?? row.source_snapshot_version,
  );
  const createdAt = normalizeDiagnosticTimestampMs(
    row.createdAt ?? row.created_at ?? observedAt,
  );
  const updatedAt = normalizeDiagnosticTimestampMs(
    row.updatedAt ?? row.updated_at ?? createdAt,
  );
  return deepFreeze({
    publicationEpoch: publicationEpoch ?? protocolSnapshot.publicationEpoch,
    sourceSnapshotVersion: Number.isFinite(sourceSnapshotVersion) ?
      sourceSnapshotVersion :
      protocolSnapshot.sourceSnapshotVersion,
    status: protocolSnapshot.publicationStatus,
    publicationObservationState: protocolSnapshot.publicationObservationState,
    publishedActiveNodeIdsPresent:
      protocolSnapshot.publishedActiveNodeIdsPresent,
    publishedActiveNodeIds: protocolSnapshot.publishedActiveNodeIds,
    pendingCandidateNodeIds: protocolSnapshot.pendingCandidateNodeIds,
    requiredAckNodeIds: protocolSnapshot.requiredAckNodeIds,
    acknowledgedNodeIds: protocolSnapshot.acknowledgedNodeIds,
    priorityPartitionSummary: protocolSnapshot.priorityPartitionSummary,
    membershipLifecycleSummary: protocolSnapshot.membershipLifecycleSummary,
    projectedServingNodeIds: protocolSnapshot.projectedServingNodeIds,
    locallyEligibleNodeIds: protocolSnapshot.locallyEligibleNodeIds,
    recoveryEligibleIncludedNodeIds:
      protocolSnapshot.recoveryEligibleIncludedNodeIds,
    recoveryActiveNodeIds: protocolSnapshot.recoveryActiveNodeIds,
    recoveryActiveNodeSource: protocolSnapshot.recoveryActiveNodeSource,
    missingPublishedRecoveryActiveNodeIds:
      protocolSnapshot.missingPublishedRecoveryActiveNodeIds,
    participationByNodeId: protocolSnapshot.participationByNodeId,
    participationStateCounts: protocolSnapshot.participationStateCounts,
    recoveryProtocolState: protocolSnapshot.recoveryProtocolState,
    priorityRecoveryReasonCodes: protocolSnapshot.priorityRecoveryReasonCodes,
    publicationRecoveryGate: protocolSnapshot.publicationRecoveryGate,
    publicationBoundaryOutcome: protocolSnapshot.publicationBoundaryOutcome,
    createdAt,
    updatedAt,
  });
}

function buildMembershipPublicationProtocolInput(service, context) {
  const memo = service.membershipPublicationDiagnosticsMemo;
  const reuseOwnedInput = memo && memo.diagnostics &&
    memo.diagnostics === context.membershipPublication &&
    Object.isFrozen(memo.diagnostics) &&
    memo.diagnostics.publishedActiveNodeIds.includes(context.nodeId);
  if (!reuseOwnedInput) {
    return buildPublicationRecoveryProtocolSnapshot(context.membershipPublication,
      {targetNodeId: context.nodeId});
  }
  // Representation reuse shares the diagnostics lifetime and its finite
  // published domain. This input never skips the normalizer below: only the
  // existing identity owner can admit a current, verified projection.
  if (!memo.protocolSnapshotsByNodeId) memo.protocolSnapshotsByNodeId = new Map();
  if (!memo.protocolSnapshotsByNodeId.has(context.nodeId)) {
    memo.protocolSnapshotsByNodeId.set(context.nodeId,
      deepFreeze(buildPublicationRecoveryProtocolSnapshot(
        context.membershipPublication,
        {targetNodeId: context.nodeId},
      )));
  }
  return memo.protocolSnapshotsByNodeId.get(context.nodeId);
}

function buildMembershipPublicationPlanningSnapshot(service, context = {}) {
  const protocolSnapshot = service.buildMembershipPublicationProtocolInput(context);
  if (!protocolSnapshot) {
    return null;
  }
  return service.normalizeMembershipPublicationPlanningSnapshot(
    protocolSnapshot,
  );
}

export {
  hasMembershipPublicationRecoveryGateEvidence,
  buildRetainedPriorityRecoveryPlanningGate,
  normalizeMembershipPublicationPlanningSnapshot,
  isReadinessPlanningMemoWithinStaleGrace,
  readLatestMembershipPublicationEpochStatusProbe,
  buildMembershipPublicationPlanningMemoKeyComponent,
  readMembershipPublicationPlanningMemoVersionKey,
  readPlanningProjectionMemoIdentity,
  membershipPublicationPlanningMemoVersionKeyMatches,
  readPlanningProjectionSourceGeneration,
  resolveMemoizedPriorityRecoveryPlanningProjectionSync,
  getPriorityRecoveryPlanningAnswerSync,
  getPriorityRecoveryPlanningSnapshotBestEffort,
  getPriorityRecoveryPlanningAnswerForOwnerRead,
  getPriorityRecoveryPlanningAnswerForOwnerReadSync,
  getCurrentPublishedMembershipEpochSync,
  buildMembershipPublicationDiagnostics,
  buildMembershipPublicationProtocolInput,
  buildMembershipPublicationPlanningSnapshot,
};

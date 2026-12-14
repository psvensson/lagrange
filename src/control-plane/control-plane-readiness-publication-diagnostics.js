/**
 * Owner contract:
 * Owner: ControlPlaneReadinessService publication-diagnostics tier owns the
 * membership-publication diagnostics and planning-snapshot read surface.
 * Inputs: membership publication owner reads, heartbeat publication diagnostics.
 * Canonical output: publication diagnostics, publication story, planning snapshots.
 * Prohibited fallbacks: no direct publication reads that bypass owner read modes.
 * Primary tests: test/control-plane/control-plane-readiness-service.test.js.
 */
import {isDeepStrictEqual} from 'node:util';
import {CONTROL_PLANE_READINESS_SERVICE_SHARED} from './control-plane-readiness-service-shared.js';
import {readWiredCollaborator} from './control-plane-readiness-collaborators.js';
import {
  CONTROL_PLANE_READINESS_COLLABORATOR as COLLABORATOR,
  CONTROL_PLANE_READINESS_COLLABORATOR_UNWIRED as UNWIRED,
} from './control-plane-readiness-constants.js';
import {
  readMembershipPlanningDerivationVersionKey as
  readPlanningVersionKeyForCache,
} from './membership-planning-version-key.js';
import {
  snapshotProjectionReadinessPublicationMemoStamp,
} from './projection-readiness-evidence-generation.js';
import {planningIdentitiesEqual} from
  './readiness-planning-semantic-generation.js';

const {
  MEMBERSHIP_PUBLICATION_READ_LANE,
  MEMBERSHIP_PUBLICATION_READ_SCOPE,
  buildControlPlanePublicationStory,
  resolveMembershipPublicationReadLane,
  resolveMembershipPublicationReadScope,
} = CONTROL_PLANE_READINESS_SERVICE_SHARED;

function planningMemoCurrencyEquals(left, right) {
  if ((left && typeof left === 'object') ||
      (right && typeof right === 'object')) {
    return planningIdentitiesEqual(left, right);
  }
  return left === right;
}

// Named empty-state for the memoized async candidate derivation: the
// service produced no usable candidate, so the caller must fall through to
// the diagnostics-derived planning snapshot instead of trusting the memo.
const ASYNC_PLANNING_DERIVATION_UNAVAILABLE = Object.freeze({
  planningCandidateUnavailable: true,
});

function isMemoizableMembershipPublicationDiagnosticsRead(service, readOptions) {
  return resolveMembershipPublicationReadLane(readOptions?.lane) ===
      MEMBERSHIP_PUBLICATION_READ_LANE.DIAGNOSTICS &&
    resolveMembershipPublicationReadScope(readOptions?.scope) ===
      MEMBERSHIP_PUBLICATION_READ_SCOPE.CLUSTER &&
    readWiredCollaborator(service, COLLABORATOR.MEMBERSHIP_PUBLICATION) !==
      UNWIRED;
}

const PUBLICATION_DIAGNOSTICS_MEMO_MISS = Object.freeze({
  publicationDiagnosticsMemoHit: false,
});

function lookupMatchingPublicationDiagnosticsMemo(memo, memoStamp, row) {
  if (!memo || memo.memoStamp !== memoStamp || memo.hasRow !== true) {
    return PUBLICATION_DIAGNOSTICS_MEMO_MISS;
  }
  return isDeepStrictEqual(memo.row, row) ?
    memo.diagnostics :
    PUBLICATION_DIAGNOSTICS_MEMO_MISS;
}

async function getMembershipPublicationDiagnostics(
  service,
  nodeId,
  observedAt,
  readOptions = {},
) {
  if (readWiredCollaborator(service, COLLABORATOR.MEMBERSHIP_PUBLICATION) ===
      UNWIRED) {
    return null;
  }
  const memoizableRead =
    isMemoizableMembershipPublicationDiagnosticsRead(service, readOptions);
  const stampBefore = memoizableRead ?
    snapshotProjectionReadinessPublicationMemoStamp(service.systemTableCache) :
    null;
  const row = await service.getLatestMembershipPublicationRow(
    nodeId,
    readOptions,
  );
  const stampAfter = memoizableRead ?
    snapshotProjectionReadinessPublicationMemoStamp(service.systemTableCache) :
    null;
  if (memoizableRead) {
    const syncHit = lookupMatchingPublicationDiagnosticsMemo(
      service.membershipPublicationDiagnosticsMemo, stampAfter, row,
    );
    if (syncHit !== PUBLICATION_DIAGNOSTICS_MEMO_MISS) return syncHit;
    const asyncHit = lookupMatchingPublicationDiagnosticsMemo(
      service.asyncMembershipPublicationDiagnosticsMemo, stampAfter, row,
    );
    if (asyncHit !== PUBLICATION_DIAGNOSTICS_MEMO_MISS) return asyncHit;
  }
  const diagnostics = service.buildMembershipPublicationDiagnostics(row, observedAt);
  if (memoizableRead && stampBefore === stampAfter) {
    service.asyncMembershipPublicationDiagnosticsMemo = {
      memoStamp: stampAfter,
      hasRow: true,
      row,
      diagnostics,
    };
  }
  return diagnostics;
}

function getMembershipPublicationDiagnosticsSync(
  service,
  nodeId,
  observedAt,
  readOptions = {},
) {
  const memoizableRead =
    isMemoizableMembershipPublicationDiagnosticsRead(service, readOptions);
  const memoStamp = memoizableRead ?
    snapshotProjectionReadinessPublicationMemoStamp(service.systemTableCache) :
    null;
  if (memoizableRead && service.membershipPublicationDiagnosticsMemo &&
      service.membershipPublicationDiagnosticsMemo.memoStamp === memoStamp) {
    return service.membershipPublicationDiagnosticsMemo.diagnostics;
  }
  const row = service.getLatestMembershipPublicationRowSync(nodeId, readOptions);
  const diagnostics = service.buildMembershipPublicationDiagnostics(
    row,
    observedAt,
  );
  if (memoizableRead) {
    service.membershipPublicationDiagnosticsMemo = {
      memoStamp,
      hasRow: true,
      row,
      diagnostics,
    };
  }
  return diagnostics;
}

async function getControlPlanePublicationStory(service, nodeId, observedAt, readOptions = {}) {
  const metadataPublication = service.getPublicationDiagnostics(observedAt);
  const membershipPublication =
    await service.getMembershipPublicationDiagnostics(
      nodeId,
      observedAt,
      readOptions,
    );
  return buildControlPlanePublicationStory({
    observedAt,
    nodeId,
    metadataPublication,
    nodeStatePublication: service.getHeartbeatPublicationDiagnostics(),
    nodeStatePublicationMode: service.getHeartbeatPublicationMode(),
    membershipPublication,
  });
}

function getControlPlanePublicationStorySync(service, nodeId, observedAt, readOptions = {}) {
  const metadataPublication = service.getPublicationDiagnostics(observedAt);
  const membershipPublication = service.getMembershipPublicationDiagnosticsSync(
    nodeId,
    observedAt,
    readOptions,
  );
  return buildControlPlanePublicationStory({
    observedAt,
    nodeId,
    metadataPublication,
    nodeStatePublication: service.getHeartbeatPublicationDiagnostics(),
    nodeStatePublicationMode: service.getHeartbeatPublicationMode(),
    membershipPublication,
  });
}

// The async candidate derivation is called once per owner read during
// formation planning — call count scales with the in-flight operation
// ledger, profiled at ~8 percent of seed CPU alongside the synchronous
// sweep. Memoized on the same source-table version key as the sync
// derivation (separate memo slot: the async derivation may take owner
// read paths the sync variant cannot, so the two never cross-serve); the
// in-flight promise is shared so concurrent callers in one sweep collapse
// to one derivation, and a rejected derivation clears the slot so the
// next caller retries.
async function getMembershipPublicationPlanningSnapshot(service, nodeId, observedAt) {
  const publicationService =
    readWiredCollaborator(service, COLLABORATOR.MEMBERSHIP_PUBLICATION);
  if (publicationService !== UNWIRED) {
    const publisherNodeId = nodeId || service.nodeId;
    const versionKey = service.readMembershipPlanningDerivationMemoCurrency(
      publisherNodeId,
      observedAt,
    );
    // Per-publisher slots: the live seed alternates planning reads across
    // all five nodes (per-node readiness evaluations), and a single slot
    // thrashed on every alternation — each miss minting a fresh snapshot
    // identity that defeated every downstream identity memo (round-6
    // census). Bounded by cluster node count.
    if (!service.membershipPlanningSnapshotAsyncMemoByPublisher) {
      service.membershipPlanningSnapshotAsyncMemoByPublisher = new Map();
    }
    const memo =
      service.membershipPlanningSnapshotAsyncMemoByPublisher.get(
        publisherNodeId,
      );
    let derivation;
    if (versionKey !== null && memo && planningMemoCurrencyEquals(
      memo.versionKey,
      versionKey,
    )) {
      derivation = memo.promise;
    } else {
      derivation = (async () => {
        const candidate = await publicationService.deriveClusterMembershipCandidate({
          deferNestedPriorityRecoveryPlanning: true,
          publisherNodeId,
          nowMs: observedAt,
        });
        if (candidate && typeof candidate === 'object') {
          return Object.freeze(
            service.normalizeMembershipPublicationPlanningSnapshot(candidate),
          );
        }
        return ASYNC_PLANNING_DERIVATION_UNAVAILABLE;
      })();
      if (versionKey !== null) {
        const entry = {versionKey, promise: derivation};
        service.membershipPlanningSnapshotAsyncMemoByPublisher.set(
          publisherNodeId,
          entry,
        );
        derivation.catch(() => {
          if (
            service.membershipPlanningSnapshotAsyncMemoByPublisher
              .get(publisherNodeId) === entry
          ) {
            service.membershipPlanningSnapshotAsyncMemoByPublisher.delete(
              publisherNodeId,
            );
          }
        });
      }
    }
    const snapshot = await derivation;
    if (snapshot !== ASYNC_PLANNING_DERIVATION_UNAVAILABLE) {
      return snapshot;
    }
  }
  const membershipPublication =
    await service.getMembershipPublicationDiagnostics(nodeId, observedAt, {
      lane: MEMBERSHIP_PUBLICATION_READ_LANE.PLANNING,
      scope: MEMBERSHIP_PUBLICATION_READ_SCOPE.CLUSTER,
    });
  return service.buildMembershipPublicationPlanningSnapshot({
    nodeId,
    observedAt,
    membershipPublication,
  });
}

// The full candidate derivation re-reads five system tables, rebuilds the
// priority-partition summary over every partition, and rebuilds recovery
// closure evidence — profiled at half of all seed CPU during formation
// planning sweeps that call it once per entity plus dozens of times per
// priority entity in one synchronous burst. Memoized on the source-table
// mutation versions (heartbeat writes bound staleness at the heartbeat
// interval, the same bound the CL-019 diagnostics memo accepted); any
// relevant table write invalidates.
function readMembershipPlanningDerivationVersionKey(service, observedAt) {
  // The refresh floor is measured on the service's clock when the caller
  // passes none.
  return readPlanningVersionKeyForCache(service.systemTableCache,
    Number.isFinite(observedAt) ? observedAt : service.now());
}

function readMembershipPlanningDerivationMemoCurrency(service, nodeId, observedAt) {
  const currentIdentity = typeof nodeId === 'string' ?
    service.readCurrentPlanningProjectionIdentity(nodeId) :
    null;
  return currentIdentity ??
    service.readMembershipPlanningDerivationVersionKey(observedAt);
}

/**
 * Derive the raw membership-publication planning snapshot: the input of the
 * memoized priority-recovery planning projection, not a planning answer.
 *
 * @param {Object} service
 * @param {string|null} nodeId
 * @param {number|string|null} observedAt
 * @return {Object|null}
 */
function resolveMemoizedDerivedPlanningSnapshot(service, memo, rawCandidate) {
  if (rawCandidate) return memo.rawCandidate ?? memo.snapshot;
  if (!memo.snapshot && memo.rawCandidate) {
    memo.snapshot = Object.freeze(
      service.normalizeMembershipPublicationPlanningSnapshot(memo.rawCandidate),
    );
  }
  return memo.snapshot;
}

const SYNC_PLANNING_CANDIDATE_UNAVAILABLE = Object.freeze({
  planningCandidateUnavailable: true,
});

function derivePublicationServiceCandidateSnapshotSync(
  service,
  publicationService,
  publisherNodeId,
  observedAt,
  rawCandidate,
) {
  const versionKey = service.readMembershipPlanningDerivationMemoCurrency(
    publisherNodeId,
    observedAt,
  );
  if (!service.membershipPlanningSnapshotSyncMemoByPublisher) {
    service.membershipPlanningSnapshotSyncMemoByPublisher = new Map();
  }
  const memo =
    service.membershipPlanningSnapshotSyncMemoByPublisher.get(publisherNodeId);
  if (versionKey !== null && memo && planningMemoCurrencyEquals(
    memo.versionKey,
    versionKey,
  )) {
    return resolveMemoizedDerivedPlanningSnapshot(service, memo, rawCandidate);
  }
  const candidate = publicationService.deriveClusterMembershipCandidateSync({
    deferNestedPriorityRecoveryPlanning: true,
    publisherNodeId,
    nowMs: observedAt,
  });
  if (!candidate || typeof candidate !== 'object') {
    return SYNC_PLANNING_CANDIDATE_UNAVAILABLE;
  }
  const snapshot = rawCandidate ? null : Object.freeze(
    service.normalizeMembershipPublicationPlanningSnapshot(candidate),
  );
  if (versionKey !== null) {
    service.membershipPlanningSnapshotSyncMemoByPublisher.set(
      publisherNodeId,
      {versionKey, rawCandidate: candidate, snapshot},
    );
  }
  return rawCandidate ? candidate : snapshot;
}

function deriveMembershipPublicationPlanningSnapshotSync(
  service,
  nodeId,
  observedAt,
  options = {},
) {
  const rawCandidate = options?.rawCandidate === true;
  const publicationService =
    readWiredCollaborator(service, COLLABORATOR.MEMBERSHIP_PUBLICATION);
  if (publicationService !== UNWIRED) {
    const derived = derivePublicationServiceCandidateSnapshotSync(
      service,
      publicationService,
      nodeId || service.nodeId,
      observedAt,
      rawCandidate,
    );
    if (derived !== SYNC_PLANNING_CANDIDATE_UNAVAILABLE) return derived;
  }
  const membershipPublication = service.getMembershipPublicationDiagnosticsSync(
    nodeId,
    observedAt,
    {
      lane: MEMBERSHIP_PUBLICATION_READ_LANE.PLANNING,
      scope: MEMBERSHIP_PUBLICATION_READ_SCOPE.CLUSTER,
    },
  );
  const context = {nodeId, observedAt, membershipPublication};
  return rawCandidate ?
    service.buildMembershipPublicationProtocolInput(context) :
    service.buildMembershipPublicationPlanningSnapshot(context);
}


export {
  getMembershipPublicationDiagnostics,
  getMembershipPublicationDiagnosticsSync,
  getControlPlanePublicationStory,
  getControlPlanePublicationStorySync,
  getMembershipPublicationPlanningSnapshot,
  readMembershipPlanningDerivationVersionKey,
  readMembershipPlanningDerivationMemoCurrency,
  deriveMembershipPublicationPlanningSnapshotSync,
};

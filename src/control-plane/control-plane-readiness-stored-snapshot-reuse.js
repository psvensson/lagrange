import {CONTROL_PLANE_READINESS_SERVICE_SHARED} from
  './control-plane-readiness-service-shared.js';
import {isStoredNodeLivenessCurrent} from
  './control-plane-readiness-node-liveness-methods.js';
import {
  READINESS_PLANNING_OWNER_DEPENDENCIES,
} from './readiness-planning-version-contract.js';
import {
  captureCapacitySemanticMemoKey,
  captureLocalIncarnationFenceSignature,
  capturePositiveDecisionPublicationGuard,
  isDirectMembershipPublicationRowRecoveryActive,
} from './readiness-planning-publication-contract.js';
import {
  withIsolatedPriorityRecoveryPlanningCallFacts,
} from './priority-recovery-planning-answer-origin.js';

const {
  COLUMN,
  TABLES,
  compareNodeHeartbeatWatermarks,
  normalizeIsoTimestamp,
} = CONTROL_PLANE_READINESS_SERVICE_SHARED;
const stringConstructor = String;
const OWNER_DEP_KEY_SEPARATOR = ':';
const DIRECT_PUBLICATION_STAMP_FIELDS = Object.freeze([
  'cache',
  'cacheGeneration',
  'membershipOwner',
  'membershipOwnerGeneration',
  'buildOptionsKey',
  'nodeRow',
  'pubVersion',
  'endpointsVersion',
  'nodePlanningGeneration',
  'transportTopologyGeneration',
  'recoveryEpochRevision',
  'ownerDepsKey',
  'publicationMode',
  'publicationGuard',
  'incarnationFenceKey',
  'capacityKey',
  'activeRetainedRecoverySnapshot',
]);

const DIRECT_PUBLICATION_MEMO_UNAVAILABLE = Object.freeze({available: false});
const DIRECT_PUBLICATION_RETENTION_UNUSED = Symbol(
  'direct-publication-retention-unused',
);

function readDirectPublicationCacheVersions(cache) {
  const pubVersion = cache?.getTableMutationVersion?.(
    TABLES.CONTROL_PLANE_PUBLICATIONS,
  );
  const endpointsVersion = cache?.getTableMutationVersion?.(
    TABLES.NODE_ENDPOINTS,
  );
  if (pubVersion === undefined || endpointsVersion === undefined) {
    return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  }
  return {available: true, pubVersion, endpointsVersion};
}

function readDirectPublicationOwnerToken(service, owner, nodeId, observedAtMs) {
  const identity = service.readCurrentPlanningProjectionIdentity?.(
    nodeId,
    observedAtMs,
  );
  if (!identity) return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  const token = owner.captureToken();
  if (
    !token ||
    token.transportTopologyValid === false ||
    token.generationSaturated
  ) {
    return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  }
  return {available: true, identity, token};
}

function formatOwnerDependencyGenerationsKey(token) {
  const deps = token.ownerDependencyGenerations || {};
  return READINESS_PLANNING_OWNER_DEPENDENCIES
    .map((depName) => deps[depName] ?? 0)
    .join(OWNER_DEP_KEY_SEPARATOR);
}

function formatDirectPublicationModeKey(service, observedAtMs) {
  const publication =
    service.getPublicationDiagnostics(normalizeIsoTimestamp(observedAtMs));
  return `${publication?.currentMode ?? ''}:${publication?.reasonCode ?? ''}`;
}

function captureDirectPublicationReadinessStamp(
  service,
  nodeId,
  observedAtMs,
  options,
) {
  const owner = service.readinessPlanningSnapshotOwner;
  if (!owner || owner.stopped) return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  const cache = service.systemTableCache;
  const versions = readDirectPublicationCacheVersions(cache);
  if (!versions.available) return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  const ownerState = readDirectPublicationOwnerToken(
    service,
    owner,
    nodeId,
    observedAtMs,
  );
  if (!ownerState.available) return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  const capacityStamp = captureCapacitySemanticMemoKey(
    service,
    owner,
    nodeId,
    observedAtMs,
  );
  if (!capacityStamp.available) return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  const {identity, token} = ownerState;
  return {
    available: true,
    stamp: {
      cache,
      cacheGeneration: owner.cacheGeneration,
      membershipOwner: service.membershipPublicationService,
      membershipOwnerGeneration: owner.membershipOwnerGeneration,
      buildOptionsKey: service.buildReadinessEvaluationKey(nodeId, options),
      nodeRow: service.getNodeRow(nodeId),
      pubVersion: versions.pubVersion,
      endpointsVersion: versions.endpointsVersion,
      nodePlanningGeneration: identity.nodePlanningGeneration ?? 0,
      transportTopologyGeneration: token.transportTopologyGeneration,
      recoveryEpochRevision: owner.recoveryEpochRevision,
      ownerDepsKey: formatOwnerDependencyGenerationsKey(token),
      publicationMode: formatDirectPublicationModeKey(service, observedAtMs),
      publicationGuard: capturePositiveDecisionPublicationGuard(
        service,
        nodeId,
      ),
      incarnationFenceKey: captureLocalIncarnationFenceSignature(service),
      capacityKey: capacityStamp.key,
      activeRetainedRecoverySnapshot:
        isDirectMembershipPublicationRowRecoveryActive(
          service,
          nodeId,
          observedAtMs,
        ) ?
          DIRECT_PUBLICATION_RETENTION_UNUSED :
          service.getActivePriorityRecoveryPlanningSnapshot(
            nodeId,
            observedAtMs,
          ),
    },
  };
}

function directPublicationReadinessStampsEqual(left, right) {
  if (!left || !right) return false;
  return DIRECT_PUBLICATION_STAMP_FIELDS.every(
    (field) => left[field] === right[field],
  );
}

function isDirectPublicationMemoSnapshotFresh(
  service,
  nodeId,
  snapshot,
  observedAtMs,
) {
  if (service.hasStoredSnapshotLocalQueryTransportDrift?.(nodeId, snapshot)) {
    return false;
  }
  return isStoredNodeLivenessCurrent(service, snapshot, observedAtMs);
}

function readMemoizedDirectPublicationReadinessSync(
  service,
  nodeId,
  observedAtMs,
  maxCachedAgeMs,
  stampResult,
) {
  if (!stampResult.available || !service.directPublicationReadinessMemoByNodeId) {
    return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  }
  const entry = service.directPublicationReadinessMemoByNodeId.get(nodeId);
  if (!entry || observedAtMs - entry.capturedAtMs > maxCachedAgeMs) {
    return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  }
  if (!directPublicationReadinessStampsEqual(entry.stamp, stampResult.stamp)) {
    return DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
  }
  return isDirectPublicationMemoSnapshotFresh(
    service,
    nodeId,
    entry.snapshot,
    observedAtMs,
  ) ?
    {available: true, snapshot: entry.snapshot} :
    DIRECT_PUBLICATION_MEMO_UNAVAILABLE;
}

const controlPlaneReadinessStoredSnapshotReuseMethods = {
  /**
   * Reuse a stored evaluation only while its row, service revision, transport,
   * and invalidation witnesses still agree with the live read model.
   * @param {string} nodeId
   * @param {Object|null} nodeRow
   * @param {Object|null} publication
   * @param {Object|null} membershipPublication
   * @return {Object|null}
   * @private
   */
  getFresherStoredReadinessSnapshot(
    nodeId,
    nodeRow,
    publication,
    membershipPublication,
  ) {
    const candidate = this.getStoredReadinessSnapshotReuseCandidate(
      nodeId,
    );
    if (!candidate) {
      return null;
    }
    if (
      !this.isStoredReadinessServicesVersionCurrent(nodeId) ||
      this.hasStoredSnapshotLocalQueryTransportDrift(
        nodeId,
        candidate.snapshot,
      ) ||
      !this.isStoredReadinessWatermarkReusable(
        nodeId,
        nodeRow,
        candidate,
      )
    ) {
      return null;
    }
    const storedSnapshot = candidate.snapshot;
    return Object.freeze({
      ...storedSnapshot,
      publication:
        publication && typeof publication === 'object' ?
          Object.freeze({...publication}) :
          storedSnapshot.publication ?? null,
      membershipPublication:
        membershipPublication && typeof membershipPublication === 'object' ?
          Object.freeze({...membershipPublication}) :
          storedSnapshot.membershipPublication ?? null,
      recentTransitions: this.getReadinessTransitionHistory(nodeId),
    });
  },

  getStoredReadinessSnapshotReuseCandidate(nodeId) {
    const snapshot = this.lastReadinessSnapshotByNodeId.get(nodeId) || null;
    const capturedAtMs =
      this.lastReadinessSnapshotAtMsByNodeId.get(nodeId) || null;
    // A missing node row must not forbid reuse: the sealed pre-cutover
    // contract bridges a lagged or deleted row from the stored snapshot
    // while freshness, services-version, transport, and independent
    // invalidation witnesses still hold (the bulk-readiness lagged-row
    // reuse case). Watermark arbitration below is row-relative and runs
    // only when a row exists.
    return snapshot &&
      this.isStoredReadinessSnapshotFresh(snapshot, capturedAtMs) ?
      {snapshot, capturedAtMs} :
      null;
  },

  isStoredReadinessServicesVersionCurrent(nodeId) {
    const storedVersion =
      this.lastReadinessSnapshotServicesVersionByNodeId?.get(nodeId);
    return !Number.isFinite(storedVersion) ||
      storedVersion === this.getServicesTableMutationVersionForSnapshotReuse();
  },

  // A cluster-wide invalidation is a real semantic change (for example a
  // genuine node removal or option drift): it must fail closed even when
  // the node row is missing, because the missing row is itself part of
  // that change. Only a per-node cache-lag invalidation may be bridged
  // from the stored snapshot while its independent witness still holds.
  isClusterInvalidatedMissingRowReuse(
    nodeId,
    nodeRow,
    candidate,
    clusterInvalidatedAtMs,
  ) {
    return !nodeRow &&
      clusterInvalidatedAtMs >= candidate.capturedAtMs &&
      this.isReadinessSnapshotInvalidated(nodeId, candidate.capturedAtMs);
  },

  isStoredReadinessWatermarkReusable(nodeId, nodeRow, candidate) {
    const storedWatermark =
      this.buildStoredReadinessSnapshotWatermark(candidate.snapshot);
    if (!storedWatermark) {
      return false;
    }
    // Row-relative watermark arbitration runs only when a row exists; a
    // lagged or deleted row cannot refute the stored snapshot (sealed
    // pre-cutover contract), and independent invalidation is still checked
    // below either way.
    const comparison = nodeRow ?
      compareNodeHeartbeatWatermarks(nodeRow, storedWatermark) :
      null;
    if (comparison !== null && comparison < 0) {
      return false;
    }
    const invalidation = this.lastReadinessSnapshotInvalidatedAtMsByNodeId
      .get(nodeId);
    const clusterInvalidatedAtMs =
      Number(this.lastReadinessSnapshotClusterInvalidatedAtMs) || 0;
    if (this.isClusterInvalidatedMissingRowReuse(
      nodeId,
      nodeRow,
      candidate,
      clusterInvalidatedAtMs,
    )) {
      return false;
    }
    const independentInvalidatedAtMs = Math.max(
      Number(invalidation?.independentAtMs) || 0,
      clusterInvalidatedAtMs,
    );
    const invalidationApplies = comparison === 0 ||
      independentInvalidatedAtMs >= candidate.capturedAtMs;
    return !invalidationApplies ||
      !this.isReadinessSnapshotInvalidated(nodeId, candidate.capturedAtMs);
  },

  /**
   * Invalidate the stored readiness snapshots and publication memos one
   * delivered cache change refutes (the deferred channel's duty).
   * @param {string} tableName
   * @param {Object|null} record
   * @private
   */
  invalidateReadinessSnapshotsForCacheChange(tableName, record) {
    if (
      tableName === TABLES.CONTROL_PLANE_PUBLICATIONS ||
      tableName === TABLES.NODES ||
      tableName === TABLES.SERVICES ||
      tableName === TABLES.PARTITIONS
    ) {
      this.membershipPublicationPlanningSourceRevision += 1;
    }
    if (tableName === TABLES.CONTROL_PLANE_PUBLICATIONS) {
      // CL-019: publication content feeds the memoized membership-publication
      // diagnostics AND the publication-derived dimensions baked into every
      // stored readiness snapshot. Publication rows carry publication_id, not
      // node_id, so this invalidates cluster-wide.
      this.membershipPublicationDiagnosticsMemo = null;
      this.asyncMembershipPublicationDiagnosticsMemo = null;
      this.lastReadinessSnapshotClusterInvalidatedAtMs = this.now();
      return;
    }
    if (tableName === TABLES.NODES || tableName === TABLES.SERVICES) {
      this.invalidateNodeReadinessSnapshot(tableName, record);
    }
  },

  /**
   * Stamp the per-node invalidation one delivered nodes or services change
   * carries; a services change is also an independent invalidation.
   * @param {string} tableName
   * @param {Object|null} record
   * @private
   */
  invalidateNodeReadinessSnapshot(tableName, record) {
    const nodeId = stringConstructor(
      record?.[COLUMN.NODE_ID] ?? record?.node_id ?? '',
    );
    if (!nodeId) {
      return;
    }
    const nowMs = this.now();
    const previous =
      this.lastReadinessSnapshotInvalidatedAtMsByNodeId.get(nodeId);
    this.lastReadinessSnapshotInvalidatedAtMsByNodeId.set(nodeId, {
      atMs: nowMs,
      independentAtMs: tableName === TABLES.SERVICES ?
        nowMs : Number(previous?.independentAtMs) || 0,
    });
  },

  getReusableNodeReadinessSnapshotSync(nodeId) {
    const observedAt = normalizeIsoTimestamp(this.now());
    return this.getFresherStoredReadinessSnapshot(
      nodeId,
      this.getNodeRow(nodeId),
      this.getPublicationDiagnostics(observedAt),
      this.getMembershipPublicationDiagnosticsSync(nodeId, observedAt),
    );
  },

  buildAndStoreMissingNodeReadinessSnapshot(context = {}) {
    const {
      nodeId,
      observedAt,
      publication,
      membershipPublication,
      persistSnapshot,
      buildStartedAtMs,
      options,
    } = context;
    const missingReadiness = this.buildMissingNodeReadiness(
      nodeId,
      observedAt,
      publication,
      membershipPublication,
    );
    const recentTransitions = persistSnapshot ?
      this.recordReadinessTransition({
        nodeId,
        observedAt,
        publication,
        membershipPublication,
        nodeEvidence: null,
        dimensions: missingReadiness.dimensions,
        reasons: missingReadiness.reasons,
        runtimeAuthority: missingReadiness.runtimeAuthority,
        priorityControlPlaneRecovery:
          missingReadiness.priorityControlPlaneRecovery,
        projectionReadinessContract:
          missingReadiness.projectionReadinessContract,
      }) :
      this.getReadinessTransitionHistory(nodeId);
    const snapshot = Object.freeze({...missingReadiness, recentTransitions});
    if (persistSnapshot) {
      this.storeReadinessSnapshot(
        nodeId,
        snapshot,
        buildStartedAtMs,
        options,
      );
    }
    return snapshot;
  },

  resolveDirectPublicationReadinessSync(nodeId, maxCachedAgeMs, options) {
    const observedAtMs = this.now();
    const stampResult = captureDirectPublicationReadinessStamp(
      this,
      nodeId,
      observedAtMs,
      options,
    );
    const memoized = readMemoizedDirectPublicationReadinessSync(
      this,
      nodeId,
      observedAtMs,
      maxCachedAgeMs,
      stampResult,
    );
    if (memoized.available) return memoized.snapshot;
    const currentSnapshot = withIsolatedPriorityRecoveryPlanningCallFacts(
      this,
      nodeId || this.nodeId,
      () => this.buildNodeReadinessSyncCurrent(nodeId, options),
    );
    if (currentSnapshot && stampResult.available) {
      if (!this.directPublicationReadinessMemoByNodeId) {
        this.directPublicationReadinessMemoByNodeId = new Map();
      }
      this.directPublicationReadinessMemoByNodeId.set(nodeId, {
        capturedAtMs: observedAtMs,
        snapshot: currentSnapshot,
        stamp: stampResult.stamp,
      });
    }
    return currentSnapshot;
  },
};

function installControlPlaneReadinessStoredSnapshotReuseMethods(prototype) {
  Object.defineProperties(
    prototype,
    Object.fromEntries(
      Object.entries(controlPlaneReadinessStoredSnapshotReuseMethods).map(
        ([name, value]) => [
          name,
          {configurable: true, value, writable: true},
        ],
      ),
    ),
  );
}

export {installControlPlaneReadinessStoredSnapshotReuseMethods};

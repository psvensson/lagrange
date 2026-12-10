import {types} from 'node:util';
import {COLUMN, STATE, TABLES} from '../constants/index.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {readWiredCollaborator} from './control-plane-readiness-collaborators.js';
import {
  CONTROL_PLANE_READINESS_COLLABORATOR as COLLABORATOR,
  CONTROL_PLANE_READINESS_COLLABORATOR_UNWIRED as UNWIRED,
} from './control-plane-readiness-constants.js';
import {NodeLivenessSemanticProjectionOwner} from
  './node-liveness-semantic-projection-owner.js';
import {copyStrictOwnDataRecord} from '../utils/strict-own-data.js';
import {compareNodeHeartbeatWatermarks} from
  '../node/node-readiness-policy.js';

const arrayPrototypeIncludes = Function.call.bind(Array.prototype.includes);
const objectDefineProperties = Object.defineProperties;
const objectEntries = Object.entries;
const objectFromEntries = Object.fromEntries;
const objectFreeze = Object.freeze;
const objectIsFrozen = Object.isFrozen;
const isProxy = types.isProxy.bind(types);
const MAX_NODE_LIVENESS_SOURCE_EVIDENCE_CACHE_ENTRIES = 256;

const CONNECTED_TRANSPORT_STATE = String(STATE.CONNECTED).toLowerCase();
const NODE_LIVENESS_TRANSPORT_EVENTS = objectFreeze([
  TRANSPORT_EVENT.CONNECTION_ESTABLISHED,
  TRANSPORT_EVENT.CONNECTION_CLOSED,
  TRANSPORT_EVENT.NODE_CONNECTED,
]);

const LIVENESS_SOURCE_TABLES = objectFreeze([
  TABLES.NODES,
  TABLES.SERVICES,
  TABLES.NODE_ENDPOINTS,
]);

function matchesCachedLivenessReporter(cached, reporter) {
  return cached.localReporterConsecutiveFailures ===
      reporter?.consecutiveFailures &&
    cached.localReporterLastFailureAtMs === reporter?.lastFailureAtMs &&
    cached.localReporterLastFailureStage === reporter?.lastFailureStage &&
    cached.localReporterLastSuccessAtMs === reporter?.lastSuccessAtMs &&
    cached.localReporterPublicationPath === reporter?.publicationPath;
}

function matchesCachedLivenessEvidence(
  cached, nodeRow, transport, reporter, routerTransportConnected,
) {
  return Boolean(cached) &&
    cached.nodeRow === nodeRow &&
    cached.rowConnectionState === transport.rowState &&
    cached.routerConnectionState === transport.routerState &&
    cached.routerTransportConnected === routerTransportConnected &&
    cached.transportConnected === transport.connected &&
    matchesCachedLivenessReporter(cached, reporter);
}

function resolveLivenessEvidenceCacheKey(nodeId, nodeRow) {
  if (typeof nodeId !== 'string' || nodeId.length === 0) return null;
  if (nodeRow === null || nodeRow === undefined) return nodeId;
  if (typeof nodeRow !== 'object' || isProxy(nodeRow)) return null;
  return objectIsFrozen(nodeRow) ? nodeId : null;
}

function createFrozenLivenessSourceEvidence(
  nodeRow, transport, reporter, routerTransportConnected,
) {
  return objectFreeze({
    localReporterConsecutiveFailures: reporter?.consecutiveFailures,
    localReporterLastFailureAtMs: reporter?.lastFailureAtMs,
    localReporterLastFailureStage: reporter?.lastFailureStage,
    localReporterLastSuccessAtMs: reporter?.lastSuccessAtMs,
    localReporterPublicationPath: reporter?.publicationPath,
    nodeRow,
    rowConnectionState: transport.rowState,
    routerConnectionState: transport.routerState,
    routerTransportConnected,
    transportConnected: transport.connected,
  });
}

function storeCachedLivenessSourceEvidence(service, cacheKey, evidence) {
  if (!cacheKey) return;
  let cache = service.nodeLivenessSourceEvidenceCacheByNodeId;
  if (!cache) {
    cache = new Map();
    service.nodeLivenessSourceEvidenceCacheByNodeId = cache;
  }
  if (!cache.has(cacheKey) && cache.size >= MAX_NODE_LIVENESS_SOURCE_EVIDENCE_CACHE_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(cacheKey, evidence);
}

const controlPlaneReadinessNodeLivenessMethods = {
  refreshNodeLivenessSourceSubscriptions() {
    unsubscribeNodeLivenessTransportSource(this);
    const router = readWiredCollaborator(this, COLLABORATOR.MESSAGE_ROUTER);
    if (router === UNWIRED) return;
    const listener = (event = {}) => {
      const nodeId = typeof event.nodeId === 'string' ? event.nodeId : '';
      if (nodeId) {
        this.nodeLivenessSemanticProjectionOwner
          ?.recordNodeSourceChange(nodeId);
      }
    };
    for (let index = 0; index < NODE_LIVENESS_TRANSPORT_EVENTS.length;
      index += 1) {
      router.on(NODE_LIVENESS_TRANSPORT_EVENTS[index], listener);
    }
    this.nodeLivenessTransportSource = router;
    this.nodeLivenessTransportSourceListener = listener;
  },

  shutdownNodeLivenessSemanticProjectionOwner() {
    unsubscribeNodeLivenessTransportSource(this);
    this.nodeLivenessSourceEvidenceCacheByNodeId?.clear();
    this.nodeLivenessSemanticProjectionOwner?.shutdown();
  },

  projectNodeLiveness(nodeId, nowMs = this.now()) {
    return this.nodeLivenessSemanticProjectionOwner?.projectNodeLiveness(
      nodeId,
      nowMs,
    ) || null;
  },

  buildNodeLivenessSourceEvidence(nodeId, nodeRow = this.getNodeRow(nodeId)) {
    const transport = this.getNodeTransportState(nodeId, nodeRow);
    const reporter = nodeId === this.nodeId ?
      this.getHeartbeatPublicationDiagnostics() : null;
    const routerTransportConnected =
      transport.routerState === CONNECTED_TRANSPORT_STATE;
    const cacheKey = resolveLivenessEvidenceCacheKey(nodeId, nodeRow);
    const cached = cacheKey ?
      this.nodeLivenessSourceEvidenceCacheByNodeId?.get(cacheKey) : null;
    if (matchesCachedLivenessEvidence(
      cached, nodeRow, transport, reporter, routerTransportConnected,
    )) {
      return cached;
    }
    const evidence = createFrozenLivenessSourceEvidence(
      nodeRow, transport, reporter, routerTransportConnected,
    );
    storeCachedLivenessSourceEvidence(this, cacheKey, evidence);
    return evidence;
  },

  projectNodeLivenessFromRow(nodeId, nodeRow, nowMs = this.now()) {
    return this.nodeLivenessSemanticProjectionOwner
      ?.projectNodeLivenessFromEvidence(
        nodeId,
        this.buildNodeLivenessSourceEvidence(nodeId, nodeRow),
        nowMs,
      ) || null;
  },

  getNodeLivenessGeneration(nodeId, nowMs = this.now()) {
    return this.nodeLivenessSemanticProjectionOwner
      ?.getNodeLivenessGeneration(nodeId, nowMs) || 0;
  },

  getNodeLivenessSemanticIdentity(nodeId, nowMs = this.now()) {
    return this.nodeLivenessSemanticProjectionOwner
      ?.getNodeLivenessSemanticIdentity(nodeId, nowMs) || null;
  },

  getNodeLivenessProjectionsSync(nodeRows = [], nowMs = this.now()) {
    return this.nodeLivenessSemanticProjectionOwner
      ?.getNodeLivenessProjections(nodeRows, nowMs) || objectFreeze({});
  },
};

function unsubscribeNodeLivenessTransportSource(service) {
  const router = service.nodeLivenessTransportSource;
  const listener = service.nodeLivenessTransportSourceListener;
  // The source is the router this service subscribed to: a wired router,
  // validated when it was wired.
  if (router && listener) {
    for (let index = 0; index < NODE_LIVENESS_TRANSPORT_EVENTS.length;
      index += 1) {
      router.off(NODE_LIVENESS_TRANSPORT_EVENTS[index], listener);
    }
  }
  service.nodeLivenessTransportSource = null;
  service.nodeLivenessTransportSourceListener = null;
}

function createNodeLivenessSemanticProjectionOwner(service, options = {}) {
  return options.nodeLivenessSemanticProjectionOwner ||
    new NodeLivenessSemanticProjectionOwner({
      localNodeId: service.nodeId,
      timeSource: service.timeSource,
      now: service.now,
      setTimeoutFn: service.setTimeoutFn,
      clearTimeoutFn: service.clearTimeoutFn,
      thresholds: {
        clusterMemberStaleHeartbeatMs:
          service.clusterMemberStaleHeartbeatMaxAgeMs,
        repairStaleHeartbeatMs:
          service.authoritativeReadinessRepairStaleHeartbeatMaxAgeMs,
      },
      readNodeEvidence: (nodeId) =>
        service.buildNodeLivenessSourceEvidence(nodeId),
    });
}

function installControlPlaneReadinessNodeLivenessMethods(prototype) {
  objectDefineProperties(
    prototype,
    objectFromEntries(
      objectEntries(controlPlaneReadinessNodeLivenessMethods)
        .map(([name, value]) => [name, {
          configurable: true,
          value,
          writable: true,
        }]),
    ),
  );
}

function buildStoredLivenessNodeRow(snapshot) {
  const evidence = snapshot.nodeEvidence || {};
  const nodeRow = {
    [COLUMN.NODE_ID]: snapshot.nodeId || null,
    [COLUMN.STATUS]: evidence.status,
    [COLUMN.CONNECTION_STATE]: evidence.rowConnectionState,
    [COLUMN.LAST_HEARTBEAT]: evidence.lastHeartbeat,
  };
  if (Number.isFinite(evidence.readyLeaseExpiresAt) ||
      evidence.readyLeaseExplicitlyCleared === true) {
    nodeRow[COLUMN.READY_LEASE_EXPIRES_AT] =
      evidence.readyLeaseExpiresAt;
  }
  return nodeRow;
}

function matchesStoredNodeLiveness(snapshot, current) {
  if (!current) return false;
  const evidence = snapshot.nodeEvidence || {};
  const dimensions = snapshot.dimensions || {};
  return evidence.readyNow === current.readyNow &&
    evidence.clusterMemberHeartbeatFreshness ===
      current.heartbeatFreshness.clusterMembership &&
    evidence.repairHeartbeatFreshness === current.repairFreshness.state &&
    evidence.derivationGraceActive === current.derivationGraceActive &&
    dimensions.clusterMemberHealthy ===
      current.clusterMembershipSemantics.healthy;
}

function shouldUseStoredLivenessRow(snapshot, storedRow, currentRow) {
  if (!currentRow) return false;
  const evidence = snapshot.nodeEvidence || {};
  const currentStatus = currentRow[COLUMN.STATUS];
  const currentConnection = currentRow[COLUMN.CONNECTION_STATE] ??
    currentRow.connection_state ?? null;
  if (currentStatus !== evidence.status ||
      currentConnection !== (evidence.rowConnectionState ?? null)) {
    return false;
  }
  return compareNodeHeartbeatWatermarks(currentRow, storedRow) > 0;
}

function isStoredNodeLivenessCurrent(service, snapshot, nowMs) {
  const owner = service.nodeLivenessSemanticProjectionOwner;
  if (!owner || !snapshot) return false;
  const storedRow = buildStoredLivenessNodeRow(snapshot);
  const currentRow = service.getNodeRow(snapshot.nodeId);
  const nodeRow = shouldUseStoredLivenessRow(
    snapshot,
    storedRow,
    currentRow,
  ) ? storedRow : currentRow;
  const current = owner.projectNodeLivenessFromEvidence(
    snapshot.nodeId || null,
    service.buildNodeLivenessSourceEvidence(snapshot.nodeId, nodeRow),
    nowMs,
  );
  return matchesStoredNodeLiveness(snapshot, current);
}

function recordNodeLivenessSourceChange(service, tableName, record) {
  if (!arrayPrototypeIncludes(LIVENESS_SOURCE_TABLES, tableName)) return;
  const source = copyStrictOwnDataRecord(record) || {};
  const candidateNodeId = source[COLUMN.NODE_ID] ?? source.node_id ?? '';
  const changedNodeId = typeof candidateNodeId === 'string' ?
    candidateNodeId : '';
  if (changedNodeId) {
    service.nodeLivenessSourceEvidenceCacheByNodeId?.delete(changedNodeId);
    service.nodeLivenessSemanticProjectionOwner
      ?.recordNodeSourceChange(changedNodeId);
    return;
  }
  service.nodeLivenessSourceEvidenceCacheByNodeId?.clear();
  service.nodeLivenessSemanticProjectionOwner?.recordAllSourceChanges();
}

export {
  createNodeLivenessSemanticProjectionOwner,
  installControlPlaneReadinessNodeLivenessMethods,
  isStoredNodeLivenessCurrent,
  recordNodeLivenessSourceChange,
};

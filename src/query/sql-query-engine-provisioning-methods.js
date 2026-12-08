import {createHash} from 'node:crypto';
import {RAFT_ROLE} from '../raft/constants.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_STR_FUNCTION = 'function';
const RENDEZVOUS_HASH_ALGORITHM = 'sha256';
const RENDEZVOUS_HASH_ENCODING = 'hex';
const RENDEZVOUS_KEY_SEPARATOR = '\u0000';

function rendezvousNodeScore(partitionId, nodeId) {
  return createHash(RENDEZVOUS_HASH_ALGORITHM)
    .update(`${partitionId}${RENDEZVOUS_KEY_SEPARATOR}${nodeId}`)
    .digest(RENDEZVOUS_HASH_ENCODING);
}

const {
  ConfigurationManager,
  SERVICE_STATUS,
  SERVICE_TYPE,
  STORAGE_CAPACITY_CONFIG_KEY,
  STORAGE_CAPACITY_DEFAULT,
} = SQL_QUERY_ENGINE_SHARED;

function nonEmptyNodeId(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0 ? value : null;
}

function isActiveServiceRow(service) {
  return readLowerStateField(service?.status) === SERVICE_STATUS.ACTIVE;
}

function serviceReplicaIdOf(service) {
  return String(service?.service_id || service?.replica_id || '');
}

function serviceNodeIdOf(service) {
  return nonEmptyNodeId(service?.node_id) || nonEmptyNodeId(service?.nodeId);
}

function plannedNodeIdOf(operation) {
  return nonEmptyNodeId(operation?.targetNodeId) || nonEmptyNodeId(operation?.nodeId);
}

function collectPlannedReplicaIdSet(plannedOperations) {
  const ids = new Set();
  for (const operation of plannedOperations) {
    if (nonEmptyNodeId(operation?.replicaId)) ids.add(operation.replicaId);
    for (const id of Array.isArray(operation?.replicaIds) ? operation.replicaIds : []) {
      if (nonEmptyNodeId(id)) ids.add(id);
    }
  }
  return ids;
}

function resolvePlannedBootstrapLeaderNodeId(plannedOperations) {
  const plannedR1 = plannedOperations.find(
    (operation) => /-r1$/.test(String(operation?.replicaId || '')),
  );
  return plannedNodeIdOf(plannedR1) ||
    plannedOperations.map(plannedNodeIdOf).find(Boolean) ||
    null;
}

function extractCohortStrictNodeIds(engine, cohort) {
  return engine.orderProvisionTargetNodeIds(cohort?.eligibleNodeIds || []);
}

class SQLQueryEngineProvisioningMethods {
  resolveInitialPartitionBootstrapLeaderNodeId(
    partitionId,
    plannedOperations = [],
    options = {},
  ) {
    const activeServices = this.getPartitionServiceRows(partitionId)
      .filter(isActiveServiceRow);
    if (options?.foundedProvisioned === true) {
      const plannedReplicaIds = collectPlannedReplicaIdSet(plannedOperations);
      const adoptedLeader = activeServices.find(
        (service) =>
          plannedReplicaIds.has(serviceReplicaIdOf(service)) &&
          readLowerStateField(service?.raft_role) === RAFT_ROLE.LEADER,
      );
      return serviceNodeIdOf(adoptedLeader) ||
        resolvePlannedBootstrapLeaderNodeId(plannedOperations);
    }

    const activeLeader = activeServices.find(
      (service) => readLowerStateField(service?.raft_role) === RAFT_ROLE.LEADER,
    );
    const activeR1 = activeServices.find(
      (service) => /-r1$/.test(serviceReplicaIdOf(service)),
    );
    const plannedR1 = plannedOperations.find(
      (operation) => /-r1$/.test(String(operation?.replicaId || '')),
    );
    return serviceNodeIdOf(activeLeader) ||
      serviceNodeIdOf(activeR1) ||
      plannedNodeIdOf(plannedR1) ||
      activeServices.map(serviceNodeIdOf).find(Boolean) ||
      plannedOperations.map(plannedNodeIdOf).find(Boolean) ||
      null;
  }

  /**
   * Resolve active node IDs eligible for initial replica provisioning.
   * Prefers local node first to keep early routing local.
   * @param {number} requestedReplicaCount
   * @return {Array<string>} Ordered node IDs.
   * @private
   */
  resolveProvisionTargetNodeIds(requestedReplicaCount, partitionId = null) {
    return this.resolveProvisionTargetNodeIdsWithDiagnostics(
      requestedReplicaCount,
      undefined,
      partitionId,
    ).nodeIds;
  }

  /**
   * Resolve active node IDs plus eligibility diagnostics.
   * @param {number} requestedReplicaCount
   * @param {Object|null} [cohort] The captured serving answer, if already read.
   * @param {string|null} [partitionId] Optional partition ID for deterministic Rendezvous spread.
   * @return {{nodeIds: string[], diagnostics: Object}}
   * @private
   */
  resolveProvisionTargetNodeIdsWithDiagnostics(
    requestedReplicaCount,
    cohort,
    partitionId = null,
  ) {
    const desiredReplicaCount =
      Number.isInteger(requestedReplicaCount) && requestedReplicaCount > 0 ?
        requestedReplicaCount :
        1;

    const diagnostics =
      this.resolveProvisionTargetNodeDiagnostics(desiredReplicaCount, cohort);
    const selectedNodeIds = diagnostics.selectedNodeIds;

    const orderedNodeIds = this.orderProvisionTargetNodeIds(
      selectedNodeIds,
      partitionId,
    );
    const cappedNodeIds = orderedNodeIds.slice(
      0,
      Math.max(1, Math.min(desiredReplicaCount, orderedNodeIds.length)),
    );

    return {
      nodeIds: cappedNodeIds,
      diagnostics: {
        ...diagnostics,
        selectedNodeIds: orderedNodeIds,
        resolvedNodeIds: cappedNodeIds,
      },
    };
  }

  /**
   * Order eligible node IDs deterministically. When a partitionId is supplied,
   * uses Rendezvous (HRW) hashing over `(partitionId, nodeId)` so tables and
   * split children spread uniformly across all eligible cluster nodes rather
   * than concentrating on the same lexicographic prefix. Without a partitionId,
   * preserves lexicographic order with the local node first.
   * @param {Array<string>} nodeIds
   * @param {string|null} [partitionId=null]
   * @return {Array<string>}
   * @private
   */
  orderProvisionTargetNodeIds(nodeIds, partitionId = null) {
    const uniqueNodeIds = [...new Set(nodeIds)];
    if (typeof partitionId === LOCAL_STR_STRING && partitionId.length > 0) {
      const scored = uniqueNodeIds.map((nodeId) => ({
        nodeId,
        score: rendezvousNodeScore(partitionId, nodeId),
      }));
      scored.sort((left, right) => {
        if (left.score !== right.score) return left.score < right.score ? -1 : 1;
        return left.nodeId === right.nodeId ? 0 : left.nodeId < right.nodeId ? -1 : 1;
      });
      return scored.map((entry) => entry.nodeId);
    }
    uniqueNodeIds.sort((left, right) => left.localeCompare(right));
    if (uniqueNodeIds.includes(this.nodeId)) {
      uniqueNodeIds.splice(uniqueNodeIds.indexOf(this.nodeId), 1);
      uniqueNodeIds.unshift(this.nodeId);
    }
    return uniqueNodeIds;
  }

  /**
   * Resolve provision-target diagnostics from one committed serving cohort.
   * @param {number} requestedReplicaCount
   * @param {Object|null} [cohort] The captured serving answer, if already read.
   * @return {Object}
   * @private
   */
  resolveProvisionTargetNodeDiagnostics(
    requestedReplicaCount,
    cohort = this.controlPlaneReadinessService?.answerServeCohort?.() ?? null,
  ) {
    const desiredReplicaCount =
      Number.isInteger(requestedReplicaCount) && requestedReplicaCount > 0 ?
        requestedReplicaCount :
        1;
    const strictNodeIds = extractCohortStrictNodeIds(this, cohort);
    const selectedNodeIds = strictNodeIds;

    return {
      requestedReplicaCount: desiredReplicaCount,
      activeNodeRowCount: cohort ?
        Object.keys(cohort.answers || {}).length :
        selectedNodeIds.length,
      activeServiceRowCount: 0,
      strictNodeIds,
      degradedFallbackNodeIds: [],
      selectedNodeIds,
      usedDegradedFallback: false,
      epoch: cohort?.epoch || null,
      cohort,
    };
  }

  /**
   * Resolve target nodes for one provisioning context.
   * Explicit targets override readiness-discovered nodes.
   * @param {string[]|undefined|null} explicitTargetNodeIds
   * @param {number} requestedReplicaCount
   * @param {Object|null} [provisionTargetDiagnostics]
   * @return {Array<string>}
   * @private
   */
  resolveProvisionTargetNodeIdsForContext(
    explicitTargetNodeIds,
    requestedReplicaCount,
    provisionTargetDiagnostics = null,
  ) {
    const explicitTargets = this.normalizeTargetNodeIds(explicitTargetNodeIds);
    if (explicitTargets.length === 0) {
      const hasProvidedDiagnostics =
        provisionTargetDiagnostics &&
        typeof provisionTargetDiagnostics === 'object';
      const diagnostics = hasProvidedDiagnostics ?
        provisionTargetDiagnostics :
        this.resolveProvisionTargetNodeIdsWithDiagnostics(
          requestedReplicaCount,
        ).diagnostics;
      const selectedNodeIds = Array.isArray(diagnostics?.selectedNodeIds) ?
        diagnostics.selectedNodeIds :
        [];
      return selectedNodeIds;
    }

    return explicitTargets;
  }

  /**
   * Normalize one node-id list to unique non-empty string IDs.
   * @param {Array<string>|undefined|null} targetNodeIds
   * @return {Array<string>}
   * @private
   */
  normalizeTargetNodeIds(targetNodeIds) {
    if (!Array.isArray(targetNodeIds)) {
      return [];
    }

    const normalizedNodeIds = [];
    const seenNodeIds = new Set();
    for (const nodeId of targetNodeIds) {
      const normalizedNodeId = String(nodeId || '');
      if (normalizedNodeId.length === 0 || seenNodeIds.has(normalizedNodeId)) {
        continue;
      }
      seenNodeIds.add(normalizedNodeId);
      normalizedNodeIds.push(normalizedNodeId);
    }

    return normalizedNodeIds;
  }

  /**
   * Capture the canonical topology snapshot for one managed split attempt.
   * The workflow reuses this persisted context for admission and child
   * provisioning instead of re-resolving targets mid-attempt.
   * @param {Object} options
   * @return {Object}
   * @private
   */
  captureManagedSplitTopologySnapshot(options = {}) {
    const requiredReplicaCount =
      Number.isInteger(options.requiredReplicaCount) &&
      options.requiredReplicaCount > 0 ?
        options.requiredReplicaCount :
        1;
    const provisionTargetDiagnostics =
      this.resolveProvisionTargetNodeDiagnostics(requiredReplicaCount);
    return {
      ...(options.baseSnapshot || {}),
      capturedAt: new Date(this.nowFn()).toISOString(),
      sourceLeaderNodeId:
        options.partitionInfo?.leader_node_id ||
        options.partitionInfo?.leaderNodeId ||
        null,
      activePartitionVersion:
        options.tableInfo?.active_partition_version ||
        options.tableInfo?.activePartitionVersion ||
        null,
      targetPartitionVersion: options.targetVersion,
      requiredReplicaCount,
      sourceRoutableNodeIds: this.normalizeTargetNodeIds(
        options.sourceRoutableNodeIds,
      ),
      discoveredTargetNodeIds: this.normalizeTargetNodeIds(
        options.discoveredTargetNodeIds,
      ),
      candidateTargetNodeIds: this.normalizeTargetNodeIds(
        options.candidateTargetNodeIds,
      ),
      provisionTargetDiagnostics,
    };
  }

  /**
   * Estimate bytes for split admission using the canonical storage
   * accounting model when it is available.
   * @param {Object} partitionInfo
   * @return {number}
   * @private
   */
  estimateSplitAdmissionBytes(partitionInfo) {
    const sizeBytes = Number(
      partitionInfo?.size_bytes ?? partitionInfo?.sizeBytes,
    );
    const normalizedSizeBytes =
      Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0;
    const accountingService =
      this.rebalanceCoordinator?.storageAccountingService || null;

    if (
      accountingService &&
      typeof accountingService.estimateReplicaBytes === LOCAL_STR_FUNCTION
    ) {
      const splitAmplificationFactor =
        ConfigurationManager.getInstance().get(
          STORAGE_CAPACITY_CONFIG_KEY.SPLIT_AMPLIFICATION_FACTOR,
        ) || STORAGE_CAPACITY_DEFAULT.SPLIT_AMPLIFICATION_FACTOR;
      return accountingService.estimateReplicaBytes({
        entityType: SERVICE_TYPE.PARTITION,
        sizeBytes: normalizedSizeBytes,
        amplificationFactor: splitAmplificationFactor,
      });
    }

    return Math.max(1, Math.ceil(normalizedSizeBytes));
  }

  /**
   * Calculate the minimum majority-sized cohort required for a routable Raft
   * partition during split bootstrap.
   * @param {number} replicaCount
   * @return {number}
   * @private
   */
  calculateQuorumReplicaCount(replicaCount) {
    const normalizedReplicaCount =
      Number.isInteger(replicaCount) && replicaCount > 0 ? replicaCount : 1;
    return Math.floor(normalizedReplicaCount / 2) + 1;
  }
}

function createSQLQueryEngineProvisioningMethods() {
  return Object.fromEntries(
    Object.entries(
      Object.getOwnPropertyDescriptors(
        SQLQueryEngineProvisioningMethods.prototype,
      ),
    ).filter(([name]) => name !== 'constructor'),
  );
}

export {createSQLQueryEngineProvisioningMethods};

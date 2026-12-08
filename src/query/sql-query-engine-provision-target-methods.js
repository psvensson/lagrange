import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {throwIfCancellationRequested} from './query-cancellation.js';
import {founderNodeIdsOfPlacement} from
  '../raft/raft-rs-committed-peer-address.js';
import {readLowerStateField} from '../utils/state-field-read.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_UNAVAILABLE = 'unavailable';
const LOCAL_STR_ELIGIBLE = 'eligible';
const {
  AddressManager,
  ENTITY_TYPE,
  OWNER_CONTRACT_NEXT_ACTION,
  OWNER_CONTRACT_STATE,
  QUERY_ERROR_CODE,
  QUERY_LOG_MSG,
  SERVICE_STATUS,
  buildOwnerContractOutcome,
} = SQL_QUERY_ENGINE_SHARED;

function isNonEmptyString(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0;
}

function isActivePartitionServiceRow(service) {
  return readLowerStateField(service?.status) === SERVICE_STATUS.ACTIVE;
}

function addUniqueReplicaId(replicaIds, seenReplicaIds, replicaId) {
  if (!isNonEmptyString(replicaId) || seenReplicaIds.has(replicaId)) return;
  seenReplicaIds.add(replicaId);
  replicaIds.push(replicaId);
}

function appendFormattedPeerAddress(peerAddresses, addressManager, nodeId, replicaId) {
  if (isNonEmptyString(nodeId)) {
    peerAddresses.push(addressManager.format(nodeId, ENTITY_TYPE.PARTITION, replicaId));
  }
}

function appendPlannedExistingEntries(operation, replicaIds, seenReplicaIds, peerAddresses) {
  if (Array.isArray(operation?.replicaIds)) {
    for (const id of operation.replicaIds) {
      addUniqueReplicaId(replicaIds, seenReplicaIds, id);
    }
  }
  if (Array.isArray(operation?.peerAddresses)) {
    for (const address of operation.peerAddresses) {
      if (isNonEmptyString(address)) peerAddresses.push(address);
    }
  }
}

function appendPlannedOperationBootstrapEntry(
  operation, addressManager, replicaIds, seenReplicaIds, peerAddresses,
) {
  appendPlannedExistingEntries(operation, replicaIds, seenReplicaIds, peerAddresses);
  const replicaId = operation?.replicaId;
  if (!isNonEmptyString(replicaId)) return;
  addUniqueReplicaId(replicaIds, seenReplicaIds, replicaId);
  const nodeId = operation.targetNodeId || operation.nodeId;
  appendFormattedPeerAddress(peerAddresses, addressManager, nodeId, replicaId);
}

function appendActiveServiceBootstrapEntry(
  service, addressManager, replicaIds, seenReplicaIds, peerAddresses,
) {
  const serviceReplicaId = service?.service_id || service?.replica_id;
  if (!isNonEmptyString(serviceReplicaId)) return;
  addUniqueReplicaId(replicaIds, seenReplicaIds, serviceReplicaId);
  if (isNonEmptyString(service.address)) {
    peerAddresses.push(service.address);
    return;
  }
  appendFormattedPeerAddress(peerAddresses, addressManager, service.node_id, serviceReplicaId);
}

function readTargetAnswerReasons(answer) {
  if (answer.state === LOCAL_STR_UNAVAILABLE) {
    return answer.reason ? [answer.reason] : [];
  }
  return answer.decision !== LOCAL_STR_ELIGIBLE ? answer.reasons : [];
}

function buildProvisionTargetRefusal({
  partitionId, jobId, diagnostics, nodeIds, requiredReplicaCount,
  quorumReplicaCount, defaultRetryAfterMs,
}) {
  const {cohort, epoch, selectedNodeIds} = diagnostics;
  const retryAfterMs = cohort?.retryAfterMs ?? defaultRetryAfterMs;
  const reasonCodes = new Set();
  if (cohort?.state === LOCAL_STR_UNAVAILABLE && cohort.reason) {
    reasonCodes.add(cohort.reason);
  }
  const nodeReasons = Object.fromEntries(Object.entries(cohort?.answers || {})
    .map(([nodeId, answer]) => [nodeId, readTargetAnswerReasons(answer)])
    .filter(([, reasons]) => reasons?.length > 0));
  for (const reasons of Object.values(nodeReasons)) {
    for (const reason of reasons) reasonCodes.add(reason);
  }
  return {
    partitionId,
    jobId,
    epoch,
    reasons: [...reasonCodes],
    nodeReasons,
    candidateTargetNodeIds: nodeIds,
    eligibleTargetNodeIds: selectedNodeIds,
    requiredReplicaCount,
    quorumReplicaCount,
    targetObservationChanged: selectedNodeIds.length >= quorumReplicaCount &&
      nodeIds.length < quorumReplicaCount,
    retryAfterMs,
  };
}

function throwProvisionTargetRefusal(detail) {
  const {partitionId, candidateTargetNodeIds, quorumReplicaCount} = detail;
  const error = new Error(
    `Provisioning unavailable: quorum not reachable for partition ${partitionId} ` +
    `(have ${candidateTargetNodeIds.length}, quorum ${quorumReplicaCount})`,
  );
  error.code = QUERY_ERROR_CODE.PROVISIONING_UNAVAILABLE;
  error.errorCode = error.code;
  error.epoch = detail.epoch;
  error.reasons = detail.reasons;
  error.reasonCodes = detail.reasons;
  error.retryAfterMs = detail.retryAfterMs;
  error.detail = detail;
  throw error;
}

class SQLQueryEngineProvisionTargetMethods {
  /**
   * Resolve the minimum routable replica cohort required before provisioning
   * can continue.
   * @param {number|undefined|null} requestedMinimumReplicaCount
   * @param {number} targetReplicaCount
   * @return {number}
   * @private
   */
  resolveMinimumProvisioningReplicaCount(
    requestedMinimumReplicaCount,
    targetReplicaCount,
  ) {
    if (
      !Number.isInteger(requestedMinimumReplicaCount) ||
      requestedMinimumReplicaCount <= 0
    ) {
      return targetReplicaCount;
    }

    return Math.max(
      1,
      Math.min(requestedMinimumReplicaCount, targetReplicaCount),
    );
  }

  /**
   * Resolve a provisioning quorum from the serving-eligibility owner.
   * @param {Object} options
   * @param {string} options.partitionId
   * @param {number} options.requiredReplicaCount
   * @param {Object} options.timeoutBudget
   * @param {string[]} [options.explicitTargetNodeIds]
   * @param {number} [options.maxWaitMs]
   * @param {boolean} [options.failOnTimeout]
   * @return {Promise<Object>}
   * @private
   */
  async waitForProvisionTargetNodeIds(options = {}) {
    const cancellationToken = options.cancellationToken;
    throwIfCancellationRequested(cancellationToken);
    const requiredReplicaCount =
      Number.isInteger(options.requiredReplicaCount) &&
      options.requiredReplicaCount > 0 ?
        options.requiredReplicaCount :
        1;
    const partitionId = options.partitionId;
    const explicitTargetNodeIds = this.normalizeTargetNodeIds(
      options.explicitTargetNodeIds,
    );

    const readiness = this.controlPlaneReadinessService;
    const hasExplicitTargets = explicitTargetNodeIds.length > 0;
    let {diagnostics} = this.resolveProvisionTargetNodeIdsWithDiagnostics(
      requiredReplicaCount,
      hasExplicitTargets ? null : undefined,
      partitionId,
    );

    if (
      diagnostics.cohort?.state === LOCAL_STR_UNAVAILABLE &&
      typeof readiness.readServeEligibility === LOCAL_STR_FUNCTION
    ) {
      const waitBudgetMs = Number.isFinite(options.maxWaitMs) && options.maxWaitMs > 0 ?
        options.maxWaitMs : this.tablePartitionProvisioningTimeoutMs;
      try {
        await readiness.readServeEligibility({
          timeoutMs: waitBudgetMs,
          timeoutBudget: options.timeoutBudget || null,
          cancellationToken: options.cancellationToken || null,
          signal: options.signal || null,
        });
      } catch (waitError) {
        throwIfCancellationRequested(cancellationToken);
        if (options.signal?.aborted) {
          throw waitError;
        }
        this.logger?.debug?.(
          QUERY_LOG_MSG.TABLE_PARTITION_TARGET_NODE_WAIT_TIMEOUT,
          {error: waitError?.message},
        );
      }
      throwIfCancellationRequested(cancellationToken);
      ({diagnostics} =
        this.resolveProvisionTargetNodeIdsWithDiagnostics(
          requiredReplicaCount, undefined, partitionId,
        ));
    }

    let candidateTargetNodeIds = hasExplicitTargets ?
      explicitTargetNodeIds : diagnostics.selectedNodeIds;
    const majorityCount = this.calculateQuorumReplicaCount(requiredReplicaCount);
    const requestedMinimum = options.minimumRoutableReplicaCount;
    const quorumReplicaCount =
      options.hasExplicitMinimumRoutableReplicaCount === true &&
      Number.isInteger(requestedMinimum) && requestedMinimum > 0 ?
        Math.max(majorityCount, Math.min(requestedMinimum, requiredReplicaCount)) :
        majorityCount;

    let admissionProbe = null;
    let usableTargetNodeIds = candidateTargetNodeIds;
    if (candidateTargetNodeIds.length >= quorumReplicaCount &&
        partitionId && this.supportsProvisioningAdmissionPrecheck()) {
      admissionProbe = await this.probeProvisioningTargetAdmission({
        partitionId,
        targetNodeIds: candidateTargetNodeIds,
        requiredReplicaCount,
        schemaJobId: options.schemaJobId,
        routingReadinessDimension: options.routingReadinessDimension,
        timeoutBudget: options.timeoutBudget,
        cancellationToken,
      });
      throwIfCancellationRequested(cancellationToken);
      this.assertProvisioningAttemptBudget(options.timeoutBudget);
      if (!hasExplicitTargets) {
        // The owner fences expired or superseded evidence on every answer.
        ({diagnostics} =
          this.resolveProvisionTargetNodeIdsWithDiagnostics(
            requiredReplicaCount, undefined, partitionId || null,
          ));
        const eligibleNodeIds = new Set(diagnostics.selectedNodeIds);
        const checkedNodeIds = new Set([
          ...admissionProbe.existingRoutableNodeIds,
          ...admissionProbe.candidateTargetNodeIds,
        ]);
        candidateTargetNodeIds = candidateTargetNodeIds.filter((nodeId) =>
          eligibleNodeIds.has(nodeId));
        usableTargetNodeIds = candidateTargetNodeIds.filter((nodeId) =>
          checkedNodeIds.has(nodeId));
      }
    }

    const nodeIds = hasExplicitTargets ?
      usableTargetNodeIds : usableTargetNodeIds.slice(0, requiredReplicaCount);
    if (nodeIds.length < quorumReplicaCount) {
      const detail = buildProvisionTargetRefusal({
        partitionId,
        jobId: options.schemaJobId ?? null,
        diagnostics,
        nodeIds,
        requiredReplicaCount,
        quorumReplicaCount,
        defaultRetryAfterMs: this.tablePartitionProvisioningTimeoutMs,
      });
      if (options.failOnTimeout !== false) {
        throwProvisionTargetRefusal(detail);
      }
      return this.buildProvisionTargetNodeConvergenceResult({
        nodeIds,
        candidateTargetNodeIds,
        diagnostics,
        admissionProbe,
        timedOut: true,
        requiredReplicaCount,
        quorumReplicaCount,
        waitedMs: 0,
        reasons: detail.reasons,
        retryAfterMs: detail.retryAfterMs,
      });
    }

    return this.buildProvisionTargetNodeConvergenceResult({
      nodeIds,
      candidateTargetNodeIds,
      diagnostics,
      admissionProbe,
      timedOut: false,
      requiredReplicaCount,
      quorumReplicaCount,
      waitedMs: 0,
      contractOutcome: buildOwnerContractOutcome({
        contractState: nodeIds.length >= requiredReplicaCount ?
          OWNER_CONTRACT_STATE.READY :
          OWNER_CONTRACT_STATE.UNDER_REPLICATED,
        nextAction: OWNER_CONTRACT_NEXT_ACTION.PROCEED,
      }),
    });
  }

  requireFreshFoundingTargets({
    partitionId, jobId, nodeIds, requiredReplicaCount, quorumReplicaCount,
  }) {
    const {diagnostics} =
      this.resolveProvisionTargetNodeIdsWithDiagnostics(
        requiredReplicaCount, undefined, partitionId || null,
      );
    const eligibleNodeIds = new Set(diagnostics.selectedNodeIds);
    const freshNodeIds = nodeIds.filter((nodeId) => eligibleNodeIds.has(nodeId));
    if (freshNodeIds.length < quorumReplicaCount) {
      throwProvisionTargetRefusal(buildProvisionTargetRefusal({
        partitionId,
        jobId,
        diagnostics,
        nodeIds: freshNodeIds,
        requiredReplicaCount,
        quorumReplicaCount,
        defaultRetryAfterMs: this.tablePartitionProvisioningTimeoutMs,
      }));
    }
    return {nodeIds: freshNodeIds, epoch: diagnostics.epoch};
  }

  buildProvisionTargetNodeConvergenceResult(options = {}) {
    const timedOut = options.timedOut === true;
    const diagnostics =
      options?.diagnostics && typeof options.diagnostics === LOCAL_STR_OBJECT ?
        options.diagnostics :
        null;
    const reasonCodes = options.reasons ? [...options.reasons] : [];
    const contractOutcome = options.contractOutcome || (timedOut ?
      buildOwnerContractOutcome({
        contractState: OWNER_CONTRACT_STATE.DEFERRED,
        nextAction: OWNER_CONTRACT_NEXT_ACTION.RETRY,
      }) :
      buildOwnerContractOutcome({
        contractState: OWNER_CONTRACT_STATE.READY,
        nextAction: OWNER_CONTRACT_NEXT_ACTION.PROCEED,
      }));
    return {
      ...contractOutcome,
      nodeIds: options.nodeIds,
      candidateTargetNodeIds: options.candidateTargetNodeIds,
      diagnostics,
      admissionProbe:
        options?.admissionProbe &&
        typeof options.admissionProbe === LOCAL_STR_OBJECT ?
          options.admissionProbe :
          null,
      timedOut,
      requiredReplicaCount:
        Number.isInteger(options.requiredReplicaCount) &&
        options.requiredReplicaCount > 0 ?
          options.requiredReplicaCount :
          1,
      quorumReplicaCount: options.quorumReplicaCount,
      waitedMs:
        Number.isFinite(options.waitedMs) &&
        options.waitedMs > 0 ?
          Math.floor(options.waitedMs) :
          0,
      retryAfterMs:
        Number.isFinite(options.retryAfterMs) ?
          options.retryAfterMs :
          timedOut ?
            Math.max(1, this.tablePartitionProvisioningPollIntervalMs) :
            0,
      reasonCodes: Object.freeze(reasonCodes),
      reasons: reasonCodes,
      epoch: diagnostics?.epoch || null,
    };
  }

  /**
   * Build the explicit bootstrap cohort for initial table partition creation.
   * For ledger-proven FOUND provisioning, the founding operations alone define
   * the cohort (zero reads of TABLES.SERVICES); non-FOUND expansion merges
   * only ACTIVE partition services so leftover failed/removed rows never
   * pollute the cohort stamp.
   * @param {string} partitionId - Partition ID.
   * @param {Array<Object>} plannedOperations - Planned ADD operations.
   * @param {Object} [options={}]
   * @param {boolean} [options.foundedProvisioned=false]
   * @return {Object} Replica IDs, peer addresses and the founders' placed
   *   nodes for the initial cohort.
   * @private
   */
  buildInitialPartitionBootstrapTopology(partitionId, plannedOperations, options = {}) {
    const addressManager = AddressManager.getInstance();
    const replicaIds = [];
    const peerAddresses = [];
    const seenReplicaIds = new Set();

    for (const operation of plannedOperations) {
      appendPlannedOperationBootstrapEntry(
        operation, addressManager, replicaIds, seenReplicaIds, peerAddresses,
      );
    }

    if (options?.foundedProvisioned !== true) {
      for (const service of this.getPartitionServiceRows(partitionId)) {
        if (!isActivePartitionServiceRow(service)) continue;
        appendActiveServiceBootstrapEntry(
          service, addressManager, replicaIds, seenReplicaIds, peerAddresses,
        );
      }
    }

    const uniquePeerAddresses = [...new Set(peerAddresses)];
    return {
      replicaIds,
      peerAddresses: uniquePeerAddresses,
      founderNodeIds: founderNodeIdsOfPlacement(replicaIds,
        uniquePeerAddresses),
    };
  }
}


function createSQLQueryEngineProvisionTargetMethods() {
  return Object.fromEntries(
    Object.entries(
      Object.getOwnPropertyDescriptors(
        SQLQueryEngineProvisionTargetMethods.prototype,
      ),
    ).filter(([name]) => name !== 'constructor'),
  );
}

export {createSQLQueryEngineProvisionTargetMethods};

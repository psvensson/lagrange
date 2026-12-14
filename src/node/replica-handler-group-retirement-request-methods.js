import {SERVICE_TYPE} from '../constants/index.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  GROUP_RETIREMENT_REASON,
  GROUP_RETIREMENT_REFUSAL,
  RECORD_EVIDENCE_STATE,
  groupRetirementEvidenceFromRecord,
  groupRetirementOperationIdOf,
  verifyGroupRetirement,
} from '../partition/group-retirement-evidence.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../rebalancer/replica-operation-constants.js';
import {OperationType} from '../rebalancer/replica-operation-progress.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  REPLICA_HANDLER_ERROR_MSG,
  REPLICA_HANDLER_LOG_MSG,
  REPLICA_HANDLER_TYPEOF,
} from './replica-handler-constants.js';
import {hasActiveReplicaRemoval} from
  './replica-handler-remove-execution-methods.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const UNAVAILABLE_CLEANUP_CUSTODY = Object.freeze({
  available: false,
  row: null,
  authority: null,
  ownPartitionRow: false,
  ownRemovingRow: false,
});

function isOwnPartitionServiceRow(row, {replicaId, partitionId, nodeId}) {
  return Boolean(row) &&
    row.service_id === replicaId &&
    row.service_type === SERVICE_TYPE.PARTITION &&
    row.partition_id === partitionId &&
    row.node_id === nodeId;
}

function isOwnRemovingPartitionRow(row, identity) {
  return isOwnPartitionServiceRow(row, identity) &&
    row.status === ReplicaStatus.REMOVING;
}

function assignReplicaHandlerGroupRetirementRequestMethods(ReplicaHandler) {
  class ReplicaHandlerGroupRetirementRequestMethods {
    /**
     * Verify a REMOVE's group-retirement evidence against the durable
     * workflow record before any removal work starts (owner decision
     * 2026-10-04: a group retired by a durable cutover exits as a unit).
     * Nothing to verify for an ordinary REMOVE, or when this request starts
     * no work (the replica is unknown, already removed, or its removal is
     * already running).
     * @param {Object} request - REMOVE_REPLICA request.
     * @return {Promise<Object|null>} The frozen group-retirement decision,
     *   or null.
     * @private
     */
    async verifyRemoveGroupRetirement(request) {
      const evidence = request?.[ReplicaOperationField.GROUP_RETIREMENT];
      const operationId = request?.[ReplicaOperationField.OPERATION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const replica = this.getLocalReplica(replicaId);
      if (evidence === undefined || evidence === null || !replica ||
          replica.status === ReplicaStatus.REMOVED ||
          this.hasInProgressReplicaRemoval(replicaId) ||
          this.inProgressOperations.has(operationId)) {
        return null;
      }
      return this.verifyGroupRetirementForReplica(replica, evidence,
        request?.[ReplicaOperationField.PARTITION_ID]);
    }
    /**
     * The evidence's table is its record's address: it must be this
     * replica's own table whenever the replica knows it; then the record
     * decides.
     * @param {Object} replica - getLocalReplica's answer.
     * @param {Object} evidence - The REMOVE's evidence.
     * @param {string} partitionId - The partition the REMOVE names.
     * @return {Promise<Object>} The frozen decision.
     * @private
     */
    verifyGroupRetirementForReplica(replica, evidence, partitionId) {
      const ownTableId = this.resolveReplicaTableId(replica);
      if (ownTableId !== null && evidence?.tableId !== ownTableId) {
        return Promise.resolve(Object.freeze({retire: false,
          refusal: GROUP_RETIREMENT_REFUSAL.TABLE_MISMATCH}));
      }
      return verifyGroupRetirement(this.getControlPlaneSystemTableGateway(),
        evidence, partitionId);
    }
    /**
     * A replica's own table: its partition service's, else its partition
     * row's; null when neither is known.
     * @param {Object} replica - getLocalReplica's answer.
     * @return {string|null}
     * @private
     */
    resolveReplicaTableId(replica) {
      const fromService = replica?.service?.tableId;
      if (typeof fromService === REPLICA_HANDLER_TYPEOF.STRING &&
          fromService.length > 0) {
        return fromService;
      }
      const partitionRow = replica?.partitionId ?
        this.systemTableCache?.get?.(SYSTEM_TABLE_NAME.PARTITIONS,
          replica.partitionId) : null;
      const fromRow = partitionRow?.table_id;
      return typeof fromRow === REPLICA_HANDLER_TYPEOF.STRING &&
        fromRow.length > 0 ? fromRow : null;
    }
    /**
     * The safety net for a member that missed its REMOVE (owner decision
     * 2026-10-04): a replica opened (started or restarted) for a partition
     * whose durable workflow record retires its group is retired as a unit
     * through the same verified path a group-retirement REMOVE takes - the
     * evidence is the record's own (workflow id, fence), and acceptance
     * re-reads and verifies it. An absent or unreadable record is never
     * evidence: the replica opens as it always did, and the workflow owner's
     * re-drive retires it. The local tables row is only a hint to skip the
     * read when it shows no transition at all.
     * @param {string} replicaId
     * @return {Promise<Object|null>} The REMOVE answer, or null.
     * @private
     */
    async retireIfOpenedIntoRetiredGroup(replicaId) {
      const replica = this.getLocalReplica(replicaId);
      const tableId = this.resolveReplicaTableId(replica);
      const hint = tableId !== null ?
        this.systemTableCache?.get?.(SYSTEM_TABLE_NAME.TABLES, tableId) :
        null;
      if (!replica?.partitionId || tableId === null ||
          (hint && !hint.partition_transition_state)) {
        return null;
      }
      const outcome = await groupRetirementEvidenceFromRecord(
        this.getControlPlaneSystemTableGateway(), tableId,
        replica.partitionId);
      this.reportOpenRecordState(replicaId, replica.partitionId, outcome);
      if (outcome.state !== RECORD_EVIDENCE_STATE.RETIRE) {
        return null;
      }
      const evidence = outcome.evidence;
      this.logger.info(REPLICA_HANDLER_LOG_MSG.OPENED_INTO_RETIRED_GROUP, {
        replicaId, partitionId: replica.partitionId, kind: evidence.kind,
        workflowId: evidence.workflowId, nodeId: this.nodeId});
      return this.handleRemoveReplica({
        [ReplicaOperationField.TYPE]:
          ReplicaOperationMessageType.REMOVE_REPLICA,
        [ReplicaOperationField.OPERATION_ID]:
          groupRetirementOperationIdOf(evidence, replicaId),
        [ReplicaOperationField.OPERATION_TYPE]: OperationType.REMOVE,
        [ReplicaOperationField.PARTITION_ID]: replica.partitionId,
        [ReplicaOperationField.REPLICA_ID]: replicaId,
        [ReplicaOperationField.REASON]: GROUP_RETIREMENT_REASON,
        [ReplicaOperationField.GROUP_RETIREMENT]: evidence,
      });
    }
    /**
     * One WARN when a replica opened without being able to read its group's
     * retirement record (it stays un-retired, and may campaign in a dead
     * group), then again only when that state changes.
     * @param {string} replicaId
     * @param {string} partitionId
     * @param {Object} outcome - groupRetirementEvidenceFromRecord's answer.
     * @return {void}
     * @private
     */
    reportOpenRecordState(replicaId, partitionId, outcome) {
      this.openRecordStateByReplica ??= new Map();
      const previous = this.openRecordStateByReplica.get(replicaId);
      this.openRecordStateByReplica.set(replicaId, outcome.state);
      if (outcome.state === RECORD_EVIDENCE_STATE.UNAVAILABLE &&
          previous !== outcome.state) {
        this.logger.warn(
          REPLICA_HANDLER_LOG_MSG.OPEN_RETIREMENT_RECORD_UNAVAILABLE,
          {replicaId, partitionId, nodeId: this.nodeId});
      }
    }
    /**
     * The typed answer to a REMOVE whose group-retirement evidence the
     * durable record refused: nothing was fenced, nothing retires, the
     * replica keeps serving.
     * @param {Object} request - REMOVE_REPLICA request.
     * @param {Object} decision - The refused decision.
     * @return {Object} ERROR response.
     * @private
     */
    refuseRemoveGroupRetirement(request, decision) {
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      this.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVE_GROUP_RETIREMENT_REFUSED, {
        operationId: request?.[ReplicaOperationField.OPERATION_ID],
        partitionId: request?.[ReplicaOperationField.PARTITION_ID],
        replicaId,
        refusal: decision.refusal,
        nodeId: this.nodeId,
      });
      return this.buildReplicaOperationResponse(
        ReplicaOperationResponseStatus.ERROR,
        {
          error: REPLICA_HANDLER_ERROR_MSG.removeGroupRetirementRefused(
            replicaId, decision.refusal),
          groupRetirementRefusal: decision.refusal,
          replicaId,
          nodeId: this.nodeId,
        },
      );
    }
    async observeGroupRetirementCleanupCustody(replicaId, partitionId) {
      const owner = this.getReplicaCleanupTombstoneOwner?.();
      if (!owner?.observeAuthority) {
        return UNAVAILABLE_CLEANUP_CUSTODY;
      }
      const observation = await owner.observeAuthority(replicaId);
      if (observation?.available !== true) {
        return UNAVAILABLE_CLEANUP_CUSTODY;
      }
      const identity = {replicaId, partitionId, nodeId: this.nodeId};
      return Object.freeze({
        available: true,
        row: observation.row,
        authority: observation.authority ?? null,
        ownPartitionRow: isOwnPartitionServiceRow(observation.row, identity),
        ownRemovingRow: isOwnRemovingPartitionRow(observation.row, identity),
      });
    }
    /**
     * A group-retirement REMOVE of a replica this node already removed (its
     * own verified REMOVE, or the open-time safety net, retired it): the
     * member's own positive answer to its workflow owner, which completes
     * only on such answers once durable cleanup ownership has committed (or
     * the partition/removing row is already gone).
     * @param {Object} request - REMOVE_REPLICA request.
     * @param {Error} error - The cleanup reconcile's failure.
     * @return {Promise<Object>} COMPLETED or IN_PROGRESS response.
     * @private
     */
    async answerRemovedGroupMember(request, error) {
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const custody = await this.observeGroupRetirementCleanupCustody(
        replicaId, partitionId);
      if (!custody.available || custody.ownRemovingRow) {
        return this.answerRemoveInProgress(replicaId);
      }
      this.logger.warn(
        REPLICA_HANDLER_LOG_MSG.REMOVE_GROUP_RETIRED_CLEANUP_DEFERRED, {
          operationId: request?.[ReplicaOperationField.OPERATION_ID],
          partitionId,
          replicaId, nodeId: this.nodeId, error: error?.message});
      return this.buildReplicaOperationResponse(
        ReplicaOperationResponseStatus.COMPLETED,
        {replicaId, nodeId: this.nodeId, cleanupDeferred: true},
      );
    }
    /**
     * Crash-restart recovery when the replica is untracked locally (!replica)
     * yet authoritative SERVICES still holds service_type='partition',
     * status='removing' on this node: verify evidence, bind the authoritative
     * REMOVING generation, drive takeover + cleanup, and answer IN_PROGRESS.
     * @param {Object} request - REMOVE_REPLICA request.
     * @return {Promise<Object>} IN_PROGRESS or refusal response.
     * @private
     */
    async resumeUntrackedGroupMemberTakeover(request) {
      const operationId = request?.[ReplicaOperationField.OPERATION_ID];
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const evidence = request?.[ReplicaOperationField.GROUP_RETIREMENT];
      const decision = await this.verifyGroupRetirementForReplica(
        {replicaId, partitionId, service: null}, evidence, partitionId);
      if (decision.retire !== true) {
        return this.refuseRemoveGroupRetirement(request, decision);
      }
      if (this.replicaStateMachine?.bindAuthoritativeRemovalAuthority) {
        const authority = await this.replicaStateMachine
          .bindAuthoritativeRemovalAuthority(
            replicaId, {partitionId, nodeId: this.nodeId});
        if (authority?.kind !== ReplicaStatus.REMOVING) {
          return this.answerRemoveInProgress(replicaId);
        }
      }
      if (!this.localReplicas.has(replicaId)) {
        this.setLocalReplica(replicaId, {
          replicaId,
          partitionId,
          status: ReplicaStatus.REMOVING,
          service: null,
        });
      }
      if (!this.hasInProgressReplicaRemoval(replicaId)) {
        this.trackReplicaRemovalOperation(operationId, partitionId, replicaId);
        this.startRemoveReplicaAsync(request, decision);
      }
      return this.answerRemoveInProgress(replicaId);
    }
    /**
     * Handle a group-retirement REMOVE when !replica: never answer COMPLETED
     * while authoritative SERVICES still holds an un-taken-over partition
     * removing row (crash-restart between retireReplica and takeover).
     * @param {Object} request - REMOVE_REPLICA request.
     * @return {Promise<Object|null>} Response, or null to fall through.
     * @private
     */
    async answerUntrackedGroupMemberRemoval(request) {
      if (!request?.[ReplicaOperationField.GROUP_RETIREMENT]) {
        return null;
      }
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const custody = await this.observeGroupRetirementCleanupCustody(
        replicaId, partitionId);
      if (!custody.available) {
        return this.durableLifecycleOf(partitionId, replicaId).holdsRow ?
          this.answerRemoveInProgress(replicaId) : null;
      }
      if (custody.ownRemovingRow) {
        return this.resumeUntrackedGroupMemberTakeover(request);
      }
      return this.groupMemberDurableAnswer(request, {custody});
    }
    /**
     * Handle a REMOVE_REPLICA for a replica already in REMOVING state.
     * Gates COMPLETED on durable partition_cleanup ownership (or row absence),
     * re-driving takeover + cleanup whenever no task is active.
     * @param {Object} request - REMOVE_REPLICA request.
     * @param {Object} replica - Local replica metadata.
     * @param {Object|null} groupRetirement - Verified group-retirement decision.
     * @return {Promise<Object>} Response.
     * @private
     */
    async answerRemovingReplicaRequest(request, replica, groupRetirement) {
      const operationId = request?.[ReplicaOperationField.OPERATION_ID];
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      this.fenceReplicaServingAdmissionForRemoval(replicaId, replica);
      const durableAnswer = await this.groupMemberDurableAnswer(
        request, {tracked: true});
      if (durableAnswer) {
        return durableAnswer;
      }
      if (!hasActiveReplicaRemoval(this, replicaId)) {
        const evidence = request?.[ReplicaOperationField.GROUP_RETIREMENT];
        let resolvedGroupRetirement = groupRetirement;
        if (evidence && resolvedGroupRetirement === null) {
          resolvedGroupRetirement = await this.verifyGroupRetirementForReplica(
            replica, evidence, partitionId);
          if (resolvedGroupRetirement.retire !== true) {
            return this.refuseRemoveGroupRetirement(
              request, resolvedGroupRetirement);
          }
        }
        if (!hasActiveReplicaRemoval(this, replicaId)) {
          this.trackReplicaRemovalOperation(operationId, partitionId, replicaId);
          this.startRemoveReplicaAsync(request, resolvedGroupRetirement);
        }
      }
      return this.answerRemoveInProgress(replicaId);
    }
    /**
     * A group-retirement REMOVE of a replica this node no longer tracks or is
     * still removing: answers COMPLETED only once durable partition_cleanup
     * ownership has committed (or the partition row is gone) AND the member's
     * durable retirement proof holds (provesGroupRetirement).
     * @param {Object} request - REMOVE_REPLICA request.
     * @param {Object} [options] - {tracked}.
     * @return {Promise<Object|null>} COMPLETED response, or null.
     * @private
     */
    async answerDurablyRetiredGroupMember(
      request,
      {tracked = false, custody: preobservedCustody = null} = {},
    ) {
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const custody = preobservedCustody ??
        await this.observeGroupRetirementCleanupCustody(replicaId, partitionId);
      if (!custody.available || custody.ownRemovingRow ||
          (tracked && custody.ownPartitionRow)) {
        return null;
      }
      // No file, no row, an unreadable database, no tombstone (or one of
      // another table, group, identity or workflow) is no fact: the member
      // stays listed.
      if (!await this.provesGroupRetirement(request)) {
        return null;
      }
      this.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_ALREADY_REMOVED, {
        replicaId, partitionId, nodeId: this.nodeId,
        durableLifecycle: GROUP_RETIREMENT_REASON});
      return this.buildReplicaOperationResponse(
        ReplicaOperationResponseStatus.COMPLETED,
        {replicaId, nodeId: this.nodeId, durablyRetired: true},
      );
    }
    /**
     * A group-retirement REMOVE's answer from the member's durable
     * lifecycle row (answerDurablyRetiredGroupMember), or null - always null
     * for an ordinary REMOVE.
     * @param {Object} request - REMOVE_REPLICA request.
     * @param {Object} [options] - {tracked}.
     * @return {Promise<Object|null>}
     * @private
     */
    async groupMemberDurableAnswer(request, options = {}) {
      return request?.[ReplicaOperationField.GROUP_RETIREMENT] ?
        this.answerDurablyRetiredGroupMember(request, options) : null;
    }
    /**
     * @param {string} replicaId
     * @return {Object} NOT_FOUND response.
     * @private
     */
    answerRemoveNotFound(replicaId) {
      this.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVE_NOT_FOUND, {
        replicaId,
        nodeId: this.nodeId,
      });
      return this.buildReplicaOperationResponse(
        ReplicaOperationResponseStatus.NOT_FOUND, {replicaId,
          nodeId: this.nodeId});
    }
    /**
     * @param {string} replicaId
     * @return {Object} IN_PROGRESS response.
     * @private
     */
    answerRemoveInProgress(replicaId) {
      this.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_IN_PROGRESS, {
        replicaId,
        nodeId: this.nodeId,
      });
      return this.buildReplicaOperationResponse(
        ReplicaOperationResponseStatus.IN_PROGRESS, {replicaId,
          nodeId: this.nodeId});
    }
    /**
     * @param {Object} request
     * @param {Object|null} [groupRetirement] - The verified group-retirement
     *   decision, or null for an ordinary REMOVE.
     * @return {void}
     * @private
     */
    startRemoveReplicaAsync(request, groupRetirement = null) {
      const operationId = request?.[ReplicaOperationField.OPERATION_ID];
      const partitionId = request?.[ReplicaOperationField.PARTITION_ID];
      const replicaId = request?.[ReplicaOperationField.REPLICA_ID];
      const reason = request?.[ReplicaOperationField.REASON];
      this.registerOperationTask(
        new Promise((resolve) => {
          setImmediate(() => {
            if (this.shuttingDown) {
              this.inProgressOperations.delete(operationId);
              resolve();
              return;
            }
            resolve(
              this.removeReplicaAsync({
                operationId,
                partitionId,
                replicaId,
                reason,
                groupRetirement,
                learnerRetirement: request?.[ReplicaOperationField.LEARNER_RETIREMENT],
                voterRetirement: request?.[ReplicaOperationField.VOTER_RETIREMENT],
                groupRetirementEvidence:
                  request?.[ReplicaOperationField.GROUP_RETIREMENT] ?? null,
              }).catch((error) => {
                this.logger.error(REPLICA_HANDLER_LOG_MSG.ASYNC_REMOVE_FAILED, {
                  operationId,
                  replicaId,
                  error: error.message,
                  stack: error.stack,
                });
              }),
            );
          });
        }),
      );
    }
  }
  for (const name of Object.getOwnPropertyNames(
    ReplicaHandlerGroupRetirementRequestMethods.prototype)) {
    if (name === LOCAL_STR_CONSTRUCTOR) continue;
    Object.defineProperty(ReplicaHandler.prototype, name,
      Object.getOwnPropertyDescriptor(
        ReplicaHandlerGroupRetirementRequestMethods.prototype, name));
  }
}

export {assignReplicaHandlerGroupRetirementRequestMethods};

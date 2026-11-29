import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
import {
  PARTICIPANT_ACK_FIELD,
  PARTICIPANT_ACK_RESULT,
  WORKFLOW_ERROR_MSG,
  hasAdvancedParticipantCheckpoint,
  mergeParticipantCheckpoint,
  readParticipantCurrentStatus,
} from './workflow-constants.js';

// The participant key and status an acknowledgement names, both required
// before any workflow or participant state is read.
function readAckIdentity(ack) {
  const participantKey =
    ack?.[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY] || '';
  if (!participantKey) {
    throw new Error(WORKFLOW_ERROR_MSG.PARTICIPANT_KEY_REQUIRED);
  }
  const ackStatus = readStateField(ack?.[PARTICIPANT_ACK_FIELD.STATUS]);
  if (ackStatus === STATE_ABSENT) {
    throw new Error(WORKFLOW_ERROR_MSG.ACK_STATUS_REQUIRED);
  }
  return {participantKey, ackStatus};
}

/**
 * Participant acknowledgement methods for DurableWorkflowCoordinator:
 * the typed ack path (fence validation, duplicate detection, the
 * explicit participant transition graph, and durable participant
 * persistence). Split out of the coordinator to keep it within its
 * size budget; mixed onto the prototype below.
 */
class WorkflowParticipantAckMethods {
  /** @private */
  async persistStageParticipantStatesBatch(workflow, entries) {
    if (entries.length === 0) return;
    const attemptedStatuses = entries.map((entry) => entry.participant.status);
    try {
      await this.persistParticipantsBatch(entries.map((entry) => entry.participant));
    } catch (error) {
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (workflow.participants.get(entry.participantKey) === entry.participant &&
            entry.participant.status === attemptedStatuses[index]) {
          entry.rollbackToTransient();
        }
      }
      throw error;
    }
  }

  /** @private */
  async executeBatchedParticipantStage(
    workflow, participantKeys, transientStatus, successStatus, failureStatus,
    operation, concurrent,
  ) {
    const failedParticipants = [];
    const entries = [];
    const transientUpdatedAt = this.now();
    for (const participantKey of participantKeys) {
      const currentParticipant = workflow.participants.get(participantKey);
      if (!currentParticipant) {
        failedParticipants.push({
          participantId: null, participantKey,
          error: WORKFLOW_ERROR_MSG.ENLISTED_PARTICIPANTS_MISSING,
        });
        continue;
      }
      const participant = {...currentParticipant, status: transientStatus,
        updatedAt: transientUpdatedAt, lastError: null};
      workflow.participants.set(participantKey, participant);
      entries.push({
        participantKey, participant, failure: null,
        rollbackToTransient: () => {
          participant.status = transientStatus;
          participant.updatedAt = transientUpdatedAt;
          participant.lastError = null;
        },
      });
    }
    const runOne = async (entry) => {
      try {
        await operation(entry.participantKey, entry.participant);
        entry.participant.status = successStatus;
        entry.participant.updatedAt = this.now();
        entry.participant.lastError = null;
      } catch (error) {
        entry.participant.status = failureStatus;
        entry.participant.updatedAt = this.now();
        entry.participant.lastError = error.message;
        entry.failure = {
          participantId: entry.participant.participantId,
          participantKey: entry.participantKey,
          error: error.message,
        };
      }
    };
    if (concurrent) {
      await Promise.all(entries.map((entry) => runOne(entry)));
    } else {
      for (const entry of entries) await runOne(entry);
    }
    for (const entry of entries) {
      if (entry.failure) failedParticipants.push(entry.failure);
    }
    await this.persistStageParticipantStatesBatch(workflow, entries);
    return failedParticipants;
  }

  /**
   * Process a typed participant acknowledgement with fence validation.
   *
   * Validates workflow identity, participant identity, and fence token
   * before persisting the acknowledgement. Returns a typed result so the
   * caller can distinguish accepted, stale, duplicate, and not-found
   * outcomes without catching exceptions.
   *
   * @param {string} workflowId - Workflow ID.
   * @param {Object} ack - Acknowledgement payload.
   * @param {string} ack.participantKey - Participant key.
   * @param {string} ack.status - New participant status.
   * @param {number} [ack.fenceToken] - Epoch or lease token.
   * @param {Object} [ack.checkpoint] - Resumable checkpoint data.
   * @return {Promise<Object>} Typed acknowledgement result with
   *   `result` (PARTICIPANT_ACK_RESULT), `participantKey`, and
   *   optional `reason`.
   */
  async acknowledgeParticipant(workflowId, ack) {
    const {participantKey, ackStatus} = readAckIdentity(ack);

    const workflow = this.requireWorkflow(workflowId);
    const participant = workflow.participants.get(participantKey);
    if (!participant) {
      return this.rejectAckParticipantNotFound(
        workflowId, participantKey, ackStatus,
      );
    }

    // Fence token validation: reject stale acknowledgements.
    const ackFence = ack?.[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
    if (ackFence !== undefined && ackFence !== null) {
      const currentFence = participant.fenceToken;
      if (currentFence != null && !(ackFence >= currentFence)) {
        return this.rejectAckStaleFence(workflowId, participant, participantKey,
          ackStatus, ackFence);
      }
      participant.fenceToken = ackFence;
    }

    // Duplicate detection: same status already acknowledged, unless the
    // acknowledgement advances the durable participant checkpoint.
    const checkpoint = ack?.[PARTICIPANT_ACK_FIELD.CHECKPOINT];
    if (this.isDuplicateAckWithoutCheckpointAdvance(participant, ackStatus, checkpoint)) {
      return this.rejectAckDuplicate(
        workflowId, participant, participantKey, ackStatus,
      );
    }

    // Explicit participant transition graph: when wired, reject any
    // (from, to) edge the graph does not declare — the coordinator
    // never silently applies an out-of-graph transition.
    const graphRejection = this.validateAckTransitionOrCheckpointRefresh(
      workflowId,
      participant,
      participantKey,
      ackStatus,
      checkpoint,
    );
    if (graphRejection) {
      return graphRejection;
    }

    // Apply acknowledgement.
    const now = this.now();
    participant.status = ackStatus;
    participant.acknowledgedAt = now;
    participant.updatedAt = now;

    // Persist checkpoint data alongside participant state.
    if (checkpoint !== undefined && checkpoint !== null) {
      participant.checkpoint = mergeParticipantCheckpoint(
        participant.checkpoint, checkpoint,
      );
    }

    await this.persistParticipant(participant);

    return {
      result: PARTICIPANT_ACK_RESULT.ACCEPTED,
      participantKey,
      acknowledgedAt: now,
    };
  }

  isDuplicateAckWithoutCheckpointAdvance(participant, ackStatus, checkpoint) {
    return participant.status === ackStatus &&
      participant.acknowledgedAt !== undefined &&
      !hasAdvancedParticipantCheckpoint(participant.checkpoint, checkpoint);
  }

  validateAckTransitionOrCheckpointRefresh(
    workflowId, participant, participantKey, ackStatus, checkpoint,
  ) {
    if (participant.status === ackStatus &&
        hasAdvancedParticipantCheckpoint(participant.checkpoint, checkpoint)) {
      return null;
    }
    return this.validateParticipantTransitionGraph(
      workflowId, participant, participantKey, ackStatus,
    );
  }

  /**
   * Build the typed PARTICIPANT_NOT_FOUND rejection and emit the
   * rejection diagnostic.
   * @param {string} workflowId
   * @param {string} participantKey
   * @param {string} ackStatus
   * @return {Object}
   * @private
   */
  rejectAckParticipantNotFound(workflowId, participantKey, ackStatus) {
    const notFoundResult = {
      result: PARTICIPANT_ACK_RESULT.PARTICIPANT_NOT_FOUND,
      participantKey,
      reason: WORKFLOW_ERROR_MSG.participantNotFound(participantKey),
    };
    this.emitAckRejectionDiagnostic(workflowId, participantKey, {
      rejectionResult: PARTICIPANT_ACK_RESULT.PARTICIPANT_NOT_FOUND,
      reason: notFoundResult.reason,
      receivedStatus: ackStatus,
    });
    return notFoundResult;
  }

  /**
   * Report a fence rejection already decided by the acknowledgement owner.
   * @param {string} workflowId
   * @param {Object} participant - Current participant record.
   * @param {string} participantKey
   * @param {string} ackStatus
   * @param {*} ackFence - Fence offered by the caller, including an absent fence.
   * @return {Object}
   * @private
   */
  rejectAckStaleFence(
    workflowId, participant, participantKey, ackStatus, ackFence,
  ) {
    const currentFence = participant.fenceToken;
    const staleResult = {
      result: PARTICIPANT_ACK_RESULT.STALE_FENCE,
      participantKey,
      reason: WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN,
      currentFenceToken: currentFence,
      receivedFenceToken: ackFence,
    };
    this.emitAckRejectionDiagnostic(workflowId, participantKey, {
      rejectionResult: PARTICIPANT_ACK_RESULT.STALE_FENCE,
      reason: WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN,
      receivedStatus: ackStatus,
      currentFenceToken: currentFence,
      receivedFenceToken: ackFence,
    });
    return staleResult;
  }

  /**
   * Build the typed DUPLICATE rejection and emit the rejection
   * diagnostic.
   * @param {string} workflowId
   * @param {Object} participant - Current participant record.
   * @param {string} participantKey
   * @param {string} ackStatus
   * @return {Object}
   * @private
   */
  rejectAckDuplicate(workflowId, participant, participantKey, ackStatus) {
    const duplicateResult = {
      result: PARTICIPANT_ACK_RESULT.DUPLICATE,
      participantKey,
      reason: WORKFLOW_ERROR_MSG.DUPLICATE_TRANSITION,
    };
    this.emitAckRejectionDiagnostic(workflowId, participantKey, {
      rejectionResult: PARTICIPANT_ACK_RESULT.DUPLICATE,
      reason: WORKFLOW_ERROR_MSG.DUPLICATE_TRANSITION,
      receivedStatus: ackStatus,
      currentStatus: participant.status,
    });
    return duplicateResult;
  }

  /**
   * Validate one acknowledgement against the wired participant
   * transition graph. Returns the typed INVALID_TRANSITION rejection
   * when the (from, to) edge is not declared, else null.
   * @param {string} workflowId
   * @param {Object} participant - Current participant record.
   * @param {string} participantKey
   * @param {string} ackStatus
   * @return {Object|null}
   * @private
   */
  validateParticipantTransitionGraph(
    workflowId,
    participant,
    participantKey,
    ackStatus,
  ) {
    if (typeof this.isParticipantTransitionAllowed !== 'function' ||
        this.isParticipantTransitionAllowed(
          participantKey,
          readParticipantCurrentStatus(participant),
          ackStatus,
        )) {
      return null;
    }
    const invalidResult = {
      result: PARTICIPANT_ACK_RESULT.INVALID_TRANSITION,
      participantKey,
      reason: WORKFLOW_ERROR_MSG.PARTICIPANT_INVALID_TRANSITION,
      currentStatus: readParticipantCurrentStatus(participant),
      receivedStatus: ackStatus,
    };
    this.emitAckRejectionDiagnostic(workflowId, participantKey, {
      rejectionResult: PARTICIPANT_ACK_RESULT.INVALID_TRANSITION,
      reason: WORKFLOW_ERROR_MSG.PARTICIPANT_INVALID_TRANSITION,
      receivedStatus: ackStatus,
      currentStatus: readParticipantCurrentStatus(participant),
    });
    return invalidResult;
  }
}

export {WorkflowParticipantAckMethods};

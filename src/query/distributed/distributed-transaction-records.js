import {
  mintTransactionId,
  participantIdOf,
} from './distributed-transaction-identity.js';
import {
  noteParticipantRowMutation,
} from './distributed-transaction-telemetry.js';

const LOCAL_STR_STRING = 'string';

const distributedTransactionRecordMethods = {
  async persistTransactionRecord(tx) {
    await this.workflowCoordinator.persistWorkflowState(tx.workflowId);
  },

  /**
   * Persist selected participants for a transaction.
   * @param {Object} tx - Transaction state.
   * @param {string[]} partitionIds - Participant IDs to persist.
   * @return {Promise<void>}
   * @private
   */

  async persistParticipants(tx, partitionIds) {
    const participants = [];
    for (const partitionId of partitionIds) {
      const participant = tx.participants.get(partitionId);
      if (participant) {
        participants.push(participant);
      }
    }
    await Promise.all(
      participants.map((participant) =>
        this.persistParticipantRecord(tx, participant)),
    );
  },

  /**
   * Persist one participant record through callback.
   * @param {Object} tx - Transaction state.
   * @param {Object} participant - Participant state.
   * @return {Promise<void>}
   * @private
   */

  async persistParticipantRecord(tx, participant) {
    await this.workflowCoordinator.persistParticipantState(
      tx.workflowId,
      participant.partitionId,
    );
  },

  trackInFlightWriteOperationPersist(persistPromise) {
    if (!persistPromise) {
      return Promise.resolve();
    }
    if (!(this.inFlightWriteOperationPersists instanceof Set)) {
      this.inFlightWriteOperationPersists = new Set();
    }
    let tracked = null;
    tracked = Promise.resolve(persistPromise)
      .catch(() => {})
      .finally(() => {
        this.inFlightWriteOperationPersists.delete(tracked);
      });
    this.inFlightWriteOperationPersists.add(tracked);
    return tracked;
  },

  async awaitAllPendingTransactionRecordWork() {
    while (
      this.inFlightWriteOperationPersists instanceof Set &&
      this.inFlightWriteOperationPersists.size > 0
    ) {
      await Promise.allSettled(Array.from(this.inFlightWriteOperationPersists));
    }
  },

  /**
   * Mint a transaction identity: 128 random bits, with no node, boot
   * incarnation, sequence, session or clock component (TX1 design 2.1, seam
   * B/S). Its uniqueness is the insert-once row's primary key, which BEGIN
   * writes before any participant work.
   * @param {string} _sessionId - Session ID (routing context only).
   * @return {string} Transaction ID.
   * @private
   */

  createTransactionId(_sessionId) {
    return mintTransactionId();
  },
};

const {
  persistTransactionRecord,
  persistParticipants,
  persistParticipantRecord,
} = distributedTransactionRecordMethods;

/**
 * Build a deterministic participant ID.
 * @param {string} transactionId - Transaction ID.
 * @param {string} partitionId - Partition ID.
 * @return {string} Participant ID.
 * @private
 */

function createParticipantId(transactionId, partitionId) {
  return participantIdOf(transactionId, partitionId);
}

/**
 * Parse serialized JSON array payloads.
 * @param {*} value - Raw value.
 * @return {string[]} Parsed array.
 * @private
 */

function parseJsonArrayField(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry));
  }
  if (typeof value !== LOCAL_STR_STRING || !value.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch (_parseErr) {
    return [];
  }
}

/**
 * Resolve one numeric field from snake_case/camelCase row keys.
 * @param {Object} row - Source row.
 * @param {string} snakeKey - Snake-case key.
 * @param {string} camelKey - Camel-case key.
 * @return {number|null} Parsed numeric value.
 * @private
 */

function resolveFiniteNumberField(row, snakeKey, camelKey) {
  if (Number.isFinite(row?.[snakeKey])) {
    return row[snakeKey];
  }
  if (Number.isFinite(row?.[camelKey])) {
    return row[camelKey];
  }
  return null;
}

/**
 * Return ordered participant IDs for API responses.
 * @param {Object} tx - Transaction state.
 * @return {string[]} Ordered participant IDs.
 * @private
 */

function getOrderedParticipantIds(tx) {
  return Array.from(tx.participants.keys()).sort();
}

/**
 * Return ordered participant details for API responses.
 * @param {Object} tx - Transaction state.
 * @return {Object[]} Ordered participant records.
 * @private
 */

function getOrderedParticipantDetails(tx) {
  return Array.from(tx.participants.values())
    .map((participant) => ({...participant}))
    .sort((left, right) => left.partitionId.localeCompare(right.partitionId));
}


function buildParticipantPersistencePayload(participant) {
  return {
    participantId: participant.participantId,
    transactionId: participant.transactionId || participant.workflowId,
    partitionId: participant.partitionId || participant.participantKey,
    status: participant.status,
    lastError: participant.lastError,
    createdAt: participant.createdAt,
    updatedAt: participant.updatedAt,
  };
}

async function persistWorkflowParticipant(coordinator, participant) {
  const payload = buildParticipantPersistencePayload(participant);
  noteParticipantRowMutation(coordinator, payload.transactionId);
  await coordinator.persistParticipant(payload);
}

async function persistWorkflowParticipantsBatch(coordinator, participants) {
  if (!Array.isArray(participants) || participants.length === 0) return;
  const records = participants.map(buildParticipantPersistencePayload);
  if (coordinator.hasBatchParticipantPersistence) {
    noteParticipantRowMutation(coordinator, records[0].transactionId);
    await coordinator.persistParticipantsBatch(records);
    return;
  }
  for (const record of records) {
    noteParticipantRowMutation(coordinator, record.transactionId);
    await coordinator.persistParticipant(record);
  }
}

export {
  distributedTransactionRecordMethods,
  persistTransactionRecord,
  persistParticipants,
  persistParticipantRecord,
  persistWorkflowParticipant,
  persistWorkflowParticipantsBatch,
  createParticipantId,
  parseJsonArrayField,
  resolveFiniteNumberField,
  getOrderedParticipantIds,
  getOrderedParticipantDetails,
};

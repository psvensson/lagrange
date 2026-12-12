/**
 * Message Group Service - runtime raft timing reconfiguration through the
 * operation port, and committed-entry application to the local state
 * machine (the system-table cache).
 * Requirements: 6.1, 6.2, 6.4, 6.5, 7.1, 7.2, 7.3, 7.4
 */
import {RAFT_ELECTION_TIMING} from '../raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../raft/raft-operation-port-constants.js';
import {
  applyPortRaftTimingConfig,
  readPortEffectiveRaftTiming,
} from '../raft/raft-rs-operation-port.js';
import {computeReplicaElectionTimeouts} from
  '../raft/replica-election-timeouts.js';
import {normalizeCauseId} from '../utils/cause-id.js';
import {
  MESSAGE_GROUP_COMMAND_TYPE,
  MESSAGE_GROUP_SERVICE_ERROR_MSG,
  MESSAGE_GROUP_SERVICE_LOG_MSG,
} from './constants.js';
import {isMessageGroupCommandType} from
  './message-group-committed-command-admission.js';
import {MESSAGE_GROUP_SERVICE_LITERAL} from
  './message-group-service-runtime-support.js';
import {captureCdcEvents, copyCdcEvent} from '../cdc/cdc-event-envelope.js';
import {hasDurableCdcEvents} from '../cdc/cdc-delivery-outcome.js';
import {registerCdcCommittedAcceptance} from './message-group-cdc-committed-acceptance.js';

function isValidTimingConfig(timingConfig, hasTickInterval) {
  const tickIntervalMs = timingConfig.tickIntervalMs;
  return Number.isFinite(timingConfig.heartbeatIntervalMs) &&
    Number.isFinite(timingConfig.electionTimeoutMinMs) &&
    Number.isFinite(timingConfig.electionTimeoutMaxMs) &&
    (!hasTickInterval ||
      (Number.isFinite(tickIntervalMs) && tickIntervalMs > 0)) &&
    timingConfig.electionTimeoutMinMs <= timingConfig.electionTimeoutMaxMs;
}

// One committed CDC change applied to the system-table cache. Its applied
// announcement runs once the entry's transaction has committed, and reports
// its own failure: an announcement cannot reverse what committed.
function applyCommittedCdcChange(service, change, {index, effects},
  announcement) {
  service.cdcHandler.applyImmediate(change, {skipSubscriptionCheck: true});
  effects.afterCommit.push(() => {
    try {
      service.emit(MESSAGE_GROUP_SERVICE_LITERAL.CDCAPPLIED, announcement);
    } catch (error) {
      service.logger.error(
        MESSAGE_GROUP_SERVICE_LOG_MSG.COMMITTED_ENTRY_EFFECT_FAILED,
        {groupId: service.groupId, logIndex: index, error: error.message},
      );
    }
  });
}

const COMMITTED_COMMAND_APPLICATION = Object.freeze({
  // A message is tracked by its pending delivery; its entry is the record.
  [MESSAGE_GROUP_COMMAND_TYPE.MESSAGE]: () => {},
  [MESSAGE_GROUP_COMMAND_TYPE.CDC]: (service, committed) => {
    const command = committed.command;
    applyCommittedCdcChange(service, {
      ...copyCdcEvent(command),
      timestamp: command.timestamp || service.hlcClock.now().toString(),
      causeId: normalizeCauseId(command.causeId),
    }, committed, command);
  },
  [MESSAGE_GROUP_COMMAND_TYPE.CDC_BATCH]: (service, committed) => {
    const events = hasDurableCdcEvents(committed.command.events) ?
      captureCdcEvents(committed.command.events) :
      service.normalizeCDCBatchEvents(committed.command.events);
    // Receipt registration below binds every captured member, so application
    // must consume that exact membership without consulting an array iterator.
    for (let eventIndex = 0; eventIndex < events.length; eventIndex += 1) {
      const event = events[eventIndex];
      const causeId = normalizeCauseId(event.causeId);
      applyCommittedCdcChange(service, {
        ...copyCdcEvent(event),
        causeId,
      }, committed, {
        tableName: event.tableName,
        operation: event.operation,
        data: event.data,
        logIndex: committed.index,
        causeId,
      });
    }
  },
  [MESSAGE_GROUP_COMMAND_TYPE.ACK]: (service, {command}) => {
    service.acknowledgedMessages.add(command.messageId);
  },
  [MESSAGE_GROUP_COMMAND_TYPE.COMPACT_FLOOR]: (service, committed) => {
    const floor = Number(committed.command?.safeCompactIndex);
    if (!Number.isSafeInteger(floor) || floor <= 0) {
      return;
    }
    const bounded = Math.min(floor, Number(committed.index));
    const current = Number.isSafeInteger(service.certifiedCompactFloorIndex) ?
      service.certifiedCompactFloorIndex : 0;
    if (bounded > current) {
      service.certifiedCompactFloorIndex = bounded;
    }
  },
});

/**
 * Attach runtime raft-timing reconfiguration and committed-entry application
 * to the MessageGroupService prototype.
 * @param {Function} serviceClass - The MessageGroupService class.
 * @return {void}
 */
function assignRaftTiming(serviceClass) {
  Object.assign(serviceClass.prototype, {
    /**
     * Apply raft timing configuration to this live replica.
     * @param {Object} timingConfig
     * @param {number} timingConfig.heartbeatIntervalMs
     * @param {number} timingConfig.electionTimeoutMinMs
     * @param {number} timingConfig.electionTimeoutMaxMs
     * @param {number} [timingConfig.tickIntervalMs]
     * @return {boolean} True when applied to an initialized raft instance.
     */
    applyRaftTimingConfig(timingConfig = {}) {
      const previousTickIntervalMs =
        this.raftTimingConfig?.tickIntervalMs || null;
      const hasTickInterval = Object.prototype.hasOwnProperty.call(
        timingConfig,
        'tickIntervalMs',
      );
      if (!isValidTimingConfig(timingConfig, hasTickInterval)) {
        return false;
      }
      const heartbeatMs = timingConfig.heartbeatIntervalMs;
      const tickIntervalMs = timingConfig.tickIntervalMs;
      const {electionMinMs, electionMaxMs, jitterMs} =
        computeReplicaElectionTimeouts({
          replicaId: this.replicaId,
          replicaIds: this.replicaIds,
          baseElectionMinMs: timingConfig.electionTimeoutMinMs,
          baseElectionMaxMs: timingConfig.electionTimeoutMaxMs,
          electionJitterPerReplicaMs:
            RAFT_ELECTION_TIMING.JITTER_PER_REPLICA_MS,
        });
      this.raftTimingConfig = {
        heartbeatMs,
        baseElectionMinMs: timingConfig.electionTimeoutMinMs,
        baseElectionMaxMs: timingConfig.electionTimeoutMaxMs,
        electionMinMs,
        electionMaxMs,
        tickIntervalMs: hasTickInterval ?
          tickIntervalMs :
          this.raftTimingConfig?.tickIntervalMs || null,
      };
      const shouldRearmTimer =
        !this.shouldSuppressJoinPhaseRaftParticipation() &&
        (!this.deferElection || this.electionStarted);
      const outcome = applyPortRaftTimingConfig(this, {
        heartbeatMs,
        electionMinMs,
        electionMaxMs,
        hasTickInterval,
        tickIntervalMs,
        previousTickIntervalMs,
        rearmTimer: shouldRearmTimer,
      });
      if (outcome.logExtra) {
        this.logger.info(
          MESSAGE_GROUP_SERVICE_LITERAL.APPLIED_RUNTIME_RAFT_TIMING_CONFIGURATION,
          {
            groupId: this.groupId,
            replicaId: this.replicaId,
            heartbeatMs,
            electionMinMs,
            electionMaxMs,
            tickIntervalMs: hasTickInterval ? tickIntervalMs : null,
            ...outcome.logExtra,
            jitterMs,
            rearmTimer: shouldRearmTimer,
          },
        );
      }
      return outcome.applied;
    },
    effectiveRaftTiming() {
      return readPortEffectiveRaftTiming(this.raft);
    },
    /**
     * Apply a tick interval to the live port.
     * @param {number} tickIntervalMs
     * @return {boolean} True when the port took it.
     */
    applyRuntimeTickInterval(tickIntervalMs) {
      if (
        !this.raft ||
        !Number.isFinite(tickIntervalMs) ||
        tickIntervalMs <= 0
      ) {
        return false;
      }
      // Reconfiguring the tick is synchronous work: its turn settles here.
      const configured = this.raft.configureTick({tickIntervalMs});
      return configured.settled &&
        configured.result.outcome === RAFT_OPERATION_OUTCOME.CORE_OK;
    },
    /**
     * Apply one committed entry to the state machine, inside the
     * transaction that advances the replica's applied state. Synchronous:
     * every announcement is an effect that runs after that transaction
     * commits. A committed type the committed-command owner never admits
     * fails the application (the group's host failure) rather than being
     * skipped.
     * Requirements: 6.1, 6.2, 6.4, 6.5
     * @param {Object} committed - {command, index, term, effects}.
     * @return {void}
     */
    applyCommittedEntry(committed, cdcCommitLifetime = null) {
      const type = committed.command?.type;
      if (!isMessageGroupCommandType(type)) {
        throw new Error(
          `${MESSAGE_GROUP_SERVICE_ERROR_MSG.UNKNOWN_COMMITTED_COMMAND}: ` +
          `${JSON.stringify(type ?? null)} at index ${committed.index}`);
      }
      COMMITTED_COMMAND_APPLICATION[type](this, committed);
      if (type === MESSAGE_GROUP_COMMAND_TYPE.CDC ||
          type === MESSAGE_GROUP_COMMAND_TYPE.CDC_BATCH) {
        registerCdcCommittedAcceptance(this, committed, cdcCommitLifetime);
      }
    },
  });
}

export {assignRaftTiming};

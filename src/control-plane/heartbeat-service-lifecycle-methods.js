import {ConfigurationManager} from '../config/configuration-manager.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {SERVICE_STATUS, STATE, STRING} from '../constants/index.js';
import {TABLES} from '../constants/tables.js';
import {buildPublicationActiveGateHandoffContract} from './publication-active-gate-handoff-contract.js';
import {TRANSPORT_CONFIG_KEY, TRANSPORT_DEFAULT} from '../constants/transport.js';
import {assertCritical} from '../utils/assert.js';
import {
  HEARTBEAT_DEFAULT,
  HEARTBEAT_ERROR_MSG,
  HEARTBEAT_EVENT,
  HEARTBEAT_LOG_MSG,
  HEARTBEAT_STATE,
} from './heartbeat-service-constants.js';
import {resolveRenewalIntervalMs} from './node-ready-lease-authority.js';
import {
  recordHeartbeatPublicationAttempt,
  recordHeartbeatPublicationSuccess,
} from './heartbeat-service-write-coalescing.js';
import {HEARTBEAT_SERVICE_LITERAL, ONE, ZERO} from './heartbeat-service-runtime-state.js';
import {MEMBERSHIP_PUBLICATION_READ_SOURCE} from
  './membership-publication-row-contract.js';
import {
  buildPublicationActiveGateMembershipConvergence,
  buildPublicationActiveGateReadinessByNodeId,
  buildPublicationActiveGateSnapshotCoverage,
} from './publication-active-gate-handoff-contract-helpers.js';
import {
  applyNodeTerminalTransition,
  isNodeTerminalTransitionCompleted,
  isNodeTerminalTransitionRefused,
} from './node-terminal-transition-fence.js';
import {
  readWaitClock,
  reportWaitBoundSpent,
} from '../logging/wait-bound-spent.js';

// Phase 4 (4.1c): the membership-publication reconcile is only ever triggered on
// recovering nodes, never on the stable leader — so when those nodes defer to the
// leader (4.1a/b) nothing drives publication. This periodic leader-side driver
// closes that gap: on each heartbeat tick the control_plane_publications
// write-leader enqueues a membership reconcile (idempotent — a no-op once
// converged), so the authority always drives the cluster-wide publication to
// completion. Unconditional since 2026-07-02 (no-flag policy).
// Diagnostics for the EXISTING leader-driven reconcile tick (research, not a new
// mechanism): why does runScheduledMembershipPublicationReconcileTick not drive
// publication during the stall? Transition-logged at warn so it lands in bundles.
const SCHEDULED_RECONCILE_NO_SERVICE_MSG =
  'Scheduled membership reconcile tick: no membershipPublicationService';
const SCHEDULED_RECONCILE_DIAG_MSG =
  'Scheduled membership reconcile tick: owner/leadership state';
// ends-on: NODES terminal shutdown write and authoritative readback settle
const NODE_SHUTDOWN_TRANSITION_BUDGET_MS = 3000;
// A spent heartbeat bound is a failure and is visible: one wait_bound_spent
// ERROR naming what was awaited and the last observed state.
const HEARTBEAT_ATTEMPT_WAIT = Object.freeze({
  wait: 'heartbeatAttemptTimeoutMs',
  awaited: 'heartbeat attempt completion (stats + node-state publication)',
});
const NODE_STATE_REPORTER_WAIT = Object.freeze({
  wait: 'nodeStateReporterTimeoutMs',
  awaited: 'node-state reporter acknowledgement of the lifecycle request',
});
const HEARTBEAT_ATTEMPT_STAGE = Object.freeze({
  STARTED: 'started',
  STATS: 'stats',
  PUBLISH: 'publish',
});

function buildHeartbeatPublicationObservation(service) {
  const diagnostics = service.heartbeatPublicationDiagnostics || {};
  return {
    publicationPath: diagnostics.publicationPath ?? null,
    targetNodeId: diagnostics.targetNodeId ?? null,
    lastFailureStage: diagnostics.lastFailureStage ?? null,
    reporterVisibilityState: service.nodeHeartbeatReporterVisibilityState ?? null,
  };
}

function reportHeartbeatAttemptSpent(service, attempt) {
  reportWaitBoundSpent(service.logger, {
    ...HEARTBEAT_ATTEMPT_WAIT,
    boundMs: service.heartbeatAttemptTimeoutMs,
    elapsedMs: service.now() - attempt.startedAtMs,
    lastObserved: () => ({
      attemptStage: attempt.stage,
      ...buildHeartbeatPublicationObservation(service),
    }),
    scope: {
      nodeId: service.nodeId,
      attemptId: attempt.id,
      consecutiveFailures: service.heartbeatConsecutiveFailures,
    },
    subject: service.nodeId,
  });
}

function reportNodeStateReporterSpent(service, payload, boundMs, startedAtMs) {
  reportWaitBoundSpent(service.logger, {
    ...NODE_STATE_REPORTER_WAIT,
    boundMs,
    elapsedMs: service.now() - startedAtMs,
    lastObserved: () => ({
      reporterSettled: false,
      requestedState: payload?.state ?? null,
      publicationMode: payload?.publicationMode ?? null,
      requireDurableCompletion: payload?.requireDurableCompletion === true,
      ...buildHeartbeatPublicationObservation(service),
    }),
    scope: {nodeId: service.nodeId},
    subject: service.nodeId,
  });
}

class HeartbeatServiceLifecycleMethods {
  /**
   * Initialize the heartbeat service.
   * Transitions: CREATED → INITIALIZED
   */ initialize() {
    assertCritical(this.nodeId, HEARTBEAT_ERROR_MSG.MISSING_NODE_ID);
    assertCritical(this.nodeAddress, HEARTBEAT_ERROR_MSG.MISSING_NODE_ADDRESS);
    assertCritical(this.cdcIntegrationService, HEARTBEAT_ERROR_MSG.MISSING_CDC);
    assertCritical(this.systemTableCache, HEARTBEAT_ERROR_MSG.MISSING_CACHE);
    this.state = HEARTBEAT_STATE.INITIALIZED;
    this.logger.info(HEARTBEAT_LOG_MSG.INITIALIZED, {
      nodeId: this.nodeId,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      heartbeatAttemptTimeoutMs: this.heartbeatAttemptTimeoutMs,
    });
  }
  /**
   * Resolve per-attempt heartbeat timeout.
   * Keeps the timeout inside the ready-lease budget so one stalled
   * write cannot suppress all future lease refreshes.
   * @param {number|undefined} overrideMs
   * @return {number}
   * @private
   */ resolveHeartbeatAttemptTimeoutMs(overrideMs) {
    if (Number.isFinite(overrideMs) && overrideMs > ZERO) {
      return Math.floor(overrideMs);
    }
    const config = ConfigurationManager.getInstance();
    const configuredTransportTimeoutMs = config.get(TRANSPORT_CONFIG_KEY.MESSAGE_TIMEOUT_MS);
    const transportMessageTimeoutMs =
      Number.isFinite(configuredTransportTimeoutMs) && configuredTransportTimeoutMs > ZERO ?
        Math.floor(configuredTransportTimeoutMs) :
        TRANSPORT_DEFAULT.MESSAGE_TIMEOUT_MS;
    const leaseSafetyWindowMs = resolveRenewalIntervalMs(this.readyLeaseMs);
    const transportSafetyWindowMs =
      transportMessageTimeoutMs + HEARTBEAT_DEFAULT.ATTEMPT_TIMEOUT_SAFETY_MARGIN_MS;
    const defaultTimeoutMs = Math.max(
      this.heartbeatIntervalMs,
      leaseSafetyWindowMs,
      transportSafetyWindowMs,
    );
    const maxSafeTimeoutMs = Math.max(ONE, this.readyLeaseMs - this.heartbeatIntervalMs);
    return Math.max(ONE, Math.min(defaultTimeoutMs, maxSafeTimeoutMs));
  }
  /**
   * Resolve one bounded query timeout for heartbeat write-side SQL.
   * Keeps write routing below the outer heartbeat-attempt watchdog so
   * failed writes do not continue consuming resources after the attempt
   * has already been marked as timed out.
   * @return {number}
   * @private
   */ resolveHeartbeatWriteQueryTimeoutMs() {
    return Math.max(
      ONE,
      this.heartbeatAttemptTimeoutMs - HEARTBEAT_DEFAULT.ATTEMPT_TIMEOUT_SAFETY_MARGIN_MS,
    );
  }
  /**
   * Bound how long one successful reporter visibility proof can be reused
   * before the next heartbeat forces another authoritative verification read.
   * @param {number|null|undefined} overrideMs
   * @return {number}
   * @private
   */ resolveReporterVisibilitySuccessTtlMs(overrideMs) {
    if (Number.isFinite(overrideMs) && overrideMs > ZERO) {
      return Math.floor(overrideMs);
    }
    return Math.max(
      this.heartbeatIntervalMs,
      Math.floor(this.readyLeaseMs / HEARTBEAT_SERVICE_LITERAL.VALUE_2),
    );
  }
  /**
   * Bound how often failed or unverified reporter visibility checks can
   * re-trigger authoritative readback while the hot heartbeat path is active.
   * @param {number|null|undefined} overrideMs
   * @return {number}
   * @private
   */ resolveReporterVisibilityRetryIntervalMs(overrideMs) {
    if (Number.isFinite(overrideMs) && overrideMs > ZERO) {
      return Math.floor(overrideMs);
    }
    return Math.max(
      HEARTBEAT_DEFAULT.REPORTER_VISIBILITY_RETRY_INTERVAL_MS,
      this.reporterVisibilitySuccessTtlMs,
    );
  }
  /**
   * Bound the reporter call inside the overall heartbeat write budget.
   * @param {number|null|undefined} heartbeatWriteQueryTimeoutMs
   * @return {number}
   * @private
   */ resolveNodeStateReporterTimeoutMs(heartbeatWriteQueryTimeoutMs) {
    const writeTimeoutMs = Number(heartbeatWriteQueryTimeoutMs);
    if (!Number.isFinite(writeTimeoutMs) || writeTimeoutMs <= ZERO) {
      return ONE;
    }
    const reporterSlackMs = Math.min(
      HEARTBEAT_DEFAULT.ATTEMPT_TIMEOUT_SAFETY_MARGIN_MS,
      Math.max(ONE, Math.floor(writeTimeoutMs / 5)),
    );
    return Math.max(ONE, writeTimeoutMs - reporterSlackMs);
  }
  /**
   * Return true when one node-state reporter error was raised by the local
   * reporter timeout watchdog.
   * @param {Error|Object|null} error
   * @return {boolean}
   * @private
   */ isNodeStateReporterTimeoutError(error) {
    return error?.code === HEARTBEAT_SERVICE_LITERAL.NODE_STATE_REPORTER_TIMEOUT;
  }
  /**
   * Build one typed missing-node-row error for steady-state heartbeats.
   * @param {string} operation
   * @return {Error}
   * @private
   */ buildMissingNodeRowError(operation = HEARTBEAT_SERVICE_LITERAL.HEARTBEAT) {
    const error = new Error(`${HEARTBEAT_ERROR_MSG.NODE_ROW_MISSING}: ${this.nodeId}`);
    error.code = HEARTBEAT_SERVICE_LITERAL.NODE_ROW_MISSING;
    error.nodeId = this.nodeId;
    error.operation = operation;
    return error;
  }
  /**
   * Execute node-state reporter with an explicit timeout budget.
   * @param {Object} payload
   * @param {number} timeoutMs
   * @return {Promise<Object>}
   * @private
   */ async callNodeStateReporterWithTimeout(payload, timeoutMs) {
    const boundedTimeoutMs = Number(timeoutMs);
    if (!Number.isFinite(boundedTimeoutMs) || boundedTimeoutMs <= ZERO) {
      return this.nodeStateReporter(payload);
    }
    let timeoutHandle = null;
    let settled = false;
    const startedAtMs = readWaitClock(this);
    return new Promise((resolve, reject) => {
      const finalize = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutHandle) {
          this.clearTimeoutFn(timeoutHandle);
          timeoutHandle = null;
        }
        callback(value);
      };
      timeoutHandle = this.setTimeoutFn(() => {
        reportNodeStateReporterSpent(this, payload, boundedTimeoutMs, startedAtMs);
        const timeoutError = new Error(`Node-state reporter timed out after ${boundedTimeoutMs}ms`);
        timeoutError.code = HEARTBEAT_SERVICE_LITERAL.NODE_STATE_REPORTER_TIMEOUT;
        timeoutError.publicationDiagnostics = {
          publicationPath: HEARTBEAT_SERVICE_LITERAL.NODE_STATE_REPORTER,
        };
        finalize(reject, timeoutError);
      }, boundedTimeoutMs);
      if (typeof timeoutHandle?.unref === 'function') {
        timeoutHandle.unref();
      }
      Promise.resolve()
        .then(() => this.nodeStateReporter(payload))
        .then((result) => {
          finalize(resolve, result);
        })
        .catch((error) => {
          finalize(reject, error);
        });
    });
  }
  /**
   * Set the node-state reporter used for control-plane mediated heartbeats.
   * @param {Function|null} reporter - Async reporter callback.
   */ setNodeStateReporter(reporter) {
    this.nodeStateReporter = typeof reporter === 'function' ? reporter : null;
  }
  /**
   * Enable or disable reporter success visibility verification.
   * Join-time READY publication may opt into one proof, while steady-state
   * heartbeats should not keep re-querying the canonical nodes row.
   * @param {boolean} enabled
   */ setVerifyReporterVisibilityOnSuccess(enabled) {
    this.verifyReporterVisibilityOnSuccess = enabled === true;
  }
  /**
   * Start periodic heartbeats.
   * Transitions: INITIALIZED → RUNNING
   * @param {Object} [options] - Heartbeat options.
   * @param {Function} [options.getStats] - Async fn returning node stats.
   * @param {Object} [options.stats] - Static node stats snapshot.
   * @param {Array<string>} [options.capabilities] - Node capabilities.
   */ start(options = {}) {
    if (this.state !== HEARTBEAT_STATE.INITIALIZED) {
      throw new Error(HEARTBEAT_ERROR_MSG.NOT_INITIALIZED);
    }
    if (this.heartbeatTimer) {
      return;
    }
    this.state = HEARTBEAT_STATE.RUNNING;
    const sendHeartbeat = async () => {
      if (this.state !== HEARTBEAT_STATE.RUNNING || this.heartbeatInFlight === true) {
        return;
      }
      const attempt = this.beginHeartbeatAttempt();
      try {
        let stats = options.stats;
        if (options.getStats) {
          attempt.stage = HEARTBEAT_ATTEMPT_STAGE.STATS;
          try {
            stats = await options.getStats();
          } catch (error) {
            if (!attempt.timedOut) {
              this.recordFailure('stats', error.message);
            }
            return;
          }
        }
        if (attempt.timedOut) {
          return;
        }
        attempt.stage = HEARTBEAT_ATTEMPT_STAGE.PUBLISH;
        try {
          await this.sendHeartbeat(stats, options.capabilities);
        } catch (error) {
          if (!attempt.timedOut) {
            this.recordFailure('register', error.message);
          }
          return;
        }
        if (attempt.timedOut) {
          return;
        }
        this.heartbeatCount++;
        if (this.heartbeatConsecutiveFailures > 0) {
          this.logger.info(HEARTBEAT_LOG_MSG.HEARTBEAT_RECOVERED, {
            nodeId: this.nodeId,
            previousFailures: this.heartbeatConsecutiveFailures,
          });
          this.heartbeatConsecutiveFailures = 0;
          this.heartbeatPublicationDiagnostics.consecutiveFailures = 0;
        }
        this.emit(HEARTBEAT_EVENT.HEARTBEAT_SENT, {
          nodeId: this.nodeId,
          count: this.heartbeatCount,
        });
      } finally {
        this.completeHeartbeatAttempt(attempt);
      }
    };
    const heartbeatTick = () => {
      sendHeartbeat();
      // This interval callback is the sole scheduler for membership reconciliation.
      // Reconciliation has its own in-flight guard and publication-owner check; it
      // must never retain heartbeat attempt ownership or suppress the next lease
      // renewal while a publication read/reconcile is slow.
      this.runScheduledMembershipPublicationReconcileTick();
    };
    this.heartbeatTimer = this.setIntervalFn(heartbeatTick, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer?.unref === 'function') {
      this.heartbeatTimer.unref();
    }
    heartbeatTick();
    this.logger.info(HEARTBEAT_LOG_MSG.STARTED, {nodeId: this.nodeId});
  }
  /**
   * Run one scheduled membership publication reconcile tick.
   * If local node is publication owner and missingPublishedCount > 0,
   * drives the owner reconcile directly.
   * @return {Promise<void>}
   */
  async runScheduledMembershipPublicationReconcileTick() {
    if (!this.membershipPublicationService) {
      if (this.scheduledReconcileNoServiceLogged !== true) {
        this.scheduledReconcileNoServiceLogged = true;
        this.logger?.warn?.(SCHEDULED_RECONCILE_NO_SERVICE_MSG, {
          nodeId: this.nodeId,
        });
      }
      this.scheduledReconcileObligationEnabled = false;
      return;
    }
    if (this.scheduledReconcileTickInFlight === true) {
      return;
    }
    this.scheduledReconcileTickInFlight = true;
    try {
      const partitions = this.systemTableCache?.getAll(TABLES.PARTITIONS) || [];
      const pubPartition = partitions.find(
        (p) => p.table_id === TABLES.CONTROL_PLANE_PUBLICATIONS ||
          p.table_name === TABLES.CONTROL_PLANE_PUBLICATIONS,
      );
      const isOwner = pubPartition?.leader_node_id === this.nodeId;

      const reconcileDiagSnapshot =
        `found=${!!pubPartition} owner=${isOwner} ` +
        `leader=${pubPartition?.leader_node_id || 'none'}`;
      if (this.scheduledReconcileDiagSnapshot !== reconcileDiagSnapshot) {
        this.scheduledReconcileDiagSnapshot = reconcileDiagSnapshot;
        this.logger?.warn?.(SCHEDULED_RECONCILE_DIAG_MSG, {
          nodeId: this.nodeId,
          isOwner,
          pubPartitionFound: !!pubPartition,
          pubPartitionLeaderNodeId: pubPartition?.leader_node_id || null,
          partitionRowCount: partitions.length,
        });
      }

      if (!isOwner) {
        this.scheduledReconcileObligationEnabled = false;
        return;
      }

      const planningSnapshot =
        await this.membershipPublicationService.readPublicationPlanningSnapshot({
          readSource:
            MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED,
        });

      if (!planningSnapshot) {
        return;
      }

      const handoffContract = buildPublicationActiveGateHandoffContract({
        nodeRows: planningSnapshot.nodeRows,
        readinessByNodeId:
          buildPublicationActiveGateReadinessByNodeId(planningSnapshot),
        snapshotCoverage:
          buildPublicationActiveGateSnapshotCoverage(planningSnapshot),
        publicationConvergence:
          buildPublicationActiveGateMembershipConvergence(planningSnapshot),
      });

      const missingCount = handoffContract?.missingPublishedCount ?? 0;
      if (missingCount > 0) {
        this.scheduledReconcileObligationEnabled = true;
        await this.membershipPublicationService.reconcileActiveGateMembershipPublication(
          handoffContract,
          {...planningSnapshot, reconcileAuthoritativeMembershipPublication: true},
        );
      } else {
        this.scheduledReconcileObligationEnabled = false;
      }
    } catch (error) {
      this.logger.error('Error in scheduled membership publication reconcile tick', {
        message: error?.message,
        stack: error?.stack,
      });
    } finally {
      this.scheduledReconcileTickInFlight = false;
    }
  }
  /**
   * Stop periodic heartbeats.
   * Transitions: RUNNING → STOPPED
   * @return {void}
   */ stop() {
    if (this.heartbeatTimer) {
      this.clearIntervalFn(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.activeHeartbeatAttempt?.timeoutHandle) {
      this.clearTimeoutFn(this.activeHeartbeatAttempt.timeoutHandle);
      this.activeHeartbeatAttempt.timeoutHandle = null;
    }
    this.activeHeartbeatAttempt = null;
    this.heartbeatInFlight = false;
    this.state = HEARTBEAT_STATE.STOPPED;
    this.logger.info(HEARTBEAT_LOG_MSG.STOPPED, {nodeId: this.nodeId});
  }
  /**
   * The final graceful-shutdown mutation of this node's own row; the
   * predicate is the exact node id + boot incarnation.
   * @param {Object} gateway
   * @param {Object} whereClause
   * @param {Object} shutdownRow
   * @param {Object} writeOptions
   * @return {Promise<Object>}
   */ writeShutdownRowAtIncarnation(gateway, whereClause, shutdownRow,
    writeOptions) {
    return gateway.updateSystemTableRow(
      SYSTEM_TABLE_NAME.NODES,
      whereClause,
      shutdownRow,
      writeOptions,
    );
  }
  /**
   * Publish one terminal node row before graceful shutdown tears down the
   * control-plane path. This lets immediate rejoin reuse the same node ID
   * without waiting for ready-lease expiry.
   * @return {Promise<boolean>} True when a shutdown row was published.
   */ async reportNodeShutdown() {
    const now = this.now();
    const existing = this.systemTableCache?.get(SYSTEM_TABLE_NAME.NODES, this.nodeId) || null;
    if (!existing) {
      this.logger.info(HEARTBEAT_LOG_MSG.SHUTDOWN_STATUS_SKIPPED, {
        nodeId: this.nodeId,
        reason: HEARTBEAT_SERVICE_LITERAL.NODE_ROW_MISSING_FROM_CACHE,
      });
      return false;
    }
    const shutdownRow = {
      node_address: this.nodeAddress || existing?.node_address || STRING.UNKNOWN,
      cpu_cores: Number.isFinite(existing?.cpu_cores) ? existing.cpu_cores : 0,
      memory_mb: Number.isFinite(existing?.memory_mb) ? existing.memory_mb : 0,
      disk_gb: Number.isFinite(existing?.disk_gb) ? existing.disk_gb : 0,
      memory_usage_percent: Number.isFinite(existing?.memory_usage_percent) ?
        existing.memory_usage_percent :
        0,
      disk_usage_percent: Number.isFinite(existing?.disk_usage_percent) ?
        existing.disk_usage_percent :
        0,
      status: SERVICE_STATUS.STOPPED,
      connection_state: STATE.DISCONNECTED,
      capabilities: existing?.capabilities || STRING.EMPTY_JSON_ARRAY,
      last_heartbeat: now,
      ready_lease_expires_at: null,
    };
    const queryTimeoutMs = Math.min(
      this.resolveHeartbeatWriteQueryTimeoutMs(),
      NODE_SHUTDOWN_TRANSITION_BUDGET_MS,
    );
    recordHeartbeatPublicationAttempt({
      diagnostics: this.heartbeatPublicationDiagnostics,
      heartbeatConsecutiveFailures: this.heartbeatConsecutiveFailures,
      startedAtMs: now,
    });
    // The final mutation carries this process's exact boot incarnation, so a
    // previous incarnation can never stop its replacement; a zero-row or
    // unknown outcome is resolved by the NODES owner's readback within the
    // same shared shutdown transition budget.
    const gateway = this.getControlPlaneSystemTableGateway();
    const transition = await applyNodeTerminalTransition({
      gateway,
      nodeId: this.nodeId,
      bootIncarnation: this.bootIncarnation,
      destination: {
        status: shutdownRow.status,
        connection_state: shutdownRow.connection_state,
      },
      timeoutMs: queryTimeoutMs,
      now: () => this.now(),
      write: (whereClause, budget) => this.writeShutdownRowAtIncarnation(
        gateway, whereClause, shutdownRow,
        {queryTimeoutMs: budget?.writeTimeoutMs ?? queryTimeoutMs}),
    });
    if (!isNodeTerminalTransitionCompleted(transition.outcome)) {
      if (transition.error &&
          !isNodeTerminalTransitionRefused(transition.outcome)) {
        throw transition.error;
      }
      this.logger.info(HEARTBEAT_LOG_MSG.SHUTDOWN_STATUS_SKIPPED, {
        nodeId: this.nodeId,
        reason: transition.outcome,
        bootIncarnation: this.bootIncarnation,
        knownIncarnation: transition.knownIncarnation ?? null,
      });
      return false;
    }
    recordHeartbeatPublicationSuccess({
      diagnostics: {publicationPath: HEARTBEAT_SERVICE_LITERAL.NODE_SHUTDOWN_CDC_UPDATE},
      heartbeatConsecutiveFailures: this.heartbeatConsecutiveFailures,
      heartbeatPublicationDiagnostics: this.heartbeatPublicationDiagnostics,
      now,
      serviceLiteral: HEARTBEAT_SERVICE_LITERAL,
    });
    this.logger.info(HEARTBEAT_LOG_MSG.SHUTDOWN_STATUS_PUBLISHED, {
      nodeId: this.nodeId,
      publicationPath: HEARTBEAT_SERVICE_LITERAL.NODE_SHUTDOWN_CDC_UPDATE,
    });
    return true;
  }
  /**
   * Begin one guarded heartbeat attempt with a timeout watchdog.
   * @return {{id: number, timedOut: boolean, timeoutHandle: Object|null}}
   * @private
   */ beginHeartbeatAttempt() {
    const attempt = {
      id: this.heartbeatAttemptSequence + ONE,
      timedOut: false,
      timeoutHandle: null,
      startedAtMs: this.now(),
      stage: HEARTBEAT_ATTEMPT_STAGE.STARTED,
    };
    this.heartbeatAttemptSequence = attempt.id;
    this.activeHeartbeatAttempt = attempt;
    this.heartbeatInFlight = true;
    recordHeartbeatPublicationAttempt({
      diagnostics: this.heartbeatPublicationDiagnostics,
      heartbeatConsecutiveFailures: this.heartbeatConsecutiveFailures,
      startedAtMs: attempt.startedAtMs,
    });
    attempt.timeoutHandle = this.setTimeoutFn(() => {
      if (attempt.timedOut) {
        return;
      }
      attempt.timedOut = true;
      reportHeartbeatAttemptSpent(this, attempt);
      this.recordFailure(
        HEARTBEAT_SERVICE_LITERAL.ATTEMPT_TIMEOUT,
        `Heartbeat attempt timed out after ${this.heartbeatAttemptTimeoutMs}ms`,
      );
      if (this.activeHeartbeatAttempt?.id === attempt.id) {
        this.activeHeartbeatAttempt = null;
        this.heartbeatInFlight = false;
      }
    }, this.heartbeatAttemptTimeoutMs);
    if (typeof attempt.timeoutHandle?.unref === 'function') {
      attempt.timeoutHandle.unref();
    }
    return attempt;
  }
  /**
   * Complete one heartbeat attempt and release ownership if still current.
   * @param {{id: number, timeoutHandle: Object|null}|null} attempt
   * @private
   */ completeHeartbeatAttempt(attempt) {
    if (!attempt) {
      return;
    }
    if (attempt.timeoutHandle) {
      this.clearTimeoutFn(attempt.timeoutHandle);
      attempt.timeoutHandle = null;
    }
    if (this.activeHeartbeatAttempt?.id === attempt.id) {
      this.activeHeartbeatAttempt = null;
      this.heartbeatInFlight = false;
    }
  }
}

function defineHeartbeatServiceLifecycleMethods(HeartbeatService) {
  const methodDescriptors = Object.getOwnPropertyDescriptors(
    HeartbeatServiceLifecycleMethods.prototype,
  );
  delete methodDescriptors.constructor;
  Object.defineProperties(HeartbeatService.prototype, methodDescriptors);
}

export {defineHeartbeatServiceLifecycleMethods};

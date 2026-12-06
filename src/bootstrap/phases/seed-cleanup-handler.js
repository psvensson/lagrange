/**
 * Seed Cleanup Handler — handles bootstrap failure cleanup and
 * graceful shutdown for the seed bootstrap service.
 *
 * Extracted from BootstrapService to keep the orchestrator thin.
 * The class receives required dependencies via constructor injection.
 */

import {LatencyTopologySetup} from '../shared/latency-topology-setup.js';
import {retireMessageGroupTransportHandler} from
  '../shared/message-group-transport-handler.js';
import {ADDRESS, ENTITY_TYPE} from '../../constants/index.js';
import {
  BOOTSTRAP_CLEANUP_STEP,
  BOOTSTRAP_EVENT,
  BOOTSTRAP_LOG_MSG,
  BOOTSTRAP_PHASE,
  CLEANUP_RESULT,
} from '../bootstrap-constants.js';
import {
  NodeState,
} from '../../node/node-lifecycle-state-machine.js';

const LOCAL_STR_FUNCTION = 'function';
const SERVICE_CLEANUP_PENDING = 'Bootstrap service cleanup remains pending';

/**
 * All cleanup steps in reverse phase order.
 */
const CLEANUP_STEPS_REVERSE_ORDER = Object.freeze([
  BOOTSTRAP_CLEANUP_STEP.CACHE_HYDRATION,
  BOOTSTRAP_CLEANUP_STEP.REGISTRATION,
  BOOTSTRAP_CLEANUP_STEP.PARTITIONS,
  BOOTSTRAP_CLEANUP_STEP.MESSAGE_GROUPS,
  BOOTSTRAP_CLEANUP_STEP.INFRASTRUCTURE,
]);

/**
 * Maps each bootstrap phase to its index in the cleanup order.
 */
const PHASE_TO_CLEANUP_INDEX = Object.freeze({
  [BOOTSTRAP_PHASE.CACHE_HYDRATION]: 0,
  [BOOTSTRAP_PHASE.REGISTRATION]: 1,
  [BOOTSTRAP_PHASE.PARTITIONS]: 2,
  [BOOTSTRAP_PHASE.MESSAGE_GROUPS]: 3,
  [BOOTSTRAP_PHASE.INFRASTRUCTURE]: 4,
});

/**
 * Handles bootstrap failure cleanup and graceful shutdown.
 */
class SeedCleanupHandler {
  /**
   * @param {Object} options
   * @param {Object} options.delegates - Callbacks into the bootstrap
   *   service for accessing mutable state.
   */
  constructor(options = {}) {
    this.delegates = options.delegates || {};
  }

  /**
   * Handle bootstrap failure.
   * @param {Error} error
   * @return {Object}
   */
  async handleBootstrapFailure(error) {
    const d = this.delegates;
    d.setIsShuttingDown(true);
    const logger = d.getLogger();
    const failedPhase = d.getPhase();
    d.setPhase(BOOTSTRAP_PHASE.FAILED);
    d.setLastError(error);
    const duration = Date.now() - d.getStartTime();

    logger.error(BOOTSTRAP_LOG_MSG.BOOTSTRAP_FAILED, {
      nodeId: d.getNodeId(),
      phase: failedPhase,
      duration,
      error: error.message,
      stack: error.stack,
      servicesCreated: d.getServicesCreated(),
    });

    const cleanupContext = {
      failedPhase,
      createdPartitions:
        [...d.getPartitionServices().keys()],
      createdServices: [
        ...d.getMessageGroupServices().keys(),
        ...d.getPartitionServices().keys(),
      ],
      createdMessageGroups:
        d.getMessageGroupsCreated() > 0 ?
          [d.getInitialMessageGroupId()] : [],
      registeredNodeId: d.getNodeId(),
    };

    const cleanup = await this.cleanupFailedBootstrap(
      failedPhase, cleanupContext,
    );

    d.emit(BOOTSTRAP_EVENT.FAILED, {
      nodeId: d.getNodeId(),
      phase: failedPhase,
      duration,
      error: error.message,
      cleanup,
      servicesCreated: d.getServicesCreated(),
    });

    return {
      success: false,
      nodeId: d.getNodeId(),
      duration,
      error: error.message,
      phase: failedPhase,
      cause: error,
      cleanup,
      servicesCreated: d.getServicesCreated(),
    };
  }

  /**
   * Clean up a failed bootstrap in reverse phase order.
   * @param {string} failedPhase
   * @param {Object} cleanupContext
   * @return {Promise<Object>} Frozen cleanup observation.
   */
  async cleanupFailedBootstrap(failedPhase, cleanupContext) {
    const d = this.delegates;
    d.setIsShuttingDown(true);
    await d.settleInfrastructureAcquisitions();
    const logger = d.getLogger();

    logger.info(
      BOOTSTRAP_LOG_MSG.FAILED_BOOTSTRAP_CLEANUP_START, {
        nodeId: d.getNodeId(),
        failedPhase,
        createdPartitions:
          cleanupContext.createdPartitions.length,
        createdServices:
          cleanupContext.createdServices.length,
        createdMessageGroups:
          cleanupContext.createdMessageGroups.length,
      });

    const startIndex = PHASE_TO_CLEANUP_INDEX[failedPhase];
    const effectiveStart = startIndex !== undefined ?
      startIndex : 0;

    const stepsToRun =
      CLEANUP_STEPS_REVERSE_ORDER.slice(effectiveStart);

    const stepResults = {};

    for (const step of stepsToRun) {
      stepResults[step] = await this._executeCleanupStep(
        step, cleanupContext,
      );
    }

    const lifecycleStateMachine =
      d.getLifecycleStateMachine();
    const currentState = lifecycleStateMachine.getState();
    if (currentState !== NodeState.STOPPED) {
      try {
        lifecycleStateMachine.transition(NodeState.STOPPED);
      } catch (err) {
        logger.warn(
          BOOTSTRAP_LOG_MSG
            .FAILED_BOOTSTRAP_CLEANUP_COMPLETE, {
            nodeId: d.getNodeId(),
            transitionError: err.message,
          });
      }
    }

    logger.info(
      BOOTSTRAP_LOG_MSG.FAILED_BOOTSTRAP_CLEANUP_SUMMARY, {
        nodeId: d.getNodeId(),
        failedPhase,
        stepResults,
      });
    return Object.freeze({
      outcome: Object.values(stepResults).includes(CLEANUP_RESULT.ERROR) ?
        CLEANUP_RESULT.ERROR : CLEANUP_RESULT.SUCCESS,
      stepResults: Object.freeze(stepResults),
    });
  }

  /**
   * Execute a single cleanup step.
   * @param {string} step
   * @param {Object} cleanupContext
   * @return {Promise<string>}
   */
  async _executeCleanupStep(step, cleanupContext) {
    switch (step) {
    case BOOTSTRAP_CLEANUP_STEP.CACHE_HYDRATION:
      return this._cleanupCacheHydration();
    case BOOTSTRAP_CLEANUP_STEP.REGISTRATION:
      return this._cleanupRegistration(cleanupContext);
    case BOOTSTRAP_CLEANUP_STEP.PARTITIONS:
      return this._cleanupPartitions();
    case BOOTSTRAP_CLEANUP_STEP.MESSAGE_GROUPS:
      return this._cleanupMessageGroups();
    case BOOTSTRAP_CLEANUP_STEP.INFRASTRUCTURE:
      return this._cleanupInfrastructure();
    default:
      return CLEANUP_RESULT.SKIPPED;
    }
  }

  /**
   * Cleanup step: clear the system table cache.
   * @return {Promise<string>}
   */
  async _cleanupCacheHydration() {
    const d = this.delegates;
    const logger = d.getLogger();
    try {
      logger.info(
        BOOTSTRAP_LOG_MSG.FAILED_BOOTSTRAP_CLEANUP_CACHE, {
          nodeId: d.getNodeId(),
        });
      const cache = d.getSystemTableCacheRef() ||
        d.getSystemTableCacheSafe();
      if (cache && cache.clear) {
        cache.clear();
      }
      d.setSystemTableCacheRef(null);
      logger.info(
        BOOTSTRAP_LOG_MSG.FAILED_BOOTSTRAP_CLEANUP_CACHE_DONE, {
          nodeId: d.getNodeId(),
        });
      return CLEANUP_RESULT.SUCCESS;
    } catch (err) {
      logger.warn(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_CACHE_ERROR, {
          nodeId: d.getNodeId(),
          error: err.message,
          stack: err.stack,
        });
      return CLEANUP_RESULT.ERROR;
    }
  }

  /**
   * Cleanup step: remove partial registration entries.
   * @param {Object} cleanupContext
   * @return {Promise<string>}
   */
  async _cleanupRegistration(cleanupContext) {
    const d = this.delegates;
    const logger = d.getLogger();
    try {
      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_REGISTRATION, {
          nodeId: d.getNodeId(),
          registeredNodeId: cleanupContext.registeredNodeId,
          serviceCount:
            cleanupContext.createdServices.length,
          partitionCount:
            cleanupContext.createdPartitions.length,
          messageGroupCount:
            cleanupContext.createdMessageGroups.length,
        });

      await this.quiesceRebalancers();
      d.stopUnifiedLifecycleOwners();

      const systemTableWriter = d.getSystemTableWriter();
      if (systemTableWriter && systemTableWriter.disable) {
        systemTableWriter.disable();
      }
      d.setSystemTableWriter(null);
      await LatencyTopologySetup.stop(d.getLatencyTopology());
      d.setLatencyTopology(null);

      await this.shutdownSqlQueryEngine(d);
      d.clearCdcIntegrationService();
      await d.clearRuntimeServiceHandler();
      d.stopAndClearControlPlaneServices();
      await d.clearRpcClient();
      await d.clearReplicaStateMachine();
      d.clearEpochManager();
      await d.clearReplicaHandler();
      d.clearTablePolicyService();
      d.clearRebalanceCoordinator();
      d.clearNodeReadyRebalanceState();

      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_REGISTRATION_DONE, {
          nodeId: d.getNodeId(),
        });
      return CLEANUP_RESULT.SUCCESS;
    } catch (err) {
      logger.warn(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_REGISTRATION_ERROR, {
          nodeId: d.getNodeId(),
          error: err.message,
          stack: err.stack,
        });
      return CLEANUP_RESULT.ERROR;
    }
  }

  /**
   * Cleanup step: stop and destroy partition services.
   * @return {Promise<string>}
   */
  async _cleanupPartitions() {
    const d = this.delegates;
    const logger = d.getLogger();
    try {
      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_PARTITIONS, {
          nodeId: d.getNodeId(),
          partitionCount: d.getPartitionServices().size,
        });

      await this.shutdownServiceMap({
        logger,
        services: d.getPartitionServices(),
        successLogMessage: BOOTSTRAP_LOG_MSG.PARTITION_CLEANED,
        failureLogMessage: BOOTSTRAP_LOG_MSG.PARTITION_CLEANUP_FAILED,
      });

      // partition.shutdown() retired its exact handler through the replica
      // lifecycle owner, and no successor can occupy the address before this
      // point; a by-address removal here could only remove a successor's
      // handler. Router shutdown is the node-lifetime backstop.
      d.resetPartitionReplicas();

      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_PARTITIONS_DONE, {
          nodeId: d.getNodeId(),
        });
      return CLEANUP_RESULT.SUCCESS;
    } catch (err) {
      logger.warn(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_PARTITIONS_ERROR, {
          nodeId: d.getNodeId(),
          error: err.message,
          stack: err.stack,
        });
      return CLEANUP_RESULT.ERROR;
    }
  }

  /**
   * Cleanup step: stop and destroy message group services.
   * @return {Promise<string>}
   */
  async _cleanupMessageGroups() {
    const d = this.delegates;
    const logger = d.getLogger();
    try {
      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_MESSAGE_GROUPS, {
          nodeId: d.getNodeId(),
          messageGroupCount:
            d.getMessageGroupServices().size,
        });

      await this.shutdownMessageGroupServices(logger);
      d.resetMessageGroupReplicas();

      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_MESSAGE_GROUPS_DONE,
        {nodeId: d.getNodeId()},
      );
      return CLEANUP_RESULT.SUCCESS;
    } catch (err) {
      logger.warn(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_MESSAGE_GROUPS_ERROR,
        {
          nodeId: d.getNodeId(),
          error: err.message,
          stack: err.stack,
        });
      return CLEANUP_RESULT.ERROR;
    }
  }

  /**
   * Cleanup step: stop the message router and transport.
   * @return {Promise<string>}
   */
  async _cleanupInfrastructure() {
    const d = this.delegates;
    const logger = d.getLogger();
    try {
      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_INFRASTRUCTURE, {
          nodeId: d.getNodeId(),
        });

      d.stopUnifiedLifecycleOwners();

      const messageRouter = d.getMessageRouter();
      if (messageRouter && messageRouter.shutdown) {
        await messageRouter.shutdown();
        d.setMessageRouter(null);
      }

      const transport = d.getTransport();
      if (transport && transport.shutdown &&
          transport !== messageRouter) {
        await transport.shutdown();
      }
      d.setTransport(null);
      d.closeOriginalSeedAttempt();

      logger.info(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_INFRASTRUCTURE_DONE,
        {nodeId: d.getNodeId()},
      );
      return CLEANUP_RESULT.SUCCESS;
    } catch (err) {
      logger.warn(
        BOOTSTRAP_LOG_MSG
          .FAILED_BOOTSTRAP_CLEANUP_INFRASTRUCTURE_ERROR,
        {
          nodeId: d.getNodeId(),
          error: err.message,
          stack: err.stack,
        });
      return CLEANUP_RESULT.ERROR;
    }
  }

  /**
   * Stop all rebalancer and coordinator activity.
   * @return {Promise<void>}
   */
  async quiesceRebalancers() {
    const d = this.delegates;
    const logger = d.getLogger();

    const partitionTasks =
      [...d.getPartitionServices().entries()].map(
        async ([replicaId, partition]) => {
          if (!partition ||
              typeof partition.quiesceRebalancing !==
                'function') {
            return;
          }
          try {
            await partition.quiesceRebalancing();
          } catch (error) {
            logger.warn(
              BOOTSTRAP_LOG_MSG.PARTITION_CLEANUP_FAILED, {
                replicaId,
                error: error.message,
              });
          }
        },
      );

    const messageGroupTasks =
      [...d.getMessageGroupServices().entries()]
        .map(async ([replicaId, messageGroup]) => {
          if (!messageGroup ||
              typeof messageGroup.quiesceRebalancing !==
                'function') {
            return;
          }
          try {
            await messageGroup.quiesceRebalancing();
          } catch (error) {
            logger.warn(
              BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_CLEANUP_FAILED, {
                replicaId,
                error: error.message,
              });
          }
        });

    await Promise.all(
      [...partitionTasks, ...messageGroupTasks],
    );

    const rebalanceCoordinator = d.getRebalanceCoordinator();
    if (rebalanceCoordinator) {
      try {
        await rebalanceCoordinator.shutdown();
      } catch (error) {
        logger.warn(
          BOOTSTRAP_LOG_MSG
            .FAILED_BOOTSTRAP_CLEANUP_REGISTRATION_ERROR, {
            nodeId: d.getNodeId(),
            error: error.message,
          });
      }
      d.clearRebalanceCoordinator();
    }
  }

  /**
   * Clean up partially initialized services (graceful shutdown).
   * @return {Promise<void>}
   */
  async cleanup() {
    const d = this.delegates;
    const logger = d.getLogger();

    d.setIsShuttingDown(true);
    await d.settleInfrastructureAcquisitions();
    logger.info(BOOTSTRAP_LOG_MSG.CLEANUP_START, {
      nodeId: d.getNodeId(),
      messageGroupServices:
        d.getMessageGroupServices().size,
      partitionServices: d.getPartitionServices().size,
    });

    d.clearNodeReadyRebalanceState();
    d.stopUnifiedLifecycleOwners();
    this.signalShutdownToQueryAndCdc(d);
    await this.quiesceRebalancers();
    await LatencyTopologySetup.stop(d.getLatencyTopology());
    d.setLatencyTopology(null);
    await this.shutdownSharedRuntimeDependencies(d);
    await d.clearReplicaStateMachine();
    this.disableSystemTableWriter(d);
    d.clearEpochManager();
    await d.clearReplicaHandler();

    await this.shutdownServiceMap({
      logger,
      services: d.getPartitionServices(),
      successLogMessage: BOOTSTRAP_LOG_MSG.PARTITION_CLEANED,
      failureLogMessage: BOOTSTRAP_LOG_MSG.PARTITION_CLEANUP_FAILED,
    });
    // Each partition.shutdown() above retired its exact handler through the
    // replica lifecycle owner, after the replica state machine closed and the
    // executor stopped, so no successor can occupy the address before this
    // point: cleanup is never a second handler-removal authority (a
    // by-address removal could only remove a successor's handler). Router
    // shutdown below is the node-lifetime backstop.
    const messageRouter = d.getMessageRouter();
    d.resetPartitionReplicas();

    await this.shutdownMessageGroupServices(logger);
    d.resetMessageGroupReplicas();

    const transport = d.getTransport();
    await this.shutdownTransportAndRouter(d, transport, messageRouter);
    d.closeOriginalSeedAttempt();
    logger.info(BOOTSTRAP_LOG_MSG.CLEANUP_COMPLETE, {
      nodeId: d.getNodeId(),
    });
  }

  async shutdownSharedRuntimeDependencies(d) {
    // Stop all runtime drivers (request/call cell workers) BEFORE the
    // runtime service handler clears its replica bookkeeping: the
    // per-replica REMOVE_REPLICA stop path never runs at whole-node
    // teardown, so without this sweep the cell Workers keep the event
    // loop alive after the rest of the node is down.
    const serviceRuntimeLifecycle =
      d.getServiceRuntimeLifecycle?.() || null;
    if (
      typeof serviceRuntimeLifecycle?.shutdown === LOCAL_STR_FUNCTION
    ) {
      await serviceRuntimeLifecycle.shutdown({logger: d.getLogger()});
    }
    await d.clearRuntimeServiceHandler();
    d.stopAndClearControlPlaneServices();
    await d.clearRpcClient();
    await this.shutdownSqlQueryEngine(d);
  }

  signalShutdownToQueryAndCdc(d) {
    const cdcIntegrationService = d.getCdcIntegrationService?.() || null;
    cdcIntegrationService?.markShuttingDown?.();
    const sqlQueryEngine =
      d.getSqlQueryEngine?.() ||
      cdcIntegrationService?.sqlQueryEngine ||
      null;
    sqlQueryEngine?.queryExecutor?.markShuttingDown?.();
  }

  async shutdownSqlQueryEngine(d) {
    const cdcIntegrationService = d.getCdcIntegrationService?.() || null;
    // Mark the CDC service shutting down before nulling the engine so its
    // routed-mutation retry-budget loop stops re-arming instead of retrying the
    // engine-less write forever and holding the event loop open after teardown.
    if (typeof cdcIntegrationService?.markShuttingDown === LOCAL_STR_FUNCTION) {
      cdcIntegrationService.markShuttingDown();
    }
    const sqlQueryEngine =
      d.getSqlQueryEngine?.() ||
      d.getCdcIntegrationService?.()?.sqlQueryEngine ||
      null;
    if (sqlQueryEngine && typeof sqlQueryEngine.shutdown === LOCAL_STR_FUNCTION) {
      await sqlQueryEngine.shutdown();
    }
    if (cdcIntegrationService?.sqlQueryEngine === sqlQueryEngine) {
      cdcIntegrationService.sqlQueryEngine = null;
    }
    d.releaseSqlQueryEngine?.(sqlQueryEngine);
  }

  disableSystemTableWriter(d) {
    const systemTableWriter = d.getSystemTableWriter();
    if (systemTableWriter?.disable) {
      systemTableWriter.disable();
    }
    d.setSystemTableWriter(null);
  }

  async shutdownServiceMap(options) {
    const closeErrors = [];
    // A late old completion may only discharge its captured object. Newly
    // published entries belong to a subsequent cleanup attempt.
    for (const [replicaId, service] of [...options.services]) {
      try {
        if (service.shutdown) {
          await service.shutdown();
        }
        await options.afterShutdown?.(replicaId, service);
        if (options.services.get(replicaId) === service) {
          options.services.delete(replicaId);
        }
        options.logger.debug(options.successLogMessage, {
          replicaId,
        });
      } catch (error) {
        closeErrors.push(error);
        options.logger.warn(options.failureLogMessage, {
          replicaId,
          error: error.message,
        });
      }
    }
    if (closeErrors.length > 0 || options.services.size > 0) {
      throw new AggregateError(closeErrors, SERVICE_CLEANUP_PENDING);
    }
  }

  async shutdownMessageGroupServices(logger) {
    const d = this.delegates;
    const messageRouter = d.getMessageRouter();
    const nodeId = d.getNodeId();
    await this.shutdownServiceMap({
      logger,
      services: d.getMessageGroupServices(),
      successLogMessage: BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_CLEANED,
      failureLogMessage: BOOTSTRAP_LOG_MSG.MESSAGE_GROUP_CLEANUP_FAILED,
      afterShutdown: async (replicaId, messageGroup) => {
        if (!messageRouter) return;
        await retireMessageGroupTransportHandler({
          messageGroup,
          messageRouter,
          address: `${nodeId}${ADDRESS.SEPARATOR}` +
            `${ENTITY_TYPE.MESSAGE_GROUP}${ADDRESS.SEPARATOR}${replicaId}`,
          replicaId,
        });
      },
    });
  }

  async shutdownTransportAndRouter(d, transport, messageRouter) {
    if (transport && transport.shutdown &&
        transport !== messageRouter) {
      await transport.shutdown();
    }
    d.setTransport(null);
    if (messageRouter?.shutdown) {
      await messageRouter.shutdown();
    }
    d.setMessageRouter(null);
  }
}

export {SeedCleanupHandler};

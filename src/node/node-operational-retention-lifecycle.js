import {OperationalSystemTableRetentionOwner} from
  '../control-plane/operational-system-table-retention-owner.js';
import {LogRetentionService} from '../logging/log-retention-service.js';
import {NODE_SERVICE_EVENT} from './node-constants.js';
import {NodeService} from './node-service.js';

const NODE_SERVICE_OPTION_KEY = 'nodeService';

/**
 * Node-level lifecycle coordinator owning both the leader-driven operational
 * system-table retention owner and the leader-gated log retention service.
 */
class NodeOperationalRetentionLifecycle {
  constructor(options = {}) {
    this.nodeService = options.nodeService ?? null;
    this.timeSource = options.timeSource ?? this.nodeService?.getTimeSource?.() ?? null;
    this.operationalRetentionOwner = new OperationalSystemTableRetentionOwner({
      controlPlaneSystemTableGateway: options.controlPlaneSystemTableGateway,
      cdcIntegrationService: options.cdcIntegrationService,
      isTableWriteLeader: options.isTableWriteLeader,
      timeSource: this.timeSource ?? undefined,
      intervalMs: options.intervalMs,
      initialDelayMs: options.initialDelayMs,
      retentionMs: options.retentionMs,
      batchSize: options.batchSize,
      publicationRetainEpochs: options.publicationRetainEpochs,
      authoritativeReadTimeoutMs: options.authoritativeReadTimeoutMs,
      logger: options.logger,
    });
    this.logRetentionService = new LogRetentionService({
      controlPlaneSystemTableGateway: options.controlPlaneSystemTableGateway,
      cdcIntegrationService: options.cdcIntegrationService,
      isLogsLeader: options.isLogsLeader,
      tablePolicyService: options.tablePolicyService,
      timeSource: this.timeSource ?? undefined,
      retentionPeriodMs: options.logRetentionPeriodMs,
      cleanupIntervalMs: options.logCleanupIntervalMs,
      batchSize: options.logBatchSize,
      maxDeletesPerRun: options.logMaxDeletesPerRun,
      maxRetainedRows: options.logMaxRetainedRows,
      logger: options.logger,
    });
    this.started = false;
    this.shutdownListenerAttached = false;
    this.onNodeShutdown = () => {
      this.stop();
    };
  }

  start() {
    if (this.started) {
      return;
    }
    this.started = true;
    this.operationalRetentionOwner.start();
    this.logRetentionService.initialize();
    this.logRetentionService.startScheduler();
    if (this.nodeService?.once) {
      this.nodeService.once(NODE_SERVICE_EVENT.SHUTDOWN, this.onNodeShutdown);
      this.shutdownListenerAttached = true;
    }
  }

  stop() {
    this.started = false;
    if (this.shutdownListenerAttached) {
      this.nodeService?.off?.(NODE_SERVICE_EVENT.SHUTDOWN, this.onNodeShutdown);
      this.shutdownListenerAttached = false;
    }
    this.operationalRetentionOwner.stop();
    this.logRetentionService.shutdown();
  }

  getStats() {
    return Object.freeze({
      started: this.started,
      operationalTables: this.operationalRetentionOwner.getStats(),
      logs: this.logRetentionService.getStats(),
    });
  }
}

/**
 * Create and start node-level operational system-table and log retention
 * lifecycle bound to the active NodeService instance for clean shutdown.
 * @param {Object} options
 * @return {NodeOperationalRetentionLifecycle}
 */
function startNodeOperationalRetentionLifecycle(options = {}) {
  const nodeService = Object.hasOwn(options, NODE_SERVICE_OPTION_KEY) ?
    options.nodeService :
    NodeService.instance;
  const lifecycle = new NodeOperationalRetentionLifecycle({
    ...options,
    nodeService,
  });
  lifecycle.start();
  return lifecycle;
}

export {
  NodeOperationalRetentionLifecycle,
  startNodeOperationalRetentionLifecycle,
};

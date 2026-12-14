import {createPartitionConstructionHandoff, supersededPartitionConstruction} from
  './shared/partition-service-construction.js';
import {withRaftOpeningCleanupFailure} from '../raft/raft-operation-port.js';
import {NODE_JOINING_SERVICE_SHARED} from './node-joining-service-shared.js';
import {DEFERRED_MESSAGE_GROUP_ACTIVATION_RETRY_DELAY_MS} from './node-joining-constants.js';
import {NodeJoiningReplicaDescriptorCoordination} from './node-joining-replica-descriptor-coordination.js';
import {DeferredPartitionServiceActivationOwner} from
  './shared/deferred-partition-service-activation-owner.js';
import {isEndpointCurrentForNode} from
  '../control-plane/owners/endpoint-incarnation-currentness.js';

const {
  COLUMN,
  ControlPlaneMessageType,
  DEFAULT_NODE_CAPABILITIES,
  NODE_JOINING_SERVICE_LITERAL,
  NodeService,
  SERVICE_DESCRIPTOR_FIELD,
  SERVICE_LIFECYCLE_STATE,
  SERVICE_STATUS,
  TABLES,
  UNIFIED_SERVICE_TYPE,
  activateMessageGroupServiceRows,
  activatePartitionServiceRows,
  assertCritical,
  getControlPlaneMessageRequiredTables,
} = NODE_JOINING_SERVICE_SHARED;

class NodeJoiningMessageGroupRuntimeDelegation extends NodeJoiningReplicaDescriptorCoordination {
  async createJoinPartitionReplica(context) {
    const definition = context?.definition || {};
    const directOptions = context?.replicaOptions || null;
    const serviceId =
      directOptions?.replicaId ||
      definition[SERVICE_DESCRIPTOR_FIELD.SERVICE_ID];
    const options =
      directOptions ||
      this.resolveJoinReplicaOptions(serviceId, UNIFIED_SERVICE_TYPE.PARTITION);
    const existingPartition = this.partitionServices.get(options.replicaId);
    if (existingPartition && existingPartition.initialized !== false) {
      return {status: SERVICE_LIFECYCLE_STATE.CREATED};
    }
    if (existingPartition) {
      await this.stopJoinPartitionReplica(
        {
          [SERVICE_DESCRIPTOR_FIELD.SERVICE_ID]: options.replicaId,
          [SERVICE_DESCRIPTOR_FIELD.REPLICA_ID]: options.replicaId,
        },
        {replicaOptions: options},
      );
    }
    if (options.createDelayMs > 0) {
      await this.sleep(options.createDelayMs);
    }
    const {replicaId, partitionId} = options;
    if (this.partitionServices.has(replicaId)) {
      throw supersededPartitionConstruction(replicaId);
    }
    const handler = this.replicaHandler;
    const tracked = handler?.localServices.get(replicaId);
    const requireCurrent = () => {
      const joiningInactive = this.shuttingDown || this.aborted;
      const handlerChanged = this.replicaHandler !== handler ||
        handler?.shuttingDown === true ||
        handler?.localServices.get(replicaId) !== tracked;
      if (joiningInactive || handlerChanged) {
        throw supersededPartitionConstruction(replicaId);
      }
    };
    const construction = createPartitionConstructionHandoff(replicaId, requireCurrent);
    requireCurrent();
    try {
      const opened = await this.createJoinLocalPartitionService({...options,
        onPartitionConstructed: construction.retain,
      });
      construction.publish(opened);
      this.trackJoinPartitionReplica(replicaId, partitionId, opened);
    } catch (error) {
      const {opened} = construction;
      if (opened) {
        if (handler) {
          await handler.fenceFailedReplicaCreateRuntime(replicaId, partitionId, opened, error);
        } else {
          try {
            await opened.shutdown();
          } catch (cleanup) {
            throw withRaftOpeningCleanupFailure(error, cleanup);
          }
        }
      }
      throw error;
    }
    return {status: SERVICE_LIFECYCLE_STATE.CREATED};
  }
  /**
   * Unified lifecycle start hook for join partition replicas.
   * @param {Object} replicaHandle
   * @param {Object} context
   * @return {Promise<Object>}
   * @private
   */
  async startJoinPartitionReplica(replicaHandle, context) {
    const directOptions = context?.replicaOptions || null;
    const serviceId =
      directOptions?.replicaId ||
      replicaHandle[SERVICE_DESCRIPTOR_FIELD.SERVICE_ID] ||
      replicaHandle[SERVICE_DESCRIPTOR_FIELD.REPLICA_ID];
    const options =
      directOptions ||
      this.resolveJoinReplicaOptions(serviceId, UNIFIED_SERVICE_TYPE.PARTITION);
    const partition = this.partitionServices.get(options.replicaId);
    assertCritical(
      partition,
      `Join partition replica ${options.replicaId} missing at start`,
    );
    if (
      !options.deferElection &&
      typeof partition.startElection === 'function'
    ) {
      partition.startElection();
    }
    return {
      status: SERVICE_LIFECYCLE_STATE.RUNNING,
      deferred: Boolean(options.deferElection),
    };
  }
  /**
   * Unified lifecycle stop hook for join partition replicas.
   * @param {Object} replicaHandle
   * @param {Object} context
   * @return {Promise<Object>}
   * @private
   */
  async stopJoinPartitionReplica(replicaHandle, context) {
    const directOptions = context?.replicaOptions || null;
    const serviceId =
      directOptions?.replicaId ||
      replicaHandle[SERVICE_DESCRIPTOR_FIELD.SERVICE_ID] ||
      replicaHandle[SERVICE_DESCRIPTOR_FIELD.REPLICA_ID];
    const options =
      directOptions ||
      this.resolveJoinReplicaOptions(serviceId, UNIFIED_SERVICE_TYPE.PARTITION);
    const partition = this.partitionServices.get(options.replicaId);
    if (!partition) {
      return {status: SERVICE_LIFECYCLE_STATE.STOPPED};
    }
    const handler = this.replicaHandler;
    if (typeof partition.shutdown === 'function') {
      await partition.shutdown();
    }
    // partition.shutdown() already retired its exact transport handler in the
    // replica lane; a raw by-address unregister here could remove a successor's.
    const replicaId = options.replicaId;
    if (this.partitionServices.get(replicaId) === partition) {
      this.partitionServices.delete(replicaId);
      this.forgetActivatedJoinPartitionReplica(replicaId);
    }
    if (handler === this.replicaHandler && handler?.localServices.get(replicaId) === partition) {
      handler.localServices.delete(replicaId);
    }
    if (handler === this.replicaHandler &&
        handler?.localReplicas.get(replicaId)?.service === partition) {
      handler.localReplicas.delete(replicaId);
    }
    return {status: SERVICE_LIFECYCLE_STATE.STOPPED};
  }
  /**
   * Unified lifecycle start hook for join message-group replicas.
   * @param {Object} replicaHandle
   * @param {Object} _context
   * @return {Promise<Object>}
   * @private
   */
  async startJoinMessageGroupReplica(replicaHandle, _context) {
    return this.createMessageGroupPhase.startJoinMessageGroupReplica(
      replicaHandle,
      _context,
    );
  }
  /**
   * Unified lifecycle stop hook for join message-group replicas.
   * @param {Object} replicaHandle
   * @param {Object} _context
   * @return {Promise<Object>}
   * @private
   */
  async stopJoinMessageGroupReplica(replicaHandle, _context) {
    return this.createMessageGroupPhase.stopJoinMessageGroupReplica(
      replicaHandle,
      _context,
    );
  }
  /**
   * Phase 3a: Create self-hosted message group (3 replicas on this node).
   * Requirements: 8.3 - Services created AFTER self-connection established.
   * @param {Object} assignment - Assignment instructions.
   * @return {Promise<void>}
   * @private
   */
  async phaseCreateSelfHostedMessageGroup(assignment) {
    return this.createMessageGroupPhase.phaseCreateSelfHostedMessageGroup(
      assignment,
    );
  }
  /**
   * Get the leader message group service for sending lifecycle messages.
   * Returns the first local ingress-ready leader, or an ingress-ready relay
   * replica when the leader is remote.
   * @return {Object|null} Message group service or null.
   * @private
   */
  resolveOperationalMessageGroupSelection(options = {}) {
    const requiredTables =
      Array.isArray(options.requiredTables) && options.requiredTables.length > 0 ?
        options.requiredTables :
        getControlPlaneMessageRequiredTables(
          ControlPlaneMessageType.NODE_STATE_UPDATE,
        );
    return this.messageGroupSelectionOwner.resolveOperationalMessageGroupSelection(
      {...options, requiredTables},
    );
  }
  /**
   * Resolve the local message-group transport used for query/data-plane
   * participation. This deliberately avoids control-plane metadata-ingress
   * gating so bootstrap reads can proceed during join convergence.
   * @return {Object}
   * @private
   */
  resolveQueryTransportMessageGroupSelection() {
    return this.messageGroupSelectionOwner.resolveQueryTransportMessageGroupSelection();
  }
  /**
   * Resolve operational ingress after authoritative strict-forward repair for
   * system-table CDC during join convergence.
   * @param {Object} [options]
   * @param {Array<string>} [options.requiredTables]
   * @return {Promise<Object>}
   * @private
   */
  async resolveOperationalMessageGroupSelectionAsync(options = {}) {
    const requiredTables =
      Array.isArray(options.requiredTables) && options.requiredTables.length > 0 ?
        options.requiredTables :
        getControlPlaneMessageRequiredTables(
          ControlPlaneMessageType.NODE_STATE_UPDATE,
        );
    return this.messageGroupSelectionOwner.resolveOperationalMessageGroupSelectionAsync(
      {...options, requiredTables},
    );
  }
  /**
   * Get the operational message-group service for sending lifecycle messages.
   * Returns the first local ingress-ready leader, or an ingress-ready relay
   * replica when the leader is remote.
   * @param {Object} [options]
   * @param {Array<string>} [options.requiredTables]
   * @return {Object|null} Message group service or null.
   * @private
   */
  getLeaderMessageGroupService(options = {}) {
    return this.resolveOperationalMessageGroupSelection(options).service;
  }
  buildMessageGroupOwnerNotReadyError(selection = {}, options = {}) {
    return this.messageGroupSelectionOwner.buildMessageGroupOwnerNotReadyError(
      selection,
      options,
    );
  }
  /**
   * Resolve the message-group service to use for partition CDC propagation.
   * Prefers the current operational ingress and falls back to the captured
   * subscription ingress when it still satisfies metadata-ingress readiness.
   * @param {Object|null} preferredMessageGroupService
   * @param {Object} [options]
   * @param {Array<string>} [options.requiredTables]
   * @return {Promise<Object|null>}
   */
  async resolveCdcPropagationMessageGroup(
    preferredMessageGroupService,
    options = {},
  ) {
    const selection = await this.resolveOperationalMessageGroupSelectionAsync({
      requiredTables: Array.isArray(options.requiredTables) ?
        options.requiredTables :
        [],
      preferredService: preferredMessageGroupService,
      reuseCapturedIngress: true,
    });
    return selection.service || null;
  }
  /**
   * Enforce single-owner invariant before starting a local message-group replica.
   * Unauthorized duplicate startup must fail fast.
   * @param {string} replicaId
   * @return {void}
   * @private
   */
  assertReplicaStartupOwnership(replicaId) {
    return this.joinMessageGroupRuntimeOwner.assertReplicaStartupOwnership(
      replicaId,
    );
  }
  /**
   * Register a message group service in the cluster's services table.
   * This ensures other nodes can discover this replica.
   * @param {string} groupId - Message group ID.
   * @param {string} replicaId - Replica ID.
   * @param {MessageGroupService} service - The message group service.
   * @return {Promise<void>}
   * @private
   */
  async registerMessageGroupService(groupId, replicaId, service, options = {}) {
    return this.createMessageGroupPhase.registerMessageGroupService(
      groupId,
      replicaId,
      service,
      // A join registration is a birth: absent an explicit status the row is
      // born STOPPED and becomes ACTIVE only through the handler-bound
      // activation; an explicit non-STOPPED status stays refused by the row
      // owner's guard.
      {status: SERVICE_STATUS.STOPPED, ...options},
    );
  }
  hasPublishedLocalServiceEndpoints() {
    const systemTableCache = NodeService.getInstance().getSystemTableCache();
    const localEndpointRows =
      systemTableCache?.filter?.(
        TABLES.SERVICE_ENDPOINTS,
        (row) => row?.[COLUMN.NODE_ID] === this.nodeId,
      ) ||
      (systemTableCache?.getAll?.(TABLES.SERVICE_ENDPOINTS) || []).filter(
        (row) => row?.[COLUMN.NODE_ID] === this.nodeId,
      );
    // Only this node's current incarnation's endpoints count as published.
    const nodeRow = systemTableCache?.get?.(TABLES.NODES, this.nodeId) || null;
    return localEndpointRows.some((row) =>
      isEndpointCurrentForNode(row, nodeRow));
  }
  getRegisteredJoinNodeId() {
    const systemTableCache = NodeService.getInstance().getSystemTableCache();
    const nodeRow = systemTableCache?.get?.(TABLES.NODES, this.nodeId);
    return nodeRow ? this.nodeId : null;
  }
  async activateMessageGroupServiceRows(replicaIds = null) {
    const messageGroupServices =
      replicaIds == null ?
        this.messageGroupServices :
        new Map(
          replicaIds
            .map((replicaId) => [
              replicaId,
              this.messageGroupServices.get(replicaId),
            ])
            .filter(([, service]) => service != null),
        );
    const deferredReplicaIds = new Set();
    const activatedCount = await activateMessageGroupServiceRows({
      nodeId: this.nodeId,
      systemTableWriter: this.controlPlaneSystemTableGateway,
      replicaStateMachine: this.replicaStateMachine,
      registrationEvidenceByReplicaId:
        this.createMessageGroupPhase.registrationEvidenceByReplicaId,
      messageRouter: this.messageRouter,
      deferTransientFailures: true,
      onDeferredActivation: ({groupId, replicaId, error}) => {
        deferredReplicaIds.add(replicaId);
        this.logger.warn(
          NODE_JOINING_SERVICE_LITERAL
            .DEFERRING_JOIN_MESSAGE_GROUP_SERVICE_ROW_ACTIVATION,
          {
            nodeId: this.nodeId,
            groupId,
            replicaId,
            error: error?.message || String(error),
          },
        );
      },
      messageGroupServiceHandler: this.messageGroupServiceHandler,
      endpointsPublished: this.hasPublishedLocalServiceEndpoints(),
      messageGroupServices,
    });
    const nextDeferredReplicaIds =
      replicaIds != null &&
      this.deferredMessageGroupServiceReplicaIds instanceof Set ?
        new Set(this.deferredMessageGroupServiceReplicaIds) :
        new Set();
    if (replicaIds != null) {
      for (const replicaId of replicaIds) {
        if (
          messageGroupServices.has(replicaId) &&
          !deferredReplicaIds.has(replicaId)
        ) {
          nextDeferredReplicaIds.delete(replicaId);
        } else {
          nextDeferredReplicaIds.add(replicaId);
        }
      }
    }
    for (const replicaId of deferredReplicaIds) {
      nextDeferredReplicaIds.add(replicaId);
    }
    this.deferredMessageGroupServiceReplicaIds =
      nextDeferredReplicaIds.size > 0 ? nextDeferredReplicaIds : null;
    if (this.deferredMessageGroupServiceReplicaIds) {
      this.scheduleDeferredMessageGroupServiceRowActivationRetry();
    } else {
      this.clearDeferredMessageGroupServiceRowActivationRetry();
    }
    return activatedCount;
  }
  clearDeferredMessageGroupServiceRowActivationRetry() {
    if (this.deferredMessageGroupServiceActivationRetryTimer) {
      clearTimeout(this.deferredMessageGroupServiceActivationRetryTimer);
      this.deferredMessageGroupServiceActivationRetryTimer = null;
    }
  }
  scheduleDeferredMessageGroupServiceRowActivationRetry() {
    if (
      this.deferredMessageGroupServiceActivationRetryTimer ||
      this.aborted ||
      this.shuttingDown ||
      !(this.deferredMessageGroupServiceReplicaIds instanceof Set) ||
      this.deferredMessageGroupServiceReplicaIds.size === 0
    ) {
      return;
    }
    const retryDelayMs =
      Number.isFinite(this.deferredMessageGroupActivationRetryDelayMs) &&
      this.deferredMessageGroupActivationRetryDelayMs > 0 ?
        Math.floor(this.deferredMessageGroupActivationRetryDelayMs) :
        DEFERRED_MESSAGE_GROUP_ACTIVATION_RETRY_DELAY_MS;
    const setTimeoutFn = typeof this.setTimeoutFn === 'function' ?
      this.setTimeoutFn :
      setTimeout;
    const timer = setTimeoutFn(() => {
      this.deferredMessageGroupServiceActivationRetryTimer = null;
      if (
        this.aborted ||
        this.shuttingDown ||
        !(this.deferredMessageGroupServiceReplicaIds instanceof Set) ||
        this.deferredMessageGroupServiceReplicaIds.size === 0
      ) {
        return;
      }
      void this.retryDeferredMessageGroupServiceRowsIfNeeded().catch(() => {});
    }, retryDelayMs);
    timer.unref?.();
    this.deferredMessageGroupServiceActivationRetryTimer = timer;
  }
  async retryDeferredMessageGroupServiceRowsIfNeeded() {
    const pendingIds = this.deferredMessageGroupServiceReplicaIds;
    if (!(pendingIds instanceof Set) || pendingIds.size === 0) {
      this.clearDeferredMessageGroupServiceRowActivationRetry();
      return 0;
    }
    const activatedCount = await this.activateMessageGroupServiceRows([...pendingIds]);
    if (
      activatedCount > 0 &&
      (!(this.deferredMessageGroupServiceReplicaIds instanceof Set) ||
        this.deferredMessageGroupServiceReplicaIds.size === 0)
    ) {
      this.runBackgroundCdcCatchupAfterSubscription?.();
    }
    return activatedCount;
  }
  getDeferredPartitionActivationOwner() {
    if (!this.deferredPartitionActivationOwner) {
      this.deferredPartitionActivationOwner =
        new DeferredPartitionServiceActivationOwner({
          isStopped: () => this.aborted === true || this.shuttingDown === true,
          getPartitionService: (replicaId) =>
            this.partitionServices.get(replicaId) || null,
          getDurableRejoinRestoreState: () => this.durableRejoinRestoreState,
          setDurableRejoinRestoreState: (state) => {
            this.durableRejoinRestoreState = state;
          },
          getRetryDelayMs: () => this.deferredPartitionActivationRetryDelayMs,
          getReadyWaitTimeoutMs: () =>
            this.config?.durableRejoinPartitionActivationTimeoutMs ??
            this.config?.readinessTimeoutMs,
          scheduleTimer: (callback, delayMs) =>
            (this.setTimeoutFn ?? setTimeout)(callback, delayMs),
          cancelTimer: (timer) =>
            (this.clearTimeoutFn ?? clearTimeout)(timer),
          now: () => this.now(),
          sleep: (delayMs) => this.sleep(delayMs),
          activateReplicaBatch: (replicaIds, batchOptions) =>
            this.activateJoinPartitionServiceRows(replicaIds, batchOptions),
          retireSupersededReplica: (details) =>
            this.retireSupersededJoinPartitionReplica(details),
        });
    }
    return this.deferredPartitionActivationOwner;
  }
  hasPendingDeferredPartitionServiceActivations() {
    return this.deferredPartitionActivationOwner?.hasPending() === true;
  }
  clearDeferredPartitionServiceRowActivations() {
    this.deferredPartitionActivationOwner?.clear();
    this.activatedJoinPartitionReplicaServices?.clear();
  }
  isJoinPartitionReplicaAlreadyActivated(replicaId, service) {
    return Boolean(service) &&
      this.activatedJoinPartitionReplicaServices?.get(replicaId) === service;
  }
  recordActivatedJoinPartitionReplica(replicaId, service) {
    if (!service) return;
    if (!(this.activatedJoinPartitionReplicaServices instanceof Map)) {
      this.activatedJoinPartitionReplicaServices = new Map();
    }
    this.activatedJoinPartitionReplicaServices.set(replicaId, service);
  }
  forgetActivatedJoinPartitionReplica(replicaId) {
    this.activatedJoinPartitionReplicaServices?.delete(replicaId);
  }
  async retryDeferredPartitionServiceRowsIfNeeded() {
    if (!this.deferredPartitionActivationOwner) return 0;
    return this.deferredPartitionActivationOwner.retryPendingIfNeeded();
  }
  async awaitDeferredPartitionServiceActivationsForReadySignal(options = {}) {
    if (!this.deferredPartitionActivationOwner?.hasPending()) return;
    await this.deferredPartitionActivationOwner.awaitSettledForReadySignal(
      options,
    );
  }
  async shutdownSupersededJoinPartitionReplica(replicaId, partitionId, service) {
    try {
      await service.shutdown?.();
    } catch (shutdownError) {
      this.logger.warn(
        NODE_JOINING_SERVICE_LITERAL
          .SUPERSEDED_DURABLE_REJOIN_PARTITION_REPLICA_SHUTDOWN_FAILED,
        {
          nodeId: this.nodeId,
          partitionId,
          replicaId,
          error: shutdownError?.message || String(shutdownError),
        },
      );
    }
  }
  async retireSupersededJoinPartitionReplica({
    replicaId,
    partitionId,
    service,
    error,
  }) {
    if (!service || this.partitionServices.get(replicaId) !== service) {
      return;
    }
    this.logger.warn(
      NODE_JOINING_SERVICE_LITERAL
        .RETIRING_SUPERSEDED_DURABLE_REJOIN_PARTITION_REPLICA,
      {
        nodeId: this.nodeId,
        partitionId,
        replicaId,
        error: error?.message || String(error),
      },
    );
    this.partitionServices.delete(replicaId);
    this.forgetActivatedJoinPartitionReplica(replicaId);
    this.replicaHandler?.localServices?.delete?.(replicaId);
    this.replicaHandler?.localReplicas?.delete?.(replicaId);
    await this.shutdownSupersededJoinPartitionReplica(
      replicaId,
      partitionId,
      service,
    );
  }
  async activateJoinPartitionServiceRows(replicaIds = null, options = {}) {
    const partitionServices =
      replicaIds == null ?
        this.partitionServices :
        new Map(
          replicaIds
            .map((replicaId) => [
              replicaId,
              this.partitionServices.get(replicaId),
            ])
            .filter(([, service]) => service != null),
        );
    const owner = this.getDeferredPartitionActivationOwner();
    const deferredIds = new Set();
    const supersededIds = new Set();
    const signal = options.signal || null;
    const expectedReplicaIncarnationByReplicaId =
      options.expectedReplicaIncarnationByReplicaId instanceof Map ?
        options.expectedReplicaIncarnationByReplicaId :
        null;
    const activatedCount = await activatePartitionServiceRows({
      nodeId: this.nodeId,
      systemTableWriter: this.controlPlaneSystemTableGateway,
      replicaStateMachine: this.replicaStateMachine,
      messageRouter: this.messageRouter,
      expectedReplicaIncarnationByReplicaId,
      timeoutMs: options.timeoutMs,
      deadlineMs: options.deadlineMs,
      signal,
      deferTransientFailures: options.deferTransientFailures === true,
      retireSupersededReplicas: options.retireSupersededReplicas === true,
      skipMissingHandlerPreflight: options.skipMissingHandlerPreflight === true,
      onDeferredActivation: ({partitionId, replicaId, service, error}) => {
        if (signal?.aborted) {
          return;
        }
        deferredIds.add(replicaId);
        owner.recordDeferred({
          replicaId,
          partitionId,
          service,
          expectedReplicaIncarnation:
            expectedReplicaIncarnationByReplicaId?.get(replicaId) ?? null,
          error,
        });
        this.logger.warn(
          NODE_JOINING_SERVICE_LITERAL.DEFERRING_JOIN_PARTITION_SERVICE_ROW_ACTIVATION,
          {
            nodeId: this.nodeId,
            partitionId,
            replicaId,
            error: error?.message || String(error),
          },
        );
      },
      onSupersededReplica: async ({partitionId, replicaId, service, error}) => {
        if (signal?.aborted) {
          return;
        }
        supersededIds.add(replicaId);
        await owner.retireSuperseded({replicaId, partitionId, service, error});
      },
      partitionServices,
    });
    if (signal?.aborted) {
      return activatedCount;
    }
    for (const [replicaId, service] of partitionServices.entries()) {
      if (!deferredIds.has(replicaId) && !supersededIds.has(replicaId)) {
        owner.markSettled(replicaId, service);
        this.recordActivatedJoinPartitionReplica(replicaId, service);
      }
    }
    if (owner.hasPending()) {
      owner.scheduleRetry();
    } else {
      owner.clearRetryTimer();
    }
    owner.syncRestoreState();
    return activatedCount;
  }
  startJoinOpportunisticBackfill() {
    return this.querySystemStatePhase.startJoinOpportunisticBackfill();
  }
  /**
   * Persist metadata required for CREATE_SELF_HOSTED joins.
   * Ensures message_groups and per-replica services rows are present before
   * join can complete successfully.
   * @return {Promise<void>}
   * @private
   */
  async registerCreateSelfHostedMetadata() {
    return this.createMessageGroupPhase.registerCreateSelfHostedMetadata();
  }
  /**
   * Phase 3: Wait for message group leadership establishment.
   * @return {Promise<void>}
   * @private
   */
  async phaseWaitForLeadership() {
    return this.waitForLeadershipPhase.phaseWaitForLeadership();
  }
  /**
   * Build bootstrap payload for IDENTIFY message.
   * @return {Object|null} Identify bootstrap payload.
   * @private
   */
  getIdentifyBootstrapPayload() {
    if (!this.bootstrapResponse) {
      return null;
    }
    return {
      seedNodeId: this.seedNodeId,
      seedNodeWsAddress: this.seedNodeWsAddress,
      messageGroupAssignment: this.bootstrapResponse.messageGroupAssignment,
      partitionLeaders: this.bootstrapResponse.partitionLeaders,
      latencyTopologyHints: this.bootstrapResponse.latencyTopologyHints,
      clusterConfig: this.bootstrapResponse.clusterConfig,
      timestamp: this.bootstrapResponse.timestamp,
    };
  }
  /**
   * Get the default node capabilities for control plane registration.
   * @return {Array<string>} Capabilities list.
   * @private
   */
  getNodeCapabilities() {
    return [...DEFAULT_NODE_CAPABILITIES];
  }
  /**
   * Resolve the control plane message target address.
   * Prefer authoritative services-table metadata. Bootstrap peer hints are
   * used only when authoritative metadata is not yet available.
   * @param {Object} [options] - Resolution options.
   * @param {boolean} [options.allowBootstrapHints=true] - Allow hint fallback.
   * @param {boolean} [options.allowSelfTarget=false] - Allow local message-group targets.
   * @return {string|null} Target address or null.
   * @private
   */
  resolveControlPlaneTargetAddress(options = {}) {
    return (
      this.resolveControlPlaneTargetAddressCandidates(options)[0] || null
    );
  }
  /**
   * Resolve ordered control-plane target candidates.
   * Prefer local authoritative ingress, then remote authoritative ingress,
   * then bootstrap hints as a last resort.
   * @param {Object} [options] - Resolution options.
   * @param {boolean} [options.allowBootstrapHints=true] - Allow hint fallback.
   * @param {boolean} [options.allowSelfTarget=false] - Allow local targets.
   * @return {Array<string>} Ordered unique target addresses.
   * @private
   */
  resolveControlPlaneTargetAddressCandidates(options = {}) {
    return this.controlPlaneKernelIngress.resolveTargetCandidates(options);
  }
  /**
   * Send a NODE_STATE_UPDATE control-plane message through the current
   * authoritative target address.
   * @param {Object} options - Node state payload.
   * @param {string} options.state - Node connection state.
   * @param {Array<string>|string} [options.capabilities] - Node capabilities.
   * @param {number} [options.heartbeatAt] - Heartbeat timestamp.
   * @param {number} [options.readyLeaseExpiresAt] - Lease expiry timestamp.
   * @param {boolean} [options.heartbeatOnly] - Set for liveness-only updates.
   * @param {Object} [options.nodeRow] - Full node row payload.
   * @return {Promise<void>}
   * @private
   */
}

export {NodeJoiningMessageGroupRuntimeDelegation};

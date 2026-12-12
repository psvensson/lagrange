import {
  clearLogicalDataSizeHandles,
} from './partition-service-size-cadence.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {
  PARTITION_WRITE_RELEASE_CAUSE,
  buildReleasedPendingWriteAnswer,
} from './partition-write-kernel.js';
import {
  reportReplicaHandlerRetirement,
  requireReplicaHandlerRetirement,
  retireReplicaTransportHandler,
} from '../node/replica-transport-handler-identity.js';
import {endReplicaLeadershipTenure} from '../raft/replica-leadership-state.js';
import {assertRaftOperationSucceeded} from '../raft/raft-operation-port.js';
import {awaitPortBackgroundMaintenanceIdle} from
  '../raft/raft-rs-operation-port.js';
import {
  abortAndDrainServiceSnapshotCatchup,
} from '../raft/snapshot-catchup.js';
import {stopReplicaAdmission} from './partition-replica-admission.js';
import {
  CUSTODY_ERROR_CODE,
  RetainedReadViewCustodyError,
  endStorageIncarnationCustody,
} from '../storage/retained-read-view-custody.js';
import {clearRemoteLiveQueryCdcSubscribers} from
  './partition-live-query-cdc-remote.js';
import {
  cleanupStaleSplitSnapshotFiles,
} from './partition-split-snapshot-reader.js';

const {
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_EVENT,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_TYPE,
} = PARTITION_SERVICE_SHARED;

const CONSTRUCTOR_METHOD = 'constructor';
const PARTITION_SHUTDOWN_END_REASON = 'partition_shutdown';

async function closePartitionConsensusResources(service) {
  if (service.learnerPromotionTimer) {
    clearTimeout(service.learnerPromotionTimer);
    service.learnerPromotionTimer = null;
  }
  if (service.systemTableCache &&
      typeof service.systemTableCache.offCacheChange ===
        PARTITION_SERVICE_TYPE.FUNCTION &&
      service.systemTableCacheChangeListener) {
    service.systemTableCache.offCacheChange(
      service.systemTableCacheChangeListener);
  }
  const port = service.raft;
  if (port) {
    try {
      assertRaftOperationSucceeded(await port.close());
    } finally {
      await awaitPortBackgroundMaintenanceIdle(port);
    }
    if (service.raft === port) {
      service.raft = null;
    }
  }
}

function clearPartitionLifecycleListeners(service) {
  if (typeof service.releaseMetadataPublicationReadinessListener ===
      PARTITION_SERVICE_TYPE.FUNCTION) {
    service.releaseMetadataPublicationReadinessListener();
  }
  if (service.cdcBufferReplayTimer) {
    clearTimeout(service.cdcBufferReplayTimer);
    service.cdcBufferReplayTimer = null;
  }
  service.cdcBufferReplayInFlight = false;
  if (service.pendingRequestTracker) {
    service.pendingRequestTracker.clear();
  }
}

// Retire this replica's exact transport handler through its lifecycle owner
// (owner decision N2); a refused retirement is surfaced, never discarded.
async function retirePartitionTransportHandler(service) {
  const outcome = await retireReplicaTransportHandler({
    transport: service.transport,
    address: service.unifiedAddress,
    handler: service.transportHandler,
    replicaId: service.replicaId,
    lane: service.resolveHandlerRetirementLane?.() ||
      service.replicaStateMachine,
  });
  reportReplicaHandlerRetirement(service.logger, {
    address: service.unifiedAddress,
    replicaId: service.replicaId,
  }, outcome);
  requireReplicaHandlerRetirement(outcome);
}

function closePartitionPersistenceResources(service) {
  const custody = endStorageIncarnationCustody(
    service,
    PARTITION_SHUTDOWN_END_REASON,
  );
  if (!custody.ok) {
    throw new RetainedReadViewCustodyError(
      CUSTODY_ERROR_CODE.CLOSE_FAILED,
      `Partition shutdown blocked by unclosed retained read views on ${service.partitionId}`,
      custody,
    );
  }
  if (service.db) {
    service.db.close();
    service.db = null;
  }
  if (service.dbPath &&
      service.dbPath !== PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH) {
    cleanupStaleSplitSnapshotFiles(service.dbPath);
  }
  clearLogicalDataSizeHandles(service);
}

class PartitionServiceLifecycleMethods {
  /**
   * Stop all rebalancing activity for this partition.
   * @return {Promise<void>}
   */
  async quiesceRebalancing() {
    if (this.replicaPlacementOwnerAttachment) {
      const attachment = this.replicaPlacementOwnerAttachment;
      this.replicaPlacementOwnerAttachment = null;
      await attachment.detach();
    }
    if (this.rebalanceCoordinator) {
      const unregisterFn =
        this.rebalanceCoordinator.unregisterLedgerPartitionService;
      if (typeof unregisterFn === PARTITION_SERVICE_TYPE.FUNCTION) {
        unregisterFn.call(this.rebalanceCoordinator, this);
      }
    }
    if (
      this.rebalancerLeadershipSink &&
      typeof this.rebalancerLeadershipSink.setLeader ===
        PARTITION_SERVICE_TYPE.FUNCTION
    ) {
      this.rebalancerLeadershipSink.setLeader(false);
    }
    this.rebalancerLeadershipSinkHeld = false;
    if (this.rebalanceCoordinator && this.ownsRebalanceCoordinator) {
      try {
        await this.rebalanceCoordinator.shutdown();
      } catch (error) {
        this.logger.warn(
          PARTITION_SERVICE_ERROR_MSG.REBALANCE_COORDINATOR_SHUTDOWN_FAILED,
          {
            partitionId: this.partitionId,
            replicaId: this.replicaId,
            error: error.message,
          },
        );
      }
    }
    this.rebalanceCoordinator = null;
    this.ownsRebalanceCoordinator = false;
  }
  /**
   * Get compact partition runtime statistics for diagnostics attribution.
   * @return {Object}
   */
  getStats() {
    const pendingRequestTrackerStats =
      this.pendingRequestTracker &&
      typeof this.pendingRequestTracker.getStats === PARTITION_SERVICE_TYPE.FUNCTION ?
        this.pendingRequestTracker.getStats() :
        null;
    return {
      partitionId: this.partitionId,
      replicaId: this.replicaId,
      role: this.role,
      isLeader: this.isLeader,
      initialized: this.initialized,
      cdcReplay: {
        bufferedEvents: this.cdcEventBuffer.size(),
        replayBufferGrowthCount: this.cdcReplayBufferGrowthCount,
        replayRetryDepth: this.cdcReplayRetryDepth,
        replayDelayMs: this.cdcBufferReplayDelayMs,
        replayInFlight: this.cdcBufferReplayInFlight,
        subscriberCount: this.cdcSubscribers.size,
      },
      pendingRequestCount: pendingRequestTrackerStats?.pendingCount || 0,
      pendingRequestTracker: pendingRequestTrackerStats,
    };
  }
  /**
   * Shutdown the partition service.
   * @return {Promise<void>}
   */
  shutdown() {
    if (this.shutdownSettlement) {
      return this.shutdownSettlement;
    }
    this.isShutdown = true;
    this.pendingSplitReplicationResumePromise = null;
    this.pendingMergeReplicationResumePromise = null;
    stopReplicaAdmission(this);
    this.initialized = false;
    const {promise, resolve, reject} = Promise.withResolvers();
    this.shutdownSettlement = promise;
    const release = async () => {
      this.emit(PARTITION_SERVICE_EVENT.SHUTDOWN_STARTED, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
      });
      const initialization = this.initializationSettlement;
      if (initialization && this.initializationOwnsCleanup !== true) {
        await Promise.allSettled([initialization]);
      }
      this.initialized = false;
      this.leaderActivationGate.shutdown();
      this.logger.info(PARTITION_SERVICE_LOG_MSG.SHUTTING_DOWN, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
      });
      // A tenure claim must not outlive its replica (see
      // clearLocalCanonicalLeaderClaimOnTeardown).
      this.clearLocalCanonicalLeaderClaimOnTeardown?.();
      // No reader continues a closed replica's leadership.
      endReplicaLeadershipTenure(this);
      await closePartitionConsensusResources(this);
      this.stopPeriodicSizeUpdates();
      this.stopPreparedStateHoldTimeoutSweep();
      await this.snapshotCadence?.whenIdle?.();
      await abortAndDrainServiceSnapshotCatchup(this);
      this.roleMutationHelper.shutdown();
      this.leaderNodeMutationHelper.shutdown();
      clearPartitionLifecycleListeners(this);
      this.releaseMetadataPublicationReadinessListener = null;
      this._metadataPublicationReadinessState = null;
      // Every pending write is released with the write kernel's typed answer:
      // one handed to consensus may still commit, so its outcome is not known
      // here; one never handed to it was not proposed.
      this.releasePendingCommittedWrites((pending) =>
        buildReleasedPendingWriteAnswer(pending, this.partitionId,
          {cause: PARTITION_WRITE_RELEASE_CAUSE.SHUTDOWN}));
      await this.quiesceRebalancing();
      if (this.pendingCDCEventDeliveries.size > 0) {
        await Promise.allSettled([...this.pendingCDCEventDeliveries]);
        this.pendingCDCEventDeliveries.clear();
      }
      await retirePartitionTransportHandler(this);
      closePartitionPersistenceResources(this);
      this.cdcSubscribers.clear();
      this.cdcSubscriberWrappers.clear();
      this.cdcSubscriberStates.clear();
      clearRemoteLiveQueryCdcSubscribers(this);
      this.cdcSubscriptionEpoch = 0;
      this.cdcEventSequenceNumber = 0;
      this.cdcBufferReplayDelayMs =
        PARTITION_SERVICE_DEFAULT.CDC_BUFFER_REPLAY_INITIAL_DELAY_MS;
      this.cdcReplayBufferGrowthCount = 0;
      this.cdcReplayRetryDepth = 0;
      this.pendingCDCEventDeliveries.clear();
      this.startupFailure = null;
      this.emit(PARTITION_SERVICE_EVENT.SHUTDOWN, {
        partitionId: this.partitionId,
        replicaId: this.replicaId,
      });
    };
    release().then(resolve, (error) => {
      if (this.shutdownSettlement === promise) {
        this.shutdownSettlement = null;
      }
      reject(error);
    });
    return promise;
  }
}

function createPartitionServiceLifecycleMethods() {
  const methods = {};
  for (const name of Object.getOwnPropertyNames(PartitionServiceLifecycleMethods.prototype)) {
    if (name !== CONSTRUCTOR_METHOD) {
      methods[name] = PartitionServiceLifecycleMethods.prototype[name];
    }
  }
  return methods;
}

export {createPartitionServiceLifecycleMethods};

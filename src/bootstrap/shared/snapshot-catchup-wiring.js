// Production wiring for the S1-S5 snapshot catch-up chain (quest
// raft-snapshot-live-rebuild, spec solve/specs/raft-snapshot-transfer-
// install/live-rebuild-design.md, S6 Phase A links 2/4/6). This module owns
// the three previously-dead seams:
//   - the LEADER dispatcher: service.onSnapshotCatchupNeeded -> one typed
//     dispatchSnapshotCatchup call with the replica's checkpoints root, the
//     cache-derived identity, and the bulk-channel socketProvider. NO
//     driver-level tokenBucket travels here (verifier MUST-CHANGE: chunks
//     are already paced by sendChunkFrame — a second bucket double-charges
//     every byte).
//   - the PEER DIAL socketProvider: resolveNodeWebSocketAddress over the
//     cached node_endpoints rows (the CDC node-join dial precedent), then
//     registry.getConnection || registry.dial, wrapped by the transfer
//     socket adapter. Every unresolved leg returns null so the dispatcher
//     types SOCKET_UNAVAILABLE.
//   - the FOLLOWER offer routing: every adopted inbound bulk connection is
//     armed with the peek-then-replay offer router, mapping the OFFER's
//     raftGroupId to the local replica and driving
//     orchestrateSnapshotCatchupInstall with the production partition
//     factory and ReplicaHandler.replaceLocalReplicaService.
// Each production factory installs the dispatcher on the exact partition
// it initialized. Snapshot recreation re-enters that node's factory.

import {createPartitionConstructionHandoff, supersededPartitionConstruction} from
  './partition-service-construction.js';
import {
  buildSnapshotCatchupIdentityFromCache,
  dispatchSnapshotCatchup,
  orchestrateSnapshotCatchupInstall,
  trackServiceSnapshotCatchup,
} from '../../raft/snapshot-catchup.js';
import {
  bulkConnectionTransferSocket,
} from '../../raft/bulk-connection-transfer-socket.js';
import {
  RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME,
  armSnapshotOfferRouter,
} from '../../raft/snapshot-offer-router.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME,
} from '../../raft/snapshot-catchup-constants.js';
import {
  resolveReplicaCheckpointsRoot,
} from '../../raft/snapshot-install.js';
import {
  NODE_WEBSOCKET_ADDRESS_RESOLUTION_STATE,
  resolveNodeWebSocketAddress,
} from '../../transport/node-address-resolution.js';
import {LoggingService} from '../../logging/logging-service.js';
import {SUBSYSTEM} from '../../constants/index.js';
import {ReplicaStatus} from '../../rebalancer/replica-status.js';

const NON_ROUTABLE_SNAPSHOT_REPLICA_STATUSES = Object.freeze(new Set([
  ReplicaStatus.REMOVING,
  ReplicaStatus.REMOVED,
  ReplicaStatus.FAILED,
]));

const SNAPSHOT_WIRING_LOG_MSG = Object.freeze({
  DISPATCH_FAILED: 'Snapshot catch-up dispatch failed',
  OFFER_ORCHESTRATION_FAILED: 'Snapshot offer orchestration failed',
  OFFER_INSTALL_NOT_RECREATED: 'Snapshot offer ended without a recreated replica',
});

function resolveWiringLogger() {
  const loggingService = LoggingService.getInstance();
  return loggingService.isInitialized() ?
    loggingService.forSubsystem(SUBSYSTEM.REPLICA_HANDLER_SETUP) :
    console;
}

// Peer bulk dial (Phase A link 4): reuse an unclaimed open channel first
// (in-process test sockets), else resolve the follower's ws address from the
// cached node_endpoints rows and dial a fresh per-transfer bulk channel under
// this node's identity. Null at every unresolved leg — the dispatcher owns the
// typed SOCKET_UNAVAILABLE refusal.
function createBulkSocketProvider(context) {
  const {messageRouter, systemTableCache} = context;
  return async ({followerNodeId, signal}) => {
    const registry = messageRouter?.bulkChannelRegistry;
    if (!registry) {
      return null;
    }
    const existing = registry.getConnection(followerNodeId);
    if (existing?.isOpen() && existing.claimForTransfer?.() !== false) {
      return bulkConnectionTransferSocket(existing);
    }
    const resolution = resolveNodeWebSocketAddress({
      targetNodeId: followerNodeId,
      systemTableCache,
    });
    if (resolution.state !==
        NODE_WEBSOCKET_ADDRESS_RESOLUTION_STATE.RESOLVED) {
      return null;
    }
    const connection = await registry.dial({
      nodeId: followerNodeId,
      address: resolution.address,
      signal,
      identify: {
        nodeId: messageRouter.nodeId,
        nodeAddress: messageRouter.advertisedAddress ||
          messageRouter.nodeAddress,
        // This node's issued boot incarnation (MessageRouter requires it at
        // construction): the snapshot channel identifies the exact generation
        // that dialled it, like the primary channel (D5).
        bootIncarnation: messageRouter.bootIncarnation,
      },
    });
    connection.claimForTransfer?.();
    return bulkConnectionTransferSocket(connection);
  };
}

function reportWiringDispatchFailure(service, error) {
  const detail = error instanceof Error ? error.message : String(error);
  resolveWiringLogger().warn(SNAPSHOT_WIRING_LOG_MSG.DISPATCH_FAILED, {
    partitionId: service.partitionId,
    error: detail,
  });
  return Object.freeze({
    outcome: RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.DISPATCH_FAILED,
    detail,
  });
}

/**
 * Set the leader-side dispatcher seam on one partition service (Phase A
 * link 2): every typed install_snapshot decision from the snapshot owner becomes one
 * dispatchSnapshotCatchup call. The seam returns the dispatch promise
 * (always resolving to a typed result - dial faults return SOCKET_UNAVAILABLE
 * and unexpected dispatch errors are logged and typed as DISPATCH_FAILED)
 * so both guards and the consensus runtime's pending snapshot owner
 * (raft-rs-pending-snapshot.js) can observe the outcome.
 * @param {Object} context wiring context
 * @param {Object} context.service the partition service to wire
 * @param {Object} context.systemTableCache cached system tables
 * @param {Object} context.messageRouter node message router (bulk registry
 *   + local identify facts)
 * @return {Object} the wired service
 */
function attachSnapshotCatchupDispatcher(context) {
  const {service, systemTableCache, messageRouter} = context;
  const socketProvider = createBulkSocketProvider(
    {messageRouter, systemTableCache});
  service.onSnapshotCatchupNeeded = (decision) => {
    try {
      return trackServiceSnapshotCatchup(service, ({signal}) =>
        dispatchSnapshotCatchup({
          decision,
          checkpointsRoot: resolveReplicaCheckpointsRoot(service.dbPath),
          identity: buildSnapshotCatchupIdentityFromCache({
            partitionId: service.partitionId,
            tableName: service.tableName,
            systemTableCache,
          }),
          db: service.db,
          socketProvider,
          signal,
          // Deliberately NO tokenBucket: sendChunkFrame already paces every
          // chunk byte (S3); a driver bucket would double-charge (verifier
          // MUST-CHANGE).
        }),
      ).catch((error) => reportWiringDispatchFailure(service, error));
    } catch (error) {
      return Promise.resolve(reportWiringDispatchFailure(service, error));
    }
  };
  return service;
}

function isRetiringOrFailedLocalReplica(replicaHandler, service) {
  if (service.removalServingAdmissionFenced === true) {
    return true;
  }
  if (replicaHandler.hasInProgressReplicaRemoval?.(service.replicaId) === true) {
    return true;
  }
  const localReplica = replicaHandler.getLocalReplica?.(service.replicaId);
  return NON_ROUTABLE_SNAPSHOT_REPLICA_STATUSES.has(localReplica?.status);
}

// raftGroupId === partitionId: the live (non-shutdown) local service for
// that partition, resolved late so replicas registered after arming still
// route.
function resolveLocalReplicaService(replicaHandler, raftGroupId) {
  for (const service of replicaHandler.localServices.values()) {
    if (
      service &&
      service.partitionId === raftGroupId &&
      service.isShutdown !== true &&
      !isRetiringOrFailedLocalReplica(replicaHandler, service)
    ) {
      return service;
    }
  }
  return null;
}

/**
 * Arm the follower-side snapshot offer routing on the node's bulk channel
 * registry (Phase A link 6): every ADOPTED inbound bulk connection gets a
 * peek-then-replay offer router that drives the full
 * orchestrateSnapshotCatchupInstall loop — receive, closed-handle shutdown,
 * atomic install, recreate via the production factory, and
 * replaceLocalReplicaService registry swap.
 * @param {Object} context wiring context
 * @param {Object} context.registry bulk transfer channel registry
 * @param {Object} context.replicaHandler node replica handler (wrapped
 *   factory + localServices registry)
 * @param {Object} context.systemTableCache cached system tables
 * @param {Function} [context.onRouteOutcome] guard observer for typed route
 *   outcomes
 * @return {void}
 */
function armSnapshotOfferRouting(context) {
  const {registry, replicaHandler, systemTableCache} = context;
  registry.onAdopt((connection) => {
    armSnapshotOfferRouter({
      connection,
      offerTimeoutMs: context.offerTimeoutMs,
      resolveLocalReplica: (raftGroupId) =>
        resolveLocalReplicaService(replicaHandler, raftGroupId),
      orchestrate: ({service, socket}) => {
        const {replicaId, partitionId} = service;
        const requireCurrent = () => {
          if (replicaHandler.shuttingDown ||
              replicaHandler.getTrackedService(replicaId) !== service) {
            throw supersededPartitionConstruction(replicaId);
          }
        };
        const construction = createPartitionConstructionHandoff(replicaId, requireCurrent);
        const retireOpening = async (error) => {
          const {opened} = construction;
          if (opened) {
            await replicaHandler.fenceFailedReplicaCreateRuntime(
              replicaId, partitionId, opened, error);
          }
          throw error;
        };
        return orchestrateSnapshotCatchupInstall({
          service,
          receiveOptions: {
            socket,
            checkpointsRoot: resolveReplicaCheckpointsRoot(service.dbPath),
            handshakeTimeoutMs: context.handshakeTimeoutMs,
            idleTimeoutMs: context.idleTimeoutMs,
            // Function form: the membership epoch is re-read at accept AND
            // completion, so an epoch advance mid-transfer aborts typed.
            expectedIdentity: () => buildSnapshotCatchupIdentityFromCache({
              partitionId: service.partitionId,
              tableName: service.tableName,
              systemTableCache,
            }),
          },
          createPartitionService: async (serviceOptions) => {
            await replicaHandler.requireActiveReplicaStorageAdmission(
              serviceOptions.replicaId,
              serviceOptions.partitionId,
            );
            requireCurrent();
            try {
              return await replicaHandler.createPartitionService({...serviceOptions,
                onPartitionConstructed: construction.retain,
              });
            } catch (error) {
              return retireOpening(error);
            }
          },
          registerReplacementService: async (replacement) => {
            try {
              construction.publish(replacement);
              replicaHandler.replaceLocalReplicaService(replicaId, replacement);
            } catch (error) {
              await retireOpening(error);
            }
          },
        }).catch((error) => {
          queueMicrotask(() => {
            socket?.close?.();
          });
          resolveWiringLogger().warn(
            SNAPSHOT_WIRING_LOG_MSG.OFFER_ORCHESTRATION_FAILED, {
              partitionId: service.partitionId,
              error: error?.message ?? String(error),
            });
          return null;
        });
      },
      onOutcome: context.onRouteOutcome,
    });
  });
}

/**
 * The production observer of the offer router's route-outcome hook: a routed
 * offer whose install orchestration returns any outcome but a recreated
 * replica (a typed refusal of the installed image included) is reported once.
 * A thrown orchestration is already reported by the router's catch.
 * @param {Object} routeOutcome typed frozen route outcome
 * @return {void}
 */
function reportSnapshotRouteOutcome(routeOutcome) {
  if (routeOutcome?.outcome !== RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME.ROUTED) {
    return;
  }
  routeOutcome.completion.then((result) => {
    if (result !== null &&
        result.outcome !== RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME.INSTALLED_AND_RECREATED) {
      resolveWiringLogger().warn(SNAPSHOT_WIRING_LOG_MSG.OFFER_INSTALL_NOT_RECREATED, {
        partitionId: routeOutcome.raftGroupId,
        outcome: result.outcome,
        detail: result.detail ?? null,
      });
    }
  });
}

export {
  armSnapshotOfferRouting,
  attachSnapshotCatchupDispatcher,
  reportSnapshotRouteOutcome,
};

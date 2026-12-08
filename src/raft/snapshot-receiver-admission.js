// Receiver/lifecycle facts consumed by native FRESH_CREATE snapshot installation.
// CREATE still owns authorization; the installer still owns markers and swap.
import path from 'node:path';
import {inspectReplicaLifecycleForSnapshot} from './raft-rs-replica-lifecycle-owner.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
import {readCheckpoint} from './snapshot-checkpoint-store.js';
import {RAFT_CHECKPOINT_PAYLOAD_KIND, RAFT_CHECKPOINT_VALIDATION_OUTCOME} from
  './snapshot-checkpoint-constants.js';
import {
  RAFT_SNAPSHOT_INSTALL_DIRNAME,
  RAFT_SNAPSHOT_INSTALL_MARKER_KIND,
  RAFT_SNAPSHOT_INSTALL_STAGING_FILE,
} from './snapshot-install-constants.js';

const INVALID_RECEIVER = Object.freeze({outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED,
  reason: 'snapshot-receiver-descriptor-mismatch', detail: null});

function isSnapshotPeerInConfState(raft, peerId, allowEstablishedReceiver) {
  if (!raft || peerId === undefined) return false;
  if (raft.confState.learners.includes(peerId)) return true;
  return Boolean(allowEstablishedReceiver &&
    raft.confState.voters.includes(peerId));
}

function namedSnapshotPeer(raft, replicaIdentity, allowEstablishedReceiver) {
  const peer = raft?.peerReservations.find((row) => row.replicaIdentity === replicaIdentity);
  return peer && isSnapshotPeerInConfState(raft, peer.peerId, allowEstablishedReceiver) ?
    peer : null;
}

/** Whether an image's raft record names the receiver: its reservation is in the
 * image and its peer is a learner (or, for an established receiver, a voter).
 * The one predicate: this receiver admission and the leader's generation
 * selection (snapshot-catchup.js) both consume it.
 * @param {Object} raft - The image descriptor's raftRs record.
 * @param {string} replicaIdentity - The receiver's replica identity.
 * @param {boolean} allowEstablishedReceiver - Whether a voter is named too.
 * @return {boolean} Whether the image names the receiver.
 */
function snapshotImageNamesReceiver(raft, replicaIdentity, allowEstablishedReceiver) {
  return namedSnapshotPeer(raft, replicaIdentity, allowEstablishedReceiver) !== null;
}

/** Obtain the existing receiver's lifecycle facts from its sole owner.
 * @param {Object} options - Receiver path, validated descriptor and CREATE identity.
 * @return {Object} Immutable owner result, not install permission.
 */
function inspectSnapshotReceiver({replicaDbPath, descriptor, replicaIdentity,
  stagedDbPath = null, allowEstablishedReceiver = false}) {
  const raft = descriptor?.raftRs;
  const peer = namedSnapshotPeer(raft, replicaIdentity, allowEstablishedReceiver);
  if (!peer) {
    return INVALID_RECEIVER;
  }
  return inspectReplicaLifecycleForSnapshot({receiverDbPath: replicaDbPath, stagedDbPath,
    groupId: raft.groupId, peerId: peer.peerId, replicaIdentity,
    ...(allowEstablishedReceiver ? {
      allowEstablishedReceiver: true,
      snapshotAppliedIndex: raft.appliedIndex,
    } : {})});
}

/** Revalidate receiver and staged identity at both normal and restart swap boundaries.
 * The existing marker digest must ALSO match; no later observation renews its binding.
 * @param {string} checkpointsRoot - Existing install root.
 * @param {string} replicaDbPath - Receiver to be replaced.
 * @param {Object} marker - Existing CREATE-bound install marker.
 * @return {boolean} Whether receiver facts still permit this fresh-create operation.
 */
function snapshotReceiverStillAdmitted(
  checkpointsRoot, replicaDbPath, marker, verifiedCheckpoint = null) {
  const checkpoint = verifiedCheckpoint || readCheckpoint({checkpointDir:
    path.join(checkpointsRoot, String(marker.generationIndex))});
  const authority = marker.createAuthority;
  const descriptor = checkpoint.descriptor;
  if (checkpoint.outcome !== RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID ||
      descriptor.payloadKind !== RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE ||
      descriptor.raftRs.groupId !== authority?.partitionId ||
      descriptor.entity.kind !== authority?.entityType ||
      descriptor.entity.id !== authority?.entityId) return false;
  return inspectSnapshotReceiver({replicaDbPath, descriptor,
    replicaIdentity: authority.replicaId,
    allowEstablishedReceiver:
      marker.kind === RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP,
    stagedDbPath:
      path.join(checkpointsRoot, RAFT_SNAPSHOT_INSTALL_DIRNAME, RAFT_SNAPSHOT_INSTALL_STAGING_FILE),
  }).outcome === RAFT_OPERATION_OUTCOME.CORE_OK;
}

export {inspectSnapshotReceiver, snapshotImageNamesReceiver, snapshotReceiverStillAdmitted};

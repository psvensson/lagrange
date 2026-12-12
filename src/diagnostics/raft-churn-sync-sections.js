/**
 * Sync-section site names + thin wrappers for the raft-formation churn burst
 * attribution (quest raft-churn-sync-section-attribution). The event-loop gap
 * watchdog (src/diagnostics/event-loop-gap-watchdog.js) lazily registers any
 * snake_case site string; these constants name the synchronous sweep loops
 * that converge on the seed during formation/churn and previously surfaced
 * only as 'unexplainedMs ~ gapMs'. The helpers live here (not inline in the
 * big sweep files) so each oversized file gains only an import plus a short
 * call, keeping the over-800-line ratchet baseline unchanged. Instrumentation
 * only - trackSyncSection is a try/finally around the wrapped call and
 * propagates its return value / thrown error unchanged.
 */

import {trackSyncSection} from './event-loop-gap-watchdog.js';

const RAFT_CHURN_SYNC_SECTION = Object.freeze({
  // StartupRuntimeSurfaceOwner.bindControlPlaneServices sweep (rebind all
  // partition + message-group coordinators).
  CONTROL_PLANE_REBIND_SWEEP: 'control_plane_rebind_sweep',
  // createDynamicConfigStartupWiring applyRaftTimingConfig sweep (re-apply
  // raft timing to every raft service; refires on config-watcher/CDC).
  RAFT_TIMING_APPLY_SWEEP: 'raft_timing_apply_sweep',
  // registerPartitionsWithReplicaHandler sweep (re-register every replica).
  REPLICA_REGISTRATION_SWEEP: 'replica_registration_sweep',
  // PartitionService.scheduleLeaderOwnedActivation activate callback (the
  // leader-path leaf; includes durable mirror worker resumption).
  LEADER_ACTIVATION: 'leader_activation',
  // Current participant PREPARED-hold sweep (continuous on the seed).
  STUCK_TRANSACTION_HEAL: 'stuck_transaction_heal',
  // One SQLite follower commit+state-machine-apply transaction slice. The
  // slice owner has a wall-time budget and yields before starting another.
  RAFT_FOLLOWER_COMMIT_APPLY_SLICE: 'raft_follower_commit_apply_slice',
  // One storage-bearing raft-rs persistReady SQLite transaction (WAL write
  // plus FULL fsync when mustSync !== false).
  RAFT_READY_PERSIST: 'raft_ready_persist',
  // Synchronous WASM RawNode::ready() extraction and JS serialization.
  RAFT_TAKE_READY: 'raft_take_ready',
  // Synchronous WASM RawNode::advance_append() and LightReady serialization.
  RAFT_ADVANCE_APPEND: 'raft_advance_append',
  // Leader snapshot cadence threshold & uncompacted-checkpoint inspection.
  RAFT_SNAPSHOT_CADENCE_EVALUATE: 'raft_snapshot_cadence_evaluate',
  // Synchronous WASM RawNode::propose() serialization and entry append.
  RAFT_PROPOSE: 'raft_propose',
  // Synchronous WASM RawNode::step() inbound protocol message handling.
  RAFT_STEP: 'raft_step',
  // Standalone SQLite commit_index persistence outside a Ready batch tx.
  RAFT_PUT_COMMIT_INDEX: 'raft_put_commit_index',
  // Post-commit deferred side effects run after an apply slice commits.
  RAFT_AFTER_COMMIT_EFFECTS: 'raft_after_commit_effects',
});

function trackControlPlaneRebindSweep(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.CONTROL_PLANE_REBIND_SWEEP,
    fn,
  );
}

function trackRaftTimingApplySweep(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.RAFT_TIMING_APPLY_SWEEP,
    fn,
  );
}

function trackReplicaRegistrationSweep(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.REPLICA_REGISTRATION_SWEEP,
    fn,
  );
}

function trackLeaderActivation(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.LEADER_ACTIVATION, fn);
}

function trackStuckTransactionHeal(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.STUCK_TRANSACTION_HEAL, fn);
}

function trackRaftFollowerCommitApplySlice(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.RAFT_FOLLOWER_COMMIT_APPLY_SLICE,
    fn,
  );
}

function trackRaftReadyPersist(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_READY_PERSIST, fn);
}

function trackRaftTakeReady(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_TAKE_READY, fn);
}

function trackRaftAdvanceAppend(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_ADVANCE_APPEND, fn);
}

function trackRaftSnapshotCadenceEvaluate(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.RAFT_SNAPSHOT_CADENCE_EVALUATE,
    fn,
  );
}

function trackRaftPropose(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_PROPOSE, fn);
}

function trackRaftStep(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_STEP, fn);
}

function trackRaftPutCommitIndex(fn) {
  return trackSyncSection(RAFT_CHURN_SYNC_SECTION.RAFT_PUT_COMMIT_INDEX, fn);
}

function trackRaftAfterCommitEffects(fn) {
  return trackSyncSection(
    RAFT_CHURN_SYNC_SECTION.RAFT_AFTER_COMMIT_EFFECTS,
    fn,
  );
}

export {
  RAFT_CHURN_SYNC_SECTION,
  trackControlPlaneRebindSweep,
  trackRaftTimingApplySweep,
  trackReplicaRegistrationSweep,
  trackLeaderActivation,
  trackStuckTransactionHeal,
  trackRaftFollowerCommitApplySlice,
  trackRaftReadyPersist,
  trackRaftTakeReady,
  trackRaftAdvanceAppend,
  trackRaftSnapshotCadenceEvaluate,
  trackRaftPropose,
  trackRaftStep,
  trackRaftPutCommitIndex,
  trackRaftAfterCommitEffects,
};

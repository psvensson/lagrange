import {RAFT_EVENT} from './raft-operation-port-constants.js';

const RAFT_ROLE = Object.freeze({
  FOLLOWER: 'follower',
  CANDIDATE: 'candidate',
  LEADER: 'leader',
  LEARNER: 'learner', // Non-voting member during catch-up phase
});

// VOTER_RAFT_ROLES moved to ./replica-voter-readiness.js — the single owner
// of every voter-readiness membership row (quorum-voter, load-routable,
// repair-only, catchup-learner). Import it from there.

const RAFT_ERROR_NAME = Object.freeze({
  NOT_FOUND: 'NotFoundError',
});

const RAFT_ERROR_CODE = Object.freeze({
  COMMITTED_ENTRY_CONFLICT: 'RAFT_COMMITTED_ENTRY_CONFLICT',
});

const RAFT_ELECTION_TIMING = Object.freeze({
  HEARTBEAT_DEFAULT_MS: 150,
  ELECTION_MIN_DEFAULT_MS: 1000,
  ELECTION_MAX_DEFAULT_MS: 3000,
  // Per-replica election-timeout stagger on native raft-rs (which uses
  // pre_vote + check_quorum and randomizes in [electionTick, 2 * electionTick)).
  // 200ms gives distinct per-index ticks at 20ms/50ms tick intervals while
  // keeping follower check_quorum lease windows and leader stepdown bounded
  // (1.0s/1.2s/1.4s min -> 2.0s/2.4s/2.8s max for indices 0/1/2) well below
  // the 15s control-plane readiness lease.
  JITTER_PER_REPLICA_MS: 200,
});

export {
  RAFT_ELECTION_TIMING,
  RAFT_EVENT,
  RAFT_ROLE,
  RAFT_ERROR_NAME,
  RAFT_ERROR_CODE,
};

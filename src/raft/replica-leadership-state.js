import {TYPEOF} from '../constants/index.js';


function normalizeReplicaLeaderId(nextLeaderId, options = {}) {
  if (typeof nextLeaderId !== 'string' || nextLeaderId.length === 0) {
    return null;
  }
  const normalizeLeaderId =
    typeof options.normalizeLeaderId === 'function' ?
      options.normalizeLeaderId :
      null;
  if (!normalizeLeaderId) {
    return nextLeaderId;
  }
  const normalizedLeaderId = normalizeLeaderId(nextLeaderId);
  return typeof normalizedLeaderId === 'string' &&
    normalizedLeaderId.length > 0 ?
    normalizedLeaderId :
    nextLeaderId;
}

function resolveReplicaTerm(replica) {
  return typeof replica.resolveCurrentTermSafe === 'function' ?
    replica.resolveCurrentTermSafe() :
    null;
}

/**
 * Mint a new leadership tenure: a NEW frozen object per tenure, so a reader
 * that kept the previous token sees a different one by identity (the
 * managed-split QPM authority's continuity key: no port read, no state
 * change). Minted at the leadership edge and on every term this replica
 * observes while it leads (a re-election the role events did not separate,
 * e.g. a restored sole voter that campaigns again at a higher term).
 * @param {Object} replica - Replica state.
 * @param {number|null} term - The term the tenure belongs to.
 */
function mintReplicaLeadershipTenure(replica, term) {
  replica.leadershipTenure = Object.freeze({
    term: Number.isFinite(term) ? term : null,
  });
}

/**
 * End the replica's leadership tenure (demotion, shutdown): no token is
 * no leadership a reader may continue.
 * @param {Object} replica - Replica state.
 */
function endReplicaLeadershipTenure(replica) {
  replica.leadershipTenure = null;
}

/**
 * The term-start barrier of a leadership tenure: the replica leads, its core
 * applied past the index it held when it became leader (every entry of the
 * earlier terms is applied here), at the tenure's own term. One predicate for
 * every owner that waits for it (placement custody, recovery discovery).
 * @param {Object} status - The replica's consensus status (raft.readStatus()).
 * @param {Object} tenure - The live leadershipTenure token.
 * @return {boolean} Whether the tenure's term start is applied here.
 */
function isTenureTermStartApplied(status, tenure) {
  return status.currentTermApplied === true && status.term === tenure.term;
}

function renewReplicaLeadershipTenureOnTerm(replica, term) {
  const observedTerm = Number(term);
  if (replica.isLeader !== true || !Number.isFinite(observedTerm) ||
      replica.leadershipTenure?.term === observedTerm) {
    return;
  }
  mintReplicaLeadershipTenure(replica, observedTerm);
}

function applyReplicaLeadership(replica, role) {
  replica.role = role;
  replica.isLeader = true;
  replica.leaderId = replica.replicaId;
  // The term is resolved once per leadership edge: the tenure token and
  // the tenure claim below carry the same value.
  const term = resolveReplicaTerm(replica);
  mintReplicaLeadershipTenure(replica, term);
  if (typeof replica.queueRoleUpdate === 'function') {
    replica.queueRoleUpdate(role);
  }
  if (typeof replica.queueLeaderNodeUpdate === 'function') {
    // The tenure claim is minted here: the term travels with the leadership
    // event so the owner-local canonical leader projection can stamp it
    // (quest local-leadership-tenure-bound-safety-evidence). Replicas that
    // cannot resolve a term simply mint no claim — fail-closed.
    replica.queueLeaderNodeUpdate(replica.nodeId, term);
  }
}

function clearReplicaLeaderUpdateState(replica) {
  replica.pendingLeaderNodeUpdate = null;
  replica.persistedLeaderNodeId = null;
  replica.publishedLeaderTerm = null;
  if (replica.leaderNodeUpdateRetryTimer) {
    clearTimeout(replica.leaderNodeUpdateRetryTimer);
    replica.leaderNodeUpdateRetryTimer = null;
  }
  if (typeof replica.clearLocalCanonicalLeaderNodeIdIfOwned === 'function') {
    replica.clearLocalCanonicalLeaderNodeIdIfOwned();
  }
}

function applyReplicaDemotion(replica, role) {
  replica.role = role;
  replica.isLeader = false;
  replica.leaderId = null;
  endReplicaLeadershipTenure(replica);
  if (typeof replica.queueRoleUpdate === 'function') {
    replica.queueRoleUpdate(role);
  }
  clearReplicaLeaderUpdateState(replica);
}

function reconcileReplicaLeaderChange(
  replica,
  nextLeaderId,
  followerRole,
  options = {},
) {
  const normalizedLeaderId =
    normalizeReplicaLeaderId(nextLeaderId, options);
  const shouldDemote = normalizedLeaderId !== null &&
    normalizedLeaderId !== replica.replicaId &&
    (replica.isLeader === true || replica.role === TYPEOF.STRING &&
      replica.role.toLowerCase() === 'leader');

  if (shouldDemote) {
    applyReplicaDemotion(replica, followerRole);
  }
  replica.leaderId = normalizedLeaderId;
  return shouldDemote;
}

function optionFunction(options, name, fallback = () => {}) {
  return typeof options[name] === 'function' ? options[name] : fallback;
}

function eventSubscriber(raft) {
  return typeof raft?.subscribe === 'function' ?
    raft.subscribe : raft.on.bind(raft);
}

function wireReplicaLifecycleEvents(replica, options = {}) {
  const raft = options.raft || replica.raft;
  const subscribe = eventSubscriber(raft);
  const events = options.events || {};
  const roles = options.roles || {};
  const shouldIgnoreLeaderEvent = optionFunction(
    options, 'shouldIgnoreLeaderEvent', () => false);
  const shouldIgnoreDemotionEvent = optionFunction(
    options, 'shouldIgnoreDemotionEvent', () => false);
  const getCurrentTerm = optionFunction(
    options, 'getCurrentTerm', () => null);
  const onLeader = optionFunction(options, 'onLeader');
  const onFollower = optionFunction(options, 'onFollower');
  const onCandidate = optionFunction(options, 'onCandidate');
  const onLeaderChange = optionFunction(options, 'onLeaderChange');
  const onTermChange = optionFunction(options, 'onTermChange');
  const normalizeLeaderId = optionFunction(
    options, 'normalizeLeaderId', null);

  subscribe(events.LEADER, () => {
    if (shouldIgnoreLeaderEvent(events.LEADER)) {
      return;
    }
    applyReplicaLeadership(replica, roles.LEADER);
    onLeader({term: getCurrentTerm()});
  });

  subscribe(events.FOLLOWER, () => {
    if (shouldIgnoreDemotionEvent(events.FOLLOWER)) {
      return;
    }
    applyReplicaDemotion(replica, roles.FOLLOWER);
    onFollower({
      term: getCurrentTerm(),
      demotedByLeaderChange: false,
    });
  });

  subscribe(events.CANDIDATE, () => {
    if (shouldIgnoreDemotionEvent(events.CANDIDATE)) {
      return;
    }
    applyReplicaDemotion(replica, roles.CANDIDATE);
    onCandidate({term: getCurrentTerm()});
  });

  subscribe(events.LEADER_CHANGE, (nextLeaderId) => {
    const previousLeaderId = replica.leaderId;
    const demoted = reconcileReplicaLeaderChange(
      replica,
      nextLeaderId,
      roles.FOLLOWER,
      {normalizeLeaderId},
    );
    if (demoted) {
      onFollower({
        term: getCurrentTerm(),
        demotedByLeaderChange: true,
      });
    }
    onLeaderChange({
      demoted,
      leaderId: replica.leaderId,
      previousLeaderId,
      rawLeaderId: nextLeaderId,
      term: getCurrentTerm(),
    });
  });

  subscribe(events.TERM_CHANGE, (term) => {
    renewReplicaLeadershipTenureOnTerm(replica, term);
    onTermChange({term});
  });
}

export {
  applyReplicaLeadership,
  applyReplicaDemotion,
  endReplicaLeadershipTenure,
  isTenureTermStartApplied,
  wireReplicaLifecycleEvents,
};

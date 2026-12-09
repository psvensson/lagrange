/**
 * Owner contract:
 * Owner: the replica handler's tracked-service registry as the node's single
 * relay of partition consensus observations (membership, leader, term) (quest
 * replace-source-removal-owner, design S5.2, amendment-1 step 1), and, only to
 * a listener that names the kind, a leading replica's applied progress (the
 * migration recovery trigger).
 * Inputs: each tracked partition service's CONSENSUS_OBSERVED event, which
 * relays its operation port's announcements of the applied ConfState, the
 * leader and the term.
 * Canonical output: one node-level subscription the REPLACE owner holds; the
 * relay follows every service the handler tracks, including a swapped
 * service (replaceLocalReplicaService) and a removed one.
 * The TX1 release lifecycle also consumes these wakes and service changes;
 * it re-reads the current owners before acting. Prohibited: the relay decides
 * nothing and carries no authority. Readiness/publication/planning and peer
 * cache reconciliation do not consume it as authority.
 */
import {
  isLocalReplicaExcludedFenced,
} from '../partition/partition-membership-recovery-store.js';
import {
  PARTITION_SERVICE_EVENT,
} from '../partition/partition-service-constants.js';

const FUNCTION_TYPE = 'function';

// The kinds of relayed observation. Every listener receives CONSENSUS (the
// applied configuration, a configuration entry settled, the leader, the
// term); APPLIED_PROGRESS (a leading replica applied a newer position) only a
// listener that names it receives.
const CONSENSUS_OBSERVATION_KIND = Object.freeze({
  CONSENSUS: 'consensus',
  APPLIED_PROGRESS: 'applied_progress',
});
const DEFAULT_OBSERVATION_KINDS = Object.freeze([CONSENSUS_OBSERVATION_KIND.CONSENSUS]);

function observationKindOf(event) {
  return event?.appliedProgress === true ?
    CONSENSUS_OBSERVATION_KIND.APPLIED_PROGRESS :
    CONSENSUS_OBSERVATION_KIND.CONSENSUS;
}

function detachListener(service, eventName, listener) {
  if (typeof service?.off === FUNCTION_TYPE) {
    service.off(eventName, listener);
  } else if (typeof service?.removeListener === FUNCTION_TYPE) {
    service.removeListener(eventName, listener);
  }
}

/**
 * The replica handler's live service map. Every set, delete and clear
 * attaches or detaches that service's membership relay, so no registration
 * path can bypass it.
 */
class TrackedServiceRegistry extends Map {
  constructor() {
    super();
    // Listener -> the observation kinds it names.
    this.membershipListeners = new Map();
    this.serviceListeners = new Set();
    this.relayByReplicaId = new Map();
  }

  set(replicaId, service) {
    if (service && isLocalReplicaExcludedFenced(service)) {
      if (this.has(replicaId)) this.delete(replicaId);
      return this;
    }
    const previous = this.get(replicaId);
    this.detachRelay(replicaId);
    super.set(replicaId, service);
    this.attachRelay(replicaId, service);
    this.notifyServiceChange(replicaId, service, previous);
    return this;
  }

  delete(replicaId) {
    const previous = this.get(replicaId);
    this.detachRelay(replicaId);
    const deleted = super.delete(replicaId);
    if (deleted) this.notifyServiceChange(replicaId, null, previous);
    return deleted;
  }

  clear() {
    for (const replicaId of [...this.keys()]) this.delete(replicaId);
  }

  notifyServiceChange(replicaId, service, previous) {
    for (const listener of [...this.serviceListeners]) {
      listener({replicaId, service, previous});
    }
  }

  subscribeServiceChanges(listener) {
    this.serviceListeners.add(listener);
    return () => this.serviceListeners.delete(listener);
  }

  attachRelay(replicaId, service) {
    if (typeof service?.on !== FUNCTION_TYPE) {
      return;
    }
    const relay = (event) => {
      const kind = observationKindOf(event);
      for (const [listener, kinds] of [...this.membershipListeners]) {
        if (kinds.includes(kind)) listener(event);
      }
    };
    service.on(PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED, relay);
    this.relayByReplicaId.set(replicaId, {service, relay});
  }

  detachRelay(replicaId) {
    const attached = this.relayByReplicaId.get(replicaId);
    if (!attached) {
      return;
    }
    this.relayByReplicaId.delete(replicaId);
    detachListener(
      attached.service,
      PARTITION_SERVICE_EVENT.CONSENSUS_OBSERVED,
      attached.relay,
    );
  }

  /**
   * @param {Function} listener - Receives {partitionId, replicaId} with
   *   {confState, commitIndex, appliedIndex}, {appliedIndex,
   *   confChangeEntries}, {leaderReplicaId}, {term} or, named only,
   *   {appliedProgress: true}.
   * @param {string[]} [kinds] - The CONSENSUS_OBSERVATION_KIND values it
   *   receives; CONSENSUS when not named.
   * @return {Function} Unsubscribe.
   */
  subscribeConsensusObservations(listener, kinds = DEFAULT_OBSERVATION_KINDS) {
    if (typeof listener !== FUNCTION_TYPE) {
      return () => {};
    }
    this.membershipListeners.set(listener, kinds);
    return () => this.membershipListeners.delete(listener);
  }
}

/**
 * The node's consensus relay a replica handler exposes, for the bootstrap
 * paths that hand it to the REPLACE owner.
 * @param {Object|null|undefined} replicaHandler
 * @return {Object|null}
 */
function replicaConsensusEventsOf(replicaHandler) {
  return replicaHandler?.consensusEvents || null;
}

export {CONSENSUS_OBSERVATION_KIND, TrackedServiceRegistry, replicaConsensusEventsOf};

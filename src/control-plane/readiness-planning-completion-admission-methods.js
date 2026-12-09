/**
 * ReadinessPlanningSnapshotOwner completed-record admission and completion
 * publication: the barrier-blocked build registry, the live veto and
 * publication guard, completed-snapshot reuse admission (planning identity
 * plus live veto), memoized deferred snapshots, and the completion currency
 * check that publishes a build only when its captured source is still
 * current. Installed on the owner prototype; the owner keeps queue, read,
 * reconcile, and lifecycle.
 */

import {isStoredNodeLivenessCurrent} from
  './control-plane-readiness-node-liveness-methods.js';
import {CONTROL_PLANE_PARTICIPATION_KIND} from
  './control-plane-readiness-constants.js';
import {
  isNodeTableOnlyTokenAdvance,
  isTokenCurrentExceptNodeTable,
  READINESS_PLANNING_OWNER_DEPENDENCIES,
  READINESS_PLANNING_REASON,
  READINESS_PLANNING_TABLES,
  TOKEN_STATUS,
  buildQueueOwnerKey,
} from './readiness-planning-version-contract.js';
import {
  planningIdentitiesEqual,
} from './readiness-planning-semantic-generation.js';
import {
  buildDeferredSnapshot,
  capturePositiveDecisionLiveVeto,
  capturePositiveDecisionPublicationGuard,
} from './readiness-planning-publication-contract.js';
import {
  readFormationBootstrapOwnerKey,
} from './readiness-planning-formation-source.js';
import {
  READINESS_ADMISSION_TERM_BIT,
  READINESS_PUBLICATION_REFUSAL_TERM_BIT,
  noteReadinessAdmissionRead,
  noteReadinessAdmissionTerms,
  noteReadinessPublicationOutcome,
} from './readiness-admission-transition-record.js';

const DEFAULT_ROUTED_DIMENSION = 'serveEligible';
const NO_ADMISSION_TERMS = 0;
const INITIAL_BOOTSTRAP_RECAPTURE_LIMIT = 1;
const MapConstructor = Map;
const PromiseConstructor = Promise;
const mapDelete = Function.call.bind(Map.prototype.delete);
const mapForEach = Function.call.bind(Map.prototype.forEach);
const mapGet = Function.call.bind(Map.prototype.get);
const mapSet = Function.call.bind(Map.prototype.set);
const mapClear = Function.call.bind(Map.prototype.clear);
const objectFreeze = Object.freeze;

function resolveBuildWaiters(waiters, value) {
  if (!waiters) return;
  for (let index = 0; index < waiters.length; index += 1) {
    waiters[index].resolve(value);
  }
}

function rejectBuildWaiters(waiters, error) {
  if (!waiters) return;
  for (let index = 0; index < waiters.length; index += 1) {
    waiters[index].reject(error);
  }
}

function namedGenerationsEqual(names, previous, current) {
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    if (previous?.[name] !== current?.[name]) return false;
  }
  return true;
}

function stableFeedbackTokenFieldsEqual(previous, current) {
  return previous.cacheGeneration === current.cacheGeneration &&
    previous.membershipOwnerGeneration === current.membershipOwnerGeneration &&
    previous.recoveryEpochRevision === current.recoveryEpochRevision &&
    previous.transportTopologyGeneration ===
      current.transportTopologyGeneration &&
    previous.transportTopologyValid === current.transportTopologyValid &&
    current.readinessSnapshotGeneration ===
      previous.readinessSnapshotGeneration + 1;
}

// The terms of the reuse decision that a cheap comparison can settle. Every
// one of them was already computed on this path before this quest; naming
// them costs five comparisons of values the decision is about to use anyway,
// and reads no source.
function collectCheapReuseTermFailures(
  token,
  planningIdentity,
  completed,
  buildOptionsKey,
  freshnessCurrent,
) {
  let failedTerms = NO_ADMISSION_TERMS;
  if (token.generationSaturated) {
    failedTerms |= READINESS_ADMISSION_TERM_BIT.generation_saturated;
  }
  if (token.transportTopologyValid === false) {
    failedTerms |= READINESS_ADMISSION_TERM_BIT.transport_topology_invalid;
  }
  if (planningIdentity.saturated) {
    failedTerms |= READINESS_ADMISSION_TERM_BIT.planning_identity_saturated;
  }
  if (completed.buildOptionsKey !== buildOptionsKey) {
    failedTerms |= READINESS_ADMISSION_TERM_BIT.build_options_key_changed;
  }
  if (!freshnessCurrent) {
    failedTerms |= READINESS_ADMISSION_TERM_BIT.freshness_not_current;
  }
  return failedTerms;
}

// The completion-currency terms, from the same five values the publish
// decision is made of.
function collectPublicationRefusalTerms(currency) {
  const bit = READINESS_PUBLICATION_REFUSAL_TERM_BIT;
  let refusalTerms = NO_ADMISSION_TERMS;
  if (!currency.tokenCurrent) {
    refusalTerms |= bit.completion_token_not_current;
  }
  if (!currency.transportTopologyValid) {
    refusalTerms |= bit.transport_topology_invalid;
  }
  if (!currency.publicationGuardCurrent) {
    refusalTerms |= bit.publication_guard_changed;
  }
  if (!currency.planningIdentityCurrent) {
    refusalTerms |= bit.planning_identity_not_current;
  }
  if (!currency.sourceClassified) {
    refusalTerms |= bit.source_change_unclassified;
  }
  return refusalTerms;
}

function isOwnedFeedbackTokenAdvance(previous, current) {
  if (!previous || !current || previous.generationSaturated ||
      current.generationSaturated) return false;
  const ownerDependenciesEqual = namedGenerationsEqual(
    READINESS_PLANNING_OWNER_DEPENDENCIES,
    previous.ownerDependencyGenerations,
    current.ownerDependencyGenerations,
  );
  const tableRevisionsEqual = namedGenerationsEqual(
    READINESS_PLANNING_TABLES,
    previous.tableRevisions,
    current.tableRevisions,
  );
  return stableFeedbackTokenFieldsEqual(previous, current) &&
    ownerDependenciesEqual && tableRevisionsEqual;
}

const readinessPlanningCompletionAdmissionMethods = {
  takeBuildWaiters(queueOwnerKey) {
    if (!this.buildWaitersByQueueOwnerKey) return null;
    const waiters = mapGet(this.buildWaitersByQueueOwnerKey, queueOwnerKey);
    if (!waiters) return null;
    mapDelete(this.buildWaitersByQueueOwnerKey, queueOwnerKey);
    return waiters;
  },

  settleBuildWaiters(queueOwnerKey, value) {
    resolveBuildWaiters(this.takeBuildWaiters(queueOwnerKey), value);
  },

  settleAllBuildWaiters(value) {
    if (!this.buildWaitersByQueueOwnerKey) return;
    const allWaiters = [];
    mapForEach(this.buildWaitersByQueueOwnerKey, (waiters) => {
      for (let index = 0; index < waiters.length; index += 1) {
        allWaiters.push(waiters[index]);
      }
    });
    mapClear(this.buildWaitersByQueueOwnerKey);
    resolveBuildWaiters(allWaiters, value);
  },

  enqueueBuildAndWait(ownerKey, reason, options = {}, token = this.captureToken()) {
    if (this.stopped || !ownerKey) return PromiseConstructor.resolve(null);
    const {queueOwnerKey, context} = this.prepareBuildEnqueue(ownerKey, options, token);
    if (!this.buildWaitersByQueueOwnerKey) {
      this.buildWaitersByQueueOwnerKey = new MapConstructor();
    }
    let waiters = mapGet(this.buildWaitersByQueueOwnerKey, queueOwnerKey);
    if (!waiters) {
      waiters = [];
      mapSet(this.buildWaitersByQueueOwnerKey, queueOwnerKey, waiters);
    }
    const promise = new PromiseConstructor((resolve, reject) => {
      waiters.push({resolve, reject});
    });
    this.queue.enqueue(queueOwnerKey, reason, context);
    return promise;
  },

  runQueuedReconcile(queueOwnerKey, context) {
    const waiters = this.takeBuildWaiters(queueOwnerKey);
    try {
      const result = this.reconcile(context?.ownerKey, context);
      resolveBuildWaiters(waiters, result);
      return result;
    } catch (error) {
      rejectBuildWaiters(waiters, error);
      throw error;
    }
  },

  rememberBarrierBlockedBuild(ownerKey, buildOptionsKey, options) {
    let variants = mapGet(
      this.barrierBlockedOptionsByOwnerAndBuildKey,
      ownerKey,
    );
    if (!variants) {
      variants = new MapConstructor();
      mapSet(this.barrierBlockedOptionsByOwnerAndBuildKey, ownerKey, variants);
    }
    mapSet(variants, buildOptionsKey, options);
  },

  // Wake every barrier-blocked variant exactly once when the barrier
  // reopens. A variant whose build is already in flight is not re-enqueued:
  // its completion currency check publishes the build if its captured source
  // is still current and requeues it if not, so re-enqueueing here only
  // produced a second identical build (one redundant build per INVALID
  // revision when the re-baseline happened inside the drain's own capture).
  wakeBarrierBlockedVariants(excludedQueueOwnerKey = null) {
    if (this.hasUnclassifiedSourceChange()) return;
    const blocked = this.barrierBlockedOptionsByOwnerAndBuildKey;
    this.barrierBlockedOptionsByOwnerAndBuildKey = new MapConstructor();
    mapForEach(blocked, (variants, ownerKey) => {
      mapForEach(variants, (options, buildOptionsKey) => {
        const queueOwnerKey = buildQueueOwnerKey(ownerKey, buildOptionsKey);
        if (queueOwnerKey === excludedQueueOwnerKey ||
            this.queue.isInFlight(queueOwnerKey)) return;
        this.enqueueBuild(
          ownerKey,
          READINESS_PLANNING_REASON.SOURCE_CHANGED,
          options,
        );
      });
    });
  },

  isCompletedSnapshotLive(ownerKey, completed) {
    const snapshot = completed?.snapshot;
    if (!snapshot) {
      return false;
    }
    return completed.positiveDecisionLiveVeto ===
      this.capturePositiveDecisionLiveVeto(
        ownerKey,
        snapshot,
        completed.completedAtMs,
      );
  },

  capturePositiveDecisionLiveVeto(ownerKey, snapshot, capturedAtMs) {
    return capturePositiveDecisionLiveVeto(
      this.service,
      ownerKey,
      snapshot,
      capturedAtMs,
      this.now(),
    );
  },

  capturePublicationGuard(ownerKey) {
    return capturePositiveDecisionPublicationGuard(this.service, ownerKey);
  },

  canConsumeInitialBootstrap(ownerKey) {
    // Short-circuit before the node-table scan: once the initial bootstrap
    // is consumed the answer is unconditionally false, and this sits on the
    // readSync miss path where the scan ran on every read.
    if (this.initialBootstrapConsumed) {
      return false;
    }
    const formationOwnerKey = readFormationBootstrapOwnerKey(this.service);
    return !formationOwnerKey || formationOwnerKey === ownerKey;
  },

  // The sealed CL-012 cache-lag bridge, applied by the planning owner at
  // read time for QUERY-ROUTING reads only (participationKind ROUTED_READ):
  // planning reads keep Quest 2's fail-closed, current-evidence semantics,
  // and no bridged snapshot is ever stored, stamped, or notified. Returns
  // the snapshot to serve, or null when nothing bridges:
  // - a lagged row: the service's stored-snapshot reuse witnesses
  //   (watermark, services version, transport, independent invalidation,
  //   lease) admit the fresher stored evidence, which is served rebased on
  //   the current publication diagnostics;
  // - a fresher row (a heartbeat) whose change is node-table-only — in the
  //   token (classified, normally in the applying turn) or still
  //   unclassified (no apply-time classification reached the owner, so the
  //   token has not advanced) — and whose own liveness projection still
  //   matches the completed snapshot's: the row does not refute the
  //   decision, so the completed snapshot is served until the queued build
  //   replaces it from current inputs.
  canBridgeRoutedRead(ownerKey, token, options) {
    return options?.participationKind ===
        CONTROL_PLANE_PARTICIPATION_KIND.ROUTED_READ &&
      token.transportTopologyValid !== false &&
      this.isNodeRowStillPresent(ownerKey) &&
      typeof this.service?.getReusableNodeReadinessSnapshotSync === 'function' &&
      this.isNodeRowServeAdmissible(ownerKey);
  },

  // The visible row itself must still admit serving: a heartbeat that
  // carries saturating cpu, memory, or disk load is a nodes-table change
  // the liveness witnesses do not see (round-6 rejection), and the rebuilt
  // answer refuses it, so nothing may bridge it.
  isNodeRowServeAdmissible(ownerKey) {
    if (typeof this.service?.isLoadReady !== 'function') return true;
    return this.service.isLoadReady(this.service.getNodeRow(ownerKey)) === true;
  },

  // Nothing beyond the nodes table may be outstanding on either frontier,
  // checked BEFORE any evidence is consulted. The stored-reuse witnesses
  // learn of a publications, services, or any other non-nodes change only
  // from the cache's deferred listener, so while such a change is applied
  // but its deferred delivery is unprocessed, neither the stored snapshot nor
  // the completed record may bridge it (rounds 2-5). Classification runs in
  // the applying turn and no longer covers that window; it still refuses a
  // genuinely unclassified non-nodes change (no apply channel, observer
  // failure, baseline not established).
  isBridgeSourceChangeNodesOnly(observation) {
    const unclassifiedIsNodesOnly =
      !this.hasUnclassifiedSourceChange(observation) ||
      this.hasNodeTableOnlyUnclassifiedChange(observation);
    return unclassifiedIsNodesOnly &&
      !this.hasNonNodeTableDeferredDeliveryPending(observation);
  },

  bridgeRoutedReadSnapshot(
    ownerKey, completed, token, buildOptionsKey, observation, options,
  ) {
    if (!this.canBridgeRoutedRead(ownerKey, token, options)) return null;
    if (!this.isBridgeSourceChangeNodesOnly(observation)) return null;
    const stored = this.service.getReusableNodeReadinessSnapshotSync(ownerKey);
    if (stored) return stored;
    if (!completed || completed.buildOptionsKey !== buildOptionsKey) return null;
    // Either a classified node-table-only advance, or an unclassified
    // nodes-only change on a completed record whose token is otherwise
    // current. Strictly the nodes table: the wider rebase predicate also
    // admits an authoritative-snapshot advance, which carries a services
    // change without the services-version witness (round-4 rejection).
    const nodeTableOnlyChange = (
      isNodeTableOnlyTokenAdvance(completed.capturedToken, token) ||
      (this.hasNodeTableOnlyUnclassifiedChange(observation) &&
        isTokenCurrentExceptNodeTable(completed.capturedToken, token)));
    return nodeTableOnlyChange && isStoredNodeLivenessCurrent(
      this.service, completed.snapshot, this.now()) ?
      completed.snapshot : null;
  },

  // A completed snapshot that is not eligible on the read's own decision
  // dimension may be a lagged-row projection; only such a read consults
  // the bridge on the plain reuse path.
  isCompletedSnapshotEligibleFor(completed, options) {
    return this.isSnapshotEligibleFor(completed?.snapshot, options);
  },

  isSnapshotEligibleFor(snapshot, options) {
    const dimension = options?.decisionDimension || DEFAULT_ROUTED_DIMENSION;
    return snapshot?.dimensions?.[dimension] === true;
  },

  // The bootstrap build projects the visible row by contract; a routed read
  // whose bootstrap answer is ineligible still bridges through the fresher
  // stored evidence (the async evaluation that stored it saw a fresher row).
  serveInitialBootstrap(
    ownerKey, buildSnapshot, currentToken, buildOptionsKey, options,
    currentSource,
  ) {
    const served = this.consumeInitialBootstrap(
      ownerKey, buildSnapshot, currentToken, buildOptionsKey, options,
      currentSource);
    if (this.isSnapshotEligibleFor(served, options)) return served;
    return this.bridgeRoutedReadSnapshot(
      ownerKey, this.readCompleted(ownerKey, buildOptionsKey), currentToken,
      buildOptionsKey, currentSource.observation, options) || served;
  },

  // The one inline build the owner ever performs: the first read of the
  // formation bootstrap owner, before any completed record exists. The
  // build's own reads may adopt a source change that was observed but not
  // yet folded into the planning identity (a lagged cache row the liveness
  // owner re-baselines on first touch); admission then refuses the
  // pre-change answer, and without a completed record every read until the
  // queued macrotask build would fail closed. One bounded re-capture builds
  // again from the adopted source so the bootstrap admits a current record;
  // nothing is ever stamped under an identity it did not build from.
  consumeInitialBootstrap(
    ownerKey, buildSnapshot, currentToken, buildOptionsKey, options,
    currentSource,
  ) {
    this.initialBootstrapConsumed = true;
    let source = currentSource;
    let token = currentToken;
    let result = null;
    for (let attempt = 0; attempt <= INITIAL_BOOTSTRAP_RECAPTURE_LIMIT;
      attempt += 1) {
      const publicationGuard = this.capturePublicationGuard(ownerKey);
      const {snapshot, ownedTransportGraceAdvances} =
        this.runWithActiveOwnedBuild(ownerKey, buildOptionsKey, buildSnapshot);
      result = this.publishCompleted(
        ownerKey,
        snapshot,
        token,
        buildOptionsKey,
        false,
        options,
        publicationGuard,
        source.identity,
        source,
        ownedTransportGraceAdvances,
      );
      if (this.readCompleted(ownerKey, buildOptionsKey)) break;
      source = this.captureCurrentPlanningSource(ownerKey);
      token = source.token;
      if (token.transportTopologyValid === false ||
        this.hasUnclassifiedSourceChange(source.observation)) break;
    }
    return result;
  },

  isNodeRowStillPresent(ownerKey) {
    const nodeRow = this.service.getNodeRow(ownerKey);
    return nodeRow !== null && nodeRow !== undefined;
  },

  // Semantic planning admission requires equal typed planning identity plus
  // the live veto.
  isCompletedFreshnessCurrent(completed, _token, currentPlanningIdentity) {
    return planningIdentitiesEqual(
      completed.planningIdentity,
      currentPlanningIdentity,
    );
  },

  // The same decision as before, and still the method the read path calls and
  // the deferral-bounded audit observes. The order and the short-circuit are
  // unchanged: the planning identity and the freshness term are read exactly
  // once, as they were, and the live-evidence veto is consulted only when
  // every cheaper term passed, so no source is read more often per decision.
  // What is new is that the terms that failed are deposited for the read in
  // flight on this variant, instead of collapsing into one boolean.
  //
  // `build_options_key_changed` is stated but unreachable from a read:
  // `readCompleted` is keyed by `buildOptionsKey`, so a record it returns
  // always carries that same key. It is kept because the decision still states
  // it; no input reaches it, so no test drives it.
  canReuseCompletedSnapshot(ownerKey, completed, token, buildOptionsKey) {
    const currentPlanningIdentity =
      this.readPlanningProjectionIdentity(ownerKey);
    const failedTerms = collectCheapReuseTermFailures(
      token,
      currentPlanningIdentity,
      completed,
      buildOptionsKey,
      this.isCompletedFreshnessCurrent(completed, token,
        currentPlanningIdentity),
    );
    const reusable = failedTerms === NO_ADMISSION_TERMS &&
      this.isCompletedSnapshotLive(ownerKey, completed);
    noteReadinessAdmissionTerms(
      this,
      ownerKey,
      buildOptionsKey,
      reusable || failedTerms !== NO_ADMISSION_TERMS ?
        failedTerms :
        READINESS_ADMISSION_TERM_BIT.live_evidence_veto,
    );
    return reusable;
  },

  isCompletedSnapshotWithinMaxAge(completed, observedAtMs, maxCachedAgeMs) {
    return !(
      Number.isFinite(maxCachedAgeMs) &&
      maxCachedAgeMs > 0 &&
      observedAtMs - completed.completedAtMs > maxCachedAgeMs
    );
  },

  isPlanningSourceUnblocked(currentSource) {
    return currentSource.token.transportTopologyValid !== false &&
      !this.hasUnclassifiedSourceChange(currentSource.observation);
  },

  readReusableCompletedSnapshotSync(ownerKey, options = {}, maxCachedAgeMs = 0) {
    if (this.stopped || !ownerKey) return null;
    const observedAtMs = this.now();
    const buildOptionsKey = this.captureBuildOptionsKey(ownerKey, options);
    const completed = this.readCompleted(ownerKey, buildOptionsKey);
    if (
      !completed ||
      !this.isCompletedSnapshotWithinMaxAge(
        completed,
        observedAtMs,
        maxCachedAgeMs,
      )
    ) {
      return null;
    }
    const currentSource = this.captureCurrentPlanningSource(
      ownerKey,
      observedAtMs,
    );
    if (!this.isPlanningSourceUnblocked(currentSource)) {
      return null;
    }
    return this.canReuseCompletedSnapshot(
      ownerKey,
      completed,
      currentSource.token,
      buildOptionsKey,
    ) ? completed.snapshot : null;
  },

  // State what this read served and why, and hand the answer straight back.
  // `readinessPlanningTokenStatus` is the deferred snapshot's own marker: a
  // built record never carries it, so it names the served state without
  // touching either object.
  noteAdmissionRead(admission, nowMs, failedTerms, completed, served) {
    return noteReadinessAdmissionRead(
      admission,
      this,
      nowMs,
      failedTerms,
      completed?.completedAtMs ?? null,
      served,
      served?.readinessPlanningTokenStatus === TOKEN_STATUS.STALE,
    );
  },

  // Live profiling of the archived run
  // run-2026-08-15T16-36-59-912Z-profiled-manual measured every deferred
  // read minting a fresh frozen evidence graph, so the identity-keyed
  // retention in projection-readiness-evidence could never hit for
  // evidence-absent joiners (9x per-build cost against a same-identity
  // read). The deferred snapshot is a pure derivation of (source snapshot,
  // token generation, ownerKey, the read's decision dimension); any source
  // change rotates the token key and rebuilds.
  buildMemoizedDeferredSnapshot(snapshot, token, ownerKey, options = null) {
    if (!this.deferredSnapshotMemoByOwnerKey) {
      this.deferredSnapshotMemoByOwnerKey = new Map();
    }
    const decisionDimension = options?.decisionDimension || null;
    const entry = this.deferredSnapshotMemoByOwnerKey.get(ownerKey);
    if (entry && entry.sourceSnapshot === snapshot &&
      entry.tokenKey === token?.tokenKey &&
      entry.decisionDimension === decisionDimension) {
      return entry.deferred;
    }
    const deferred = buildDeferredSnapshot(
      snapshot, token, ownerKey, decisionDimension);
    this.deferredSnapshotMemoByOwnerKey.set(ownerKey, {
      sourceSnapshot: snapshot,
      tokenKey: token?.tokenKey,
      decisionDimension,
      deferred,
    });
    return deferred;
  },

  isCompletionTokenCurrent(startToken, currentToken, feedbackChanged) {
    if (currentToken.generationSaturated) return false;
    return feedbackChanged ?
      isOwnedFeedbackTokenAdvance(startToken, currentToken) :
      this.tokensEqual(startToken, currentToken);
  },

  isCompletionPlanningIdentityCurrent(
    startSource,
    currentSource,
    feedbackChanged,
    ownedTransportGraceAdvances = 0,
  ) {
    const expectedSequence = startSource.sequence +
      ownedTransportGraceAdvances +
      (feedbackChanged ? 1 : 0);
    if (currentSource.sequence !== expectedSequence) {
      return false;
    }
    if (feedbackChanged) {
      return true;
    }
    if (ownedTransportGraceAdvances === 0) {
      return planningIdentitiesEqual(
        startSource.identity,
        currentSource.identity,
      );
    }
    const startIdentity = startSource.identity;
    const currentIdentity = currentSource.identity;
    return Boolean(
      startIdentity &&
      currentIdentity &&
      !startIdentity.saturated &&
      !currentIdentity.saturated &&
      startIdentity.globalPlanningGeneration ===
        currentIdentity.globalPlanningGeneration &&
      startIdentity.nodePlanningGeneration + ownedTransportGraceAdvances ===
        currentIdentity.nodePlanningGeneration,
    );
  },

  captureCompletionCurrency(
    ownerKey,
    snapshot,
    buildOptionsKey,
    startSource,
    buildStartedPublicationGuard,
    ownedTransportGraceAdvances = 0,
  ) {
    const feedbackChanged = this.classifyPlanningBuildFeedback(
      ownerKey,
      buildOptionsKey,
      snapshot,
    );
    // The one clock read this capture already made, handed to the recorder
    // rather than read again: the diagnostic adds no clock read of its own.
    const observedAtMs = this.now();
    const currentSource = this.captureCurrentPlanningSource(
      ownerKey,
      observedAtMs,
    );
    const currentToken = currentSource.token;
    const tokenCurrent = this.isCompletionTokenCurrent(
      startSource.token,
      currentToken,
      feedbackChanged,
    );
    const publicationGuardCurrent = buildStartedPublicationGuard === null ||
      buildStartedPublicationGuard === this.capturePublicationGuard(ownerKey);
    const planningIdentityCurrent =
      this.isCompletionPlanningIdentityCurrent(
        startSource,
        currentSource,
        feedbackChanged,
        ownedTransportGraceAdvances,
      );
    const sourceClassified = !this.hasUnclassifiedSourceChange(
      currentSource.observation,
    );
    // The same conjunction as before, read off the named terms: a refused
    // publish now says which of them refused it, once per change of reason.
    const refusalTerms = collectPublicationRefusalTerms({
      tokenCurrent,
      transportTopologyValid: currentToken.transportTopologyValid !== false,
      publicationGuardCurrent,
      planningIdentityCurrent,
      sourceClassified,
    });
    noteReadinessPublicationOutcome(
      this,
      ownerKey,
      buildOptionsKey,
      refusalTerms,
      observedAtMs,
    );
    return objectFreeze({
      current: refusalTerms === NO_ADMISSION_TERMS,
      currentSource,
      currentToken,
      tokenCurrent,
    });
  },

  buildCompletedRecord(
    ownerKey,
    snapshot,
    _capturedToken,
    _capturedPlanningIdentity,
    buildOptionsKey,
    currency,
  ) {
    const completedAtMs = this.now();
    return objectFreeze({
      snapshot,
      capturedToken: currency.currentToken,
      buildOptionsKey,
      planningIdentity: currency.currentSource.identity,
      tokenStatus: currency.current ? TOKEN_STATUS.CURRENT : TOKEN_STATUS.STALE,
      completedAtMs,
      positiveDecisionLiveVeto: this.capturePositiveDecisionLiveVeto(
        ownerKey,
        snapshot,
        completedAtMs,
      ),
    });
  },

  handleStaleCompletion(
    ownerKey,
    snapshot,
    buildOptions,
    currency,
  ) {
    this.enqueueBuild(
      ownerKey,
      currency.tokenCurrent ?
        READINESS_PLANNING_REASON.LIVE_VETO :
        READINESS_PLANNING_REASON.TOKEN_ADVANCED_DURING_BUILD,
      buildOptions,
      currency.currentToken,
    );
    return this.buildMemoizedDeferredSnapshot(
      snapshot,
      currency.currentToken,
      ownerKey,
      buildOptions,
    );
  },

  publishCompleted(
    ownerKey,
    snapshot,
    capturedToken,
    buildOptionsKey,
    notifyListeners = false,
    buildOptions = {},
    buildStartedPublicationGuard = null,
    capturedPlanningIdentity = this.readPlanningProjectionIdentity(ownerKey),
    capturedSource = null,
    ownedTransportGraceAdvances = 0,
  ) {
    const startSource = capturedSource || objectFreeze({
      identity: capturedPlanningIdentity,
      sequence: this.semanticGenerationTracker.semanticChangeSequence,
      token: capturedToken,
    });
    const currency = this.captureCompletionCurrency(
      ownerKey,
      snapshot,
      buildOptionsKey,
      startSource,
      buildStartedPublicationGuard,
      ownedTransportGraceAdvances,
    );
    const completed = this.buildCompletedRecord(
      ownerKey,
      snapshot,
      capturedToken,
      capturedPlanningIdentity,
      buildOptionsKey,
      currency,
    );
    if (currency.current) {
      this.rememberCompleted(ownerKey, buildOptionsKey, completed);
    }
    if (!currency.current) {
      // A pre-change result is never stored or reused; a replacement build is
      // queued through the existing macrotask owner.
      return this.handleStaleCompletion(
        ownerKey,
        snapshot,
        buildOptions,
        currency,
      );
    }
    if (notifyListeners) {
      this.notifySnapshotPublished(
        ownerKey,
        snapshot,
        completed.capturedToken,
      );
    }
    return snapshot;
  },
};

function installReadinessPlanningCompletionAdmissionMethods(prototype) {
  Object.defineProperties(
    prototype,
    Object.fromEntries(
      Object.entries(readinessPlanningCompletionAdmissionMethods).map(([name, value]) => [
        name,
        {configurable: true, value, writable: true},
      ]),
    ),
  );
}

export {installReadinessPlanningCompletionAdmissionMethods};

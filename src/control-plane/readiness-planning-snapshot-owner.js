import {OwnerKeyReconcileQueue} from '../workflow/owner-key-reconcile-queue.js';
import {
  READINESS_PLANNING_DEPENDENCY_REGISTRY, READINESS_PLANNING_OWNER_DEPENDENCIES,
  READINESS_PLANNING_REASON, READINESS_PLANNING_TABLES, appendArrayValue,
  buildQueueOwnerKey, defaultMacrotaskScheduler, freezeToken,
  getReadinessBuildFailureReason, getReadinessBuildRetryAfterMs,
  isReadinessBuildFailureRetryable, nextSemanticGeneration,
  readConnectedNodeFingerprint, shouldResetReadinessBuildAttempts,
} from './readiness-planning-version-contract.js';
import {ReadinessPlanningSemanticGenerationTracker} from './readiness-planning-semantic-generation.js';
import {defineRecordValue} from './readiness-planning-publication-contract.js';
import {
  connectedFormationOwnerKey, isJoiningNodeRow, readFormationEpochKey, readOwnerKey,
  readSharedNodeRows,
} from './readiness-planning-formation-source.js';
import {copyDenseOwnDataArray} from '../utils/strict-own-data.js';
import {ReadinessPlanningDiagnosticRetention} from './readiness-planning-diagnostic-retention.js';
import {installReadinessPlanningSemanticCurrencyMethods} from './readiness-planning-semantic-currency-methods.js';
import {installReadinessPlanningCompletionAdmissionMethods} from './readiness-planning-completion-admission-methods.js';
import {runReadinessActivity} from '../diagnostics/formation-owner-attribution.js';
import {
  READINESS_ADMISSION_TERM_BIT, beginReadinessAdmissionRead,
  forgetReadinessAdmissionOwner, forgetReadinessAdmissionVariant,
  readReadinessAdmissionEvaluatedTerms,
} from './readiness-admission-transition-record.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const mathMax = Math.max;
const MapConstructor = Map;
const mapDelete = Function.call.bind(Map.prototype.delete);
const mapClear = Function.call.bind(Map.prototype.clear);
const mapForEach = Function.call.bind(Map.prototype.forEach);
const mapGet = Function.call.bind(Map.prototype.get);
const mapHas = Function.call.bind(Map.prototype.has);
const mapSet = Function.call.bind(Map.prototype.set);
const mapSize = Function.call.bind(Object.getOwnPropertyDescriptor(Map.prototype, 'size').get);
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const setAdd = Function.call.bind(Set.prototype.add);
const setClear = Function.call.bind(Set.prototype.clear);
const setDelete = Function.call.bind(Set.prototype.delete);
const setForEach = Function.call.bind(Set.prototype.forEach);
const setHas = Function.call.bind(Set.prototype.has);
const SetConstructor = Set;
const stringConstructor = String;
const READINESS_PLANNING_QUEUE_NAME = 'readiness-planning-snapshot-owner';
const READINESS_PLANNING_MAX_RETRY_ATTEMPTS = 3;
const READINESS_PLANNING_MAX_OPTION_VARIANTS_PER_OWNER = 16;
const NO_ADMISSION_TERMS = 0;
const REQUIRED_SEMANTIC_SERVICE_METHODS = Object.freeze([
  'getNodeLivenessSemanticIdentity', 'getNodeRow', 'buildNodeReadinessSyncCurrent',
]);
const MISSING_NODE_LIVENESS_OWNER_ERROR =
  'ReadinessPlanningSnapshotOwner requires service.nodeLivenessSemanticProjectionOwner.subscribe';
const MISSING_SEMANTIC_SERVICE_METHOD_PREFIX = 'ReadinessPlanningSnapshotOwner requires service.';

function initializeBuildVariantState(owner) {
  owner.completedSnapshotsByOwnerAndBuildKey = new MapConstructor();
  owner.buildOptionsByOwnerAndBuildKey = new MapConstructor();
  owner.barrierBlockedOptionsByOwnerAndBuildKey = new MapConstructor();
}

function initializeGenerationState(owner) {
  owner.tableRevisions = objectCreate(null);
  for (let index = 0; index < READINESS_PLANNING_TABLES.length; index++) {
    defineRecordValue(owner.tableRevisions, READINESS_PLANNING_TABLES[index], 0);
  }
  owner.cacheGeneration = 1;
  owner.membershipOwnerGeneration = 1;
  owner.ownerDependencyGenerations = objectCreate(null);
  for (let index = 0; index < READINESS_PLANNING_OWNER_DEPENDENCIES.length; index++) {
    const depKey = READINESS_PLANNING_OWNER_DEPENDENCIES[index];
    defineRecordValue(owner.ownerDependencyGenerations, depKey, 1);
  }
  owner.readinessSnapshotGeneration = 0;
  owner.recoveryEpochRevision = 0;
  owner.transportTopologyGeneration = 0;
  owner.generationSaturated = false;
}

function supportsCapacitySemanticPlanning(service) {
  return typeof service?.storageAccountingService?.subscribeCapacitySemanticChanges === 'function' &&
    typeof service?.storageAccountingService?.getCapacitySemanticIdentity === 'function';
}

function assertSemanticPlanningServiceContract(service) {
  if (!(service?.nodeLivenessSemanticProjectionOwner?.subscribe instanceof Function)) {
    throw new TypeError(MISSING_NODE_LIVENESS_OWNER_ERROR);
  }
  for (let index = 0; index < REQUIRED_SEMANTIC_SERVICE_METHODS.length; index += 1) {
    const methodName = REQUIRED_SEMANTIC_SERVICE_METHODS[index];
    if (!(service?.[methodName] instanceof Function)) {
      throw new TypeError(`${MISSING_SEMANTIC_SERVICE_METHOD_PREFIX}${methodName}`);
    }
  }
}

function initializeSemanticPlanningState(owner) {
  assertSemanticPlanningServiceContract(owner.service);
  owner.transportTopologyProjection = readConnectedNodeFingerprint(
    owner.service?.messageRouter,
  );
  owner.transportTopologyValid = owner.transportTopologyProjection.valid;
  owner.pendingLazyGlobalImpact = false;
  owner.semanticGenerationTracker =
    new ReadinessPlanningSemanticGenerationTracker();
  owner.semanticGenerationTracker.initializeSourceRevisionTracking(
    owner.service?.systemTableCache,
  );
  owner.capacitySemanticPlanningEnabled = supportsCapacitySemanticPlanning(
    owner.service,
  );
}

function createPlanningQueue(owner, options) {
  return new OwnerKeyReconcileQueue({
    name: READINESS_PLANNING_QUEUE_NAME,
    maxConcurrency: 1,
    maxItemsPerDrain: 1,
    scheduleDrainFn: typeof options.scheduleDrainFn === 'function' ?
      options.scheduleDrainFn : defaultMacrotaskScheduler,
    now: owner.now,
    setTimeoutFn: owner.service?.setTimeoutFn,
    clearTimeoutFn: owner.service?.clearTimeoutFn,
    reconcileFn: (_queueOwnerKey, _reasons, context) =>
      runReadinessActivity(() => owner.reconcile(context?.ownerKey, context)),
    retryPolicy: {
      isRetryableError: isReadinessBuildFailureRetryable,
      getRetryAfterMs: getReadinessBuildRetryAfterMs,
      getFailureReason: getReadinessBuildFailureReason,
      shouldResetAttempts: shouldResetReadinessBuildAttempts,
      maxAttempts: READINESS_PLANNING_MAX_RETRY_ATTEMPTS,
    },
  });
}

// The listed owner keys with the connected formation owner first, when there
// is one and it is listed; the same list otherwise.
function prioritizeFormationOwnerKey(ownerKeys, formationOwnerKey) {
  if (!formationOwnerKey || !arrayIncludes(ownerKeys, formationOwnerKey)) {
    return ownerKeys;
  }
  const prioritizedOwnerKeys = [formationOwnerKey];
  for (let index = 0; index < ownerKeys.length; index++) {
    if (ownerKeys[index] !== formationOwnerKey) {
      appendArrayValue(prioritizedOwnerKeys, ownerKeys[index]);
    }
  }
  return prioritizedOwnerKeys;
}

function subscribeNodeLivenessChanges(owner) {
  const livenessOwner = owner.service.nodeLivenessSemanticProjectionOwner;
  return livenessOwner.subscribe(
    (change) => owner.recordNodeLivenessChange(change),
  );
}

class ReadinessPlanningSnapshotOwner {
  constructor(options = {}) {
    this.service = options.service;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    initializeGenerationState(this);
    initializeSemanticPlanningState(this);
    this.completedSnapshotsByOwnerKey = new MapConstructor();
    initializeBuildVariantState(this);
    this.logicalOwnerKeyByQueueOwnerKey = new MapConstructor();
    this.initialBootstrapConsumed = false;
    this.buildCount = 0;
    this.diagnosticRetention = new ReadinessPlanningDiagnosticRetention();
    this.snapshotListeners = new SetConstructor();
    this.snapshotListenerFailureCount = 0;
    this.feedbackSignatureByNodeId = new MapConstructor();
    // Lazily baselined on the first enqueue: an eager read here performs a
    // full-table cache scan at service construction, which the async
    // owner-path contract forbids before any planning consumer exists.
    this.formationEpochKey = null;
    this.prioritizedFormationOwnerKeys = new SetConstructor();
    this.queue = createPlanningQueue(this, options);
    this.stopped = false;
    this.sourceChangeTransactionDepth = 0;
    this.nodeLivenessUnsubscribe = subscribeNodeLivenessChanges(this);
    this.capacityUnsubscribe = () => {};
    this.refreshCapacitySemanticSubscription();
  }

  captureToken() {
    if (this.stopped) return freezeToken(this);
    const projection = readConnectedNodeFingerprint(
      this.service?.messageRouter,
    );
    if (projection.valid !== this.transportTopologyProjection.valid ||
        projection.fingerprint !==
          this.transportTopologyProjection.fingerprint) {
      this.transportTopologyProjection = projection;
      this.transportTopologyValid = projection.valid;
      this.transportTopologyGeneration = nextSemanticGeneration(
        this,
        this.transportTopologyGeneration,
      );
      const impact = this.semanticGenerationTracker.recordGlobalChange();
      this.pendingLazyGlobalImpact = impact.semanticChanged === true;
    }
    return freezeToken(this);
  }

  tokensEqual(left, right) {
    return left?.tokenKey === right?.tokenKey;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    setAdd(this.snapshotListeners, listener);
    return () => setDelete(this.snapshotListeners, listener);
  }

  notifySnapshotPublished(ownerKey, snapshot, capturedToken) {
    const event = Object.freeze({ownerKey, snapshot, capturedToken});
    setForEach(this.snapshotListeners, (listener) => {
      try {
        listener(event);
      } catch {
        this.snapshotListenerFailureCount++;
      }
    });
  }

  captureBuildOptionsKey(ownerKey, options = {}) {
    if (typeof this.service?.buildReadinessEvaluationKey !== 'function') {
      return stringConstructor(ownerKey);
    }
    return this.service.buildReadinessEvaluationKey(ownerKey, options);
  }

  prepareBuildEnqueue(ownerKey, options, token) {
    const buildOptionsKey = this.captureBuildOptionsKey(ownerKey, options);
    this.rememberBuildOptions(ownerKey, buildOptionsKey, options);
    const queueOwnerKey = buildQueueOwnerKey(ownerKey, buildOptionsKey);
    mapSet(this.logicalOwnerKeyByQueueOwnerKey, queueOwnerKey, ownerKey);
    return {
      queueOwnerKey,
      context: {
        ownerKey,
        options,
        // Enqueue is an invalidation bookkeeping path, not an admission read.
        // The semantic event has already rotated the tracker, so capture its
        // current identity without forcing all-node P/C lazy projection here.
        planningIdentity: this.semanticGenerationTracker.captureIdentity(
          ownerKey,
        ),
        token,
      },
    };
  }

  enqueueBuild(ownerKey, reason, options, token = this.captureToken()) {
    const {queueOwnerKey, context} = this.prepareBuildEnqueue(
      ownerKey,
      options,
      token,
    );
    this.queue.enqueue(queueOwnerKey, reason, context);
    return queueOwnerKey;
  }

  enqueueBuildAndWait(
    ownerKey,
    reason,
    options = {},
    token = this.captureToken(),
  ) {
    if (this.stopped || !ownerKey) {
      return Promise.resolve(null);
    }
    const {queueOwnerKey, context} = this.prepareBuildEnqueue(
      ownerKey,
      options,
      token,
    );
    return this.queue.enqueueAndWait(queueOwnerKey, reason, context);
  }

  rememberBuildOptions(ownerKey, buildOptionsKey, options) {
    let variants = mapGet(this.buildOptionsByOwnerAndBuildKey, ownerKey);
    if (!variants) {
      variants = new MapConstructor();
      mapSet(this.buildOptionsByOwnerAndBuildKey, ownerKey, variants);
    }
    if (mapHas(variants, buildOptionsKey)) mapDelete(variants, buildOptionsKey);
    mapSet(variants, buildOptionsKey, options);
    while (mapSize(variants) >
      READINESS_PLANNING_MAX_OPTION_VARIANTS_PER_OWNER) {
      let oldestKey = null;
      mapForEach(variants, (_value, key) => {
        const queueOwnerKey = buildQueueOwnerKey(ownerKey, key);
        if (
          oldestKey === null &&
          !this.queue.isInFlight(queueOwnerKey)
        ) {
          oldestKey = key;
        }
      });
      if (oldestKey === null) break;
      mapDelete(variants, oldestKey);
      // The transition record has no eviction policy of its own: it forgets
      // a variant exactly when the owner forgets it.
      forgetReadinessAdmissionVariant(this, ownerKey, oldestKey);
      const completedVariants = mapGet(
        this.completedSnapshotsByOwnerAndBuildKey,
        ownerKey,
      );
      if (completedVariants) mapDelete(completedVariants, oldestKey);
      const queueOwnerKey = buildQueueOwnerKey(ownerKey, oldestKey);
      this.queue.discard(queueOwnerKey);
      mapDelete(this.logicalOwnerKeyByQueueOwnerKey, queueOwnerKey);
    }
  }

  readCompleted(ownerKey, buildOptionsKey) {
    const variants = mapGet(
      this.completedSnapshotsByOwnerAndBuildKey,
      ownerKey,
    );
    return variants ? mapGet(variants, buildOptionsKey) || null : null;
  }

  rememberCompleted(ownerKey, buildOptionsKey, completed) {
    let variants = mapGet(
      this.completedSnapshotsByOwnerAndBuildKey,
      ownerKey,
    );
    if (!variants) {
      variants = new MapConstructor();
      mapSet(this.completedSnapshotsByOwnerAndBuildKey, ownerKey, variants);
    }
    if (mapHas(variants, buildOptionsKey)) mapDelete(variants, buildOptionsKey);
    mapSet(variants, buildOptionsKey, completed);
    while (mapSize(variants) >
      READINESS_PLANNING_MAX_OPTION_VARIANTS_PER_OWNER) {
      let oldestKey = null;
      mapForEach(variants, (_value, key) => {
        if (oldestKey === null) oldestKey = key;
      });
      mapDelete(variants, oldestKey);
    }
    mapSet(this.completedSnapshotsByOwnerKey, ownerKey, completed);
  }

  listOwnerKeys(record = null, sharedNodeRows = null, joiningOwnerKeys = []) {
    const ownerKeys = [];
    const appendUniqueOwnerKey = (ownerKey) => {
      if (ownerKey && !arrayIncludes(ownerKeys, ownerKey)) {
        appendArrayValue(ownerKeys, ownerKey);
      }
    };
    const changedNodeId = readOwnerKey(record);
    appendUniqueOwnerKey(changedNodeId);
    const rows = Array.isArray(sharedNodeRows) ?
      sharedNodeRows :
      readSharedNodeRows(this.service);
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const key = readOwnerKey(row);
      appendUniqueOwnerKey(key);
      if (isJoiningNodeRow(row)) appendArrayValue(joiningOwnerKeys, key);
    }
    mapForEach(this.buildOptionsByOwnerAndBuildKey, (_variants, ownerKey) => {
      appendUniqueOwnerKey(ownerKey);
    });
    if (ownerKeys.length === 0 && typeof this.service?.nodeId === 'string') {
      appendUniqueOwnerKey(this.service.nodeId);
    }
    const formationOwnerKey =
      connectedFormationOwnerKey(this.service, joiningOwnerKeys);
    return prioritizeFormationOwnerKey(ownerKeys, formationOwnerKey);
  }

  readSharedNodeRowsForEnqueue() {
    const ownerBackedWithoutVersionedCache = Boolean(
      this.service?.nodesOwner &&
      typeof this.service?.systemTableCache?.getTableMutationVersion !==
        'function',
    );
    return ownerBackedWithoutVersionedCache ? [] :
      readSharedNodeRows(this.service);
  }

  readOwnerBuildVariants(ownerKey) {
    const optionsByBuildKey = mapGet(
      this.buildOptionsByOwnerAndBuildKey,
      ownerKey,
    );
    const variants = [];
    if (optionsByBuildKey) {
      mapForEach(optionsByBuildKey, (options) => {
        appendArrayValue(variants, options);
      });
    }
    const defaultOptions = {};
    const defaultBuildOptionsKey = this.captureBuildOptionsKey(
      ownerKey,
      defaultOptions,
    );
    if (!optionsByBuildKey ||
        !mapHas(optionsByBuildKey, defaultBuildOptionsKey)) {
      appendArrayValue(variants, defaultOptions);
    }
    return variants;
  }

  enqueueOwnerVariants(
    ownerKey,
    reason,
    token,
    excludedQueueOwnerKey,
  ) {
    const variants = this.readOwnerBuildVariants(ownerKey);
    for (let index = 0; index < variants.length; index += 1) {
      const options = variants[index];
      const buildOptionsKey = this.captureBuildOptionsKey(ownerKey, options);
      if (buildQueueOwnerKey(ownerKey, buildOptionsKey) !==
          excludedQueueOwnerKey) {
        this.enqueueBuild(ownerKey, reason, options, token);
      }
    }
  }

  promoteFormationOwner(joiningOwnerKeys) {
    const formationOwnerKey =
      connectedFormationOwnerKey(this.service, joiningOwnerKeys);
    const formationEpochKey =
      readFormationEpochKey(joiningOwnerKeys);
    if (formationEpochKey !== this.formationEpochKey) {
      this.formationEpochKey = formationEpochKey;
      setClear(this.prioritizedFormationOwnerKeys);
    }
    if (!formationOwnerKey ||
        setHas(this.prioritizedFormationOwnerKeys, formationOwnerKey)) return;
    const buildOptionsKey = this.captureBuildOptionsKey(formationOwnerKey, {});
    this.queue.promotePending(
      buildQueueOwnerKey(formationOwnerKey, buildOptionsKey),
    );
    setAdd(this.prioritizedFormationOwnerKeys, formationOwnerKey);
  }

  enqueueOwnerKeys(reason, record = null, excludedQueueOwnerKey = null) {
    const token = this.captureToken();
    // One shared frozen node-row read serves the owner list and both
    // formation keys below; per-callee re-reads amplified full-table reads
    // several times per enqueue on the live seed.
    const sharedNodeRows = this.readSharedNodeRowsForEnqueue();
    const joiningOwnerKeys = [];
    const ownerKeys = this.listOwnerKeys(record, sharedNodeRows, joiningOwnerKeys);
    for (let index = 0; index < ownerKeys.length; index++) {
      this.enqueueOwnerVariants(
        ownerKeys[index],
        reason,
        token,
        excludedQueueOwnerKey,
      );
    }
    this.promoteFormationOwner(joiningOwnerKeys);
  }

  requestRefresh(ownerKey, options = {}) {
    if (!ownerKey) {
      return;
    }
    this.enqueueBuild(
      ownerKey,
      READINESS_PLANNING_REASON.LIVE_VETO,
      options,
    );
  }

  flushLazyGlobalImpact(excludedQueueOwnerKey = null) {
    if (!this.pendingLazyGlobalImpact || this.stopped) return;
    this.pendingLazyGlobalImpact = false;
    this.enqueueOwnerKeys(
      READINESS_PLANNING_REASON.SOURCE_CHANGED,
      null,
      excludedQueueOwnerKey,
    );
  }

  beginCacheChangeTransaction() {
    if (this.stopped) return;
    this.sourceChangeTransactionDepth++;
    this.semanticGenerationTracker.beginTransaction();
  }

  commitCacheChangeTransaction() {
    if (this.sourceChangeTransactionDepth === 0) return;
    this.sourceChangeTransactionDepth--;
    const impact = this.semanticGenerationTracker.commitTransaction();
    if (this.sourceChangeTransactionDepth === 0 && impact) {
      this.applyPlanningImpact(impact);
      if (!this.hasUnclassifiedSourceChange()) {
        this.wakeBarrierBlockedVariants();
      }
    }
  }

  readSync(ownerKey, options, buildSnapshot) {
    // The one clock read this read already made, handed to the transition
    // record rather than read again: the diagnostic adds no clock read of its
    // own, under any clock.
    const observedAtMs = this.now();
    const currentSource = this.captureCurrentPlanningSource(
      ownerKey,
      observedAtMs,
    );
    const currentToken = currentSource.token;
    const buildOptionsKey = this.captureBuildOptionsKey(ownerKey, options);
    const currentQueueOwnerKey = buildQueueOwnerKey(ownerKey, buildOptionsKey);
    this.rememberBuildOptions(ownerKey, buildOptionsKey, options);
    const completed = this.readCompleted(ownerKey, buildOptionsKey);
    // One owner key is read as several build variants, each with its own
    // served state; the record this read reports against is that variant's.
    const admission = beginReadinessAdmissionRead(
      this,
      ownerKey,
      buildOptionsKey,
      options?.participationKind,
    );
    if (!this.hasUnclassifiedSourceChange(currentSource.observation)) {
      this.wakeBarrierBlockedVariants(currentQueueOwnerKey);
    }
    this.flushLazyGlobalImpact(currentQueueOwnerKey);
    // The barrier decides on the same two values in the same order, and the
    // unclassified-source read still happens only when transport is valid.
    // The term the barrier stopped on is the term it decided on.
    const barrierTerms = currentToken.transportTopologyValid === false ?
      READINESS_ADMISSION_TERM_BIT.transport_topology_invalid :
      (this.hasUnclassifiedSourceChange(currentSource.observation) ?
        READINESS_ADMISSION_TERM_BIT.source_change_unclassified :
        NO_ADMISSION_TERMS);
    if (barrierTerms !== NO_ADMISSION_TERMS) {
      return this.noteAdmissionRead(admission, observedAtMs, barrierTerms, completed,
        this.serveBarrierBlockedRead({
          ownerKey, completed, currentToken, buildOptionsKey, options,
          buildSnapshot, currentSource,
        }));
    }
    if (!completed) {
      const absentTerms =
        READINESS_ADMISSION_TERM_BIT.completed_record_absent;
      if (this.canConsumeInitialBootstrap(ownerKey)) {
        return this.noteAdmissionRead(admission, observedAtMs, absentTerms, completed,
          this.serveInitialBootstrap(
            ownerKey, buildSnapshot, currentToken, buildOptionsKey, options,
            currentSource));
      }
      this.enqueueBuild(
        ownerKey,
        READINESS_PLANNING_REASON.SOURCE_CHANGED,
        options,
        currentToken,
      );
      return this.noteAdmissionRead(admission, observedAtMs, absentTerms, completed,
        this.buildMemoizedDeferredSnapshot(null, currentToken, ownerKey));
    }
    // The audit in readiness-planning-deferral-bounded observes every serve
    // admission by spying on this method, so the read path must reach the
    // decision through it. It deposits the terms it failed on the variant's
    // record, which the next statement reads back.
    const reusable = this.canReuseCompletedSnapshot(
      ownerKey,
      completed,
      currentToken,
      buildOptionsKey,
    );
    const reuseTerms = readReadinessAdmissionEvaluatedTerms(admission);
    if (reusable) {
      // A current but ineligible completed snapshot may be a lagged-row
      // projection (planning builds project the visible row by contract);
      // a routed read bridges it through the fresher stored evidence.
      return this.noteAdmissionRead(admission, observedAtMs, reuseTerms, completed,
        (this.isCompletedSnapshotEligibleFor(completed, options) ? null :
          this.bridgeRoutedReadSnapshot(ownerKey, completed, currentToken,
            buildOptionsKey, currentSource.observation, options)) ||
          completed.snapshot);
    }
    this.enqueueBuild(
      ownerKey,
      READINESS_PLANNING_REASON.LIVE_VETO,
      options,
      currentToken,
    );
    // The same routed-read bridge for a classified node-table-only advance
    // that rotated the planning identity: the replacement build is queued,
    // and the read is served from evidence the change does not refute.
    return this.noteAdmissionRead(admission, observedAtMs, reuseTerms, completed,
      this.bridgeRoutedReadSnapshot(
        ownerKey, completed, currentToken, buildOptionsKey,
        currentSource.observation, options) ||
        this.buildMemoizedDeferredSnapshot(
          completed.snapshot,
          currentToken,
          ownerKey,
          options,
        ));
  }

  // A read while a source change is unclassified (or transport topology is
  // invalid): the build is queued behind the barrier and the read fails
  // closed — except for a query-routing read, which the sealed CL-012
  // bridge serves from evidence the change does not refute (never
  // re-stamped under the unclassified identity) until the queued build
  // replaces it. Without the bridge every heartbeat closed routing to the
  // node for one macrotask (measured 2026-09-05: the query-routing cache-lag
  // witnesses failed on the landed owner). A first read with no completed
  // record still consumes the one-time bootstrap build.
  serveBarrierBlockedRead(context) {
    const {ownerKey, completed, currentToken, buildOptionsKey, options,
      buildSnapshot, currentSource} = context;
    this.rememberBarrierBlockedBuild(ownerKey, buildOptionsKey, options);
    this.enqueueBuild(
      ownerKey,
      READINESS_PLANNING_REASON.SOURCE_CHANGED,
      options,
      currentToken,
    );
    const bridged = this.bridgeRoutedReadSnapshot(
      ownerKey, completed, currentToken, buildOptionsKey,
      currentSource.observation, options);
    if (bridged) return bridged;
    if (!completed && this.canConsumeInitialBootstrap(ownerKey)) {
      return this.serveInitialBootstrap(
        ownerKey, buildSnapshot, currentToken, buildOptionsKey, options,
        currentSource);
    }
    return this.buildMemoizedDeferredSnapshot(
      completed?.snapshot || null,
      currentToken,
      ownerKey,
      options,
    );
  }

  prepareReconcileSource(ownerKey, options) {
    const buildOptionsKey = this.captureBuildOptionsKey(ownerKey, options);
    this.rememberBuildOptions(ownerKey, buildOptionsKey, options);
    const currentQueueOwnerKey = buildQueueOwnerKey(ownerKey, buildOptionsKey);
    const previousPrepareKey = this.activePrepareQueueOwnerKey || null;
    this.activePrepareQueueOwnerKey = currentQueueOwnerKey;
    let capturedSource;
    try {
      capturedSource = this.captureCurrentPlanningSource(ownerKey);
    } finally {
      this.activePrepareQueueOwnerKey = previousPrepareKey;
    }
    const sourceUnclassified = this.hasUnclassifiedSourceChange(
      capturedSource.observation,
    );
    if (!sourceUnclassified) {
      this.wakeBarrierBlockedVariants(currentQueueOwnerKey);
    }
    this.flushLazyGlobalImpact(currentQueueOwnerKey);
    const blocked = capturedSource.token.transportTopologyValid === false ||
      sourceUnclassified;
    if (blocked) {
      this.rememberBarrierBlockedBuild(ownerKey, buildOptionsKey, options);
    }
    return objectFreeze({
      blocked,
      buildOptionsKey,
      capturedSource,
    });
  }

  reconcile(ownerKey, context = {}) {
    const options = context?.options || {};
    const prepared = this.prepareReconcileSource(ownerKey, options);
    const {buildOptionsKey, capturedSource} = prepared;
    const capturedToken = capturedSource.token;
    const capturedPlanningIdentity = capturedSource.identity;
    if (prepared.blocked) {
      return this.buildMemoizedDeferredSnapshot(null, capturedToken, ownerKey);
    }
    const startedAt = this.now();
    const publicationGuard = this.capturePublicationGuard(ownerKey);
    const {snapshot, ownedTransportGraceAdvances} =
      this.runWithActiveOwnedBuild(ownerKey, buildOptionsKey, () =>
        this.service.buildNodeReadinessSyncCurrent(ownerKey, {
          ...options,
          readinessPlanningOwnerBuild: true,
        }));
    this.buildCount++;
    this.diagnosticRetention.record(ownerKey, capturedToken.tokenKey);
    const result = this.publishCompleted(
      ownerKey,
      snapshot,
      capturedToken,
      buildOptionsKey,
      true,
      options,
      publicationGuard,
      capturedPlanningIdentity,
      capturedSource,
      ownedTransportGraceAdvances,
    );
    const completed = this.readCompleted(ownerKey, buildOptionsKey);
    if (!completed || completed.snapshot !== snapshot) return result;
    const completedWithDuration = objectFreeze({
      ...completed,
      buildDurationMs: mathMax(0, this.now() - startedAt),
    });
    this.rememberCompleted(ownerKey, buildOptionsKey, completedWithDuration);
    return result;
  }

  getDiagnostics() {
    const queue = this.queue.getDiagnostics();
    const readLogicalQueueOwnerKey = (queueOwnerKey) =>
      mapGet(this.logicalOwnerKeyByQueueOwnerKey, queueOwnerKey) || queueOwnerKey;
    const completedTokenStatusByOwnerKey = objectCreate(null);
    const completedOwnerKeys = [];
    mapForEach(this.completedSnapshotsByOwnerKey, (completed, ownerKey) => {
      defineRecordValue(
        completedTokenStatusByOwnerKey,
        ownerKey,
        completed.tokenStatus,
      );
      appendArrayValue(completedOwnerKeys, ownerKey);
    });
    return objectFreeze({
      currentToken: this.captureToken(),
      ...this.semanticGenerationTracker.getDiagnostics(),
      completedOwnerKeys: objectFreeze(completedOwnerKeys),
      pendingOwnerKeys: objectFreeze(arrayMap(
        copyDenseOwnDataArray(queue.pendingKeys),
        readLogicalQueueOwnerKey,
      )),
      inFlightOwnerKeys: objectFreeze(arrayMap(
        copyDenseOwnDataArray(queue.inFlightKeys),
        readLogicalQueueOwnerKey,
      )),
      buildCount: this.buildCount,
      ...this.diagnosticRetention.snapshot(),
      snapshotListenerFailureCount: this.snapshotListenerFailureCount,
      completedTokenStatusByOwnerKey: objectFreeze(
        completedTokenStatusByOwnerKey,
      ),
      maxItemsPerDrain: queue.maxItemsPerDrain,
      retryingOwnerKeys: objectFreeze(
        arrayMap(
          copyDenseOwnDataArray(queue.retryingKeys),
          readLogicalQueueOwnerKey,
        ),
      ),
      exhaustedRetryOwnerKeys: objectFreeze(
        arrayMap(
          copyDenseOwnDataArray(queue.exhaustedRetryKeys),
          readLogicalQueueOwnerKey,
        ),
      ),
      retryableBuildFailureCount: queue.retryableDrainFailureCount,
      retryableBuildExhaustedCount: queue.retryableDrainExhaustedCount,
      dependencyRegistry: READINESS_PLANNING_DEPENDENCY_REGISTRY,
    });
  }

  shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    this.nodeLivenessUnsubscribe();
    this.capacityUnsubscribe();
    this.queue.shutdown();
    setClear(this.snapshotListeners);
    mapClear(this.completedSnapshotsByOwnerKey);
    mapClear(this.completedSnapshotsByOwnerAndBuildKey);
    mapClear(this.buildOptionsByOwnerAndBuildKey);
    mapClear(this.barrierBlockedOptionsByOwnerAndBuildKey);
    mapClear(this.logicalOwnerKeyByQueueOwnerKey);
    if (this.deferredSnapshotMemoByOwnerKey) {
      mapClear(this.deferredSnapshotMemoByOwnerKey);
    }
    setClear(this.prioritizedFormationOwnerKeys);
    this.diagnosticRetention.clear();
    forgetReadinessAdmissionOwner(this);
  }
}

installReadinessPlanningCompletionAdmissionMethods(ReadinessPlanningSnapshotOwner.prototype);

installReadinessPlanningSemanticCurrencyMethods(ReadinessPlanningSnapshotOwner.prototype);

export {
  READINESS_PLANNING_DEPENDENCY_REGISTRY,
  ReadinessPlanningSnapshotOwner,
};

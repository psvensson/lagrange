/**
 * RuntimeServiceRebalancerOwner — the single planning leader that reconciles
 * active RUNTIME_SERVICE desired state to placed replicas (the `services`
 * table), running one `UnifiedRebalancer` per active runtime service.
 *
 * This is the missing piece that makes runtime services (e.g. the built-in
 * `sys-postgres-wire` Postgres-wire endpoint) first-class replicated entities:
 * the planner/executor/dispatch machinery for RUNTIME_SERVICE already exists and
 * is exercised by the move-planner / runtime-service-handler / pgwire-rebalance
 * tests — only a planning owner was absent, so no replica was ever placed.
 *
 * Leadership is gated EXTERNALLY by the wiring (the node that leads the
 * `service_definitions-p1` partition, which holds the desired-state table and is
 * the proven cluster-singleton). The wiring drives {@link setLeader}. While
 * leader the owner maintains one rebalancer per active RUNTIME_SERVICE
 * definition; while not leader (or shutting down) it holds none — so exactly one
 * node plans cluster-wide and there is no duplicate-ADD storm.
 *
 * `service_definitions` is a system table but NOT a priority control-plane table,
 * so these rebalancers run on the normal (non-priority) lane and do not compete
 * with the rolling-restart priority cadence.
 */

import {UnifiedRebalancer} from '../../rebalancer/unified-rebalancer.js';
import {
  SYSTEM_TABLE_NAME,
  INITIAL_PARTITION_IDS,
} from '../system-table-schemas-constants.js';
import {CDC_OPERATION} from '../../constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../../constants/unified-service-lifecycle.js';
import {isIncompleteOperationRowStep} from
  '../../rebalancer/replica-operation-step-policy.js';
import {isLocalMutationReadinessWakeArmed} from
  '../../rebalancer/rebalancer-local-mutation-readiness-wake.js';
import {runtimeServiceReplicaBelongsToEntity} from
  '../../rebalancer/runtime-service-replica-identity.js';
import {resolveRuntimeServiceDefinitionPolicy, RUNTIME_SERVICE_POLICY_STATE} from
  '../../rebalancer/runtime-service-policy.js';
import {LoggingService} from '../../logging/logging-service.js';
import {DependencyError} from '../bootstrap-errors.js';
import {RECONCILE_REASON} from '../../workflow/reconcile-queue-constants.js';
import {
  hasRequestBindingServiceDefinitionLineage,
  requestBindingServiceDefinitionRowsMatch,
  supportsBindingServiceDefinitionSourceKind,
} from '../../control-plane/owners/request-binding-service-definition-contract.js';
import {
  isDeploymentBindingCellSourceKind,
} from '../../control-plane/owners/deployment-binding-contract.js';
const SUBSYSTEM_NAME = 'runtime-service-rebalancer-owner';
const REFRESH_TRIGGER_TABLES = new Set([
  SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
  SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
  SYSTEM_TABLE_NAME.SERVICES,
  SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
]);
const WAKE_REBALANCER_TRIGGER_TABLES = new Set([
  SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
  SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES,
  SYSTEM_TABLE_NAME.SERVICE_PARTITION_ACCESS,
]);
const RUNTIME_SERVICE_REBALANCER_OWNER_NAME = 'RuntimeServiceRebalancerOwner';
const TYPEOF_OBJECT = 'object';
const TYPEOF_STRING = 'string';
const SINK_WIRING_RETRY_INTERVAL_MS = 5000;
const BINDING_RECONCILE_INTERVAL_MS = 5000;

const SERVICE_COLUMN = Object.freeze({
  SERVICE_ID: 'service_id',
  SERVICE_TYPE: 'service_type',
});
const REPLICA_OPERATION_COLUMN = Object.freeze({
  ENTITY_TYPE: 'entity_type',
  TYPE: 'type',
  WORKFLOW_STEP: 'workflow_step',
});

function readNonEmptyRowString(row, columnName) {
  if (!row || typeof row !== TYPEOF_OBJECT) {
    return null;
  }
  const value = row[columnName];
  return typeof value === TYPEOF_STRING && value.length > 0 ? value : null;
}

function resolveWakeTargetsForCacheChange(rebalancers, tableName, row) {
  if (WAKE_REBALANCER_TRIGGER_TABLES.has(tableName)) {
    const serviceId = readNonEmptyRowString(row, SERVICE_COLUMN.SERVICE_ID);
    if (serviceId !== null) {
      const target = rebalancers.get(serviceId);
      return target ? [target] : [];
    }
    return [...rebalancers.values()];
  }
  if (tableName === SYSTEM_TABLE_NAME.SERVICES) {
    const replicaServiceId = readNonEmptyRowString(
      row, SERVICE_COLUMN.SERVICE_ID,
    );
    if (replicaServiceId !== null) {
      const matched = [];
      for (const [ownedServiceId, rebalancer] of rebalancers.entries()) {
        if (runtimeServiceReplicaBelongsToEntity(
          replicaServiceId, ownedServiceId,
        )) {
          matched.push(rebalancer);
        }
      }
      return matched;
    }
    return [...rebalancers.values()];
  }
  // Terminal runtime_service REPLICA_OPERATIONS releases a shared per-target
  // activation slot (K_TGT), so non-deferred waiting sibling services also
  // re-evaluate.
  return [...rebalancers.values()];
}

function shouldWakeOwnedRebalancersForCacheChange(tableName, operation, row) {
  if (WAKE_REBALANCER_TRIGGER_TABLES.has(tableName)) {
    return true;
  }
  if (tableName === SYSTEM_TABLE_NAME.SERVICES) {
    return row?.[SERVICE_COLUMN.SERVICE_TYPE] ===
      UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE;
  }
  if (tableName === SYSTEM_TABLE_NAME.REPLICA_OPERATIONS) {
    if (!row || typeof row !== TYPEOF_OBJECT) {
      return true;
    }
    if (
      row[REPLICA_OPERATION_COLUMN.ENTITY_TYPE] !==
      UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE
    ) {
      return false;
    }
    if (operation === CDC_OPERATION.DELETE) {
      return true;
    }
    return !isIncompleteOperationRowStep(
      row[REPLICA_OPERATION_COLUMN.TYPE],
      row[REPLICA_OPERATION_COLUMN.WORKFLOW_STEP],
    );
  }
  return false;
}

// `service_definitions` is the desired-state table for runtime services ONLY
// (partitions/message-groups live in their own tables), so every row is a
// RUNTIME_SERVICE entity — there is NO `service_type` column on it (it is dropped
// by serializeServiceDefinition). The owner therefore selects active definitions
// by `status`. Activated Binding lineage is admitted to the same owner;
// inactive Binding sources and malformed lineage fail closed. Binding-derived
// replica targets are system-policy outputs; the `replica_count` column
// remains authoritative only for non-Binding definitions.
const SERVICE_DEFINITION_COLUMN = Object.freeze({
  SERVICE_ID: 'service_id',
  STATUS: 'status',
});

const REQUIRED_DEPENDENCIES = Object.freeze([
  'nodeId',
  'systemTableCache',
  'cdcIntegrationService',
  'tablePolicyService',
  'messageRouter',
  'rebalanceCoordinator',
  'serviceDefinitionsOwner',
]);

const LOG_MSG = Object.freeze({
  STARTED: 'Started runtime-service rebalancer for active service',
  STOPPED: 'Stopped runtime-service rebalancer for removed service',
  TEARDOWN_FAILED: 'Runtime-service rebalancer teardown failed',
  PARTITION_SERVICE_MISSING:
    'service_definitions partition service not found; ' +
    'runtime-service owner will not be leadership-gated (inert)',
  BINDING_COMPILE_FAILED:
    'Binding desired-service compilation failed closed',
});

class RuntimeServiceRebalancerOwner {
  /**
   * @param {Object} options
   * @param {string} options.nodeId
   * @param {Object} options.systemTableCache
   * @param {Object} options.cdcIntegrationService
   * @param {Object} options.tablePolicyService
   * @param {Object} options.messageRouter
   * @param {Object} options.rebalanceCoordinator
   * @param {Function} [options.createRebalancer] - Injectable rebalancer
   *   factory (tests); defaults to `new UnifiedRebalancer(opts)`.
   * @throws {DependencyError} If a required dependency is missing.
   */
  constructor(options = {}) {
    for (const dependency of REQUIRED_DEPENDENCIES) {
      if (!options[dependency]) {
        throw new DependencyError(
          RUNTIME_SERVICE_REBALANCER_OWNER_NAME, dependency,
        );
      }
    }
    this.nodeId = options.nodeId;
    this.systemTableCache = options.systemTableCache;
    this.cdcIntegrationService = options.cdcIntegrationService;
    this.tablePolicyService = options.tablePolicyService;
    this.messageRouter = options.messageRouter;
    this.rebalanceCoordinator = options.rebalanceCoordinator;
    this.serviceDefinitionsOwner = options.serviceDefinitionsOwner;
    this._createRebalancer = typeof options.createRebalancer === 'function' ?
      options.createRebalancer :
      (rebalancerOptions) => new UnifiedRebalancer(rebalancerOptions);
    this._rebalancers = new Map();
    this._isLeader = false;
    this._shuttingDown = false;
    this._bindingRefreshPromise = Promise.resolve();
    this._bindingRefreshRunning = false;
    this._bindingRefreshRequested = false;
    this._bindingReconcileTimer = null;
    this._eligibleCellDefinitions = new Map();
    const loggingService = LoggingService.getInstance();
    this.logger = loggingService.isInitialized() ?
      loggingService.forSubsystem(SUBSYSTEM_NAME) : console;
    // Reconcile on every service_definitions cache change so services
    // deployed AFTER leadership attach get an owner (and deleted ones are
    // quiesced) without waiting for a leadership move. refresh() no-ops
    // while not leader, so the subscription is safe on every node.
    // A service_definitions change is also a desired-state change for the
    // services already owned (replica_count, runtime_config): the owned
    // rebalancer is level-triggered at once instead of waiting out its
    // periodic cadence.
    this._cacheChangeListener = (tableName, operation, row) => {
      if (REFRESH_TRIGGER_TABLES.has(tableName)) {
        this.refresh();
      }
      if (shouldWakeOwnedRebalancersForCacheChange(tableName, operation, row)) {
        this._wakeOwnedRebalancers(tableName, row);
      }
    };
    if (typeof this.systemTableCache.onCacheChange === 'function') {
      this.systemTableCache.onCacheChange(this._cacheChangeListener);
    }
  }

  /**
   * Drive leadership. While leader the owner maintains one rebalancer per active
   * runtime service; while not leader it quiesces all so exactly one node plans.
   * @param {boolean} isLeader
   */
  setLeader(isLeader) {
    if (this._shuttingDown) {
      return;
    }
    this._isLeader = isLeader === true;
    if (this._isLeader) {
      this._startBindingReconcileTimer();
      this.refresh();
    } else {
      this._stopBindingReconcileTimer();
      this._eligibleCellDefinitions.clear();
      this._quiesceAll();
    }
  }

  /**
   * Reconcile the owned-rebalancer set to the current active RUNTIME_SERVICE
   * definitions. No-op unless this node is the leader. Idempotent — safe to call
   * on every `service_definitions` change while leader so newly-deployed services
   * get an owner and removed ones are quiesced.
   */
  refresh() {
    if (this._shuttingDown || !this._isLeader) {
      return;
    }
    this._reconcileRebalancerSet();
    this._scheduleBindingRefresh();
  }

  _reconcileRebalancerSet() {
    if (this._shuttingDown || !this._isLeader) {
      return;
    }
    const activeServiceIds = this._listActiveRuntimeServiceIds();
    const removed = [];
    for (const serviceId of this._rebalancers.keys()) {
      if (!activeServiceIds.has(serviceId)) {
        removed.push(serviceId);
      }
    }
    for (const serviceId of removed) {
      this._stopRebalancer(serviceId);
    }
    for (const serviceId of activeServiceIds) {
      if (!this._rebalancers.has(serviceId)) {
        this._startRebalancer(serviceId);
      }
    }
  }

  /**
   * Stop all rebalancing and release the owner. Shutdown-aware: further
   * {@link setLeader} calls are ignored.
   */
  shutdown() {
    this._shuttingDown = true;
    this._isLeader = false;
    this._stopBindingReconcileTimer();
    this._eligibleCellDefinitions.clear();
    if (typeof this.systemTableCache.offCacheChange === 'function') {
      this.systemTableCache.offCacheChange(this._cacheChangeListener);
    }
    this._quiesceAll();
  }

  _startBindingReconcileTimer() {
    if (this._bindingReconcileTimer) return;
    this._bindingReconcileTimer = setInterval(
      () => this.refresh(), BINDING_RECONCILE_INTERVAL_MS,
    );
    if (typeof this._bindingReconcileTimer.unref === 'function') {
      this._bindingReconcileTimer.unref();
    }
  }

  _stopBindingReconcileTimer() {
    if (!this._bindingReconcileTimer) return;
    clearInterval(this._bindingReconcileTimer);
    this._bindingReconcileTimer = null;
  }

  _scheduleBindingRefresh() {
    if (this._shuttingDown || !this._isLeader) {
      return this._bindingRefreshPromise;
    }
    this._bindingRefreshRequested = true;
    if (this._bindingRefreshRunning) return this._bindingRefreshPromise;
    this._bindingRefreshRunning = true;
    this._bindingRefreshPromise = (async () => {
      while (this._bindingRefreshRequested &&
          this._isLeader && !this._shuttingDown) {
        this._bindingRefreshRequested = false;
        await this._compileBindings();
      }
    })().finally(() => {
      this._bindingRefreshRunning = false;
      this._reconcileRebalancerSet();
    });
    return this._bindingRefreshPromise;
  }

  async _compileBindings() {
    const rows = this.systemTableCache.filter(
      SYSTEM_TABLE_NAME.SERVICE_BINDINGS,
      (binding) => supportsBindingServiceDefinitionSourceKind(
        binding?.source_kind,
      ),
    );
    const bindings = (Array.isArray(rows) ? rows : [])
      .slice()
      .sort((left, right) =>
        String(left?.binding_version_id || '')
          .localeCompare(String(right?.binding_version_id || '')));
    const eligibleCellDefinitions = new Map();
    for (const bindingRow of bindings) {
      if (!this._isLeader || this._shuttingDown) return;
      await this._reconcileBinding(
        bindingRow,
        eligibleCellDefinitions,
      );
    }
    if (this._isLeader && !this._shuttingDown) {
      this._eligibleCellDefinitions = eligibleCellDefinitions;
    }
  }

  async _reconcileBinding(bindingRow, eligibleCellDefinitions) {
    try {
      const result =
        await this.serviceDefinitionsOwner.reconcileRequestBinding(bindingRow);
      const definition = result?.serviceDefinition;
      if (this._isRuntimeEnabledBindingDefinition(definition)) {
        eligibleCellDefinitions.set(
          definition[SERVICE_DEFINITION_COLUMN.SERVICE_ID],
          definition,
        );
      }
    } catch (error) {
      this.logger.warn(LOG_MSG.BINDING_COMPILE_FAILED, {
        bindingVersionId: bindingRow?.binding_version_id || null,
        code: error?.code || null,
        error: error?.message,
        nodeId: this.nodeId,
      });
    }
  }

  _isRuntimeEnabledBindingDefinition(definition) {
    const decision = resolveRuntimeServiceDefinitionPolicy(definition);
    return decision.state === RUNTIME_SERVICE_POLICY_STATE.READY &&
      isDeploymentBindingCellSourceKind(decision.bindingSourceKind);
  }

  waitForBindingRefresh() {
    return this._bindingRefreshPromise;
  }

  /**
   * @return {Set<string>} Active RUNTIME_SERVICE definition ids.
   * @private
   */
  _listActiveRuntimeServiceIds() {
    const rows = this.systemTableCache.filter(
      SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS,
      (definition) =>
        resolveRuntimeServiceDefinitionPolicy(definition).state ===
          RUNTIME_SERVICE_POLICY_STATE.READY &&
        (
          !hasRequestBindingServiceDefinitionLineage(definition) ||
          this._isEligibleCellDefinition(definition)
        ),
    );
    const serviceIds = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const serviceId = row?.[SERVICE_DEFINITION_COLUMN.SERVICE_ID];
      if (typeof serviceId === TYPEOF_STRING && serviceId.length > 0) {
        serviceIds.add(serviceId);
      }
    }
    return serviceIds;
  }

  _isEligibleCellDefinition(definition) {
    if (!this._isRuntimeEnabledBindingDefinition(definition)) {
      return false;
    }
    const serviceId = definition?.[SERVICE_DEFINITION_COLUMN.SERVICE_ID];
    const eligible = this._eligibleCellDefinitions.get(serviceId);
    return requestBindingServiceDefinitionRowsMatch(definition, eligible);
  }

  /**
   * @param {string} serviceId
   * @private
   */
  _startRebalancer(serviceId) {
    const rebalancer = this._createRebalancer({
      entityId: serviceId,
      entityType: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
      systemTableCache: this.systemTableCache,
      cdcIntegrationService: this.cdcIntegrationService,
      tablePolicyService: this.tablePolicyService,
      nodeId: this.nodeId,
      messageRouter: this.messageRouter,
      sqlQueryEngine: this.cdcIntegrationService?.sqlQueryEngine || null,
      rebalanceCoordinator: this.rebalanceCoordinator,
      controlPlaneReadinessService:
        this.rebalanceCoordinator.controlPlaneReadinessService,
    });
    rebalancer.initialize();
    rebalancer.setLeader(true);
    this._rebalancers.set(serviceId, rebalancer);
    // Desired state may already differ from placement when the owner
    // attaches (a definition activated or scaled before leadership landed);
    // the generic leadership start delay staggers partition herds and is not
    // this owner's cadence.
    this._wakeRebalancer(rebalancer);
    this.logger.info(LOG_MSG.STARTED, {nodeId: this.nodeId, serviceId});
  }

  /**
   * Level-trigger one owned rebalancer on desired-state evidence, without
   * bypassing an armed local-mutation-readiness or topology-settling deferral.
   * @param {Object} rebalancer
   * @return {boolean} True when a check was enqueued.
   * @private
   */
  _wakeRebalancer(rebalancer) {
    if (isLocalMutationReadinessWakeArmed(rebalancer)) {
      return false;
    }
    if (Number.isFinite(rebalancer.periodicCheckIntervalMs)) {
      rebalancer.currentInterval = rebalancer.periodicCheckIntervalMs;
    }
    if (typeof rebalancer.lastCheckAtMs === 'number') {
      rebalancer.lastCheckAtMs = 0;
    }
    rebalancer.enqueueRebalanceCheck(
      RECONCILE_REASON.RUNTIME_SERVICE_DESIRED_STATE,
    );
    return true;
  }

  /**
   * Level-trigger the owned rebalancer(s) affected by a cache change.
   * No-op unless this node is the leader (non-leaders own no rebalancers).
   * @param {?string} [tableName=null]
   * @param {?Object} [row=null]
   * @private
   */
  _wakeOwnedRebalancers(tableName = null, row = null) {
    if (this._shuttingDown || !this._isLeader) {
      return;
    }
    const targets = resolveWakeTargetsForCacheChange(
      this._rebalancers, tableName, row,
    );
    for (const rebalancer of targets) {
      this._wakeRebalancer(rebalancer);
    }
  }

  /**
   * @param {string} serviceId
   * @private
   */
  _stopRebalancer(serviceId) {
    const rebalancer = this._rebalancers.get(serviceId);
    if (!rebalancer) {
      return;
    }
    this._teardownRebalancer(rebalancer);
    this._rebalancers.delete(serviceId);
    this.logger.info(LOG_MSG.STOPPED, {nodeId: this.nodeId, serviceId});
  }

  /** @private */
  _quiesceAll() {
    for (const rebalancer of this._rebalancers.values()) {
      this._teardownRebalancer(rebalancer);
    }
    this._rebalancers.clear();
  }

  /**
   * Quiesce one rebalancer, isolating teardown failures so a single throwing
   * shutdown cannot strand the remaining rebalancers' teardown.
   * @param {Object} rebalancer
   * @private
   */
  _teardownRebalancer(rebalancer) {
    try {
      rebalancer.setLeader(false);
      rebalancer.shutdown();
    } catch (error) {
      this.logger.warn(LOG_MSG.TEARDOWN_FAILED, {
        nodeId: this.nodeId,
        error: error?.message,
      });
    }
  }
}

/**
 * @param {Object} partitionServices - Map of replicaId -> PartitionService.
 * @param {string} partitionId
 * @return {?Object} The first PartitionService for partitionId, or null.
 */
function resolvePartitionServiceByPartitionId(partitionServices, partitionId) {
  if (!partitionServices ||
      typeof partitionServices.values !== 'function') {
    return null;
  }
  for (const service of partitionServices.values()) {
    if (service && service.partitionId === partitionId) {
      return service;
    }
  }
  return null;
}

/**
 * Construct the runtime-service rebalancer owner and bind it to the
 * `service_definitions-p1` partition's leadership, so it plans only on the node
 * that leads the desired-state table (the proven cluster-singleton, off the
 * priority lane). Idempotent enough to call once per node on the seed and join
 * paths after the runtime-service handler is set up.
 *
 * @param {Object} options - RuntimeServiceRebalancerOwner deps plus
 *   {Object} options.partitionServices.
 * @return {{owner: RuntimeServiceRebalancerOwner,
 *   partitionService: ?Object, detach: function(): void}}
 */
function attachRuntimeServiceRebalancerOwner(options = {}) {
  const owner = new RuntimeServiceRebalancerOwner(options);
  const partitionId =
    INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SERVICE_DEFINITIONS];
  // LEVEL-TRIGGERED sink wiring: at composition time this node may not
  // yet host a service_definitions-p1 replica (only the seed does
  // during formation; the other replicas are created later by the
  // rebalancer). An attach-time-only resolution left every non-seed
  // owner permanently inert — the moment leadership moved off the
  // seed, NO node planned runtime services (observed live: 4/5 owners
  // logged PARTITION_SERVICE_MISSING and the cluster lost its planning
  // singleton on the first leadership move). Retry the resolution on a
  // modest unref'd interval until the local replica exists, then wire
  // the leadership sink; leadership gating itself stays with the
  // partition service (the single owner of that decision).
  let partitionService = null;
  let retryTimer = null;
  const tryWireSink = () => {
    if (partitionService) {
      return true;
    }
    const resolved = resolvePartitionServiceByPartitionId(
      options.partitionServices, partitionId,
    );
    if (resolved &&
        typeof resolved.setRebalancerLeadershipSink === 'function') {
      partitionService = resolved;
      partitionService.setRebalancerLeadershipSink(owner);
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      return true;
    }
    return false;
  };
  if (!tryWireSink()) {
    owner.logger.warn(LOG_MSG.PARTITION_SERVICE_MISSING, {partitionId});
    retryTimer = setInterval(tryWireSink, SINK_WIRING_RETRY_INTERVAL_MS);
    if (typeof retryTimer.unref === 'function') {
      retryTimer.unref();
    }
  }
  return {
    owner,
    get partitionService() {
      return partitionService;
    },
    detach() {
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      if (partitionService &&
          typeof partitionService.setRebalancerLeadershipSink === 'function') {
        partitionService.setRebalancerLeadershipSink(null);
      }
      owner.shutdown();
    },
  };
}

export {RuntimeServiceRebalancerOwner, attachRuntimeServiceRebalancerOwner};

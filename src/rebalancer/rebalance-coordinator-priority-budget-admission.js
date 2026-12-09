import {REBALANCE_COORDINATOR_SHARED} from './rebalance-coordinator-shared.js';
import {MOVE_REASON} from './rebalancer-constants.js';
import {
  getConcurrentAddBudgetLimit,
  getLatestMembershipPublicationRow,
  getPriorityConcurrentAddBudgetLimit,
  getPriorityRecoveryAdmissionPlan,
  getReservedRuntimeServicePlacementSlots,
  getReservedPriorityRecoveryAddSlots,
  isRuntimeServicePlacementAdmission,
  isEmergencyPriorityControlPlanePartition,
  isEmergencyPriorityControlPlaneRecoveryActive,
  isGlobalPriorityControlPlaneRecoveryActive,
  resolveConcurrentBudgetReadMode,
  resolveConcurrentCreateBudgetScope,
  runConcurrentCreateBudgetGate,
  shouldBypassConcurrentBudgetEmptyBackoff,
  shouldUsePriorityConcurrentAddLane,
} from './rebalance-coordinator-concurrent-add-budget.js';
import {
  PRIORITY_CONTROL_PLANE_REMOVE_LANE_WORKFLOW_STEPS_BY_TYPE,
} from './replica-operation-step-policy.js';
import {isNonLedgerPriorityPlacementCurePartition} from './replica-placement-cure-policy.js';
import {ownerFactEntityServiceRows} from './entity-service-row-read.js';
import {OWNER_FACT_STATE} from '../control-plane/control-plane-owner-fact-read.js';

const LOCAL_STR_CRITICAL_PARTITION = 'Critical partition ';
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_IN_FLIGHT = 'in flight';
const LOCAL_STR_OBJECT = 'object';

const {
  OperationType,
  ReplicaStatus,
  SERVICE_TYPE,
  buildPriorityRecoveryOperationAssessment,
  classifySystemPartition,
  doesPriorityRecoveryOperationHoldAddBudget,
  resolvePriorityRecoveryActiveNodeCohort,
  shouldPriorityRecoveryOperationBlockPlanning,
} = REBALANCE_COORDINATOR_SHARED;

const LOCAL_STR_CRITICAL_LANE_HELD_OVER_TARGET =
  'critical-partition create lane held: over target on alive replicas';
const LOCAL_STR_CRITICAL_LANE_SPREAD_CURE_ADMITTED =
  'critical-partition create lane over-target hold exempted: ' +
  'planner-retained priority-spread cure ADD';
const LOCAL_STR_CRITICAL_LANE_HOLD_READ_GAP_OPEN = 'critical-partition create lane ' +
  'over-target hold open: SERVICES owner fact unavailable (read gap, deadlock witness G1)';

// Statuses that PHYSICALLY occupy a partition slot: a live replica (active) OR a
// source still draining (removing) -- the latter is the over-replication surplus
// itself (a REPLACE source-removal whose drain lags), so it MUST count or the
// hold never sees the surplus. Coming-up statuses (pending/creating/syncing) are
// deliberately excluded so a 0->N provisioning fan-out still admits until the Nth
// lands; removed/failed are gone and never count.
const LANE_OCCUPANCY_STATUSES = new Set([ReplicaStatus.ACTIVE, ReplicaStatus.REMOVING]);

const ENTITY_SERIALIZED_ADD_LIKE_OPERATION_TYPES = Object.freeze([
  OperationType.ADD,
  OperationType.REPLACE,
]);
const PRIORITY_CONTROL_PLANE_REMOVE_LANE_CONFLICT_MESSAGE_PREFIX =
  'Priority control-plane partition ';
const PRIORITY_CONTROL_PLANE_REMOVE_LANE_CONFLICT_MESSAGE_SUFFIX =
  ' already has a remove-like operation in flight';

class RebalanceCoordinatorPriorityBudgetAdmissionMethods {
  /**
   * Determine whether this create request should enforce coordinator-level
   * concurrent operation budgets.
   * @param {Object} move
   * @param {string|null} normalizedMoveType
   * @return {boolean}
   * @private
   */
  shouldEnforceConcurrentOperationBudget(move, normalizedMoveType) {
    if (move?.enforceConcurrentOperationBudget !== true) {
      return false;
    }
    return (
      normalizedMoveType === OperationType.ADD ||
      normalizedMoveType === OperationType.REPLACE ||
      normalizedMoveType === OperationType.REMOVE
    );
  }

  /**
   * Resolve the first priority add-like operation that should keep the
   * critical create lane closed. The lane admits on the operation's OWN
   * partition, so an unresolved operation keeps it closed whatever the
   * spread reads (owner ruling 2026-10-05); only the planning answer may
   * open it, never the cross-partition budget release.
   * @param {Array<Object>} operations
   * @return {Promise<Object|null>}
   * @private
   */
  async findCriticalAddLikeConflictingOperation(operations = []) {
    for (const operation of Array.isArray(operations) ? operations : []) {
      if (!operation || this.isOperationTerminal(operation)) {
        continue;
      }
      if (!this.isConcurrentAddBudgetOperation(operation)) {
        continue;
      }
      const assessment =
        await this.readPriorityRecoveryOperationAssessment(operation);
      if (
        assessment &&
        !shouldPriorityRecoveryOperationBlockPlanning(assessment)
      ) {
        continue;
      }
      return operation;
    }
    return null;
  }

  /**
   * Critical system partitions admit only one add-like workflow at a time.
   * This prevents multiple replacement learners from racing ahead of the
   * source-removal phase and creating temporary 5-voter critical groups.
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async ensureCriticalPartitionCreateLaneAvailable(context) {
    const normalizedMoveType = context?.normalizedMoveType;
    if (context?.move?.enforceConcurrentOperationBudget !== true) {
      return;
    }
    if (
      normalizedMoveType !== OperationType.ADD &&
      normalizedMoveType !== OperationType.REPLACE
    ) {
      return;
    }
    if (!classifySystemPartition({partitionId: context?.partitionId})
      .systemTable) {
      return;
    }

    const operationObservation =
      await this.getEntityAuthoritativeOperationObservation(
        context?.entityType || SERVICE_TYPE.PARTITION,
        context?.entityId || context?.partitionId,
      );
    const existingOperations = Array.isArray(operationObservation?.operations) ?
      operationObservation.operations :
      [];
    let conflictingOperation =
      await this.findCriticalAddLikeConflictingOperation(existingOperations);
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      conflictingOperation =
        await this.findCriticalAddLikeConflictingOperation(
          this.getCacheVisibleEntityOperations(context),
        );
    }
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      if (
        this.shouldAllowPriorityRecoveryDeferredObservation(
          context?.partitionId,
          operationObservation,
        )
      ) {
        return;
      }
      throw this.createDeferredOperationVisibilityError(
        normalizedMoveType,
        operationObservation,
        {
          partitionId: context?.partitionId || null,
          entityType: context?.entityType || SERVICE_TYPE.PARTITION,
          entityId: context?.entityId || context?.partitionId || null,
        },
      );
    }
    if (!conflictingOperation) {
      await this.holdCriticalPartitionCreateLaneIfOverTarget(context);
      return;
    }

    throw this.createConcurrentOperationBudgetError(
      normalizedMoveType,
      1,
      {
        message:
          LOCAL_STR_CRITICAL_PARTITION +
          `${context.partitionId} already has an add-like operation ` +
          LOCAL_STR_IN_FLIGHT,
        conflictingOperationId: conflictingOperation.operationId,
      },
    );
  }

  /**
   * Count-keyed lane hold (structural goal-owner, Increment 1). Even when no
   * add-like operation currently holds the critical create lane -- because a
   * prior op released it on spread-satisfaction, or its REMOVED step terminalized
   * while the source replica row still lags -- keep the lane CLOSED for a new
   * add-like op (ADD inflow OR REPLACE churn) while the partition is STRICTLY over
   * its replica target on ALIVE replicas. This is the in-flight + liveness window
   * the rows-only distinct-node ADD guard misses and the reason the
   * over-replication surplus (REPLACE source-removals whose drain lags) keeps
   * re-growing on the saturated coordinator.
   *
   * Alive-guard: a replica on a not-ready node is not counted, so (a) a legitimate
   * REPLACE draining a replica off a restarting node still admits (occupied <=
   * target) and (b) a dead replica's slot frees for re-placement. REMOVE never
   * reaches this lane, so the surplus-draining removal proceeds and the count
   * falls back to target -- EXCEPT when the planner is yielding that removal to
   * its one retained priority-spread cure ADD, which this hold would refuse:
   * that pair is a static deadlock, so the cure ADD is exempted below. Fails
   * OPEN if the authoritative row read is unavailable (never blocks on a read gap).
   * The rows are the SERVICES owner fact's (the leader's, complete); an UNAVAILABLE
   * fact is no rows and no count (failed-authoritative-read-admission-verdict, G1).
   *
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async holdCriticalPartitionCreateLaneIfOverTarget(context) {
    const identity = {entityType: context?.entityType || SERVICE_TYPE.PARTITION,
      entityId: context?.entityId || context?.partitionId};
    const targetReplicaCount = await this.resolveTopologyGuardTargetReplicaCount(
      {partitionId: context?.partitionId, entityType: identity.entityType});
    if (!Number.isFinite(targetReplicaCount) || targetReplicaCount <= 0) return;
    const inventoryFact = await this.readEntityServiceOwnerFact(identity);
    if (inventoryFact.state !== OWNER_FACT_STATE.READY) {
      this.logger?.info?.(LOCAL_STR_CRITICAL_LANE_HOLD_READ_GAP_OPEN,
        {partitionId: context?.partitionId || null, reason: inventoryFact.reason});
      return;
    }
    const serviceRows = ownerFactEntityServiceRows(inventoryFact, identity);
    if (serviceRows.length === 0) return;
    const capturedAtMs = this.nowFn();
    const inventory = this.replicaInventoryBuilder({
      ...identity,
      capturedAtMs,
      committedRowsObservation: {
        state: 'present',
        rows: serviceRows,
        observedAtMs: capturedAtMs,
      },
      inFlightOperationObservation: {
        state: 'empty',
        operations: [],
        observedAtMs: capturedAtMs,
      },
    });
    let occupiedAliveCount = 0;
    const occupiedAliveNodeIds = new Set();
    for (const replica of inventory.replicas) {
      const status = replica.status;
      if (!LANE_OCCUPANCY_STATUSES.has(status)) {
        continue;
      }
      const nodeId = replica.nodeId;
      if (!nodeId || !this.isNodeReadyForRouting(nodeId, {treatDeferredAsAvailable: true})) {
        continue;
      }
      occupiedAliveCount += 1;
      occupiedAliveNodeIds.add(nodeId);
    }
    if (occupiedAliveCount <= targetReplicaCount) {
      return;
    }
    // The planner refuses to drain the surplus while its one retained
    // priority-spread cure ADD is outstanding (replica-placement-cure-policy
    // yield + retain_spread_cure_adds), so holding that exact ADD here is a
    // static deadlock, not a transient hold (live witness: run
    // public-path-multinode-baseline-20260811T135503Z, 700 held cycles while
    // priority spread stayed 2/3 all run). Admit the one cure ADD — the same
    // conjunct, computed on this hold's own alive-guarded inventory: ADD-only (the
    // REPLACE-churn hold this lane exists for is untouched), spread-cure
    // typed, non-ledger priority partition, target node not already hosting,
    // and alive-distinct coverage still below target. Bound: one in-flight
    // add-like op per partition (conflict gate + intent dedupe +
    // TARGET_NODE_ALREADY_OCCUPIED downstream), transient alive = current+1,
    // and the post-ADD drain path never re-enters this lane (REMOVE lane).
    // Target readiness is deliberately not re-adjudicated here:
    // ReplicaDispatchService.captureDispatchReadiness is its canonical owner.
    // It leaves the operation pending with TARGET_NODE_NOT_READY and retries
    // it after the target publishes an eligible readiness transition.
    if (
      context?.normalizedMoveType === OperationType.ADD &&
      (context?.move?.moveReason ?? context?.move?.reason) ===
        MOVE_REASON.SPREAD_REPLICAS &&
      isNonLedgerPriorityPlacementCurePartition(context?.partitionId) &&
      occupiedAliveNodeIds.size < targetReplicaCount
    ) {
      const targetNodeId = String(context?.move?.nodeId || '').trim();
      if (targetNodeId.length > 0 && !occupiedAliveNodeIds.has(targetNodeId)) {
        this.logger?.info?.(LOCAL_STR_CRITICAL_LANE_SPREAD_CURE_ADMITTED, {
          partitionId: context?.partitionId || null,
          occupiedAliveCount,
          occupiedAliveDistinctNodeCount: occupiedAliveNodeIds.size,
          targetReplicaCount,
          targetNodeId,
        });
        return;
      }
    }
    this.logger?.info?.(LOCAL_STR_CRITICAL_LANE_HELD_OVER_TARGET, {
      partitionId: context?.partitionId || null,
      occupiedAliveCount,
      targetReplicaCount,
      normalizedMoveType: context?.normalizedMoveType || null,
    });
    throw this.createConcurrentOperationBudgetError(
      context?.normalizedMoveType,
      1,
      {
        message:
          LOCAL_STR_CRITICAL_PARTITION +
          `${context.partitionId} at ${occupiedAliveCount} alive replicas over ` +
          `target ${targetReplicaCount}; holding add-like create ` +
          LOCAL_STR_IN_FLIGHT,
      },
    );
  }

  /**
   * @param {Array<Object>} operations
   * @return {Object|null}
   * @private
   */
  findEntityAddLikeConflictingOperation(operations = []) {
    return (
      (Array.isArray(operations) ? operations : []).find((operation) => {
        if (
          !operation ||
          this.isOperationTerminal(operation) ||
          operation.type !== OperationType.REPLACE
        ) {
          return false;
        }
        return this.isReplaceRemoveDispatchPhase(operation);
      }) || null
    );
  }

  /**
   * @param {Object} context
   * @return {Array<Object>}
   * @private
   */
  getCacheVisibleEntityOperations(context) {
    return this.getEntityInFlightOperationRows({
      entityType: context?.entityType || SERVICE_TYPE.PARTITION,
      entityId: context?.entityId || context?.partitionId,
    })
      .map((operationRow) => this.rowToOperation(operationRow))
      .filter(Boolean);
  }

  /**
   * One entity must not admit a second add-like workflow while an earlier
   * REPLACE already owns source-removal progression for that same entity.
   * This keeps the authoritative operation grammar linear without blocking
   * unrelated entities across the cluster.
   *
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async ensureEntityAddLikeCreateLaneAvailable(context) {
    const normalizedMoveType = context?.normalizedMoveType;
    if (!ENTITY_SERIALIZED_ADD_LIKE_OPERATION_TYPES.includes(
      normalizedMoveType,
    )) {
      return;
    }

    const operationObservation =
      await this.getEntityAuthoritativeOperationObservation(
        context?.entityType || SERVICE_TYPE.PARTITION,
        context?.entityId || context?.partitionId,
      );
    const operations = Array.isArray(operationObservation?.operations) ?
      operationObservation.operations :
      [];
    let conflictingOperation =
      this.findEntityAddLikeConflictingOperation(operations);
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      const cacheVisibleOperations = this.getCacheVisibleEntityOperations(
        context,
      );
      conflictingOperation = this.findEntityAddLikeConflictingOperation(
        cacheVisibleOperations,
      );
      if (
        !conflictingOperation &&
        classifySystemPartition({partitionId: context?.partitionId})
          .priorityControlPlane
      ) {
        const cacheVisibleAddLikeConflict =
          await this.findCriticalAddLikeConflictingOperation(
            cacheVisibleOperations,
          );
        if (cacheVisibleAddLikeConflict) {
          throw this.createConcurrentOperationBudgetError(
            normalizedMoveType,
            1,
            {
              message:
                LOCAL_STR_CRITICAL_PARTITION +
                `${context.partitionId} already has an add-like operation ` +
                LOCAL_STR_IN_FLIGHT,
              conflictingOperationId:
                cacheVisibleAddLikeConflict.operationId,
            },
          );
        }
      }
    }
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      if (
        this.shouldAllowPriorityRecoveryDeferredObservation(
          context?.partitionId,
          operationObservation,
        )
      ) {
        return;
      }
      throw this.createDeferredOperationVisibilityError(
        normalizedMoveType,
        operationObservation,
        {
          partitionId: context?.partitionId || null,
          entityType: context?.entityType || SERVICE_TYPE.PARTITION,
          entityId: context?.entityId || context?.partitionId || null,
        },
      );
    }
    if (!conflictingOperation) {
      return;
    }

    throw this.createEntityConflictingOperationInFlightError(
      normalizedMoveType,
      context?.entityId || context?.partitionId || null,
      conflictingOperation,
    );
  }

  /**
   * The priority-recovery assessment of one operation:
   * the workflow owner's decision snapshot when it has one, else an
   * assessment over the available planning snapshot; null when the
   * operation is not on a priority partition or no snapshot is available.
   *
   * @param {Object} operation
   * @return {Promise<Object|null>}
   * @private
   */
  async readPriorityRecoveryOperationAssessment(operation) {
    if (
      !operation ||
      !classifySystemPartition({
        partitionId: operation.partitionId,
      }).priorityControlPlane
    ) {
      return null;
    }
    if (
      typeof this.workflowOwner
        ?.getPriorityRecoveryDecisionSnapshotForOperation === LOCAL_STR_FUNCTION
    ) {
      const decisionSnapshot =
        await this.workflowOwner.getPriorityRecoveryDecisionSnapshotForOperation(
          operation,
        );
      if (decisionSnapshot && typeof decisionSnapshot === LOCAL_STR_OBJECT) {
        return decisionSnapshot;
      }
    }
    if (
      typeof this.workflowOwner
        ?.readAvailablePriorityRecoveryPlanningSnapshotForOperation !== LOCAL_STR_FUNCTION
    ) {
      return null;
    }
    const planningSnapshot =
      await this.workflowOwner.readAvailablePriorityRecoveryPlanningSnapshotForOperation(
        operation,
      );
    if (!planningSnapshot || typeof planningSnapshot !== LOCAL_STR_OBJECT) {
      return null;
    }
    return buildPriorityRecoveryOperationAssessment({
      operation,
      priorityPartitionSummary:
        planningSnapshot.priorityPartitionSummary || null,
      effectiveEligibleNodeIds:
        resolvePriorityRecoveryActiveNodeCohort(planningSnapshot).activeNodeIds,
    });
  }

  /**
   * The cluster-wide priority ADD budget count: a priority-recovery row
   * whose partition's spread is satisfied, or that no longer targets the
   * eligible cohort, no longer holds a budget slot other partitions draw
   * from. Never consulted for admission on the operation's own partition
   * (findCriticalAddLikeConflictingOperation).
   *
   * @param {Object} operation
   * @return {Promise<boolean>}
   * @private
   */
  async shouldIgnoreCriticalAddBudgetOperation(operation) {
    const assessment =
      await this.readPriorityRecoveryOperationAssessment(operation);
    return assessment !== null &&
      !doesPriorityRecoveryOperationHoldAddBudget(assessment);
  }

  /**
   * Prevent conflicting REMOVE scheduling while a REPLACE workflow already
   * owns the same source/target replica lifecycle.
   *
   * This guard uses authoritative operation rows to avoid cache-staleness
   * races where planner-side pending-move tracking can lag behind a REPLACE
   * transition and allow an overlapping REMOVE to be created.
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async ensureNoConflictingInFlightReplaceForRemove(context) {
    if (context?.normalizedMoveType !== OperationType.REMOVE) {
      return;
    }
    const replicaId = String(context?.move?.replicaId || '').trim();
    if (replicaId.length === 0) {
      return;
    }

    const operationObservation =
      await this.getEntityAuthoritativeOperationObservation(
        context?.entityType || SERVICE_TYPE.PARTITION,
        context?.entityId || context?.partitionId,
      );
    const operations = Array.isArray(operationObservation?.operations) ?
      operationObservation.operations :
      [];
    const conflictingOperation = operations.find((operation) => {
      if (
        !operation ||
        this.isOperationTerminal(operation) ||
        operation.type !== OperationType.REPLACE
      ) {
        return false;
      }
      if (operation.operationId === context?.move?.operationId) {
        return false;
      }
      const replaceSourceReplicaId = this.getReplaceSourceReplicaId(operation);
      const replaceTargetReplicaId = this.getReplaceTargetReplicaId(operation);
      return (
        replicaId === replaceSourceReplicaId ||
        replicaId === replaceTargetReplicaId
      );
    });
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      if (
        this.shouldAllowPriorityRecoveryDeferredObservation(
          context?.partitionId,
          operationObservation,
        )
      ) {
        return;
      }
      throw this.createDeferredOperationVisibilityError(
        context?.normalizedMoveType,
        operationObservation,
        {
          partitionId: context?.partitionId || null,
          entityType: context?.entityType || SERVICE_TYPE.PARTITION,
          entityId: context?.entityId || context?.partitionId || null,
          replicaId,
        },
      );
    }
    if (!conflictingOperation) {
      return;
    }

    throw this.createConflictingOperationInFlightError(
      context?.normalizedMoveType,
      replicaId,
      conflictingOperation,
    );
  }

  /**
   * Priority control-plane partitions cannot safely trim a second voter while
   * any earlier remove-like lifecycle is unresolved for that same partition.
   * @param {Object} operation
   * @return {boolean}
   * @private
   */
  isPriorityControlPlaneRemoveLaneOperation(operation) {
    if (!operation || this.isOperationTerminal(operation)) {
      return false;
    }
    const workflowSteps =
      PRIORITY_CONTROL_PLANE_REMOVE_LANE_WORKFLOW_STEPS_BY_TYPE.get(
        operation.type,
      );
    return workflowSteps?.has(operation.workflowStep) === true;
  }

  /**
   * @param {Array<Object>} operations
   * @param {Object} context
   * @return {Object|null}
   * @private
   */
  findPriorityControlPlaneRemoveLaneConflict(operations = [], context = {}) {
    const currentOperationId = String(
      context?.move?.operationId || '',
    ).trim();
    return (
      (Array.isArray(operations) ? operations : []).find((operation) => {
        if (operation?.operationId === currentOperationId) {
          return false;
        }
        return this.isPriorityControlPlaneRemoveLaneOperation(operation);
      }) || null
    );
  }

  /**
   * Serialize priority control-plane trim with existing remove-like lifecycles.
   *
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async ensurePriorityControlPlaneRemoveLaneAvailable(context) {
    const normalizedMoveType = context?.normalizedMoveType;
    if (normalizedMoveType !== OperationType.REMOVE) {
      return;
    }
    if (!classifySystemPartition({partitionId: context?.partitionId})
      .priorityControlPlane) {
      return;
    }

    const operationObservation =
      await this.getEntityAuthoritativeOperationObservation(
        context?.entityType || SERVICE_TYPE.PARTITION,
        context?.entityId || context?.partitionId,
      );
    const operations = Array.isArray(operationObservation?.operations) ?
      operationObservation.operations :
      [];
    let conflictingOperation =
      this.findPriorityControlPlaneRemoveLaneConflict(operations, context);
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      conflictingOperation =
        this.findPriorityControlPlaneRemoveLaneConflict(
          this.getCacheVisibleEntityOperations(context),
          context,
        );
    }
    if (!conflictingOperation && operationObservation?.deferredOutcome) {
      if (
        this.shouldAllowPriorityRecoveryDeferredObservation(
          context?.partitionId,
          operationObservation,
        )
      ) {
        return;
      }
      throw this.createDeferredOperationVisibilityError(
        normalizedMoveType,
        operationObservation,
        {
          partitionId: context?.partitionId || null,
          entityType: context?.entityType || SERVICE_TYPE.PARTITION,
          entityId: context?.entityId || context?.partitionId || null,
          replicaId: context?.move?.replicaId || null,
        },
      );
    }
    if (!conflictingOperation) {
      return;
    }

    throw this.createConcurrentOperationBudgetError(
      normalizedMoveType,
      1,
      {
        message:
          PRIORITY_CONTROL_PLANE_REMOVE_LANE_CONFLICT_MESSAGE_PREFIX +
          String(context.partitionId) +
          PRIORITY_CONTROL_PLANE_REMOVE_LANE_CONFLICT_MESSAGE_SUFFIX,
        conflictingOperationId: conflictingOperation.operationId,
      },
    );
  }

  /**
   * @param {Object} context
   * @return {Promise<void>}
   * @private
   */
  async ensureCriticalPartitionRemoveLaneAvailable(context) {
    return this.ensurePriorityControlPlaneRemoveLaneAvailable(context);
  }

  /**
   * Serialize create admission through one add-like or remove-like budget lane.
   * @param {string|null} normalizedMoveType
   * @param {Object} [budgetContext={}]
   * @param {Function} executionFactory
   * @return {Promise<*>}
   * @private
   */
  async runConcurrentCreateBudgetGate(
    normalizedMoveType,
    budgetContext = {},
    executionFactory,
  ) {
    return runConcurrentCreateBudgetGate(
      this,
      normalizedMoveType,
      budgetContext,
      executionFactory,
    );
  }

  /**
   * Keep emergency priority recovery admission off the ordinary create-budget
   * single-flight lane so unrelated add scheduling cannot head-of-line block
   * the control-plane partitions that publish and execute recovery itself.
   * @param {string|null} normalizedMoveType
   * @param {Object} [budgetContext={}]
   * @return {string}
   * @private
   */
  resolveConcurrentCreateBudgetScope(normalizedMoveType, budgetContext = {}) {
    return resolveConcurrentCreateBudgetScope(
      this,
      normalizedMoveType,
      budgetContext,
    );
  }

  /**
   * Critical system partitions must not be starved behind the empty-cache
   * observation backoff. The backoff guards cache freshness, but it should
   * not suppress control-plane recovery operations that already run through
   * the strict critical-partition create lane.
   * @param {string|null} normalizedMoveType
   * @param {Object} [options={}]
   * @return {boolean}
   * @private
   */
  shouldBypassConcurrentBudgetEmptyBackoff(normalizedMoveType, options = {}) {
    return shouldBypassConcurrentBudgetEmptyBackoff(
      this,
      normalizedMoveType,
      options,
    );
  }

  /**
   * Priority control-plane partitions must re-check authoritative in-flight
   * counts when cache-sourced budget admission is saturated.
   * Cache lag is expected during recovery and must not strand spread progress.
   * @param {string|null} normalizedMoveType
   * @param {Object} [options={}]
   * @return {boolean}
   * @private
   */
  resolveConcurrentBudgetReadMode(normalizedMoveType, options = {}) {
    return resolveConcurrentBudgetReadMode(this, normalizedMoveType, options);
  }

  /**
   * Priority control-plane spread must not stall behind unrelated add/replace
   * workflows. Keep priority add/replace operations on a dedicated count lane
   * while preserving the configured maxConcurrentAdds bound.
   * @param {string|null} normalizedMoveType
   * @param {Object} [options={}]
   * @return {boolean}
   * @private
   */
  shouldUsePriorityConcurrentAddLane(normalizedMoveType, options = {}) {
    return shouldUsePriorityConcurrentAddLane(
      this,
      normalizedMoveType,
      options,
    );
  }

  /**
   * Publication and replica-operation partitions own the recovery surfaces
   * the rest of priority convergence depends on. Keep this emergency lane
   * narrower than the generic transport-critical classifier so transactional
   * priority tables do not consume the overflow slot when summary detail is
   * temporarily unavailable under load.
   * @param {string|null} partitionId
   * @return {boolean}
   * @private
   */
  isEmergencyPriorityControlPlanePartition(partitionId) {
    return isEmergencyPriorityControlPlanePartition(partitionId);
  }

  /**
   * Resolve the latest cluster publication row when available.
   * @return {Object|null}
   * @private
   */
  getLatestMembershipPublicationRow() {
    return getLatestMembershipPublicationRow(this);
  }

  /**
   * Priority recovery remains active while the latest membership publication
   * summary still reports unsatisfied spread. A short stale grace window keeps
   * recovery admission active when publication summary reads are transiently
   * unavailable under load.
   * @return {boolean}
   * @private
   */
  getPriorityRecoveryAdmissionPlan() {
    return getPriorityRecoveryAdmissionPlan(this);
  }

  isGlobalPriorityControlPlaneRecoveryActive() {
    return isGlobalPriorityControlPlaneRecoveryActive(this);
  }

  /**
   * Return true when emergency transport partitions are currently part of the
   * unresolved priority spread set. This keeps the emergency reservation
   * narrow: ordinary priority tables should not be hard-blocked at limit 1
   * when only ordinary priority partitions remain unresolved.
   *
   * Uses the same stale-grace semantics as global recovery activation so
   * transient summary read gaps do not flap reservation behavior.
   *
   * @return {boolean}
   * @private
   */
  isEmergencyPriorityControlPlaneRecoveryActive() {
    return isEmergencyPriorityControlPlaneRecoveryActive(this);
  }

  /**
   * Keep one shared add slot free for priority recovery while publication
   * spread remains unsatisfied.
   * @param {Object} [options={}]
   * @return {number}
   * @private
   */
  getReservedPriorityRecoveryAddSlots(options = {}) {
    return getReservedPriorityRecoveryAddSlots(this, options);
  }

  /**
   * The number of plain-ADD budget slots held in fair-share reserve for
   * runtime-service placement.
   * @param {Object} [_options={}]
   * @return {number}
   * @private
   */
  getReservedRuntimeServicePlacementSlots(_options = {}) {
    return getReservedRuntimeServicePlacementSlots(this);
  }

  /**
   * Whether an admission is runtime-service placement. ADD and REPLACE are
   * intentionally one class at this boundary.
   * @param {string} normalizedMoveType
   * @param {string} entityType
   * @return {boolean}
   * @private
   */
  isRuntimeServicePlacementAdmission(normalizedMoveType, entityType) {
    return isRuntimeServicePlacementAdmission(normalizedMoveType, entityType);
  }

  /**
   * Resolve the effective add budget for non-priority scheduling after
   * reserving capacity for priority recovery.
   * @param {Object} [options={}]
   * @return {number}
   * @private
   */
  getConcurrentAddBudgetLimit(options = {}) {
    return getConcurrentAddBudgetLimit(this, options);
  }

  /**
   * Resolve the effective priority-lane add budget.
   * During active recovery, emergency transport partitions may use one extra
   * bounded emergency-owner slots above the ordinary priority limit, while
   * ordinary priority tables preserve those slots instead of consuming them
   * first.
   *
   * @param {Object} [options={}]
   * @return {number}
   * @private
   */
  getPriorityConcurrentAddBudgetLimit(options = {}) {
    return getPriorityConcurrentAddBudgetLimit(this, options);
  }
}

function applyRebalanceCoordinatorPriorityBudgetAdmissionMethods(targetClass) {
  const sourcePrototype =
    RebalanceCoordinatorPriorityBudgetAdmissionMethods.prototype;
  for (const methodName of Object.getOwnPropertyNames(sourcePrototype)) {
    if (methodName === 'constructor') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      sourcePrototype,
      methodName,
    );
    Object.defineProperty(targetClass.prototype, methodName, descriptor);
  }
}

export {applyRebalanceCoordinatorPriorityBudgetAdmissionMethods};

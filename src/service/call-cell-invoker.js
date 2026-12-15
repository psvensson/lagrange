/**
 * Call-cell invocation owner (sole orchestrator).
 * Drives one authenticated CALL BINDING invocation end to end: route
 * resolution, shard planning, bounded shard run dispatch, partial lease
 * publication, complete partial set resolution, and atomic reduce snapshot.
 */

import {
  CALL_CELL_ROUTE_ERROR_CODE,
  assertCallBaseInvocationId,
  callFailureProvesNoExecution,
  createCallInvocationIdentity,
  createCallRoutingFailure,
  createScopedDirectCallInvocationId,
  normalizeEmittedPartialEntriesWithCanonicalWire,
  recordInvocationExecutionStarted,
} from './call-cell-routing-contract.js';
import {recordInvokerExecutionCustody} from './call-nested-invocation-custody.js';
import {
  attachAggregatedChildExecutionTrace,
} from './request-cell-fanout-contract.js';
import {
  DirectCallReplayCoordinator,
  executeWithDirectCallReplay,
} from './call-direct-invocation-replay.js';
import {SHARD_TASK_STATUS, runBoundedShardDispatch} from './call-shard-dispatch-pool.js';
import {
  normalizeCallSelectorInvocationParameters,
} from './call-selector-parameter-contract.js';
import {
  getAdmittedPartialsMetadata, serializeCanonicalPartialEntries,
} from '../runtime/call-cell-reduce-partial-admission.js';
import {
  createPagedShardProgressTracker,
  executePagedShardSlot,
} from './call-shard-paged-execution.js';
import {
  buildPageCallCell,
  buildRootCallDelegation,
  createPagedShardUsageTracker,
  createShardDelegationPool,
  recordPagedDeliveryUsage,
  recordPagedErrorUsage,
  releasePagedShardLease,
  resolveDelegatedShardLimit,
} from './call-delegation-contract.js';
import {
  assertNotExpiredOrAborted,
  createBoundedParameterFence,
  dispatchShardRunWithRetry,
  executeReducePhaseWithFailover,
  planInvocationShardsWithRetry,
} from './call-invoker-retry-policy.js';
import {
  CALL_CELL_REDUCE_MODE,
  buildFusedReduceWireSpec,
  consumeVerifiedFusedReduceResult,
} from './call-cell-fused-reduce-contract.js';
import {readTelemetryClockMs} from '../diagnostics/telemetry-histogram.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {mintEphemeralReduceToken} from '../runtime/call-cell-ephemeral-reduce-store.js';

const CALL_INVOKER_MESSAGE = Object.freeze({
  EMPTY_BATCH_SET:
    'Call Cell declared statement resolved to zero shard batches',
  INVOCATION_GENERATION_CONFLICT:
    'Call Cell explicit generation does not match resolved binding generation',
  INVOCATION_PARAMETER_CONFLICT:
    'Call Cell retry or duplicate invocation changed selector parameter values under an existing invocation identity',
  SHARD_ADMISSION_DEADLINE:
    'Call Cell invocation deadline passed before every shard run was ' +
    'admitted',
});

const CALL_INVOKER_ARGUMENT_MESSAGE = Object.freeze({
  ROUTE_RESOLVER_REQUIRED:
    'CallCellInvoker requires a routeResolver with resolve(request)',
  BATCH_EXECUTOR_REQUIRED:
    'CallCellInvoker requires a batchExecutor with executeBatches(req)',
  STATEMENT_ADAPTER_REQUIRED:
    'CallCellInvoker requires a statementAdapter with invoke(req)',
  PARTITION_TOPOLOGY_REQUIRED:
    'CallCellInvoker requires a partitionTopology with ' +
    'resolveShardHost(tableName, partitionId)',
  REDUCE_COORDINATOR_REQUIRED:
    'CallCellInvoker requires a reduceCoordinator with seedInvocation, ' +
    'acquireReduceLease, publishPartial, resolveCompletePartialSet, and ' +
    'publishFinalSnapshot',
});

// Bounded-emit defaults for the call-context host imports. The Binding
// schema does not yet declare emit budgets, so the invocation owner owns
// the deployment-configured bound and threads it over the wire
// (envelope invocation.callCell → receiver → worker call-context host).
const CALL_INVOKER_BUDGET_DEFAULT = Object.freeze({
  EMIT_BUDGET: 64,
  NESTED_CALL_BUDGET: 64,
});
const DEFAULT_ATTEMPT_ID = 'attempt-1';
const DEFAULT_SHARD_FAIL_REASON = 'shard_failed';
// Bounded wait for a lease-driven activation to produce a ready Cell on
// the shard host node: retry the host-restricted dispatch until the
// planner's replica turns ready or the window lapses (then the typed
// HOST_CELL_UNAVAILABLE refusal propagates, retryable by the caller).
const CALL_INVOKER_ACTIVATION_DEFAULT = Object.freeze({
  RETRY_INTERVAL_MS: 250,
  WAIT_MS: 60000,
});
const SHARD_ADMISSION_WAIT = Object.freeze({
  wait: 'call_invocation_deadline',
  awaited: 'admission of every shard run before the invocation deadline',
});
// Coordination-garbage retention: lapsed slot rows and abandoned result
// rows older than this window are swept opportunistically, one bounded
// sweep per new invocation (no background reaper).
const CALL_INVOKER_RECLAIM_RETENTION_DEFAULT_MS = 600000;
const CALL_INVOKER_RECLAIM_SWEEP_FAILED_LOG =
  'call-cell coordination reclaim sweep failed (hygiene only; the live ' +
  'invocation proceeds)';
// Bounded shard-run parallelism: policy-owned, never caller-selected.
const CALL_INVOKER_MAX_CONCURRENT_SHARD_RUNS_DEFAULT = 8;
const CALL_INVOKER_MAX_CONCURRENT_SHARD_RUNS_PER_HOST_DEFAULT = 1;
const CALL_INVOKER_TELEMETRY_LOG = 'call-cell invocation telemetry';
const CALL_INVOKER_TELEMETRY_NO_FAILURE = 'none';
const CALL_INVOKER_TELEMETRY_UNTYPED_FAILURE = 'untyped';

const RESOLVE_PROBE_PREFIX = 'resolve-';
const REDUCE_COORDINATOR_REQUIRED_METHODS = Object.freeze([
  'seedInvocation',
  'acquireReduceLease',
  'publishPartial',
  'resolveCompletePartialSet',
  'publishFinalSnapshot',
]);

function resolveDeliveryReplicaId(delivery, resolution) {
  return delivery?.replicaId === undefined || delivery?.replicaId === null ?
    resolution.replicaId : delivery.replicaId;
}

function recordShardTrace(executionEvidence, source) {
  if (source?.executionTrace) {
    executionEvidence.shardTraces?.push(source.executionTrace);
  }
}

function requiredCoordinatorMethods(reduceCoordinator) {
  return REDUCE_COORDINATOR_REQUIRED_METHODS.every(
    (method) => typeof reduceCoordinator?.[method] === 'function');
}

function positiveIntegerOption(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeIntegerOption(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function resolveClockProvider(nowProvider = Date.now) {
  return nowProvider;
}

// Base-identity resolution owner: a system-owned supplied base (the
// request-call bridge's '#call-' child identity) is used verbatim after
// the wire-grammar gate; otherwise a fresh routing-contract UUID.
function resolveBaseInvocationId(suppliedInvocationId, request) {
  if (typeof suppliedInvocationId === 'string' &&
      suppliedInvocationId.length > 0) {
    return assertCallBaseInvocationId(suppliedInvocationId);
  }
  const directKey = request?.invocationKey ?? request?.idempotencyKey;
  if (typeof directKey === 'string' && directKey.length > 0) {
    return createScopedDirectCallInvocationId({
      invocationKey: directKey,
      principal: request?.securityContext?.principal,
      tenantId: request?.securityContext?.tenantId,
    });
  }
  return createCallInvocationIdentity().invocationId;
}

function assertInvokerCollaborators(options) {
  if (typeof options.routeResolver?.resolve !== 'function') {
    throw new TypeError(CALL_INVOKER_ARGUMENT_MESSAGE.ROUTE_RESOLVER_REQUIRED);
  }
  if (typeof options.batchExecutor?.executeBatches !== 'function') {
    throw new TypeError(
      CALL_INVOKER_ARGUMENT_MESSAGE.BATCH_EXECUTOR_REQUIRED);
  }
  if (typeof options.statementAdapter?.invoke !== 'function') {
    throw new TypeError(
      CALL_INVOKER_ARGUMENT_MESSAGE.STATEMENT_ADAPTER_REQUIRED);
  }
  if (!requiredCoordinatorMethods(options.reduceCoordinator)) {
    throw new TypeError(
      CALL_INVOKER_ARGUMENT_MESSAGE.REDUCE_COORDINATOR_REQUIRED);
  }
  if (typeof options.partitionTopology?.resolveShardHost !== 'function') {
    throw new TypeError(
      CALL_INVOKER_ARGUMENT_MESSAGE.PARTITION_TOPOLOGY_REQUIRED);
  }
}

class CallCellInvoker {
  constructor(options = {}) {
    assertInvokerCollaborators(options);
    this._logger = options.logger || null;
    this._routeResolver = options.routeResolver;
    this._batchExecutor = options.batchExecutor;
    this._statementAdapter = options.statementAdapter;
    this._reduceCoordinator = options.reduceCoordinator;
    this._partitionTopology = options.partitionTopology;
    this._localNodeId = typeof options.localNodeId === 'string' && options.localNodeId ?
      options.localNodeId : null;
    // Optional: without an activation lease owner a shard host with no
    // ready Cell stays the typed HOST_CELL_UNAVAILABLE refusal.
    this._activationLeases =
      typeof options.activationLeases?.publishActivationLease === 'function' ?
        options.activationLeases :
        null;
    this._activationRetryIntervalMs = positiveIntegerOption(
      options.activationRetryIntervalMs,
      CALL_INVOKER_ACTIVATION_DEFAULT.RETRY_INTERVAL_MS);
    this._activationWaitMs = positiveIntegerOption(
      options.activationWaitMs, CALL_INVOKER_ACTIVATION_DEFAULT.WAIT_MS);
    this._reclaimRetentionMs = positiveIntegerOption(
      options.reclaimRetentionMs, CALL_INVOKER_RECLAIM_RETENTION_DEFAULT_MS);
    this._batchRowBound = options.batchRowBound;
    this._batchByteBound = options.batchByteBound;
    this._pagedExecution = Boolean(options.pagedExecution);
    this._pageRowBound = options.pageRowBound;
    this._maxPagesPerShard = options.maxPagesPerShard;
    this._maxShardRows = options.maxShardRows;
    this._maxShardBytes = options.maxShardBytes;
    this._maxStateBytes = options.maxStateBytes;
    this._progressTracker = options.progressTracker ||
      createPagedShardProgressTracker();
    this._partialLimit = options.partialLimit;
    this._partialByteLimit = options.partialByteLimit;
    this._maxConcurrentShardRuns = positiveIntegerOption(
      options.maxConcurrentShardRuns,
      CALL_INVOKER_MAX_CONCURRENT_SHARD_RUNS_DEFAULT);
    this._maxConcurrentShardRunsPerHost = positiveIntegerOption(
      options.maxConcurrentShardRunsPerHost,
      CALL_INVOKER_MAX_CONCURRENT_SHARD_RUNS_PER_HOST_DEFAULT);
    // Optional invocation-level telemetry sink; the record is also logged
    // at debug so locality and concurrency stay observable by default.
    this._onInvocationTelemetry =
      typeof options.onInvocationTelemetry === 'function' ?
        options.onInvocationTelemetry :
        null;
    // batchRowBound (and optional batchByteBound) ride with the
    // bounded-emit budgets so the shard's host node applies the same
    // row/byte bounds when it builds the batch locally.
    this._callCellBudgets = Object.freeze({
      ...(this._batchByteBound === undefined ?
        {} :
        {batchByteBound: this._batchByteBound}),
      batchRowBound: this._batchRowBound,
      emitBudget: nonNegativeIntegerOption(
        options.emitBudget, CALL_INVOKER_BUDGET_DEFAULT.EMIT_BUDGET),
      nestedCallBudget: nonNegativeIntegerOption(
        options.nestedCallBudget,
        CALL_INVOKER_BUDGET_DEFAULT.NESTED_CALL_BUDGET),
    });
    this._now = resolveClockProvider(options.nowProvider);
    this._parameterFence = createBoundedParameterFence({
      nowProvider: this._now,
    });
    this._directCallReplay = options.directCallReplay ||
      new DirectCallReplayCoordinator({
        nowProvider: options.nowProvider,
        reduceCoordinator: this._reduceCoordinator,
        retentionWindowMs: options.retentionWindowMs,
      });
  }

  _acquireInvocationParameterFence(
    invocationId,
    securityContext,
    resolution,
    normalizedParams,
    argumentsJson,
  ) {
    const key = `${securityContext?.tenantId ?? ''}:${invocationId}`;
    const current = {
      argumentsJson: argumentsJson ?? '{}',
      bindingVersionId: resolution.bindingVersionId,
      name: resolution.name,
      parametersDigest: normalizedParams.parametersDigest,
    };
    const isEqual = (existing, candidate) =>
      existing.bindingVersionId === candidate.bindingVersionId &&
      existing.name === candidate.name &&
      existing.parametersDigest === candidate.parametersDigest &&
      existing.argumentsJson === candidate.argumentsJson;
    return this._parameterFence.acquire(
      key,
      current,
      isEqual,
      () => createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
        CALL_INVOKER_MESSAGE.INVOCATION_PARAMETER_CONFLICT,
      ),
    );
  }

  async _dispatchShardRun(request, telemetry, executionEvidence) {
    return dispatchShardRunWithRetry(request, telemetry, executionEvidence, {
      activationLeases: this._activationLeases,
      activationRetryIntervalMs: this._activationRetryIntervalMs,
      activationWaitMs: this._activationWaitMs,
      callCellBudgets: this._callCellBudgets,
      logger: this._logger,
      now: this._now,
      partitionTopology: this._partitionTopology,
      routeResolver: this._routeResolver,
      statementAdapter: this._statementAdapter,
    });
  }

  _isPagedOperation(request) {
    const res = request.resolution;
    return Boolean(
      this._pagedExecution ||
      request.pagedExecution ||
      res?.paged ||
      res?.pageKey !== undefined ||
      res?.stateSchema !== undefined ||
      res?.pageRowBound !== undefined,
    );
  }

  _resolvePagedExecutionLimits(res) {
    const r = res || {};
    return {
      maxPages: r.maxPages ?? this._maxPagesPerShard,
      maxShardBytes: r.maxShardBytes ?? this._maxShardBytes,
      maxShardRows: r.maxShardRows ?? this._maxShardRows,
      maxStateBytes: r.maxStateBytes ?? this._maxStateBytes,
      pageByteBound: r.pageByteBound ?? this._batchByteBound,
      pageRowBound:
        r.pageRowBound ?? this._pageRowBound ?? this._batchRowBound,
    };
  }

  async _runPagedShardSlot(request, telemetry, executionEvidence, delegationPool) {
    const res = request.resolution;
    const lease = delegationPool ?
      delegationPool.acquireForShard(this._callCellBudgets) :
      null;
    const tracker = createPagedShardUsageTracker();
    let lastDelivery = null;
    try {
      const outcome = await executePagedShardSlot({
        dispatchPage: async (pageTurn) => {
          const pagedArgsJson = JSON.stringify({
            __lagrangePagedStep: {
              isFinalPage: false, pageIndex: pageTurn.pageIndex,
              requireAccumulator: Boolean(res?.requireAccumulator),
              stateJson: pageTurn.stateJson,
            },
            arguments: pageTurn.userArguments,
          });
          const pageCallCell = buildPageCallCell(
            this._callCellBudgets, lease,
            tracker.consumedCalls, tracker.consumedPartialBytes,
          );
          try {
            const delivery = await this._dispatchShardRun({
              ...request, argumentsJson: pagedArgsJson, callCell: pageCallCell,
              pageRequest: {
                attemptId: pageTurn.attemptId,
                pageByteBound: pageTurn.pageByteBound,
                pageCursor: pageTurn.pageCursor,
                pageIndex: pageTurn.pageIndex, pageKey: res?.pageKey,
                pageRowBound: pageTurn.pageRowBound,
                readViewId: pageTurn.readViewId,
              },
            }, telemetry, executionEvidence);
            lastDelivery = delivery;
            recordPagedDeliveryUsage(tracker, delivery);
            recordShardTrace(executionEvidence, delivery);
            return delivery;
          } catch (pageError) {
            const provenAbsent = callFailureProvesNoExecution(pageError);
            if (!provenAbsent) executionEvidence.started = true;
            recordShardTrace(executionEvidence, pageError);
            recordPagedErrorUsage(tracker, pageError, provenAbsent);
            throw pageError;
          }
        },
        executionEvidence, limits: this._resolvePagedExecutionLimits(res),
        progressTracker: this._progressTracker,
        reduceCoordinator: this._reduceCoordinator, request, telemetry,
      });
      const replicaId = resolveDeliveryReplicaId(lastDelivery, request.resolution);
      return {fusedReduce: lastDelivery?.fusedReduce, replicaId, slotId: outcome.slotId};
    } catch (error) {
      executionEvidence.failed = true;
      throw error;
    } finally {
      releasePagedShardLease(
        delegationPool, lease, tracker, callFailureProvesNoExecution,
      );
    }
  }

  async _publishShardPartials(request, delivery, telemetry) {
    const normalized = normalizeEmittedPartialEntriesWithCanonicalWire(delivery.partials, {
      invocationId: request.invocationId,
      shardId: request.shard?.partitionId,
      slotId: request.slotId,
    });
    const replicaId = resolveDeliveryReplicaId(delivery, request.resolution);
    const {byteLength, partialJson} = serializeCanonicalPartialEntries(
      normalized.entries, normalized.canonicalValueJsons,
    );
    if (telemetry) telemetry.bytesEmittedAsPartials += byteLength;
    const opts = request.coordinationOptions;
    const leaseArgs = opts ? [opts] : [];
    const publishArgs = opts ?
      [{...opts, preValidatedSlot: {...normalized, byteLength, partialJson}}] : [];
    await this._reduceCoordinator.acquireReduceLease(
      request.invocationId, replicaId, request.slotId, ...leaseArgs);
    await this._reduceCoordinator.publishPartial(
      request.invocationId, request.slotId, replicaId, partialJson, this._now(), ...publishArgs);
    return replicaId;
  }

  // One complete per-slot pipeline: host-restricted dispatch (with
  // bounded activation), fail-closed partial normalization, slot lease
  // acquisition, and partial publication.
  async _runShardSlot(request, telemetry, executionEvidence, delegationPool) {
    if (this._isPagedOperation(request)) {
      return this._runPagedShardSlot(
        request, telemetry, executionEvidence, delegationPool,
      );
    }
    const lease = delegationPool ?
      delegationPool.acquireForShard(this._callCellBudgets) :
      null;
    let shardUsage = null;
    let hasAuthoritativeUsage = false;
    let executionProvenAbsent = false;
    try {
      const delivery = await this._dispatchShardRun(
        lease ? {...request, callCell: lease.callCell} : request,
        telemetry, executionEvidence,
      );
      if (delivery.delegationUsage !== undefined) {
        shardUsage = delivery.delegationUsage;
        hasAuthoritativeUsage = true;
      }
      recordShardTrace(executionEvidence, delivery);
      executionEvidence.started = true;
      const replicaId = await this._publishShardPartials(request, delivery, telemetry);
      return {fusedReduce: delivery.fusedReduce, replicaId, slotId: request.slotId};
    } catch (error) {
      executionProvenAbsent = callFailureProvesNoExecution(error);
      executionEvidence.failed = true;
      if (!executionProvenAbsent) executionEvidence.started = true;
      if (error?.delegationUsage !== undefined) {
        shardUsage = error.delegationUsage;
        hasAuthoritativeUsage = true;
      }
      recordShardTrace(executionEvidence, error);
      throw error;
    } finally {
      delegationPool?.releaseFromShard(lease, shardUsage, {
        executionProvenAbsent,
        hasAuthoritativeUsage,
      });
    }
  }

  async invoke(request) {
    const invocationStartedAtMs = readTelemetryClockMs();
    const telemetry = {
      activationLeasesPublished: 0,
      bytesEmittedAsPartials: 0,
      configuredConcurrency: this._maxConcurrentShardRuns,
      failureCode: CALL_INVOKER_TELEMETRY_NO_FAILURE,
      peakConcurrentShardRuns: 0,
      readyCellHits: 0,
      reduceMs: 0,
      selectedPartitionCount: 0,
      shardDispatchMs: 0,
      totalMs: 0,
    };
    const executionEvidence = {failed: false, shardTraces: [], started: false};
    try {
      return await executeWithDirectCallReplay({
        executionEvidence,
        replayCoordinator: this._directCallReplay,
        request,
        resolveProbePrefix: RESOLVE_PROBE_PREFIX,
        routeResolver: this._routeResolver,
        runCore: (effectiveReq) =>
          this._invokeWithTelemetry(effectiveReq, telemetry, executionEvidence, request),
      });
    } catch (error) {
      if (executionEvidence.started) recordInvocationExecutionStarted(error);
      telemetry.failureCode = typeof error?.code === 'string' ?
        error.code :
        CALL_INVOKER_TELEMETRY_UNTYPED_FAILURE;
      throw error;
    } finally {
      telemetry.totalMs = readTelemetryClockMs() - invocationStartedAtMs;
      this._logger?.debug?.(CALL_INVOKER_TELEMETRY_LOG, telemetry);
      this._onInvocationTelemetry?.(Object.freeze(telemetry));
    }
  }

  _resolveCompletePartials(invocationId, slotIds, coordinationOptions) {
    const tail = coordinationOptions ? [coordinationOptions] : [];
    const args = this._partialByteLimit === undefined ?
      [this._partialLimit, ...tail] : [this._partialLimit, this._partialByteLimit, ...tail];
    return this._reduceCoordinator.resolveCompletePartialSet(invocationId, slotIds, ...args);
  }

  _planInvocationShards(
    invocationId, securityContext, resolution, argumentsJson,
  ) {
    const plan = this._batchExecutor.planShards({
      argumentsJson, parameterSchema: resolution.parameters,
      statement: resolution.statement,
    });
    const normalizedParams = plan.boundParameters !== undefined ?
      plan :
      normalizeCallSelectorInvocationParameters({
        argumentsJson, parameterSchema: resolution.parameters,
        statement: resolution.statement,
      });
    const releaseFence = this._acquireInvocationParameterFence(
      invocationId, securityContext, resolution, normalizedParams, argumentsJson,
    );
    let batches;
    try {
      batches = plan.shards.map((shard) => ({
        hostTopology: this._partitionTopology ?
          this._partitionTopology.resolveShardHost(plan.tableName, shard.partitionId) : null,
        partitionId: shard.partitionId,
        tableName: plan.tableName,
      }));
    } catch (error) {
      releaseFence();
      throw error;
    }
    if (batches.length === 0) {
      releaseFence();
      throw createCallRoutingFailure(
        CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE, CALL_INVOKER_MESSAGE.EMPTY_BATCH_SET,
      );
    }
    return {batches, normalizedParams, releaseFence};
  }

  async _reclaimExpiredCoordinationIfSupported() {
    if (typeof this._reduceCoordinator.reclaimExpiredCoordination !==
        'function') {
      return;
    }
    try {
      await this._reduceCoordinator.reclaimExpiredCoordination(
        this._reclaimRetentionMs);
    } catch (reclaimError) {
      this._logger?.debug?.(CALL_INVOKER_RECLAIM_SWEEP_FAILED_LOG, {
        message: reclaimError?.message,
      });
    }
  }

  async _assertShardDispatchSettled(
    dispatchOutcome,
    invocationId,
    attemptId,
    executionEvidence,
  ) {
    const rejected = dispatchOutcome.settled.find(
      (entry) => entry.status === SHARD_TASK_STATUS.REJECTED);
    if (!rejected) {
      return;
    }
    await this._progressTracker.discardAttempt(
      invocationId,
      attemptId,
      rejected.reason?.pagedCode || rejected.reason?.code ||
        DEFAULT_SHARD_FAIL_REASON,
    );
    if (dispatchOutcome.settled.some((entry) =>
      entry.status === SHARD_TASK_STATUS.REJECTED &&
      !callFailureProvesNoExecution(entry.reason))) {
      executionEvidence.started = true;
    }
    throw rejected.reason;
  }

  _throwForUnadmittedShards(
    dispatchOutcome,
    invocationId,
    deadlineMs,
    shardPhaseStartedAt,
    signal,
  ) {
    if (dispatchOutcome.unadmitted.length === 0) {
      return;
    }
    assertNotExpiredOrAborted(deadlineMs, signal, this._now);
    reportWaitBoundSpent(this._logger, {
      ...SHARD_ADMISSION_WAIT,
      boundMs: deadlineMs - shardPhaseStartedAt,
      startedAtMs: shardPhaseStartedAt,
      lastObserved: {
        admissionStop: dispatchOutcome.admissionStop,
        settled: dispatchOutcome.settled.length,
        unadmitted: dispatchOutcome.unadmitted.length,
      },
      scope: {invocationId},
    });
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      CALL_INVOKER_MESSAGE.SHARD_ADMISSION_DEADLINE,
    );
  }

  async _executeReducePhase(params) {
    return executeReducePhaseWithFailover(params, {
      callCellBudgets: this._callCellBudgets,
      localNodeId: this._localNodeId,
      now: this._now,
      reduceCoordinator: this._reduceCoordinator,
      routeResolver: this._routeResolver,
      statementAdapter: this._statementAdapter,
    });
  }

  _resolveFusedReducePlan(ephemeralToken, batches, request, resolution) {
    const mode = Boolean(ephemeralToken) && batches.length === 1 ?
      CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD : CALL_CELL_REDUCE_MODE.SEPARATE;
    if (mode !== CALL_CELL_REDUCE_MODE.FUSED_SINGLE_SHARD) {
      return {fusedReduce: undefined, isFusedSingleShard: false};
    }
    const pagedLimits = this._isPagedOperation({...request, resolution}) ?
      this._resolvePagedExecutionLimits(resolution) : undefined;
    return {
      fusedReduce: buildFusedReduceWireSpec({
        pagedLimits,
        partialByteLimit: this._partialByteLimit,
        partialLimit: this._partialLimit,
      }),
      isFusedSingleShard: true,
    };
  }

  async _resolveFinalReduceResult(isFusedSingleShard, dispatchOutcome, reduceParams) {
    if (!isFusedSingleShard) return this._executeReducePhase(reduceParams);
    const slotOutcome = dispatchOutcome.settled[0]?.value;
    return consumeVerifiedFusedReduceResult({
      admittedMetadata: reduceParams.admittedMetadata, fusedReduce: slotOutcome?.fusedReduce,
      partials: reduceParams.partials, shardReplicaId: slotOutcome?.replicaId,
    });
  }

  async _invokeWithTelemetry(request, telemetry, executionEvidence, sourceRequest) {
    const {
      name, argumentsJson, callerServiceId, securityContext, deadlineMs,
      invocationId: suppliedInvocationId,
    } = request;
    assertNotExpiredOrAborted(deadlineMs, request.signal, this._now);
    const attemptId = request.attemptId || DEFAULT_ATTEMPT_ID;
    const pagedExecution = Boolean(request.pagedExecution);
    const resolution = request._preResolvedRoute ||
      this._routeResolver.resolve({
        callerServiceId, invocationId: `${RESOLVE_PROBE_PREFIX}${name}`, name, securityContext,
      });
    const invocationId = resolveBaseInvocationId(suppliedInvocationId, request);
    const ephemeralToken = mintEphemeralReduceToken(
      sourceRequest, invocationId, request._admissionMeta,
    );
    const coordinationArgs = ephemeralToken ? [Object.freeze({ephemeralToken})] : [];
    const coordinationOptions = coordinationArgs[0];
    const {batches, normalizedParams, releaseFence} =
      await planInvocationShardsWithRetry(
        () => this._planInvocationShards(
          invocationId, securityContext, resolution, argumentsJson),
        request, executionEvidence, {now: this._now},
      );
    const {fusedReduce, isFusedSingleShard} = this._resolveFusedReducePlan(
      ephemeralToken, batches, request, resolution,
    );
    const effectiveDelegation = request.callCellDelegation ||
      buildRootCallDelegation(this._callCellBudgets);
    const effectiveShardLimit = resolveDelegatedShardLimit(
      effectiveDelegation, this._maxConcurrentShardRuns);
    const delegationPool = createShardDelegationPool(
      effectiveDelegation, batches.length, effectiveShardLimit);
    try {
      const slotIds = batches.map((_, index) => index + 1);
      if (!ephemeralToken) {
        await this._reclaimExpiredCoordinationIfSupported();
      }
      assertNotExpiredOrAborted(deadlineMs, request.signal, this._now);
      const reduceLeaseSlotId = slotIds.length + 1;
      const seedSlotIds = isFusedSingleShard ? slotIds : [...slotIds, reduceLeaseSlotId];
      if (!request._skipSeedIfRetry) {
        await this._reduceCoordinator.seedInvocation(
          invocationId, seedSlotIds, request._admissionMeta, ...coordinationArgs,
        );
      }

      telemetry.selectedPartitionCount = batches.length;
      const shardPhaseStartedAt = this._now();
      const dispatchOutcome = await runBoundedShardDispatch({
        admissionKeyOf: (slotRequest) =>
          slotRequest.shard.hostTopology?.hostNodeId,
        deadlineMs,
        limit: effectiveShardLimit,
        maxInFlightPerKey: this._maxConcurrentShardRunsPerHost,
        nowProvider: this._now,
        runSlot: (slotRequest) => this._runShardSlot(
          slotRequest, telemetry, executionEvidence, delegationPool,
        ),
        signal: request.signal,
        slots: batches.map((shard, slotIndex) => ({
          argumentsJson,
          attemptId,
          callerServiceId,
          ...(coordinationOptions ? {coordinationOptions} : {}),
          deadlineMs,
          ...(fusedReduce ? {fusedReduce} : {}),
          invocationId,
          name,
          pagedExecution,
          parameters: normalizedParams.boundParameters,
          parametersDigest: normalizedParams.parametersDigest,
          resolution,
          securityContext,
          shard,
          ...(request.signal ? {signal: request.signal} : {}),
          slotId: slotIds[slotIndex],
        })),
      });
      telemetry.peakConcurrentShardRuns = dispatchOutcome.peakConcurrent;
      telemetry.shardDispatchMs = this._now() - shardPhaseStartedAt;
      await this._assertShardDispatchSettled(
        dispatchOutcome, invocationId, attemptId, executionEvidence,
      );
      this._throwForUnadmittedShards(
        dispatchOutcome, invocationId, deadlineMs, shardPhaseStartedAt, request.signal,
      );
      const resolvedSet = await this._resolveCompletePartials(
        invocationId, slotIds, coordinationOptions);
      const {partials, witness} = resolvedSet;
      const reduceStartedAt = this._now();
      const resultJson = await this._resolveFinalReduceResult(
        isFusedSingleShard, dispatchOutcome, {
          admittedMetadata: getAdmittedPartialsMetadata(resolvedSet), argumentsJson,
          callerServiceId, coordinationOptions, deadlineMs, invocationId, name, normalizedParams,
          partials, reduceLeaseSlotId, resolution, securityContext, signal: request.signal,
        });
      const finalWitness = request._admissionMeta ?
        await this._directCallReplay.recordCompleted(
          invocationId, request._admissionMeta, resultJson, witness,
        ) :
        witness;
      await this._reduceCoordinator.publishFinalSnapshot(
        invocationId, resultJson, finalWitness, ...coordinationArgs,
      );
      recordInvokerExecutionCustody({
        batches, delegationUsage: delegationPool?.getTotalUsage(),
        normalizedParams, request, resolution, resultJson, telemetry,
      });
      attachAggregatedChildExecutionTrace(
        request, executionEvidence.shardTraces, batches, resolution,
      );
      telemetry.reduceMs = this._now() - reduceStartedAt;
      return resultJson;
    } catch (error) {
      if (delegationPool) {
        recordInvokerExecutionCustody({
          batches, delegationUsage: delegationPool.getTotalUsage(),
          normalizedParams, request, resolution, resultJson: '', telemetry,
        });
      }
      attachAggregatedChildExecutionTrace(
        request, executionEvidence.shardTraces, batches, resolution,
      );
      throw error;
    } finally {
      releaseFence();
    }
  }
}

export {CallCellInvoker};

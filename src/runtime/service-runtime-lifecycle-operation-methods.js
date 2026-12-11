import {hasConsensusCreation} from '../service/service-consensus-bootstrap.js';
import {prepareConsensusBootstrap, startConsensusBootstrap, retireConsensusBootstrap,
  inspectConsensusBootstrap, observeCurrentConsensusCreation} from
  './service-runtime-consensus-bootstrap.js';
import {PREPARE_STATUS} from './runtime-driver.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  RequestCellRoutingError,
} from '../service/request-cell-routing-contract.js';
import {
  CallCellRoutingError,
} from '../service/call-cell-routing-contract.js';
import {createRequestCellInvocationOwner} from
  './request-cell-invocation-owner.js';
import {
  copyPreExecutionErrorMetadata,
  forceCleanupDrainingDriver,
  forceStopFailedStartDriver,
  resolveLifecycleStopOptions,
  translateRequestCellDrainFailure,
} from './wasi-component-cell-drain.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
} from '../service/artifact-payload-store-contract.js';

const RUNTIME_DRIVER_START_FAILED = 'runtime driver start failed';
const RUNTIME_DRIVER_PREPARE_FAILED = 'runtime driver prepare failed';
const RUNTIME_DRIVER_INVOKE_UNSUPPORTED =
  'runtime driver does not support invocation';
const RUNTIME_INVOKE_OPERATION = 'invoke';
const SHUTDOWN_OUTCOME = Object.freeze({FULFILLED: 'fulfilled', REJECTED: 'rejected'});
const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_DRIVER_SHUTDOWN_FAILED =
  'Service runtime driver shutdown failed during node teardown';

function lifecycleIdempotencyKey(options) {
  return options?.idempotencyKey ?? null;
}

function createServiceRuntimeLifecycleOperationMethods(deps) {
  const {
    EndpointIntentError,
    IdempotencyCheckError,
    LIFECYCLE_EVENT,
    LIFECYCLE_OPERATION,
    LifecycleOrchestrationError,
    LOCAL_STR_17O4M,
    LOCAL_STR_NONE,
    LOCAL_STR_VUZ91,
    OperationJournalError,
    QUERY_EXECUTOR_FACTORY_EVENT,
    RUNTIME_REPLICA_STATUS,
    START_STATUS,
    WASM_OPERATION_STATE,
    getOrCreateCauseId,
    resolveRuntimeKind,
    resolveServiceId,
    validateEndpointIntent,
  } = deps;

  const {
    cancelInvocation,
    injectServiceQueryExecutor,
    invokeWithDurableFence,
  } = createRequestCellInvocationOwner({
    QUERY_EXECUTOR_FACTORY_EVENT,
    WASM_OPERATION_STATE,
  });

  async function projectFailedStartState(
    owner, serviceId, definition, err, causeId, operation, drainingSuperseded,
  ) {
    if (drainingSuperseded) return;
    await owner._removeEndpoint(serviceId, definition);
    await owner._projectReplicaState(
      serviceId, definition, RUNTIME_REPLICA_STATUS.FAILED,
      {error_message: err.message},
      {causeId: causeId || getOrCreateCauseId(operation?.operationId)},
    );
  }

  function assertDriverStartSucceeded(result, runtimeKind, serviceId, operation) {
    if (result?.status === START_STATUS.FAILED) {
      throw new LifecycleOrchestrationError(
        operation, runtimeKind, serviceId,
        result.error || RUNTIME_DRIVER_START_FAILED,
      );
    }
  }

  // The artifact store's typed retryable owner-fact refusal makes a prepare a
  // creation deferral carrying the store code and hint; its one retry is the
  // ADD's creation custody, which re-dispatches the CREATE (Quest
  // runtime-service-activation-store-unavailable-deferral). Every other
  // prepare failure stays permanent.
  function isStoreUnavailableCause(cause) {
    return cause instanceof ArtifactPayloadStoreError &&
      cause.code === ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE;
  }

  // A creation deferral publishes no terminal fact: the services row keeps
  // the state it had when the prepare began. Every other failure is FAILED.
  async function projectPrepareFailure(owner, serviceId, definition, err) {
    if (!isStoreUnavailableCause(err.cause)) {
      await owner._projectReplicaState(
        serviceId, definition, RUNTIME_REPLICA_STATUS.FAILED,
        {error_message: err.message},
      );
    }
  }

  function withStoreUnavailableDeferral(error, cause) {
    if (!isStoreUnavailableCause(cause)) {
      return error;
    }
    error.deferRetry = true;
    error.errorCode = cause.code;
    if (Number.isFinite(cause.detail.retryAfterMs)) {
      error.retryAfterMs = cause.detail.retryAfterMs;
    }
    return error;
  }

  function assertDriverPrepareSucceeded(result, runtimeKind, serviceId, operation) {
    if (result?.status === PREPARE_STATUS.FAILED) {
      throw withStoreUnavailableDeferral(new LifecycleOrchestrationError(
        operation, runtimeKind, serviceId,
        result.error || RUNTIME_DRIVER_PREPARE_FAILED,
        {cause: result.cause},
      ), result.cause);
    }
  }

  function shouldReconcileIdempotentRuntime(owner, runtimeKind, definition) {
    return owner._resolveDriver(runtimeKind).requiresRuntimeReconciliation(definition);
  }

  function withIdempotentOperation(result, operation) {
    if (!operation?.idempotent) return result;
    return {...result, idempotent: true, operationId: operation.operationId};
  }

  function wrapInvokeOrchestrationError(error, operation, runtimeKind, serviceId) {
    if (error instanceof LifecycleOrchestrationError) return error;
    if (error instanceof RequestCellRoutingError) return error;
    if (error instanceof CallCellRoutingError) return error;
    const orchestrationError = new LifecycleOrchestrationError(
      operation, runtimeKind, serviceId, error.message, {cause: error},
    );
    if (error?.delegationUsage !== undefined) {
      orchestrationError.delegationUsage = error.delegationUsage;
    }
    if (error?.executionTrace !== undefined) {
      orchestrationError.executionTrace = error.executionTrace;
    }
    return copyPreExecutionErrorMetadata(orchestrationError, error);
  }

  async function unpublishAndStopDriver(
    owner, driver, serviceId, definition, replicaContext, options, stopState,
  ) {
    const resolved = resolveLifecycleStopOptions(options);
    const onDrainOutcome = (drainOutcome) => {
      stopState.drainOutcome = drainOutcome;
      options?.onDrainOutcome?.(drainOutcome);
    };
    stopState.driver = driver;
    // Make-Before-Break: close local admission and unpublish discovery
    // (REMOVING + endpoint removal) BEFORE draining/terminating workers.
    driver.beginDrain?.(replicaContext);
    stopState.driverBegunDrain = true;
    await owner._projectReplicaState(serviceId, definition, ReplicaStatus.REMOVING);
    await owner._removeEndpoint(serviceId, definition);
    stopState.endpointRemoved = true;
    const driverStopOptions = resolved.explicit ?
      {...resolved.options, onDrainOutcome} : {onDrainOutcome};
    await driver.stop(replicaContext, driverStopOptions);
    stopState.driverStopped = true;
  }

  async function handleStopFailure(
    owner, err,
    {definition, op, operation, replicaContext, runtimeKind, serviceId, start, stopState},
  ) {
    const durationMs = Date.now() - start;
    const cleanupError = await forceCleanupDrainingDriver(stopState, replicaContext);
    if (operation && !(err instanceof OperationJournalError) &&
      !(err instanceof IdempotencyCheckError)) {
      await owner._journalTransition(
        operation, serviceId, runtimeKind, op,
        WASM_OPERATION_STATE.IN_PROGRESS, WASM_OPERATION_STATE.FAILED,
        {message: err.message},
      ).catch(() => {});
    }
    if (!stopState.endpointRemoved) {
      await owner._removeEndpoint(serviceId, definition);
    }
    await owner._projectReplicaState(
      serviceId, definition, RUNTIME_REPLICA_STATUS.FAILED,
      {error_message: err.message},
    );
    owner.emit(LIFECYCLE_EVENT.STOP_FAILURE, {
      runtimeKind, serviceId, durationMs, error: err,
      ...(cleanupError ? {cleanupError} : {}),
    });
    if (err instanceof LifecycleOrchestrationError ||
      err instanceof OperationJournalError ||
      err instanceof IdempotencyCheckError) {
      throw err;
    }
    throw new LifecycleOrchestrationError(op, runtimeKind, serviceId, err.message, {cause: err});
  }

  class ServiceRuntimeLifecycleOperationMethods {
  /**
   * Shut down every registered driver that owns teardown.
   *
   * Node teardown calls this exactly once. The per-replica stop path
   * (journaled, REMOVE_REPLICA-driven) never runs at whole-node
   * shutdown, so each driver that holds live runtime resources gets
   * one best-effort stop-all. Drivers without a shutdown method own
   * no teardown resources (in-process runtimes die with the process)
   * and are skipped by capability check, not by runtime-kind branch.
   * A failing driver is logged and does not block the remaining
   * drivers: teardown must be exhaustive, not fail-fast. Every rejected
   * settlement is then surfaced to the caller, including logging failures.
   *
   * @param {Object} [options] - Optional shutdown context.
   * @param {Object} [options.logger] - Logger for driver failures.
   * @return {Promise<void>}
   */
    async shutdown(options = {}) {
      const logger = options.logger || null;
      const settlements = [];
      for (const kind of this._registry.registeredKinds) {
        const driver = this._registry.getDriver(kind);
        if (typeof driver.shutdown !== LOCAL_STR_FUNCTION) {
          continue;
        }
        try {
          await driver.shutdown();
          settlements.push({status: SHUTDOWN_OUTCOME.FULFILLED});
        } catch (error) {
          settlements.push({status: SHUTDOWN_OUTCOME.REJECTED, reason: error});
          try {
            logger?.warn?.(LOCAL_STR_DRIVER_SHUTDOWN_FAILED, {
              runtimeKind: kind, error: error?.message || String(error),
            });
          } catch (loggingError) {
            settlements.push({status: SHUTDOWN_OUTCOME.REJECTED, reason: loggingError});
          }
        }
      }
      const failures = settlements.filter((result) => result.status === SHUTDOWN_OUTCOME.REJECTED)
        .map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, LOCAL_STR_DRIVER_SHUTDOWN_FAILED);
    }

    /**
   * Prepare runtime artifacts for a service definition.
   *
   * @param {Object} definition - The service definition.
   * @param {Object} context - Preparation context (node info, etc.).
   * @param {Object} [options] - Optional lifecycle options.
   * @param {string} [options.idempotencyKey] - Idempotency key for
   *   deduplication. When provided and a matching operation exists,
   *   returns the original operation identity (Req 11.2).
   * @return {Promise<{status: string, error?: string,
   *   operationId?: string, idempotent?: boolean}>}
   * @throws {LifecycleOrchestrationError} On driver failure.
   */
    async prepare(definition, context, options) {
      const runtimeKind = resolveRuntimeKind(definition);
      const serviceId = resolveServiceId(definition);
      const op = LIFECYCLE_OPERATION.PREPARE;
      const idempotencyKey = lifecycleIdempotencyKey(options);

      if (!runtimeKind) {
        throw new LifecycleOrchestrationError(
          op, LOCAL_STR_NONE, serviceId,
          LOCAL_STR_17O4M,
        );
      }
      this._validateRuntimeDescriptor(
        definition, runtimeKind, op, serviceId,
      );

      if (hasConsensusCreation(definition)) {
        return prepareConsensusBootstrap(this, definition, context);
      }

      this.emit(LIFECYCLE_EVENT.PREPARE_START, {
        runtimeKind, serviceId,
      });
      const start = Date.now();
      let operation = null;

      try {
        operation = await this._journalCreate(
          serviceId, runtimeKind, op,
          definition.tenantId, idempotencyKey,
        );

        // Idempotency hit: return existing operation identity
        if (operation && operation.idempotent &&
            !shouldReconcileIdempotentRuntime(
              this, runtimeKind, definition,
            )) {
          const durationMs = Date.now() - start;
          const result = {
            status: operation.existing.state ??
            WASM_OPERATION_STATE.PENDING,
            operationId: operation.operationId,
            idempotent: true,
          };
          this.emit(LIFECYCLE_EVENT.PREPARE_SUCCESS, {
            runtimeKind, serviceId, durationMs, result,
          });
          return result;
        }

        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.PENDING,
          WASM_OPERATION_STATE.IN_PROGRESS,
        );

        const driver = this._resolveDriver(runtimeKind);
        // The lifecycle owner supplies its registered native_js
        // handler map unless the caller provided one explicitly, so
        // placed replicas resolve their runtime_ref through the
        // production create path.
        const prepareContext =
          context?.handlerMap ?
            context :
            {...context, handlerMap: this._nativeJsHandlerMap};
        const result = await driver.prepare(definition, prepareContext);
        assertDriverPrepareSucceeded(result, runtimeKind, serviceId, op);
        const durationMs = Date.now() - start;

        await this._projectReplicaState(
          serviceId, definition, RUNTIME_REPLICA_STATUS.CREATED,
          {created_at: start},
        );

        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.IN_PROGRESS,
          WASM_OPERATION_STATE.COMPLETED,
          result,
        );

        this.emit(LIFECYCLE_EVENT.PREPARE_SUCCESS, {
          runtimeKind, serviceId, durationMs, result,
        });
        return withIdempotentOperation(result, operation);
      } catch (err) {
        const durationMs = Date.now() - start;
        if (operation && !(err instanceof OperationJournalError) &&
          !(err instanceof IdempotencyCheckError)) {
          await this._journalTransition(
            operation, serviceId, runtimeKind, op,
            WASM_OPERATION_STATE.IN_PROGRESS,
            WASM_OPERATION_STATE.FAILED,
            {message: err.message},
          ).catch(() => {});
        }
        await projectPrepareFailure(this, serviceId, definition, err);
        this.emit(LIFECYCLE_EVENT.PREPARE_FAILURE, {
          runtimeKind, serviceId, durationMs, error: err,
        });
        if (err instanceof LifecycleOrchestrationError ||
          err instanceof OperationJournalError ||
          err instanceof IdempotencyCheckError) {
          throw err;
        }
        throw new LifecycleOrchestrationError(
          op, runtimeKind, serviceId, err.message, {cause: err},
        );
      }
    }

    /**
   * Start a service replica.
   *
   * When the driver returns an endpointIntent in its StartResult,
   * this method validates the intent and emits an
   * ENDPOINT_INTENT_RECEIVED event. The lifecycle owner is the
   * single coordinator for endpoint registration — no driver may
   * write endpoint records directly.
   *
   * If an endpointWriter is configured, the validated intent is
   * written through it (SQL/CDC path) and an ENDPOINT_REGISTERED
   * event is emitted. If the write fails, an
   * ENDPOINT_REGISTRATION_FAILED event is emitted and the error
   * is wrapped in a LifecycleOrchestrationError.
   *
   * Requirements: 8.1, 8.2, 8.3, 11.2
   *
   * @param {Object} replicaContext - Replica execution context.
   *   Must include a service definition with runtime_kind.
   * @param {Object} [options] - Optional lifecycle options.
   * @param {string} [options.idempotencyKey] - Idempotency key for
   *   deduplication (Req 11.2).
   * @return {Promise<{status: string, endpointIntent?: Object,
   *   error?: string, operationId?: string, idempotent?: boolean}>}
   * @throws {LifecycleOrchestrationError} On driver failure.
   * @throws {EndpointIntentError} On invalid endpoint intent.
   */
    async start(replicaContext, options) {
      const definition = replicaContext?.definition ?? replicaContext;
      const runtimeKind = resolveRuntimeKind(definition);
      const serviceId = resolveServiceId(definition);
      const op = LIFECYCLE_OPERATION.START;
      const idempotencyKey = lifecycleIdempotencyKey(options);

      if (!runtimeKind) {
        throw new LifecycleOrchestrationError(
          op, LOCAL_STR_NONE, serviceId,
          LOCAL_STR_VUZ91,
        );
      }
      this._validateRuntimeDescriptor(
        definition, runtimeKind, op, serviceId,
      );

      if (hasConsensusCreation(definition)) {
        return startConsensusBootstrap(this, definition, replicaContext);
      }

      this.emit(LIFECYCLE_EVENT.START_START, {
        runtimeKind, serviceId,
      });
      const start = Date.now();
      let operation = null;
      let causeId = null;
      let driver = null;
      let drainingSuperseded = false;

      try {
        operation = await this._journalCreate(
          serviceId, runtimeKind, op,
          definition.tenantId, idempotencyKey,
        );

        // Idempotency hit: return existing operation identity
        if (operation && operation.idempotent &&
            !shouldReconcileIdempotentRuntime(
              this, runtimeKind, definition,
            )) {
          const durationMs = Date.now() - start;
          const result = {
            status: operation.existing.state ??
            WASM_OPERATION_STATE.PENDING,
            operationId: operation.operationId,
            idempotent: true,
          };
          this.emit(LIFECYCLE_EVENT.START_SUCCESS, {
            runtimeKind, serviceId, durationMs, result,
          });
          return result;
        }

        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.PENDING,
          WASM_OPERATION_STATE.IN_PROGRESS,
        );

        causeId = getOrCreateCauseId(operation?.operationId);

        // Inject service-scoped query executor into replica context
        // so drivers and lifecycle modules can query tables through
        // the standard SQL execution path. A placed replica has its
        // own lifecycle serviceId (`entity-rN`), but routing policy and
        // service_partition_access are owned by the canonical runtime
        // service definition. Attribute queries to that entity id.
        injectServiceQueryExecutor(
          this, definition, serviceId, replicaContext, runtimeKind,
        );

        driver = this._resolveDriver(runtimeKind);
        const result = await driver.start(replicaContext);
        drainingSuperseded = result?.draining === true;
        assertDriverStartSucceeded(result, runtimeKind, serviceId, op);
        const durationMs = Date.now() - start;

        // --- Endpoint intent single-write-path handling ---
        if (result && result.endpointIntent) {
          const validation = validateEndpointIntent(
            result.endpointIntent,
          );
          if (!validation.valid) {
            throw new EndpointIntentError(
              runtimeKind, serviceId, validation.reason,
            );
          }
          this.emit(LIFECYCLE_EVENT.ENDPOINT_INTENT_RECEIVED, {
            runtimeKind, serviceId, endpointIntent: result.endpointIntent,
            causeId,
          });

          if (this._endpointWriter) {
            try {
              await this._endpointWriter(
                serviceId, runtimeKind, result.endpointIntent,
                {causeId},
              );
              this.emit(LIFECYCLE_EVENT.ENDPOINT_REGISTERED, {
                runtimeKind, serviceId,
                endpointIntent: result.endpointIntent,
                causeId,
              });
            } catch (writeErr) {
              this.emit(LIFECYCLE_EVENT.ENDPOINT_REGISTRATION_FAILED, {
                runtimeKind, serviceId, error: writeErr,
                causeId,
              });
              throw new LifecycleOrchestrationError(
                op, runtimeKind, serviceId,
                `endpoint registration failed: ${writeErr.message}`,
                {cause: writeErr},
              );
            }
          }
        }

        await this._projectReplicaState(
          serviceId, definition, RUNTIME_REPLICA_STATUS.ACTIVE, null, {causeId},
        );

        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.IN_PROGRESS,
          WASM_OPERATION_STATE.COMPLETED,
          result,
        );

        this.emit(LIFECYCLE_EVENT.START_SUCCESS, {
          runtimeKind, serviceId, durationMs, result,
        });
        return withIdempotentOperation(result, operation);
      } catch (err) {
        const durationMs = Date.now() - start;
        await forceStopFailedStartDriver(driver, replicaContext, drainingSuperseded);
        if (operation && !(err instanceof OperationJournalError) &&
          !(err instanceof IdempotencyCheckError)) {
          await this._journalTransition(
            operation, serviceId, runtimeKind, op,
            WASM_OPERATION_STATE.IN_PROGRESS,
            WASM_OPERATION_STATE.FAILED,
            {message: err.message},
          ).catch(() => {});
        }
        await projectFailedStartState(
          this, serviceId, definition, err, causeId, operation, drainingSuperseded,
        );
        this.emit(LIFECYCLE_EVENT.START_FAILURE, {
          runtimeKind, serviceId, durationMs, error: err,
        });
        if (err instanceof LifecycleOrchestrationError ||
          err instanceof EndpointIntentError ||
          err instanceof OperationJournalError ||
          err instanceof IdempotencyCheckError) {
          throw err;
        }
        throw new LifecycleOrchestrationError(
          op, runtimeKind, serviceId, err.message, {cause: err},
        );
      }
    }

    /**
   * Stop a service replica.
   *
   * @param {Object} replicaContext - Replica execution context.
   * @param {Object} [options] - Optional lifecycle options.
   * @param {string} [options.idempotencyKey] - Idempotency key for
   *   deduplication (Req 11.2).
   * @return {Promise<void|{operationId: string, idempotent: true}>}
   * @throws {LifecycleOrchestrationError} On driver failure.
   */
    async stop(replicaContext, options) {
      const definition = replicaContext?.definition ?? replicaContext;
      const runtimeKind = resolveRuntimeKind(definition);
      const serviceId = resolveServiceId(definition);
      const op = LIFECYCLE_OPERATION.STOP;
      const idempotencyKey = lifecycleIdempotencyKey(options);

      if (!runtimeKind) {
        throw new LifecycleOrchestrationError(op, LOCAL_STR_NONE, serviceId, LOCAL_STR_VUZ91);
      }
      this._validateRuntimeDescriptor(definition, runtimeKind, op, serviceId);
      if (hasConsensusCreation(definition)) {
        return retireConsensusBootstrap(this, definition, replicaContext);
      }
      this.emit(LIFECYCLE_EVENT.STOP_START, {runtimeKind, serviceId});
      const start = Date.now();
      let operation = null;
      const stopState = {
        drainOutcome: null, driver: null,
        driverBegunDrain: false, driverStopped: false, endpointRemoved: false,
      };

      try {
        operation = await this._journalCreate(
          serviceId, runtimeKind, op, definition.tenantId, idempotencyKey,
        );

        // Idempotency hit: return existing operation identity
        if (operation && operation.idempotent) {
          const durationMs = Date.now() - start;
          this.emit(LIFECYCLE_EVENT.STOP_SUCCESS, {runtimeKind, serviceId, durationMs});
          return {operationId: operation.operationId, idempotent: true};
        }

        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.PENDING,
          WASM_OPERATION_STATE.IN_PROGRESS,
        );

        const driver = this._resolveDriver(runtimeKind);
        await unpublishAndStopDriver(
          this, driver, serviceId, definition, replicaContext, options, stopState,
        );
        const durationMs = Date.now() - start;
        await this._journalTransition(
          operation, serviceId, runtimeKind, op,
          WASM_OPERATION_STATE.IN_PROGRESS, WASM_OPERATION_STATE.COMPLETED,
          stopState.drainOutcome ? {drainOutcome: stopState.drainOutcome} : undefined,
        );
        await this._projectReplicaState(serviceId, definition, RUNTIME_REPLICA_STATUS.STOPPED);
        this.emit(LIFECYCLE_EVENT.STOP_SUCCESS, {
          runtimeKind,
          serviceId,
          durationMs,
          ...(stopState.drainOutcome ? {drainOutcome: stopState.drainOutcome} : {}),
        });
      } catch (err) {
        await handleStopFailure(this, err, {
          definition, op, operation, replicaContext, runtimeKind, serviceId, start, stopState,
        });
      }
    }

    /**
     * The local half of one inventoried bound creation through its driver
     * (design RECOVERY-DESIGN-20261017 R1-A): no journal, no effect.
     * @param {Object} owned - {consensusCreation: {intent, token, opening}}.
     * @return {Promise<{outcome: string}>}
     */
    async inspectRetainedCreation(owned) {
      return inspectConsensusBootstrap(this, owned);
    }

    /** Consume one synchronous physical-owner observation. */
    observeCurrentCreation(owned) {
      return observeCurrentConsensusCreation(this, owned);
    }

    /**
   * Check health of a service replica.
   *
   * @param {Object} replicaContext - Replica execution context.
   * @return {Promise<{status: string, detail?: string}>}
   * @throws {LifecycleOrchestrationError} On driver failure.
   */
    async health(replicaContext, options) {
      const definition = replicaContext?.definition ?? replicaContext;
      const runtimeKind = resolveRuntimeKind(definition);
      const serviceId = resolveServiceId(definition);
      const op = LIFECYCLE_OPERATION.HEALTH;

      if (!runtimeKind) {
        throw new LifecycleOrchestrationError(
          op, LOCAL_STR_NONE, serviceId,
          LOCAL_STR_VUZ91,
        );
      }
      this._validateRuntimeDescriptor(
        definition, runtimeKind, op, serviceId,
      );

      this.emit(LIFECYCLE_EVENT.HEALTH_CHECK, {
        runtimeKind, serviceId,
      });
      const start = Date.now();

      try {
        const driver = this._resolveDriver(runtimeKind);
        const result = options === undefined ?
          await driver.health(replicaContext) :
          await driver.health(replicaContext, options);
        const durationMs = Date.now() - start;
        this.emit(LIFECYCLE_EVENT.HEALTH_RESULT, {
          runtimeKind, serviceId, durationMs, result,
        });
        return result;
      } catch (err) {
        const durationMs = Date.now() - start;
        this.emit(LIFECYCLE_EVENT.HEALTH_RESULT, {
          runtimeKind, serviceId, durationMs, error: err,
        });
        if (err instanceof LifecycleOrchestrationError) {
          throw err;
        }
        throw new LifecycleOrchestrationError(
          op, runtimeKind, serviceId, err.message, {cause: err},
        );
      }
    }

    async invoke(replicaContext, invocation) {
      const definition = replicaContext?.definition ?? replicaContext;
      const runtimeKind = resolveRuntimeKind(definition);
      const serviceId = resolveServiceId(definition);
      const operation = RUNTIME_INVOKE_OPERATION;
      if (!runtimeKind) {
        throw new LifecycleOrchestrationError(
          operation,
          LOCAL_STR_NONE,
          serviceId,
          LOCAL_STR_VUZ91,
        );
      }
      this._validateRuntimeDescriptor(
        definition,
        runtimeKind,
        operation,
        serviceId,
      );
      try {
        injectServiceQueryExecutor(
          this,
          definition,
          serviceId,
          replicaContext,
          runtimeKind,
        );
        const driver = this._resolveDriver(runtimeKind);
        if (typeof driver.invoke !== 'function') {
          throw new Error(RUNTIME_DRIVER_INVOKE_UNSUPPORTED);
        }
        const invokeDriver = () => driver.invoke(replicaContext, invocation);
        if (invocation?.invocationId && invocation?.durableFence !== false) {
          const invokeFencedDriver = async (invocationControl = null) => {
            try {
              const driverInvocation = invocationControl ?
                {
                  ...invocation,
                  onPreExecutionAbortSettled:
                    invocationControl.onPreExecutionAbortSettled,
                  signal: invocationControl.signal,
                } :
                invocation;
              return await driver.invoke(replicaContext, driverInvocation);
            } catch (error) {
              throw translateRequestCellDrainFailure(error).error;
            }
          };
          return await invokeWithDurableFence(
            this, definition, serviceId, invocation, invokeFencedDriver,
          );
        }
        return await invokeDriver();
      } catch (error) {
        if (error?.preserveReplicaState !== true) {
          await this._projectReplicaState(
            serviceId,
            definition,
            RUNTIME_REPLICA_STATUS.FAILED,
            {error_message: error.message},
          );
        }
        throw wrapInvokeOrchestrationError(
          error, operation, runtimeKind, serviceId,
        );
      }
    }

    cancelInvocation(tenantId, invocationId) {
      return cancelInvocation(this, tenantId, invocationId);
    }
  }

  const descriptors = Object.getOwnPropertyDescriptors(
    ServiceRuntimeLifecycleOperationMethods.prototype,
  );
  delete descriptors.constructor;
  return descriptors;
}

export {createServiceRuntimeLifecycleOperationMethods};

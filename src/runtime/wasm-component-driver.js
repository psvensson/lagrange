import {hasConsensusCreation, CONSENSUS_BOOTSTRAP} from
  '../service/service-consensus-bootstrap.js';
/**
 * Wasm_Component_Driver — runtime driver for WASM component
 * workloads running inside replicated service runtime.
 *
 * Wraps the existing WasmServiceLifecycle in the RuntimeDriver
 * contract without introducing a second lifecycle owner. The
 * driver delegates to WasmServiceLifecycle for actual replica
 * management when provided via context.
 *
 * Contract rules:
 *   1. No driver writes system metadata directly.
 *   2. All driver failures return typed errors.
 *   3. Driver lifecycle calls are idempotent where possible.
 *   4. WasmServiceLifecycle is NOT imported directly — it is
 *      accepted via context to avoid circular dependencies.
 *
 * Requirements: 3.2, 3.3, 3.5
 *
 * @module runtime/wasm-component-driver
 */
import {RUNTIME_KIND, RUNTIME_FIELD} from '../constants/runtime.js';
import {FIELD} from '../constants/fields.js';
import {CancellationToken} from '../query/cancellation-token.js';
import {
  RuntimeDriver,
  PREPARE_STATUS,
  START_STATUS,
  HEALTH_STATUS,
  HEALTH_CHECK_MODE,
} from './runtime-driver.js';
import {DriverValidationError, DriverLifecycleError} from './runtime-driver-errors.js';
import {
  bindRequestCellArtifact,
  createPreparedPayloadLookup,
  isRequestCellDefinition,
  projectRequestCellRuntime,
} from './request-cell-runtime-contract.js';
import {
  invokeCallCell,
  isCallCell,
} from './call-cell-driver-invoke.js';
import {
  assertRequestCallBridge,
  assertRequestInvocationNotAborted,
  attachExecutionTraceToError,
  buildRequestCellComponentInvokeOptions,
  completeRequestCallSafely,
  resolveRequestCallBridgeCompletion,
} from './request-cell-bridge-delegate.js';
import {
  readRequestCellContexts,
  writeRequestCellEffects,
} from './request-cell-component-context-owner.js';
import {WasiComponentCellRuntime} from
  './wasi-component-cell-runtime.js';
import {createDriverPreExecutionError} from './wasi-component-cell-drain.js';
import {
  assertComponentRuntimeContract, createWasmComponentDriverShutdownMethods,
  finalizeFailedRequestCellStart, isDriverServiceDraining,
  markDrainingStartResult, stopDriverRequestCell,
} from './wasm-component-driver-shutdown-methods.js';
import {WASM_COMPONENT_ERROR, DRIVER_ACTION, DRIVER_SEPARATOR, buildDriverStatusResult} from
  './wasm-component-driver-vocabulary.js';
import {startBoundReplica, retireBoundReplica, markBoundServicesRowPresent,
  inspectBoundRetainedCreation, observeBoundCurrentCreation, prepareBoundReplica} from
  './wasm-component-driver-consensus.js';

// --- Driver-specific constants ---

const DRIVER_FIELD = Object.freeze({
  PREPARE_CAUSE: 'cause', // the typed load failure of a FAILED prepare result
  SERVICE_ID: 'serviceId',
  TENANT_ID: 'tenantId',
});

const DRIVER_ENDPOINT_DEFAULT = Object.freeze({
  HOST: 'localhost',
  PROTOCOL: 'ws',
});

const DRIVER_LENGTH = Object.freeze({
  EMPTY: 0,
});
const RUNTIME_ACCESS = Object.freeze({
  DENIED_CODE: 'RUNTIME_ACCESS_DENIED',
  RESOLVED_STATUS: 'resolved',
});
const CELL_WORLD = Object.freeze({
  CALL: 'call-cell',
});

function runtimeCellFor(requestCell) {
  return isCallCell(requestCell) ?
    Object.freeze({...requestCell, world: CELL_WORLD.CALL}) :
    requestCell;
}

function buildDriverServiceScopedError(baseMessage, serviceId) {
  return `${baseMessage}${DRIVER_SEPARATOR.DETAIL}'${serviceId}'`;
}

function buildValidationFailureError(baseMessage, errors) {
  return `${baseMessage}${DRIVER_SEPARATOR.DETAIL}` +
    `${errors.join(DRIVER_SEPARATOR.ERROR_LIST)}`;
}

function resolvePreparePolicyFailure(context, definition) {
  const policies = [
    {
      error: WASM_COMPONENT_ERROR.VALIDATION_PIPELINE_FAILED,
      execute: context?.validationPipeline,
      success: 'valid',
    },
    {
      error: WASM_COMPONENT_ERROR.DEPENDENCY_RESOLUTION_FAILED,
      execute: context?.dependencyResolver,
      success: 'resolved',
    },
    {
      error: WASM_COMPONENT_ERROR.LOCK_VALIDATION_FAILED,
      execute: context?.lockValidator,
      success: 'valid',
    },
  ];
  const policy = policies.find((candidate) =>
    typeof candidate.execute === 'function');
  if (!policy) return undefined;
  const result = policy.execute.call(context, definition);
  return result[policy.success] ?
    undefined :
    buildValidationFailureError(policy.error, result.errors || []);
}

function resolveDriverServiceId(value) {
  return value?.[DRIVER_FIELD.SERVICE_ID];
}

function resolveDriverTenantId(value) {
  return value?.[DRIVER_FIELD.TENANT_ID];
}

async function resolveRuntimeAccessTables(replicaContext) {
  const resolver = replicaContext?.queryExecutor?.getRuntimeAccessPolicy;
  if (typeof resolver !== 'function') {
    const error = new Error(WASM_COMPONENT_ERROR.RUNTIME_ACCESS_POLICY_DENIED);
    error.code = RUNTIME_ACCESS.DENIED_CODE;
    throw error;
  }
  const resolved = await resolver();
  if (resolved?.status !== RUNTIME_ACCESS.RESOLVED_STATUS ||
      !Array.isArray(resolved?.policy?.tables)) {
    const error = new Error(
      `${WASM_COMPONENT_ERROR.RUNTIME_ACCESS_POLICY_DENIED}` +
      `${resolved?.reason ? `${DRIVER_SEPARATOR.DETAIL}${resolved.reason}` : ''}`,
    );
    error.code = RUNTIME_ACCESS.DENIED_CODE;
    throw error;
  }
  return resolved.policy.tables;
}

/**
 * Wasm_Component_Driver — delegates to WasmServiceLifecycle
 * for actual WASM replica management while conforming to the
 * unified RuntimeDriver contract.
 *
 * @extends RuntimeDriver
 */
class WasmComponentDriver extends RuntimeDriver {
  constructor(options = {}) {
    super(RUNTIME_KIND.WASM_COMPONENT);

    /**
     * Prepared service definitions keyed by serviceId.
     * @type {Map<string, Object>}
     * @private
     */
    this._prepared = new Map();

    /**
     * Running service IDs.
     * @type {Set<string>}
     * @private
     */
    this._running = new Set();

    /**
     * The WasmServiceLifecycle of each service whose consensus replica
     * this driver created.
     * @type {Map<string, Object>}
     * @private
     */
    this._lifecycles = new Map();

    // The runtime composition root's lifecycle: it alone creates consensus
    // replicas, on the storage its data directory owns. A prepare context
    // cannot supply another.
    this._wasmServiceLifecycle = options.wasmServiceLifecycle || null;

    this._artifactLoader = options.artifactLoader || null;
    this._componentRuntime = assertComponentRuntimeContract(
      options.componentRuntime === undefined ?
        new WasiComponentCellRuntime() : options.componentRuntime,
    );
    this._requestCells = new Map();
    this._replicaContexts = new Map();
    this._draining = new Set();
    this._inFlightStops = new Map();
    this._serviceGenerations = new Map();
    this._requestCallBridge = null;
    this._completeRequestCallInvocation = null;
  }

  #advanceServiceGeneration(serviceId) {
    const next = (this._serviceGenerations.get(serviceId) ?? 0) + 1;
    this._serviceGenerations.set(serviceId, next);
    return next;
  }

  #clearRequestCellState(serviceId) {
    this._running.delete(serviceId);
    this._draining.delete(serviceId);
    this._prepared.delete(serviceId);
    this._requestCells.delete(serviceId);
    this._replicaContexts.delete(serviceId);
  }

  beginDrain(replicaContext) {
    const serviceId = resolveDriverServiceId(replicaContext);
    if (!serviceId || !this._requestCells.has(serviceId)) return;
    this._draining.add(serviceId);
    this._componentRuntime.beginDrain(serviceId);
  }

  setArtifactLoader(loader) {
    if (typeof loader !== 'function') {
      throw new TypeError(WASM_COMPONENT_ERROR.ARTIFACT_LOADER_REQUIRED);
    }
    this._artifactLoader = loader;
  }

  setRequestCallBridge(bridgeInvoke, lifecycle = null) {
    this._requestCallBridge = assertRequestCallBridge(bridgeInvoke);
    this._completeRequestCallInvocation =
      resolveRequestCallBridgeCompletion(bridgeInvoke, lifecycle);
  }

  requiresRuntimeReconciliation(definition) {
    return isRequestCellDefinition(definition);
  }

  /**
   * Validate a service definition's runtime descriptor for
   * wasm_component runtime kind.
   *
   * Checks:
   *   - definition is present
   *   - runtime_ref is a non-empty string
   *
   * @param {Object} definition - The service definition.
   * @return {{valid: boolean, errors?: string[]}}
   */
  validateDescriptor(definition) {
    const errors = [];

    if (!definition || typeof definition !== 'object') {
      errors.push(WASM_COMPONENT_ERROR.DEFINITION_REQUIRED);
      return {valid: false, errors};
    }

    const ref = definition[RUNTIME_FIELD.RUNTIME_REF] ??
      definition.runtimeRef;

    if (ref === undefined || ref === null) {
      errors.push(WASM_COMPONENT_ERROR.REF_REQUIRED);
    } else if (typeof ref !== 'string') {
      errors.push(WASM_COMPONENT_ERROR.REF_MUST_BE_STRING);
    } else if (ref.trim().length === DRIVER_LENGTH.EMPTY) {
      errors.push(WASM_COMPONENT_ERROR.REF_EMPTY);
    }

    if (errors.length > DRIVER_LENGTH.EMPTY) {
      return {valid: false, errors};
    }
    return {valid: true};
  }

  /**
   * Prepare runtime artifacts for a wasm_component service.
   *
   * Delegates to the composition root's WasmServiceLifecycle,
   * when one is wired, to create the placed consensus replica.
   *
   * Bound re-entry preserves the captured original instance, not a new definition.
   * @param {Object} definition - The service definition.
   * @param {Object} context - Optional prepare context.
   * @return {Promise<{status: string, error?: string}>}
   */
  async prepare(definition, context) {
    const validation = this.validateDescriptor(definition);
    if (!validation.valid) {
      throw new DriverValidationError(
        this.kind, validation.errors,
      );
    }

    const preparePolicyFailure = resolvePreparePolicyFailure(
      context,
      definition,
    );
    if (preparePolicyFailure) {
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED,
        preparePolicyFailure,
      );
    }

    const serviceId = resolveDriverServiceId(definition);

    if (hasConsensusCreation(definition)) {
      if (isRequestCellDefinition(definition) || this._requestCells.has(serviceId)) {
        return buildDriverStatusResult(
          PREPARE_STATUS.FAILED, CONSENSUS_BOOTSTRAP.CONTEXT_REQUIRED);
      }
      return this.#prepareConsensusReplica(definition, serviceId, context);
    } else if (hasConsensusCreation(this._prepared.get(serviceId))) {
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED, CONSENSUS_BOOTSTRAP.CONTEXT_REQUIRED);
    } else if (isRequestCellDefinition(definition)) {
      return this.#prepareRequestCell(definition, serviceId);
    } else {
      return this.#prepareConsensusReplica(definition, serviceId, context);
    }
  }

  async #prepareRequestCell(definition, serviceId) {
    if (!this._artifactLoader) {
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED,
        WASM_COMPONENT_ERROR.ARTIFACT_LOADER_REQUIRED,
      );
    }
    const generation = this.#advanceServiceGeneration(serviceId);
    try {
      const runtime = projectRequestCellRuntime(definition);
      const artifact = await this._artifactLoader(runtime, {
        findPreparedBytes: createPreparedPayloadLookup(this._requestCells),
      });
      if (this._serviceGenerations.get(serviceId) !== generation) {
        throw new Error(WASM_COMPONENT_ERROR.NOT_PREPARED);
      }
      const cell = bindRequestCellArtifact(runtime, artifact);
      const existing = this._requestCells.get(serviceId);
      if (existing &&
          (existing.bindingDigest !== cell.bindingDigest ||
           existing.payloadDigest !== cell.payloadDigest)) {
        await this._componentRuntime.stop(serviceId);
        if (this._serviceGenerations.get(serviceId) === generation) {
          this._running.delete(serviceId);
        }
      }
      if (this._serviceGenerations.get(serviceId) !== generation) {
        throw new Error(WASM_COMPONENT_ERROR.NOT_PREPARED);
      }
      this._draining.delete(serviceId);
      this._requestCells.set(serviceId, cell);
      this._prepared.set(serviceId, definition);
      // Trigger the node's single-flight derivation now; start awaits the
      // same named outcome, so a refusal surfaces typed at start.
      void this._componentRuntime.prepareComponent(runtimeCellFor(cell));
      return {status: PREPARE_STATUS.READY};
    } catch (cause) {
      if (this._serviceGenerations.get(serviceId) === generation) {
        this._componentRuntime.releaseComponent(serviceId);
        await this._componentRuntime.stop(serviceId, {force: true});
        if (this._serviceGenerations.get(serviceId) === generation) {
          this.#clearRequestCellState(serviceId);
        }
      }
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED,
        `${cause.code || WASM_COMPONENT_ERROR.CREATE_REPLICA_FAILED}` +
          `${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
        DRIVER_FIELD.PREPARE_CAUSE, cause,
      );
    }
  }

  #prepareConsensusReplica(definition, serviceId, context) {
    const lifecycle = this._wasmServiceLifecycle;
    if (!lifecycle) {
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED,
        WASM_COMPONENT_ERROR.CONSENSUS_LIFECYCLE_REQUIRED,
      );
    }
    if (hasConsensusCreation(definition)) {
      return prepareBoundReplica(this, lifecycle, definition, serviceId, context);
    }
    try {
      lifecycle.createReplica(definition, {
        replicaId: definition[FIELD.REPLICA_ID],
        replicaIds: definition[FIELD.REPLICA_IDS],
      });
    } catch (cause) {
      return buildDriverStatusResult(
        PREPARE_STATUS.FAILED,
        `${cause.code || WASM_COMPONENT_ERROR.CREATE_REPLICA_FAILED}` +
          `${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
      );
    }
    this._lifecycles.set(serviceId, lifecycle);
    this._prepared.set(serviceId, definition);
    return {status: PREPARE_STATUS.READY};
  }

  /**
   * Start a wasm_component service replica.
   *
   * A request Cell starts on its Component runtime; a consensus replica
   * starts through the WasmServiceLifecycle that prepared it, which opens
   * its raft-rs consensus. Returns an endpoint intent if the lifecycle
   * returns port and endpoint information.
   *
   * Idempotent: starting an already-running replica is a no-op.
   *
   * @param {Object} replicaContext - Must include {serviceId}.
   * @return {Promise<{status: string, endpointIntent?: Object,
   *   error?: string}>}
   */
  async start(replicaContext) {
    if (!replicaContext ||
        typeof replicaContext !== 'object') {
      throw new DriverLifecycleError(
        this.kind, DRIVER_ACTION.START,
        WASM_COMPONENT_ERROR.REPLICA_CONTEXT_REQUIRED,
      );
    }

    const serviceId = resolveDriverServiceId(replicaContext);
    if (!serviceId) {
      throw new DriverLifecycleError(
        this.kind, DRIVER_ACTION.START,
        WASM_COMPONENT_ERROR.SERVICE_ID_REQUIRED,
      );
    }

    if (!this._prepared.has(serviceId)) {
      return markDrainingStartResult(this, serviceId, buildDriverStatusResult(
        START_STATUS.FAILED,
        buildDriverServiceScopedError(WASM_COMPONENT_ERROR.NOT_PREPARED, serviceId),
      ));
    }

    const bound = hasConsensusCreation(this._prepared.get(serviceId));
    const incomingBound = hasConsensusCreation(replicaContext.definition ?? replicaContext);
    const requestCell = this._requestCells.get(serviceId);
    if (bound !== incomingBound || (bound && requestCell)) {
      return {status: START_STATUS.FAILED, error: CONSENSUS_BOOTSTRAP.CONTEXT_REQUIRED};
    }
    if (requestCell) {
      return this.#startRequestCell(
        requestCell,
        replicaContext,
        serviceId,
      );
    }

    const lifecycle = this._lifecycles.get(serviceId);
    if (!lifecycle) {
      return buildDriverStatusResult(
        START_STATUS.FAILED,
        WASM_COMPONENT_ERROR.CONSENSUS_LIFECYCLE_REQUIRED,
      );
    }
    return this.#startConsensusReplica(
      lifecycle,
      replicaContext,
      serviceId,
    );
  }

  async #startRequestCell(requestCell, replicaContext, serviceId) {
    const generation = this._serviceGenerations.get(serviceId);
    try {
      if (isDriverServiceDraining(this, serviceId)) {
        throw new Error(WASM_COMPONENT_ERROR.NOT_STARTED);
      }
      await this._componentRuntime.start(runtimeCellFor(requestCell));
      if (this._serviceGenerations.get(serviceId) !== generation ||
          this._requestCells.get(serviceId) !== requestCell ||
          !await this._componentRuntime.health(serviceId, {mode: HEALTH_CHECK_MODE.ADMISSION}) ||
          this._serviceGenerations.get(serviceId) !== generation ||
          isDriverServiceDraining(this, serviceId)) {
        throw new Error(WASM_COMPONENT_ERROR.NOT_STARTED);
      }
      this._draining.delete(serviceId);
      this._replicaContexts.set(serviceId, replicaContext);
      this._running.add(serviceId);
      return {status: START_STATUS.RUNNING};
    } catch (cause) {
      const detail = `${cause.code || WASM_COMPONENT_ERROR.COMPONENT_START_FAILED}` +
        `${DRIVER_SEPARATOR.DETAIL}${cause.message}`;
      return finalizeFailedRequestCellStart(
        this, serviceId, generation, buildDriverStatusResult(START_STATUS.FAILED, detail),
      );
    }
  }

  async #startConsensusReplica(lifecycle, replicaContext, serviceId) {
    if (hasConsensusCreation(this._prepared.get(serviceId))) {
      return startBoundReplica(this, lifecycle, replicaContext, serviceId);
    }
    try {
      const startResult = await lifecycle.startReplica(serviceId, replicaContext.startOptions);
      return this.#projectConsensusStartResult(
        startResult,
        replicaContext,
        serviceId,
      );
    } catch (cause) {
      return buildDriverStatusResult(
        START_STATUS.FAILED,
        `${WASM_COMPONENT_ERROR.START_REPLICA_FAILED}` +
          `${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
      );
    }
  }

  #projectConsensusStartResult(startResult, replicaContext, serviceId) {
    if (!startResult) {
      return buildDriverStatusResult(
        START_STATUS.FAILED,
        WASM_COMPONENT_ERROR.START_REPLICA_NO_RESULT,
      );
    }
    if (startResult.started === false) {
      const result = buildDriverStatusResult(
        START_STATUS.FAILED,
        `${WASM_COMPONENT_ERROR.START_REPLICA_FAILED}` +
          `${DRIVER_SEPARATOR.DETAIL}` +
          `${startResult.error ||
            WASM_COMPONENT_ERROR.UNKNOWN_LIFECYCLE_FAILURE}`,
      );
      if (startResult.diagnostic) result.diagnostic = startResult.diagnostic;
      return result;
    }
    this._running.add(serviceId);
    const result = {status: START_STATUS.RUNNING};
    if (startResult.port) {
      result.endpointIntent = {
        host: replicaContext.endpointHost ??
          replicaContext.address ??
          DRIVER_ENDPOINT_DEFAULT.HOST,
        port: startResult.port,
        protocol: replicaContext.endpointProtocol ??
          DRIVER_ENDPOINT_DEFAULT.PROTOCOL,
      };
    }
    return result;
  }

  /**
   * Enable role/leader services-row publication for a bound replica whose
   * row the runtime projected, by its exact retained token (design RV3.4).
   * @param {string} serviceId
   * @param {string} serviceType - The projected row's service_type.
   * @param {Object} consensusResourceToken
   * @return {{outcome: string}}
   */
  markServicesRowPresent(serviceId, serviceType, consensusResourceToken) {
    return markBoundServicesRowPresent(this, serviceId, serviceType, consensusResourceToken);
  }

  /**
   * The local half of one inventoried bound creation (design
   * RECOVERY-DESIGN-20261017 R1-A): read by path, no physical effect.
   * @param {Object} owned - {consensusCreation: {intent, token, opening}}.
   * @return {{outcome: string}}
   */
  inspectRetainedCreation(owned) {
    return inspectBoundRetainedCreation(this, owned);
  }

  /** Synchronous physical observation, independent of prepared bookkeeping. */
  observeCurrentCreation(owned) {
    return observeBoundCurrentCreation(this, owned);
  }

  /**
   * Stop a wasm_component service replica.
   *
   * Optionally delegates to WasmServiceLifecycle.stopReplica
   * when a lifecycle instance was provided during prepare.
   * Idempotent: stopping an already-stopped replica is a no-op.
   *
   * @param {Object} replicaContext - Must include {serviceId}.
   * @return {Promise<void>}
   */
  async stop(replicaContext, options = {}) {
    if (!replicaContext || typeof replicaContext !== 'object') {
      throw new DriverLifecycleError(
        this.kind, DRIVER_ACTION.STOP, WASM_COMPONENT_ERROR.REPLICA_CONTEXT_REQUIRED,
      );
    }
    const serviceId = resolveDriverServiceId(replicaContext);
    if (!serviceId) {
      throw new DriverLifecycleError(
        this.kind, DRIVER_ACTION.STOP, WASM_COMPONENT_ERROR.SERVICE_ID_REQUIRED,
      );
    }
    // A creation-bound stop retires its exact retained resource (D7'/N4).
    if (hasConsensusCreation(replicaContext.definition ?? replicaContext)) {
      return retireBoundReplica(this, replicaContext, serviceId);
    }
    const lifecycle = this._lifecycles.get(serviceId);
    if (lifecycle) {
      try {
        await lifecycle.stopReplica(serviceId);
      } catch (cause) {
        throw new DriverLifecycleError(
          this.kind, DRIVER_ACTION.STOP,
          `${WASM_COMPONENT_ERROR.STOP_REPLICA_FAILED}${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
          {cause},
        );
      }
      this._lifecycles.delete(serviceId);
      this.#clearRequestCellState(serviceId);
      return;
    }
    await stopDriverRequestCell(this, serviceId, options, {
      advanceGeneration: (id) => this.#advanceServiceGeneration(id),
      clearRequestCellState: (id) => this.#clearRequestCellState(id),
    });
  }

  async #probeRunningHealth(serviceId, options) {
    const requestCell = this._requestCells.get(serviceId);
    const lifecycle = this._lifecycles.get(serviceId);
    const replica = requestCell ?
      await this._componentRuntime.health(serviceId, options) :
      lifecycle ? lifecycle.getReplica(serviceId) : true;
    if (!replica) this._running.delete(serviceId);
    return replica ? {status: HEALTH_STATUS.HEALTHY} : {
      status: HEALTH_STATUS.UNHEALTHY,
      detail: buildDriverServiceScopedError(WASM_COMPONENT_ERROR.NOT_STARTED, serviceId),
    };
  }

  /**
   * Check health of a wasm_component service replica.
   * @param {Object} replicaContext - Must include {serviceId}.
   * @param {Object} [options] - Optional health check options ({mode}).
   * @return {Promise<{status: string, detail?: string}>}
   */
  async health(replicaContext, options) {
    let result;
    const serviceId = replicaContext && typeof replicaContext === 'object' ?
      resolveDriverServiceId(replicaContext) : null;
    if (!replicaContext || typeof replicaContext !== 'object') {
      result = {
        status: HEALTH_STATUS.UNKNOWN,
        detail: WASM_COMPONENT_ERROR.REPLICA_CONTEXT_REQUIRED,
      };
    } else if (!serviceId) {
      result = {status: HEALTH_STATUS.UNKNOWN, detail: WASM_COMPONENT_ERROR.SERVICE_ID_REQUIRED};
    } else if (!this._prepared.has(serviceId)) {
      result = {
        status: HEALTH_STATUS.UNHEALTHY,
        detail: buildDriverServiceScopedError(WASM_COMPONENT_ERROR.NOT_PREPARED, serviceId),
      };
    } else if (!this._running.has(serviceId) || this._draining.has(serviceId)) {
      result = {
        status: HEALTH_STATUS.UNHEALTHY,
        detail: buildDriverServiceScopedError(WASM_COMPONENT_ERROR.NOT_STARTED, serviceId),
      };
    } else {
      result = await this.#probeRunningHealth(serviceId, options);
    }
    return result;
  }

  #requireInvocableCell(serviceId) {
    const cell = this._requestCells.get(serviceId);
    const draining = this._draining.has(serviceId);
    if (!cell || draining) {
      throw createDriverPreExecutionError(
        DriverLifecycleError, this.kind, DRIVER_ACTION.INVOKE,
        WASM_COMPONENT_ERROR.NOT_STARTED, draining,
      );
    }
    return cell;
  }

  async invoke(replicaContext, invocation = {}) {
    const serviceId = resolveDriverServiceId(replicaContext);
    const cell = this.#requireInvocableCell(serviceId);
    const currentContext = {
      ...this._replicaContexts.get(serviceId),
      ...replicaContext,
    };
    const tenantId = resolveDriverTenantId(currentContext);
    const cancellationToken = new CancellationToken();
    const callCellMode = isCallCell(cell);
    let outcome;
    try {
      const tables = callCellMode ? [] : await resolveRuntimeAccessTables(currentContext);
      if (callCellMode) {
        return await this.#invokeCallCell(
          cell, invocation, serviceId, currentContext, cancellationToken);
      }
      this.#requireInvocableCell(serviceId);
      assertRequestInvocationNotAborted(invocation);
      outcome = await this._componentRuntime.invoke(
        serviceId, invocation.args || [],
        (wallBudget) => readRequestCellContexts({
          cancellationToken, cell, replicaContext: currentContext,
          serviceId, tables, tenantId, wallBudget,
        }),
        (effects, wallBudget) => writeRequestCellEffects({
          cancellationToken, effects, replicaContext: currentContext,
          serviceId, tables, tenantId, wallBudget,
        }),
        (reason) => cancellationToken.cancel(reason),
        buildRequestCellComponentInvokeOptions(
          this._requestCallBridge, currentContext, invocation, tables,
        ),
      );
    } catch (cause) {
      if (!callCellMode) {
        completeRequestCallSafely(
          this._completeRequestCallInvocation, invocation, true, cause,
        );
      }
      if (cause?.preserveReplicaState === true || cause instanceof DriverLifecycleError) {
        throw cause;
      }
      if (!this._draining.has(serviceId)) {
        await this._componentRuntime.stop(serviceId, {force: true});
        this._running.delete(serviceId);
      }
      throw attachExecutionTraceToError(
        new DriverLifecycleError(
          this.kind, DRIVER_ACTION.INVOKE,
          `${cause.code || WASM_COMPONENT_ERROR.COMPONENT_INVOKE_FAILED}${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
          {cause},
        ), cause,
      );
    }
    completeRequestCallSafely(
      this._completeRequestCallInvocation, invocation, false);
    return outcome;
  }

  async #invokeCallCell(cell, invocation, serviceId, replicaContext, token) {
    return invokeCallCell({
      cell,
      completeInvocation: this._completeRequestCallInvocation,
      invokeComponent: (id, args, read, write, options) =>
        this._componentRuntime.invoke(
          id, args, read, write, (r) => token.cancel(r), options),
      replicaContext,
      requestCallBridge: this._requestCallBridge,
      stopComponent: (id) => (this._draining.has(id) ?
        Promise.resolve() :
        this._componentRuntime.stop(id, {force: true})),
      failLifecycle: (cause) => {
        if (!this._draining.has(serviceId)) {
          this._running.delete(serviceId);
        }
        const error = new DriverLifecycleError(
          this.kind, DRIVER_ACTION.INVOKE,
          `${cause.code || WASM_COMPONENT_ERROR.CALL_COMPONENT_INVOKE_FAILED}` +
            `${DRIVER_SEPARATOR.DETAIL}${cause.message}`,
          {cause},
        );
        if (cause?.delegationUsage !== undefined) error.delegationUsage = cause.delegationUsage;
        if (cause?.executionTrace !== undefined) error.executionTrace = cause.executionTrace;
        throw error;
      },
    }, invocation, serviceId);
  }
}

function requestCellWitness(driver, replicaContext) {
  const serviceId = resolveDriverServiceId(replicaContext);
  return driver._componentRuntime.witness(serviceId);
}

Object.assign(
  WasmComponentDriver.prototype,
  createWasmComponentDriverShutdownMethods(),
);

export {WasmComponentDriver, WASM_COMPONENT_ERROR, requestCellWitness};

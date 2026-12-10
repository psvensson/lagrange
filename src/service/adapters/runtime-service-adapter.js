/**
 * Service-type adapter for runtime-backed userland services.
 */

import {
  RUNTIME_FIELD,
  SERVICE_DESCRIPTOR_FIELD,
  UNIFIED_SERVICE_TYPE,
} from '../../constants/index.js';
import {validateRuntimeDescriptor} from '../../wasm-service/runtime-descriptor-validator.js';
import {ServiceTypeAdapter} from '../service-type-adapter.js';

const RUNTIME_ADAPTER_ERROR = Object.freeze({
  LIFECYCLE_REQUIRED:
    'runtime adapter requires serviceRuntimeLifecycle with prepare/start/stop/health',
});

// The lifecycle manager hands the adapter the CANONICAL descriptor
// (camelCase); raw snake_case service_definitions rows are accepted
// additively for direct callers.
function resolveRuntimeDescriptorFields(definition) {
  return {
    runtimeKind:
      definition?.[SERVICE_DESCRIPTOR_FIELD.RUNTIME_KIND] ??
      definition?.[RUNTIME_FIELD.RUNTIME_KIND],
    runtimeRef:
      definition?.[SERVICE_DESCRIPTOR_FIELD.RUNTIME_REF] ??
      definition?.[RUNTIME_FIELD.RUNTIME_REF] ??
      null,
    runtimeConfig:
      definition?.[SERVICE_DESCRIPTOR_FIELD.RUNTIME_CONFIG] ??
      definition?.[RUNTIME_FIELD.RUNTIME_CONFIG] ??
      null,
  };
}

function hasRuntimeLifecycleContract(serviceRuntimeLifecycle) {
  return serviceRuntimeLifecycle &&
    typeof serviceRuntimeLifecycle.prepare === 'function' &&
    typeof serviceRuntimeLifecycle.start === 'function' &&
    typeof serviceRuntimeLifecycle.stop === 'function' &&
    typeof serviceRuntimeLifecycle.health === 'function';
}

function buildRuntimeStopOptions(context) {
  if (!context || typeof context !== 'object') {
    return undefined;
  }
  const stopOptions = {};
  if (context.drainTimeoutMs !== undefined) {
    stopOptions.drainTimeoutMs = context.drainTimeoutMs;
  }
  if (context.force === true) {
    stopOptions.force = true;
  }
  if (context.onDrainOutcome !== undefined) {
    stopOptions.onDrainOutcome = context.onDrainOutcome;
  }
  return Object.keys(stopOptions).length > 0 ? stopOptions : undefined;
}

class RuntimeServiceAdapter extends ServiceTypeAdapter {
  /**
   * @param {Object} options
   * @param {Object} options.serviceRuntimeLifecycle
   */
  constructor(options = {}) {
    super(UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE);

    if (!hasRuntimeLifecycleContract(options.serviceRuntimeLifecycle)) {
      throw new TypeError(RUNTIME_ADAPTER_ERROR.LIFECYCLE_REQUIRED);
    }

    this._serviceRuntimeLifecycle = options.serviceRuntimeLifecycle;
  }

  /**
   * Reading only the snake column names here rejected every canonical
   * descriptor with "runtime_kind is required" — see
   * resolveRuntimeDescriptorFields for the accepted shapes.
   * @param {Object} definition
   * @return {{valid: boolean, errors?: string[]}}
   */
  validateDefinition(definition) {
    const validation = validateRuntimeDescriptor(
      resolveRuntimeDescriptorFields(definition),
    );

    if (!validation.valid) {
      return {valid: false, errors: validation.errors};
    }
    return {valid: true};
  }

  /**
   * Runtime create maps to runtime prepare.
   *
   * @param {Object} context
   * @return {Promise<Object>}
   */
  async createReplica(context) {
    const definition = context?.definition || context;
    return this._serviceRuntimeLifecycle.prepare(definition, context);
  }

  /**
   * @param {Object} replicaHandle
   * @param {Object} _context
   * @return {Promise<Object>}
   */
  async startReplica(replicaHandle, _context) {
    return this._serviceRuntimeLifecycle.start(replicaHandle);
  }

  /**
   * @param {Object} replicaHandle
   * @param {Object} context
   * @return {Promise<Object>}
   */
  async stopReplica(replicaHandle, context) {
    const stopOptions = buildRuntimeStopOptions(context);
    return stopOptions !== undefined ?
      this._serviceRuntimeLifecycle.stop(replicaHandle, stopOptions) :
      this._serviceRuntimeLifecycle.stop(replicaHandle);
  }

  /**
   * @param {Object} replicaHandle
   * @param {Object} _context
   * @return {Promise<Object>}
   */
  async health(replicaHandle, _context) {
    return this._serviceRuntimeLifecycle.health(replicaHandle);
  }

  /**
   * The local half of one inventoried bound creation (design
   * RECOVERY-DESIGN-20261017 R1-A): no physical effect.
   * @param {Object} owned - {consensusCreation: {intent, token, opening}}.
   * @return {Promise<{outcome: string}>}
   */
  async inspectRetainedCreation(owned) {
    const runtime = this._serviceRuntimeLifecycle;
    return typeof runtime.inspectRetainedCreation === 'function' ?
      runtime.inspectRetainedCreation(owned) : super.inspectRetainedCreation(owned);
  }

  /** Forward the physical owner's observation without an asynchronous gap. */
  observeCurrentCreation(owned) {
    const runtime = this._serviceRuntimeLifecycle;
    return typeof runtime.observeCurrentCreation === 'function' ?
      runtime.observeCurrentCreation(owned) : super.observeCurrentCreation(owned);
  }
}

export {RuntimeServiceAdapter};

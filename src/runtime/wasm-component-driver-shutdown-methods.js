/**
 * Wasm_Component_Driver shutdown methods — the stop-all half of the
 * driver contract, split out of wasm-component-driver.js to keep both
 * files under the source file-size cap.
 *
 * Owner boundary: the per-replica stop path is driven by the
 * REMOVE_REPLICA workflow and never runs at whole-node shutdown, so
 * the driver must expose one stop-all the node teardown chain can
 * invoke through ServiceRuntimeLifecycle.shutdown.
 *
 * @module runtime/wasm-component-driver-shutdown-methods
 */

const CLEANUP_REJECTED = 'rejected';
const CLEANUP_FAILED = 'WASM driver retained cleanup failures';
const COMPONENT_RUNTIME_OBJECT_REQUIRED =
  'WasmComponentDriver requires a componentRuntime object';
const COMPONENT_RUNTIME_METHODS_MISSING_PREFIX =
  'WasmComponentDriver componentRuntime missing required method(s): ';
const COMPONENT_RUNTIME_METHOD_SEPARATOR = ', ';
const REQUIRED_COMPONENT_RUNTIME_METHODS = Object.freeze([
  'beginDrain',
  'health',
  'invoke',
  'isDraining',
  'prepareComponent',
  'releaseComponent',
  'shutdown',
  'start',
  'stop',
  'witness',
]);

function assertComponentRuntimeContract(componentRuntime) {
  if (!componentRuntime || typeof componentRuntime !== 'object') {
    throw new TypeError(COMPONENT_RUNTIME_OBJECT_REQUIRED);
  }
  const missing = [];
  for (const methodName of REQUIRED_COMPONENT_RUNTIME_METHODS) {
    const member = componentRuntime[methodName];
    if (typeof member !== 'function') {
      missing.push(methodName);
    }
  }
  if (missing.length > 0) {
    throw new TypeError(
      `${COMPONENT_RUNTIME_METHODS_MISSING_PREFIX}` +
      `${missing.join(COMPONENT_RUNTIME_METHOD_SEPARATOR)}`,
    );
  }
  return componentRuntime;
}

function createWasmComponentDriverShutdownMethods() {
  return {
    /**
     * Stop every cell and native lifecycle; clear bookkeeping only on success.
     *
     * Node teardown owns this call. The runtime stop-all terminates
     * even cells missing from driver bookkeeping, so a cell orphaned
     * by a failed prepare cannot leak either.
     *
     * @return {Promise<void>}
     */
    async shutdown() {
      for (const serviceId of this._requestCells.keys()) {
        this._draining.add(serviceId);
      }
      for (const serviceId of this._running) {
        this._draining.add(serviceId);
      }
      const lifecycles = [...new Set([
        ...this._lifecycles.values(), this._wasmServiceLifecycle,
      ].filter(Boolean))];
      // Invoke now: the native owner closes admission before the first await.
      const results = await Promise.allSettled([
        (async () => this._componentRuntime.shutdown())(),
        ...lifecycles.map(async (owner) => owner.shutdownAll()),
      ]);
      const failures = results.filter((result) => result.status === CLEANUP_REJECTED)
        .map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, CLEANUP_FAILED);
      this._running.clear();
      this._draining.clear();
      this._inFlightStops?.clear();
      this._prepared.clear();
      this._lifecycles.clear();
      this._requestCells.clear();
      this._replicaContexts.clear();
    },
  };
}

function isDriverServiceDraining(driver, serviceId) {
  return driver._draining.has(serviceId) ||
    driver._componentRuntime.isDraining(serviceId);
}

function markDrainingStartResult(driver, serviceId, result) {
  if (isDriverServiceDraining(driver, serviceId)) {
    result.draining = true;
  }
  return result;
}

function finalizeFailedRequestCellStart(driver, serviceId, generation, result) {
  const draining = isDriverServiceDraining(driver, serviceId);
  if (!draining && driver._serviceGenerations.get(serviceId) === generation) {
    driver._replicaContexts.delete(serviceId);
    driver._running.delete(serviceId);
  }
  if (draining) result.draining = true;
  return result;
}

async function stopDriverRequestCell(
  driver,
  serviceId,
  options,
  {advanceGeneration, clearRequestCellState},
) {
  const existing = driver._inFlightStops.get(serviceId);
  if (existing) {
    await Promise.all([
      driver._componentRuntime.stop(serviceId, options),
      existing.promise,
    ]);
    return;
  }
  const generation = advanceGeneration(serviceId);
  if (driver._running.has(serviceId) || driver._draining.has(serviceId)) {
    driver._draining.add(serviceId);
  } else {
    clearRequestCellState(serviceId);
  }
  const stopPromise = (async () => {
    try {
      await driver._componentRuntime.stop(serviceId, options);
    } finally {
      if (driver._serviceGenerations.get(serviceId) === generation) {
        clearRequestCellState(serviceId);
      }
      if (driver._inFlightStops.get(serviceId)?.promise === stopPromise) {
        driver._inFlightStops.delete(serviceId);
      }
    }
  })();
  driver._inFlightStops.set(serviceId, {generation, promise: stopPromise});
  await stopPromise;
}

export {
  assertComponentRuntimeContract,
  createWasmComponentDriverShutdownMethods,
  finalizeFailedRequestCellStart,
  isDriverServiceDraining,
  markDrainingStartResult,
  stopDriverRequestCell,
};

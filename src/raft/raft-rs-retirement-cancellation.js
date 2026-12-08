// Propagates the owning RaftRsReplicaLifecycleOwner's retirement AbortSignal
// across every synchronous and asynchronous continuation admitted by its
// `execute(work)` boundary, with zero module-scope identity-keyed state.

import {AsyncLocalStorage} from 'node:async_hooks';

const ACTIVE_RETIREMENT_SIGNAL = new AsyncLocalStorage();

/**
 * Run one admitted lifecycle turn with the owner's retirement AbortSignal
 * bound to its execution context.
 * @param {AbortSignal} signal - Owner-held AbortController.signal.
 * @param {Function} work
 * @return {*}
 */
function runWithRetirementSignal(signal, work) {
  return ACTIVE_RETIREMENT_SIGNAL.run(signal, work);
}

/**
 * Read the active turn's retirement AbortSignal, if running inside a
 * RaftRsReplicaLifecycleOwner turn.
 * @return {AbortSignal|null}
 */
function currentRetirementSignal() {
  return ACTIVE_RETIREMENT_SIGNAL.getStore() ?? null;
}

export {currentRetirementSignal, runWithRetirementSignal};

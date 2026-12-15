// Host-side orchestration helpers for fused per-group Ready polling
// (`poll_ready` and `tick_and_poll_ready`). Every core entry passes through
// the runtime owner's `invokeCoreAt`; nothing here touches the binding.

import {
  recordRaftInboundReady,
  recordRaftPersistReady,
} from '../diagnostics/raft-durability-census.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
import {sendMessages} from './raft-rs-peer-delivery.js';
import {
  CORE_OPERATION,
  RUNTIME_REASON,
} from './raft-rs-runtime-owner-constants.js';
import {
  noteLeaderTickSinceStatus,
  readyOutboundMessages,
} from './raft-rs-status-observation.js';
import {continueTurn, settledTurn} from './raft-rs-turn-answer.js';

const {CORE_OK} = RAFT_OPERATION_OUTCOME;
const TICK_OPERATION = 'tick';
const QUIET_TICK_STATE = Object.freeze({
  readyChanged: false,
  steppedLeaderProgress: false,
});
const READY_DEFERRED_OUTCOME = Object.freeze({
  outcome: CORE_OK,
  reason: RUNTIME_REASON.READY_DEFERRED,
});

function recordFastAdvancedEmptyReady(group, polled, drainState) {
  if (drainState?.inbound === true) recordRaftInboundReady();
  const raftState = polled.softState?.raftState !== undefined ?
    polled.softState.raftState : group.lastStatus?.raftState;
  recordRaftPersistReady({
    raftState,
    storageBearing: false,
    synced: false,
    snapshot: false,
    entriesCount: 0,
    syncDurationMs: 0,
  });
  if (drainState && polled.softState !== undefined) {
    drainState.readyChanged = true;
  }
}

function isFailedReadyCycleResult(result) {
  return result !== null && result !== undefined && result.outcome !== CORE_OK;
}

function runPolledReadyCycle(
  group, polled, drainState, processTakenReady, onFastReadStates,
) {
  if (!polled.fastAdvanced) return processTakenReady(polled.ready);
  recordFastAdvancedEmptyReady(group, polled, drainState);
  if (polled.readStates?.length > 0 || polled.softState !== undefined) {
    onFastReadStates?.(group, polled);
  }
  return {
    done: false,
    hasMoreReady: polled.hasMoreReady === true,
    finished: sendMessages(group, readyOutboundMessages(polled)),
  };
}

function continuePolledReadyCycle(cycle, {onContinue, onDrained}) {
  return continueTurn(cycle.finished, (result) => {
    if (isFailedReadyCycleResult(result)) return settledTurn(result);
    return cycle.hasMoreReady ? onContinue() : onDrained();
  });
}

function pollReadyCycle({
  group, expectedGeneration, state, persistenceAdmitted, invokeCoreAt,
  processReadyCycle, onFastReadStates,
}) {
  // Before poll_ready: a refused Ready stays whole in the core.
  if (!persistenceAdmitted(group)) return {done: true, result: READY_DEFERRED_OUTCOME};
  const polled = invokeCoreAt(group, expectedGeneration, CORE_OPERATION.POLL_READY);
  if (!polled.ok) return {done: true, result: polled.result};
  if (polled.value === null) return {done: true, drained: true};
  return runPolledReadyCycle(
    group, polled.value, state,
    (ready) => processReadyCycle(group, expectedGeneration, ready, state),
    onFastReadStates,
  );
}

function runFusedTick({
  group, expectedGeneration, persistenceAdmitted, invokeCoreAt,
  processReadyCycle, finishDrained, drainReady, onFastReadStates,
}) {
  if (!persistenceAdmitted(group)) {
    const ticked = invokeCoreAt(group, expectedGeneration, TICK_OPERATION);
    if (!ticked.ok) return settledTurn(ticked.result);
    noteLeaderTickSinceStatus(group);
    return settledTurn(READY_DEFERRED_OUTCOME);
  }
  const polled = invokeCoreAt(group, expectedGeneration, CORE_OPERATION.TICK_AND_POLL_READY);
  if (!polled.ok) return settledTurn(polled.result);
  noteLeaderTickSinceStatus(group);
  if (polled.value === null) {
    return finishDrained(group, expectedGeneration, true, QUIET_TICK_STATE);
  }
  const state = {readyChanged: false, steppedLeaderProgress: false};
  const cycle = runPolledReadyCycle(
    group, polled.value, state,
    (ready) => processReadyCycle(group, expectedGeneration, ready, state),
    onFastReadStates,
  );
  if (cycle.done) return settledTurn(cycle.result);
  return continuePolledReadyCycle(cycle, {
    onContinue: () => drainReady(group, expectedGeneration, 1, true, state),
    onDrained: () => finishDrained(group, expectedGeneration, true, state),
  });
}

export {
  continuePolledReadyCycle,
  isFailedReadyCycleResult,
  pollReadyCycle,
  runFusedTick,
};

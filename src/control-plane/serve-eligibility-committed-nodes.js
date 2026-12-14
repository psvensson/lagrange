// Public entry: createCommittedNodesState, adoptCommittedNodeRows,
//   readCommittedNodesFromOwner, markCommittedNodesSuperseded,
//   noteCommittedNodesSourceChange, answerCommittedNodesFromOwner,
//   shutdownCommittedNodes.
// Required collaborators: ServeEligibilityOwner (readCommittedRows, now,
//   readTimeoutMs, setTimeoutFn, clearTimeoutFn, isNodeLoadReady, answerFormation).
// Durable authority / commit point: committed leader-required read of TABLES.NODES only.
// Permitted post-commit work: none (read-only committed node memo).
// Recovery / wake entry: demand-driven readCommittedNodes() and TABLES.NODES cache triggers.
// Representative production tests: test/control-plane/committed-nodes-independent-refresh.test.js.
import {TABLES} from '../constants/index.js';
import {indexCommittedNodeRows} from './committed-node-rows.js';
import {
  OUTCOME,
  SERVE_ELIGIBILITY_STATE,
  SERVE_ELIGIBILITY_UNAVAILABLE_REASON,
  UNAVAILABLE_FORMATION,
  isOlderNodeHeartbeatProjection,
  isRevokingNodeChange,
  readLeaseExpiresAtMs,
  readNodeId,
} from './serve-eligibility-record-decision.js';

const SELECT_NODES_SQL = `SELECT * FROM ${TABLES.NODES}`;
const EMPTY_ROWS = Object.freeze([]);
const COMMITTED_NODES_READY_REASON = Object.freeze({
  AVAILABLE: 'available',
});
const IDLE_REFRESH_STATE = Object.freeze({running: false, promise: null});
const IDLE_LEASE_TIMER = Object.freeze({armed: false, handle: null});

function createCommittedNodesState() {
  return {
    outcome: OUTCOME.PENDING,
    record: null,
    superseded: false,
    triggerGeneration: 0,
    refresh: IDLE_REFRESH_STATE,
    leaseTimer: IDLE_LEASE_TIMER,
    waiters: new Set(),
    refreshRequested: false,
  };
}

function clearCommittedNodesLeaseTimer(owner) {
  const state = owner.committedNodes;
  if (!state.leaseTimer.armed) return;
  owner.clearTimeoutFn(state.leaseTimer.handle);
  state.leaseTimer = IDLE_LEASE_TIMER;
}

function findEarliestCommittedLeaseMs(nodeRowsById, readAtMs, nowMs) {
  let earliestMs = null;
  let expired = false;
  for (const nodeRow of nodeRowsById.values()) {
    const leaseExpiresAtMs = readLeaseExpiresAtMs(nodeRow);
    if (leaseExpiresAtMs === null || leaseExpiresAtMs <= readAtMs) continue;
    if (leaseExpiresAtMs <= nowMs) {
      expired = true;
    } else if (earliestMs === null || leaseExpiresAtMs < earliestMs) {
      earliestMs = leaseExpiresAtMs;
    }
  }
  return {earliestMs, expired};
}

function armCommittedNodesLeaseTimer(owner) {
  clearCommittedNodesLeaseTimer(owner);
  const state = owner.committedNodes;
  if (owner.stopped || owner.record !== null || !state.record) return;
  const nowMs = owner.now();
  const {earliestMs, expired} = findEarliestCommittedLeaseMs(
    state.record.nodeRowsById, state.record.readAtMs, nowMs,
  );
  if (expired) {
    state.superseded = true;
    return;
  }
  if (earliestMs === null) return;
  const handle = owner.setTimeoutFn(() => {
    state.leaseTimer = IDLE_LEASE_TIMER;
    markCommittedNodesSuperseded(owner);
  }, Math.max(0, earliestMs - nowMs));
  handle?.unref?.();
  state.leaseTimer = Object.freeze({armed: true, handle});
}

function buildCommittedNodesResult(owner, outcome) {
  const state = owner.committedNodes;
  return Object.freeze({
    outcome,
    record: state.record,
    superseded: state.superseded,
  });
}

function settleCommittedNodesWaiters(state, result) {
  if (state.waiters.size === 0) return;
  const pending = [...state.waiters];
  state.waiters.clear();
  for (const waiter of pending) {
    waiter.resolve(result);
  }
}

function rejectCommittedNodesWaiters(state, error) {
  if (state.waiters.size === 0) return;
  const pending = [...state.waiters];
  state.waiters.clear();
  for (const waiter of pending) {
    waiter.reject(error);
  }
}

function hasLeaseExpiredSinceRead(nodeRowsById, readAtMs, nowMs) {
  for (const nodeRow of nodeRowsById.values()) {
    const leaseExpiresAtMs = readLeaseExpiresAtMs(nodeRow);
    if (leaseExpiresAtMs !== null && leaseExpiresAtMs > readAtMs && leaseExpiresAtMs <= nowMs) {
      return true;
    }
  }
  return false;
}

function adoptCommittedNodeRows(
  owner,
  nodesResult,
  readAtMs,
  startedGeneration,
  {armLeaseTimer = false} = {},
) {
  if (owner.stopped) return OUTCOME.SHUTDOWN;
  const state = owner.committedNodes;
  const nodeRowsById = nodesResult?.success === true ?
    indexCommittedNodeRows(nodesResult.rows) :
    null;
  if (nodeRowsById === null) {
    state.outcome = OUTCOME.READ_FAILED;
    if (state.record && hasLeaseExpiredSinceRead(
      state.record.nodeRowsById, state.record.readAtMs, owner.now(),
    )) {
      state.superseded = true;
      clearCommittedNodesLeaseTimer(owner);
    }
    return OUTCOME.READ_FAILED;
  }
  state.outcome = OUTCOME.RECORD;
  state.record = Object.freeze({nodeRowsById, readAtMs});
  state.superseded = state.triggerGeneration !== startedGeneration ||
    hasLeaseExpiredSinceRead(nodeRowsById, readAtMs, owner.now());
  if (armLeaseTimer) {
    armCommittedNodesLeaseTimer(owner);
  }
  return OUTCOME.RECORD;
}

async function performCommittedNodesRefresh(owner) {
  const state = owner.committedNodes;
  state.refreshRequested = false;
  const startedGeneration = state.triggerGeneration;
  const readAtMs = owner.now();
  let nodesResult = null;
  try {
    nodesResult = await owner.readCommittedRows(TABLES.NODES, SELECT_NODES_SQL, []);
  } catch {
    nodesResult = null;
  }
  return adoptCommittedNodeRows(
    owner, nodesResult, readAtMs, startedGeneration, {armLeaseTimer: true},
  );
}

function ensureCommittedNodesRefresh(owner) {
  if (owner.stopped) {
    return Promise.resolve(buildCommittedNodesResult(owner, OUTCOME.SHUTDOWN));
  }
  const state = owner.committedNodes;
  if (state.refresh.running) return state.refresh.promise;
  const runRefresh = async () => {
    let lastOutcome = state.outcome;
    try {
      while (!owner.stopped) {
        lastOutcome = await performCommittedNodesRefresh(owner);
        if (lastOutcome === OUTCOME.READ_FAILED || !state.superseded || !state.refreshRequested) {
          const settled = buildCommittedNodesResult(owner, lastOutcome);
          settleCommittedNodesWaiters(state, settled);
          return settled;
        }
      }
      return buildCommittedNodesResult(owner, owner.stopped ? OUTCOME.SHUTDOWN : lastOutcome);
    } catch (error) {
      rejectCommittedNodesWaiters(state, error);
      return buildCommittedNodesResult(owner, OUTCOME.READ_FAILED);
    }
  };
  const promise = runRefresh().finally(() => {
    state.refresh = IDLE_REFRESH_STATE;
    if (state.waiters.size > 0) {
      settleCommittedNodesWaiters(
        state,
        buildCommittedNodesResult(owner, owner.stopped ? OUTCOME.SHUTDOWN : state.outcome),
      );
    }
  });
  state.refresh = Object.freeze({running: true, promise});
  return promise;
}

function readCommittedNodesFromOwner(owner, options, waiterHelpers) {
  waiterHelpers.throwIfCancelled(options);
  if (owner.stopped) {
    return Promise.resolve(buildCommittedNodesResult(owner, OUTCOME.SHUTDOWN));
  }
  const state = owner.committedNodes;
  const waitMs = waiterHelpers.resolveWaitBudgetMs(options, owner.now(), owner.readTimeoutMs);
  if (waitMs <= 0) {
    if (!state.record || state.superseded) ensureCommittedNodesRefresh(owner);
    return Promise.resolve(buildCommittedNodesResult(
      owner,
      state.record ? OUTCOME.STALE_RETAINED : OUTCOME.UNINITIALIZED,
    ));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutHandle = null;
    let removeCancelListener = null;
    let waiter = null;
    const cleanup = () => {
      state.waiters.delete(waiter);
      if (timeoutHandle !== null) {
        owner.clearTimeoutFn(timeoutHandle);
        timeoutHandle = null;
      }
      if (typeof removeCancelListener === 'function') {
        const unsubscribe = removeCancelListener;
        removeCancelListener = null;
        unsubscribe();
      }
    };
    waiter = {
      resolve: (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    };
    state.waiters.add(waiter);
    timeoutHandle = owner.setTimeoutFn(() => {
      timeoutHandle = null;
      waiter.resolve(buildCommittedNodesResult(
        owner,
        state.record ? OUTCOME.STALE_RETAINED : OUTCOME.READ_FAILED,
      ));
    }, waitMs);
    timeoutHandle?.unref?.();
    removeCancelListener = waiterHelpers.bindCancellation(options, (error) => {
      waiter.reject(error);
    });
    ensureCommittedNodesRefresh(owner);
  });
}

function markCommittedNodesSuperseded(owner) {
  const state = owner.committedNodes;
  state.triggerGeneration += 1;
  state.superseded = true;
  if (state.refresh.running) {
    state.refreshRequested = true;
  }
}

function noteCommittedNodesSourceChange(owner, row) {
  const state = owner.committedNodes;
  if (!state.record) {
    markCommittedNodesSuperseded(owner);
    return;
  }
  const nodeId = readNodeId(row);
  if (!nodeId) return;
  const committedRow = state.record.nodeRowsById.get(nodeId) || null;
  if (isOlderNodeHeartbeatProjection(committedRow, row)) return;
  if (isRevokingNodeChange(committedRow, row, owner.isNodeLoadReady)) {
    markCommittedNodesSuperseded(owner);
  }
}

function resolveCommittedNodesAvailability(owner) {
  if (owner.stopped) return SERVE_ELIGIBILITY_UNAVAILABLE_REASON.OWNER_STOPPED;
  const state = owner.committedNodes;
  if (state.outcome === OUTCOME.PENDING) return SERVE_ELIGIBILITY_UNAVAILABLE_REASON.READ_PENDING;
  if (!state.record) return SERVE_ELIGIBILITY_UNAVAILABLE_REASON.READ_FAILED;
  if (state.superseded) return SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE;
  return COMMITTED_NODES_READY_REASON.AVAILABLE;
}

function resolveCommittedNodesEpoch(owner, state) {
  if (owner.record && !owner.superseded) {
    return owner.record.epoch;
  }
  return Object.freeze({
    publicationEpoch: null,
    publicationId: null,
    readAtMs: state.record.readAtMs,
  });
}

function answerCommittedNodesFromOwner(owner) {
  const state = owner.committedNodes;
  const reason = resolveCommittedNodesAvailability(owner);
  if (reason !== COMMITTED_NODES_READY_REASON.AVAILABLE) {
    const epoch = reason === SERVE_ELIGIBILITY_UNAVAILABLE_REASON.STALE ?
      (owner.record?.epoch ?? Object.freeze({
        publicationEpoch: null,
        publicationId: null,
        readAtMs: state.record?.readAtMs ?? null,
      })) :
      null;
    return Object.freeze({
      state: SERVE_ELIGIBILITY_STATE.UNAVAILABLE,
      reason,
      epoch,
      retryAfterMs: reason === SERVE_ELIGIBILITY_UNAVAILABLE_REASON.OWNER_STOPPED ?
        null : owner.readTimeoutMs,
      nodeRows: EMPTY_ROWS,
      formation: owner.latchedFormation !== null ?
        owner.answerFormation() : UNAVAILABLE_FORMATION,
    });
  }
  return Object.freeze({
    state: SERVE_ELIGIBILITY_STATE.READY,
    epoch: resolveCommittedNodesEpoch(owner, state),
    nodeRows: Object.freeze(Array.from(state.record.nodeRowsById.values())),
    formation: owner.answerFormation(),
  });
}

function shutdownCommittedNodes(owner) {
  const state = owner.committedNodes;
  state.refreshRequested = false;
  clearCommittedNodesLeaseTimer(owner);
  settleCommittedNodesWaiters(state, buildCommittedNodesResult(owner, OUTCOME.SHUTDOWN));
}

export {
  adoptCommittedNodeRows,
  answerCommittedNodesFromOwner,
  clearCommittedNodesLeaseTimer,
  createCommittedNodesState,
  markCommittedNodesSuperseded,
  noteCommittedNodesSourceChange,
  readCommittedNodesFromOwner,
  shutdownCommittedNodes,
};

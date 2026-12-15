// Canonical quorum-backed ReadIndex waiter owner (ReadOnlyOption::Safe).
//
// Keeps all pending ReadIndex state, unique 16-byte wire rctx minting, owned
// TimeSource timeout timers, AbortSignal custody, ReadState matching, and
// applied-index / authority-fence settlement outside raft-rs-runtime-owner.js.
// Every core entry passes through the runtime owner's invokeCoreAt callback;
// nothing here touches the WASM binding or ambient setTimeout.

import {deepFreeze} from './raft-operation-port.js';
import {
  RAFT_OPERATION_OUTCOME,
  RAFT_READ_INDEX_REFUSAL,
} from './raft-operation-port-constants.js';
import {hasHigherTermInboundQueued} from './raft-rs-inbound-queue.js';
import {
  CORE_OPERATION,
  HEALTHY,
  REPLACING,
  ROLE,
  ROLE_LEADER,
  RUNTIME_COMMAND,
  RUNTIME_PHASE,
  RUNTIME_REASON,
  USABLE,
} from './raft-rs-runtime-owner-constants.js';
import {pendingTurn, settledTurn} from './raft-rs-turn-answer.js';

const {CORE_OK, CORE_REFUSED} = RAFT_OPERATION_OUTCOME;

const READ_INDEX_WAITER_STATE = Object.freeze({
  AWAITING_QUORUM: 'awaiting-quorum',
  AWAITING_APPLY: 'awaiting-apply',
  SETTLED: 'settled',
});

const MAX_PENDING_READ_INDEX_WAITERS = 1024;
const WIRE_RCTX_BYTE_LENGTH = 16;
const WIRE_RCTX_SEQ_OFFSET = 0;
const WIRE_RCTX_GEN_OFFSET = 8;
const WIRE_RCTX_KEY_OFFSET = 12;
const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;
const BASE64_ENCODING = 'base64';
const ABORT_EVENT = 'abort';
const ABORT_LISTENER_OPTIONS = Object.freeze({once: true});

const CORE_REFUSAL_NOT_LEADER = 'read_index: not leader';
const CORE_REFUSAL_TERM_NOT_COMMITTED = 'read_index: current term not committed';
const CORE_REFUSAL_TRANSFER = 'read_index: leadership transfer in progress';
const CORE_REFUSAL_EMPTY_CTX = 'read_index: empty context';

const NON_RETRYABLE_REFUSALS = Object.freeze(new Set([
  RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST,
  RAFT_READ_INDEX_REFUSAL.CANCELLED,
]));

const GATE_CLOSED_REASONS = Object.freeze(new Set([
  RUNTIME_REASON.RESEED_REQUIRED,
  RUNTIME_REASON.DURABLE_RECORD_MISSING,
  RUNTIME_REASON.DURABLE_RECORD_INCOMPATIBLE,
]));

const INCARNATION_FAILURE_REASONS = Object.freeze(new Set([
  RUNTIME_REASON.GENERATION_CHANGED,
  RUNTIME_REASON.RECOVERY_DEFERRED,
  RUNTIME_REASON.REPLACEMENT_IN_PROGRESS,
  RUNTIME_REASON.CLOSED,
  RUNTIME_REASON.CLOSED_WITHOUT_CORE_ENTRY,
]));

function createReadIndexState() {
  return {
    readIndexSeq: 0n,
    pendingReadIndexes: new Map(),
    queuedReadIndexes: new Set(),
  };
}

function hashIncarnationTag(value) {
  const text = String(value ?? '');
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash;
}

function readIndexRefusal(group, reason, runtimeGeneration) {
  return deepFreeze({
    outcome: CORE_REFUSED,
    reason,
    phase: RUNTIME_PHASE.READ_INDEX,
    retryable: !NON_RETRYABLE_REFUSALS.has(reason),
    recoveryRequired: false,
    groupId: group?.groupId ?? null,
    replicaIdentity: group?.replicaIdentity ?? null,
    lifecycleIncarnation: group?.lifecycleIncarnation ?? null,
    runtimeGeneration,
  });
}

function isAbortSignalLike(signal) {
  return signal instanceof globalThis.AbortSignal;
}

function normalizeReadIndexRequest(request) {
  let normalized;
  if (request === null || request === undefined || typeof request !== 'object' ||
      !Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0) {
    normalized = {ok: false, reason: RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST};
  } else if (request.signal !== undefined && request.signal !== null &&
      !isAbortSignalLike(request.signal)) {
    normalized = {ok: false, reason: RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST};
  } else if (request.signal?.aborted === true) {
    normalized = {ok: false, reason: RAFT_READ_INDEX_REFUSAL.CANCELLED};
  } else {
    normalized = {ok: true, timeoutMs: request.timeoutMs, signal: request.signal ?? null};
  }
  return normalized;
}

function mintReadIndexContext(group, expectedGeneration) {
  group.readIndexSeq += 1n;
  const bytes = new Uint8Array(WIRE_RCTX_BYTE_LENGTH);
  const view = new DataView(bytes.buffer);
  view.setBigUint64(WIRE_RCTX_SEQ_OFFSET, group.readIndexSeq, false);
  view.setUint32(WIRE_RCTX_GEN_OFFSET, expectedGeneration >>> 0, false);
  view.setUint32(
    WIRE_RCTX_KEY_OFFSET,
    (group.key ^ hashIncarnationTag(group.lifecycleIncarnation)) >>> 0,
    false,
  );
  const key = Buffer.from(
    bytes.buffer, bytes.byteOffset, bytes.byteLength,
  ).toString(BASE64_ENCODING);
  return {bytes, key};
}

function clearWaiterTimer(waiter) {
  const timer = waiter.timer;
  if (timer === null) return;
  waiter.timer = null;
  if (!timer.active) return;
  timer.active = false;
  if (timer.handle !== null) {
    timer.source.clearTimeout(timer.handle);
  }
}

function clearWaiterSignal(waiter) {
  if (waiter.signal !== null && waiter.onAbort !== null) {
    waiter.signal.removeEventListener(ABORT_EVENT, waiter.onAbort);
  }
  waiter.signal = null;
  waiter.onAbort = null;
}

function settleReadIndexWaiter(group, waiter, result) {
  if (waiter.settled) return waiter.result;
  waiter.settled = true;
  waiter.state = READ_INDEX_WAITER_STATE.SETTLED;
  waiter.result = result;
  group.queuedReadIndexes.delete(waiter);
  if (waiter.rctxKey !== null) {
    group.pendingReadIndexes.delete(waiter.rctxKey);
  }
  clearWaiterTimer(waiter);
  clearWaiterSignal(waiter);
  waiter.deferred.resolve(result);
  return result;
}

function failAllReadIndexWaiters(group, reason, runtimeGeneration) {
  const hasQueued = group.queuedReadIndexes && group.queuedReadIndexes.size > 0;
  const hasPending = group.pendingReadIndexes && group.pendingReadIndexes.size > 0;
  if (!hasQueued && !hasPending) return;
  const refusal = readIndexRefusal(group, reason, runtimeGeneration);
  if (hasQueued) {
    for (const waiter of [...group.queuedReadIndexes]) {
      settleReadIndexWaiter(group, waiter, refusal);
    }
  }
  if (hasPending) {
    for (const waiter of [...group.pendingReadIndexes.values()]) {
      settleReadIndexWaiter(group, waiter, refusal);
    }
  }
}

function armWaiterTimeout(group, waiter, timeoutMs, getRuntimeGeneration) {
  const timerRecord = {source: group.timers, handle: null, active: true};
  waiter.timer = timerRecord;
  const handle = timerRecord.source.setTimeout(() => {
    if (!timerRecord.active || waiter.settled) return;
    timerRecord.active = false;
    settleReadIndexWaiter(
      group,
      waiter,
      readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.QUORUM_UNAVAILABLE, getRuntimeGeneration(),
      ),
    );
  }, timeoutMs);
  timerRecord.handle = handle;
  if (!timerRecord.active) {
    timerRecord.source.clearTimeout(handle);
  }
}

function createReadIndexWaiter(group, {timeoutMs, signal}, getRuntimeGeneration) {
  const waiter = {
    rctxKey: null,
    state: READ_INDEX_WAITER_STATE.AWAITING_QUORUM,
    term: null,
    termBigInt: null,
    runtimeGeneration: null,
    lifecycleIncarnation: group.lifecycleIncarnation,
    certifiedReadIndex: null,
    timer: null,
    signal,
    onAbort: null,
    deferred: Promise.withResolvers(),
    settled: false,
    result: null,
  };
  group.queuedReadIndexes.add(waiter);
  try {
    if (signal !== null) {
      waiter.onAbort = () => {
        settleReadIndexWaiter(
          group,
          waiter,
          readIndexRefusal(
            group, RAFT_READ_INDEX_REFUSAL.CANCELLED, getRuntimeGeneration(),
          ),
        );
      };
      signal.addEventListener(ABORT_EVENT, waiter.onAbort, ABORT_LISTENER_OPTIONS);
    }
    armWaiterTimeout(group, waiter, timeoutMs, getRuntimeGeneration);
  } catch (error) {
    group.queuedReadIndexes.delete(waiter);
    clearWaiterTimer(waiter);
    clearWaiterSignal(waiter);
    throw error;
  }
  return waiter;
}

function mapCoreReadIndexRefusal(result) {
  if (result.outcome !== CORE_REFUSED) {
    return RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED;
  }
  const message = String(result.reason ?? '');
  if (message.includes(CORE_REFUSAL_NOT_LEADER)) {
    return RAFT_READ_INDEX_REFUSAL.NOT_LEADER;
  }
  if (message.includes(CORE_REFUSAL_TERM_NOT_COMMITTED)) {
    return RAFT_READ_INDEX_REFUSAL.CURRENT_TERM_NOT_COMMITTED;
  }
  if (message.includes(CORE_REFUSAL_TRANSFER)) {
    return RAFT_READ_INDEX_REFUSAL.TRANSFER_IN_PROGRESS;
  }
  if (message.includes(CORE_REFUSAL_EMPTY_CTX)) {
    return RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST;
  }
  return RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST;
}

function mapSubmissionFailure(group, result, runtimeGeneration) {
  if (GATE_CLOSED_REASONS.has(result?.reason)) {
    return readIndexRefusal(group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration);
  }
  if (INCARNATION_FAILURE_REASONS.has(result?.reason)) {
    return readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
  }
  return result;
}

const PRE_SUBMISSION_ADMITTED = Object.freeze({admitted: true});

function evaluatePreSubmissionAdmission(group, waiter, expectedGeneration, runtime) {
  let admission = PRE_SUBMISSION_ADMITTED;
  if (group.closed || runtime.runtimeHealth !== HEALTHY ||
      expectedGeneration !== runtime.runtimeGeneration ||
      group.health !== USABLE ||
      waiter.lifecycleIncarnation !== group.lifecycleIncarnation) {
    admission = {admitted: false, reason: RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED};
  } else if (!group.gateOpen || group.reseedHold !== null) {
    admission = {admitted: false, reason: RAFT_READ_INDEX_REFUSAL.GATE_CLOSED};
  } else if (group.pendingReadIndexes.size >= MAX_PENDING_READ_INDEX_WAITERS) {
    admission = {admitted: false, reason: RAFT_READ_INDEX_REFUSAL.QUEUE_FULL};
  }
  return admission;
}

const PRE_SUBMISSION_INBOUND_CLEAR = Object.freeze({blocked: false, reason: null});

function resolveInboundTermVerdict(group, statusResult) {
  let verdict = PRE_SUBMISSION_INBOUND_CLEAR;
  if (!statusResult.ok) {
    verdict = {blocked: true, reason: RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED};
  } else if (hasHigherTermInboundQueued(group, statusResult.value.term)) {
    verdict = {blocked: true, reason: RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST};
  }
  return verdict;
}

function checkPreSubmissionHigherTermInbound(group, expectedGeneration, invokeCoreAt) {
  if (group.inboundCount === 0) return PRE_SUBMISSION_INBOUND_CLEAR;
  const statusResult = invokeCoreAt(group, expectedGeneration, CORE_OPERATION.STATUS);
  return resolveInboundTermVerdict(group, statusResult);
}

function startReadIndexCommand({
  group, waiter, expectedGeneration, runtimeHealth, runtimeGeneration,
  invokeCoreAt, drainReady,
}) {
  group.queuedReadIndexes.delete(waiter);
  if (waiter.settled) return settledTurn(waiter.result);
  const preAdmission = evaluatePreSubmissionAdmission(
    group, waiter, expectedGeneration, {runtimeHealth, runtimeGeneration});
  if (!preAdmission.admitted) {
    return settledTurn(settleReadIndexWaiter(
      group, waiter, readIndexRefusal(group, preAdmission.reason, runtimeGeneration)));
  }
  const inboundCheck = checkPreSubmissionHigherTermInbound(
    group, expectedGeneration, invokeCoreAt);
  if (inboundCheck.blocked) {
    return settledTurn(settleReadIndexWaiter(
      group, waiter, readIndexRefusal(group, inboundCheck.reason, runtimeGeneration)));
  }
  const {bytes, key} = mintReadIndexContext(group, expectedGeneration);
  const invoked = invokeCoreAt(group, expectedGeneration, CORE_OPERATION.READ_INDEX, bytes);
  if (!invoked.ok) {
    const reason = mapCoreReadIndexRefusal(invoked.result);
    return settledTurn(settleReadIndexWaiter(
      group, waiter, readIndexRefusal(group, reason, runtimeGeneration)));
  }
  const termBigInt = BigInt(invoked.value.term);
  const term = Number(termBigInt);
  if (hasHigherTermInboundQueued(group, term)) {
    return settledTurn(settleReadIndexWaiter(
      group, waiter, readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtimeGeneration)));
  }
  waiter.rctxKey = key;
  waiter.term = term;
  waiter.termBigInt = termBigInt;
  waiter.runtimeGeneration = expectedGeneration;
  group.pendingReadIndexes.set(key, waiter);
  return drainReady(group, expectedGeneration);
}

function waiterRuntimeMatches(group, waiter, runtimeHealth, runtimeGeneration) {
  return !group.closed && runtimeHealth === HEALTHY && group.health === USABLE &&
    waiter.runtimeGeneration === runtimeGeneration &&
    waiter.lifecycleIncarnation === group.lifecycleIncarnation;
}

function applySingleReadState(group, readState, {runtimeHealth, runtimeGeneration}) {
  const waiter = group.pendingReadIndexes.get(readState.requestCtx);
  if (!waiter || waiter.settled) return;
  if (!waiterRuntimeMatches(group, waiter, runtimeHealth, runtimeGeneration)) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration));
  } else if (!group.gateOpen || group.reseedHold !== null) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration));
  } else if (hasHigherTermInboundQueued(group, waiter.term)) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtimeGeneration));
  } else {
    waiter.state = READ_INDEX_WAITER_STATE.AWAITING_APPLY;
    waiter.certifiedReadIndex = BigInt(readState.index);
  }
}

function recordReadyReadStates(group, readyOrPolled, runtime) {
  if (readyOrPolled?.softState !== undefined &&
      ROLE[readyOrPolled.softState.raftState] !== ROLE_LEADER) {
    failAllReadIndexWaiters(
      group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtime.runtimeGeneration);
    return;
  }
  const readStates = readyOrPolled?.readStates;
  if (!Array.isArray(readStates) || readStates.length === 0 ||
      group.pendingReadIndexes.size === 0) {
    return;
  }
  for (let idx = 0; idx < readStates.length; idx += 1) {
    applySingleReadState(group, readStates[idx], runtime);
  }
}

function resolveBarrierConfState(group, expectedGeneration, invokeCoreAt) {
  const cached = group.statusObservation?.confState;
  if (cached !== undefined && cached !== null) return {ok: true, value: cached};
  return invokeCoreAt(group, expectedGeneration, CORE_OPERATION.CONF_STATE);
}

function buildCertifiedReadBarrier(group, waiter, confState, runtimeGeneration) {
  return deepFreeze({
    outcome: CORE_OK,
    readIndex: Number(waiter.certifiedReadIndex),
    appliedIndex: Number(group.appliedIndex),
    term: waiter.term,
    replicaIdentity: group.replicaIdentity,
    groupId: group.groupId,
    confState,
    membershipGenerationIndex: group.membershipGenerationKnown ?
      Number(group.membershipGenerationIndex) : null,
    lifecycleIncarnation: group.lifecycleIncarnation,
    runtimeGeneration,
  });
}

function reconcileSingleWaiter({
  group, waiter, currentTerm, expectedGeneration, runtimeGeneration, invokeCoreAt,
}) {
  if (waiter.settled) return;
  if (waiter.runtimeGeneration !== runtimeGeneration ||
      waiter.lifecycleIncarnation !== group.lifecycleIncarnation) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration));
    return;
  }
  if (currentTerm !== waiter.termBigInt || hasHigherTermInboundQueued(group, waiter.term)) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtimeGeneration));
    return;
  }
  if (waiter.state !== READ_INDEX_WAITER_STATE.AWAITING_APPLY ||
      waiter.certifiedReadIndex === null ||
      group.appliedIndex === null ||
      group.appliedIndex < waiter.certifiedReadIndex) {
    return;
  }
  const conf = resolveBarrierConfState(group, expectedGeneration, invokeCoreAt);
  if (!conf.ok) {
    settleReadIndexWaiter(group, waiter, readIndexRefusal(
      group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration));
    return;
  }
  settleReadIndexWaiter(
    group, waiter, buildCertifiedReadBarrier(group, waiter, conf.value, runtimeGeneration));
}

function isGroupUsableAtGeneration(group, expectedGeneration, runtimeHealth, runtimeGeneration) {
  return !group.closed && runtimeHealth === HEALTHY &&
    expectedGeneration === runtimeGeneration && group.health === USABLE;
}

function readLiveStatusForReconcile(group, expectedGeneration, rawStatus, invokeCoreAt) {
  return rawStatus !== null ?
    {ok: true, value: rawStatus} :
    invokeCoreAt(group, expectedGeneration, CORE_OPERATION.STATUS);
}

function reconcileReadIndexWaiters({
  group, expectedGeneration, runtimeHealth, runtimeGeneration,
  rawStatus = null, invokeCoreAt,
}) {
  if (group.pendingReadIndexes.size === 0) return;
  if (!isGroupUsableAtGeneration(group, expectedGeneration, runtimeHealth, runtimeGeneration)) {
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
    return;
  }
  if (!group.gateOpen || group.reseedHold !== null) {
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration);
    return;
  }
  const status = readLiveStatusForReconcile(group, expectedGeneration, rawStatus, invokeCoreAt);
  if (!status.ok) {
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
    return;
  }
  if (ROLE[status.value.raftState] !== ROLE_LEADER) {
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtimeGeneration);
    return;
  }
  const currentTerm = BigInt(status.value.term);
  for (const waiter of [...group.pendingReadIndexes.values()]) {
    reconcileSingleWaiter({
      group, waiter, currentTerm, expectedGeneration, runtimeGeneration, invokeCoreAt,
    });
  }
}

function immediateReadIndexRefusal(group, request, runtimeHealth, runtimeGeneration) {
  const normalized = normalizeReadIndexRequest(request);
  if (!normalized.ok) {
    return {refusal: readIndexRefusal(group, normalized.reason, runtimeGeneration)};
  }
  if (runtimeHealth === REPLACING || group.closed) {
    return {
      refusal: readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration),
    };
  }
  if (group.reseedHold !== null) {
    return {
      refusal: readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration),
    };
  }
  if (group.pendingReadIndexes.size + group.queuedReadIndexes.size >=
      MAX_PENDING_READ_INDEX_WAITERS) {
    return {
      refusal: readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.QUEUE_FULL, runtimeGeneration),
    };
  }
  return {normalized};
}

function executeReadIndexCommand({
  group, request, runtimeHealth, getRuntimeGeneration, enqueue, perform,
}) {
  const checked = immediateReadIndexRefusal(
    group, request, runtimeHealth, getRuntimeGeneration());
  if (checked.refusal !== undefined) return settledTurn(checked.refusal);
  const waiter = createReadIndexWaiter(group, checked.normalized, getRuntimeGeneration);
  if (waiter.settled) return settledTurn(waiter.result);
  const submission = enqueue(group, () =>
    perform(group, {type: RUNTIME_COMMAND.READ_INDEX, waiter}));
  const finishSubmission = (result) => {
    group.queuedReadIndexes.delete(waiter);
    if (!waiter.settled && result?.outcome !== CORE_OK) {
      settleReadIndexWaiter(
        group, waiter, mapSubmissionFailure(group, result, getRuntimeGeneration()));
    }
  };
  if (submission.settled) {
    finishSubmission(submission.result);
    return waiter.settled ?
      settledTurn(waiter.result) :
      pendingTurn(waiter.deferred.promise);
  }
  submission.pending.then(finishSubmission, () => {
    group.queuedReadIndexes.delete(waiter);
    if (!waiter.settled) {
      settleReadIndexWaiter(group, waiter, readIndexRefusal(
        group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, getRuntimeGeneration()));
    }
  });
  return pendingTurn(waiter.deferred.promise);
}

export {
  MAX_PENDING_READ_INDEX_WAITERS,
  READ_INDEX_WAITER_STATE,
  createReadIndexState,
  executeReadIndexCommand,
  failAllReadIndexWaiters,
  reconcileReadIndexWaiters,
  recordReadyReadStates,
  startReadIndexCommand,
};

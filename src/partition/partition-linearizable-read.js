// Single-shot linearizable partition read bound to a quorum-backed ReadIndex
// barrier and an atomic SQLite applied-position read transaction.
//
// Executes service.raft.readIndex({timeoutMs, signal}) BEFORE opening the
// SQLite read, verifies storage/exclusion fencing and appliedPosition >=
// barrier.readIndex, and stamps readAuthorityWitness with certified provenance.
// Refusals never fall back to non-quorum leader-local reads.

import {
  LEADER_READ_REQUEST_MALFORMED,
  OWNER_FACT_UNAVAILABLE_REASON as LEADER_READ_REFUSAL,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {QUERY_RESULT_REQUEST_FIELD} from '../query/query-result-budget.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  RAFT_OPERATION_OUTCOME,
  RAFT_READ_INDEX_REFUSAL,
} from '../raft/raft-operation-port-constants.js';
import {turnChainValue} from '../raft/raft-rs-turn-answer.js';
import {
  excludedMemberFenceRefusalOf,
  isLocalReplicaExcludedFenced,
} from './partition-membership-recovery-store.js';

const READ_INDEX_REFUSAL_TO_LEADER_READ = Object.freeze({
  [RAFT_READ_INDEX_REFUSAL.NOT_LEADER]: LEADER_READ_REFUSAL.NOT_LEADER,
  [RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST]: LEADER_READ_REFUSAL.NOT_LEADER,
  [RAFT_READ_INDEX_REFUSAL.CURRENT_TERM_NOT_COMMITTED]:
    LEADER_READ_REFUSAL.ELECTION_LOG_NOT_APPLIED,
  [RAFT_READ_INDEX_REFUSAL.CANCELLED]: LEADER_READ_REFUSAL.READ_CANCELLED,
  [RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST]: LEADER_READ_REQUEST_MALFORMED,
});

function resolveLinearizableReadTimeoutMs(service, payload, read, defaultTimeoutMs) {
  if (Number.isSafeInteger(read.timeoutMs) && read.timeoutMs > 0) {
    return read.timeoutMs;
  }
  const deadlineMs = payload?.[QUERY_RESULT_REQUEST_FIELD.DEADLINE_MS];
  if (Number.isFinite(deadlineMs)) {
    const remaining = Math.floor(deadlineMs - service.timeSource.now());
    if (Number.isSafeInteger(remaining) && remaining > 0) {
      return remaining;
    }
  }
  return defaultTimeoutMs;
}

function mapBarrierRefusalReason(barrier) {
  const reason = barrier?.reason;
  if (typeof reason === 'string' && Object.hasOwn(READ_INDEX_REFUSAL_TO_LEADER_READ, reason)) {
    return READ_INDEX_REFUSAL_TO_LEADER_READ[reason];
  }
  return LEADER_READ_REFUSAL.QUORUM_UNAVAILABLE;
}

function matchesBarrierAuthority(authority, barrier) {
  return authority?.role === RAFT_ROLE.LEADER &&
    authority.term === barrier.term &&
    authority.lifecycleIncarnation === barrier.lifecycleIncarnation &&
    authority.runtimeGeneration === barrier.runtimeGeneration;
}

function preBarrierLinearizableRefusal({
  service, read, observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal,
}) {
  if (isLocalReplicaExcludedFenced(service)) {
    return excludedMemberFenceRefusalOf(service);
  }
  if (service.db?.inTransaction === true) {
    return leaderReadRefusal(
      service,
      LEADER_READ_REFUSAL.FOREIGN_TRANSACTION,
      readAuthorityWitnessOf(service, observeOwnAuthority(service), read),
    );
  }
  return null;
}

function stampLinearizableWitness({
  service, after, read, barrier, readPosition, readAuthorityWitnessOf,
}) {
  const base = readAuthorityWitnessOf(service, after, read);
  return Object.freeze({
    ...base,
    linearizable: true,
    certifiedReadIndex: barrier.readIndex,
    term: barrier.term,
    appliedIndex: readPosition,
    commitIndex: Math.max(base.commitIndex ?? 0, barrier.readIndex),
    currentTermApplied: true,
  });
}

function verifyPostReadLinearizableResult({
  service, result, read, barrier,
  observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal,
  remoteQueryAnswer, storePositionOf,
}) {
  if (isLocalReplicaExcludedFenced(service)) {
    return excludedMemberFenceRefusalOf(service);
  }
  const after = observeOwnAuthority(service);
  if (!matchesBarrierAuthority(after, barrier)) {
    return leaderReadRefusal(
      service, LEADER_READ_REFUSAL.NOT_LEADER,
      readAuthorityWitnessOf(service, after, read));
  }
  const readPosition = storePositionOf(result?.appliedPosition);
  if (readPosition === null || readPosition < barrier.readIndex) {
    return leaderReadRefusal(
      service, LEADER_READ_REFUSAL.BELOW_READ_INDEX_BARRIER,
      readAuthorityWitnessOf(service, after, read));
  }
  const witness = stampLinearizableWitness({
    service, after, read, barrier, readPosition, readAuthorityWitnessOf,
  });
  return remoteQueryAnswer(service, result, witness);
}

async function acquireLinearizableBarrier({
  service, payload, read, defaultTimeoutMs,
  observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal,
}) {
  const timeoutMs = resolveLinearizableReadTimeoutMs(service, payload, read, defaultTimeoutMs);
  const barrier = await turnChainValue(service.raft.readIndex({
    timeoutMs,
    signal: payload.signal ?? null,
  }));
  if (barrier?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    const reason = mapBarrierRefusalReason(barrier);
    const witness = readAuthorityWitnessOf(service, observeOwnAuthority(service), read);
    return {
      ok: false,
      refusal: {
        ...leaderReadRefusal(service, reason, witness),
        readIndexRefusal: barrier?.reason ?? null,
      },
    };
  }
  return {ok: true, barrier};
}

async function answerLinearizableLeaderRead(ctx) {
  const {
    service, payload, sql, read,
    executeRemoteQuery, logRemoteQueryHandling, observeOwnAuthority,
    readAuthorityWitnessOf, leaderReadRefusal, remoteQueryFailure,
  } = ctx;
  const preRefusal = preBarrierLinearizableRefusal(ctx);
  if (preRefusal !== null) return preRefusal;
  const acquired = await acquireLinearizableBarrier(ctx);
  if (!acquired.ok) return acquired.refusal;
  const {barrier} = acquired;
  const postBarrierRefusal = preBarrierLinearizableRefusal(ctx);
  if (postBarrierRefusal !== null) return postBarrierRefusal;
  const before = observeOwnAuthority(service);
  if (!matchesBarrierAuthority(before, barrier)) {
    return leaderReadRefusal(
      service, LEADER_READ_REFUSAL.NOT_LEADER,
      readAuthorityWitnessOf(service, before, read));
  }
  logRemoteQueryHandling(service, sql);
  let result;
  try {
    result = await executeRemoteQuery(service, payload, true);
  } catch (error) {
    return remoteQueryFailure(service, sql, error);
  }
  return verifyPostReadLinearizableResult({...ctx, result, barrier});
}

export {answerLinearizableLeaderRead};

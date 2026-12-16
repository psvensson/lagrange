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

function resolveLinearizableReadTimeout(service, payload, read, defaultTimeoutMs) {
  const explicitTimeoutMs =
    Number.isSafeInteger(read.timeoutMs) && read.timeoutMs > 0 ? read.timeoutMs : null;
  const deadlineMs = payload?.[QUERY_RESULT_REQUEST_FIELD.DEADLINE_MS];
  if (!Number.isFinite(deadlineMs)) {
    return {ok: true, timeoutMs: explicitTimeoutMs ?? defaultTimeoutMs};
  }
  const remaining = Math.floor(deadlineMs - service.timeSource.now());
  if (!Number.isSafeInteger(remaining) || remaining <= 0) {
    return {ok: false, timeoutMs: null};
  }
  const timeoutMs = explicitTimeoutMs !== null ?
    Math.min(explicitTimeoutMs, remaining) :
    remaining;
  return {ok: true, timeoutMs};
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
    authority.groupId === barrier.groupId &&
    authority.replicaIdentity === barrier.replicaIdentity &&
    Number.isSafeInteger(barrier.readIndex) &&
    authority.lifecycleIncarnation === barrier.lifecycleIncarnation &&
    authority.runtimeGeneration === barrier.runtimeGeneration;
}

function captureStorageCustody(service) {
  return {
    db: service.db,
    storageIncarnationId: service.storageIncarnationId,
  };
}

function hasStorageCustodyDrift(service, custodyBefore) {
  return service.db !== custodyBefore.db ||
    service.db?.open === false ||
    service.storageIncarnationId !== custodyBefore.storageIncarnationId;
}

function hasReadIndexPort(service) {
  return Boolean(service.raft && service.raft.readIndex instanceof Function);
}

function storageCustodyRefusal({
  service, read, observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal,
}) {
  return leaderReadRefusal(
    service,
    LEADER_READ_REFUSAL.QUORUM_UNAVAILABLE,
    readAuthorityWitnessOf(service, observeOwnAuthority(service), read),
  );
}

function unavailableBarrierRefusal(
  {service, read, observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal},
  reason = LEADER_READ_REFUSAL.QUORUM_UNAVAILABLE,
  readIndexRefusal = null,
) {
  const witness = readAuthorityWitnessOf(service, observeOwnAuthority(service), read);
  return {
    ok: false,
    refusal: {
      ...leaderReadRefusal(service, reason, witness),
      readIndexRefusal,
    },
  };
}

function preBarrierLinearizableRefusal(ctx, custodyBefore) {
  const {service, read, observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal} = ctx;
  let refusal = null;
  if (isLocalReplicaExcludedFenced(service)) {
    refusal = excludedMemberFenceRefusalOf(service);
  } else if (hasStorageCustodyDrift(service, custodyBefore)) {
    refusal = storageCustodyRefusal(ctx);
  } else if (service.db?.inTransaction === true) {
    refusal = leaderReadRefusal(
      service,
      LEADER_READ_REFUSAL.FOREIGN_TRANSACTION,
      readAuthorityWitnessOf(service, observeOwnAuthority(service), read),
    );
  }
  return refusal;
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

function verifyPostReadLinearizableResult(ctx) {
  const {
    service, custodyBefore, result, read, barrier,
    observeOwnAuthority, readAuthorityWitnessOf, leaderReadRefusal,
    remoteQueryAnswer, storePositionOf,
  } = ctx;
  if (isLocalReplicaExcludedFenced(service)) {
    return excludedMemberFenceRefusalOf(service);
  }
  if (hasStorageCustodyDrift(service, custodyBefore)) {
    return storageCustodyRefusal(ctx);
  }
  if (!resolveLinearizableReadTimeout(service, ctx.payload, read, ctx.defaultTimeoutMs).ok) {
    return unavailableBarrierRefusal(ctx).refusal;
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

async function acquireLinearizableBarrier(ctx) {
  const {service, payload, read, defaultTimeoutMs} = ctx;
  if (!hasReadIndexPort(service)) {
    return unavailableBarrierRefusal(ctx);
  }
  const resolved = resolveLinearizableReadTimeout(service, payload, read, defaultTimeoutMs);
  if (!resolved.ok) {
    return unavailableBarrierRefusal(ctx);
  }
  const barrier = await turnChainValue(service.raft.readIndex({
    timeoutMs: resolved.timeoutMs,
    signal: payload.signal ?? null,
  }));
  if (barrier?.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    return unavailableBarrierRefusal(
      ctx, mapBarrierRefusalReason(barrier), barrier?.reason ?? null);
  }
  return {ok: true, barrier};
}

async function answerLinearizableLeaderRead(ctx) {
  const {
    service, payload, sql, read,
    executeRemoteQuery, logRemoteQueryHandling, observeOwnAuthority,
    readAuthorityWitnessOf, leaderReadRefusal, remoteQueryFailure,
  } = ctx;
  const custodyBefore = captureStorageCustody(service);
  const preRefusal = preBarrierLinearizableRefusal(ctx, custodyBefore);
  if (preRefusal !== null) return preRefusal;
  const acquired = await acquireLinearizableBarrier(ctx);
  if (!acquired.ok) return acquired.refusal;
  const {barrier} = acquired;
  const postBarrierRefusal = preBarrierLinearizableRefusal(ctx, custodyBefore);
  if (postBarrierRefusal !== null) return postBarrierRefusal;
  if (!resolveLinearizableReadTimeout(service, payload, read, ctx.defaultTimeoutMs).ok) {
    return unavailableBarrierRefusal(ctx).refusal;
  }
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
  return verifyPostReadLinearizableResult({...ctx, custodyBefore, result, barrier});
}

export {answerLinearizableLeaderRead};

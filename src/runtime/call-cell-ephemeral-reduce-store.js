/**
 * Bounded in-memory reduce coordination store for unkeyed nested `#call-`
 * CallCell invocations whose durable replay custody is owned by the enclosing
 * parent RequestCell/CallCell. Preserves exact slot-row and result-row shapes
 * and fail-closed lease/conflict/capacity semantics with zero Raft SQL writes.
 */

const NESTED_CALL_INVOCATION_MARKER = '#call-';
const EMPTY_PARTIAL_JSON = '[]';
const SEED_SLOT_EMPTY_REPLICA = '';
const SEED_EMPTY_JSON = '';
const DEFAULT_MAX_EPHEMERAL_INVOCATIONS = 4096;
const EPHEMERAL_SWEEP_INTERVAL = 64;
const ZERO_TIMESTAMP = 0;
const DUPLICATE_SEED_ERROR_CODE = 'SQLITE_CONSTRAINT_PRIMARYKEY';
const DUPLICATE_SEED_ERROR_MESSAGE =
  'UNIQUE constraint failed: ephemeral call_cell_reduce_slots';

function isEphemeralNestedInvocation(invocationId, admissionMeta) {
  return typeof invocationId === 'string' && invocationId.length > 0 &&
    invocationId.includes(NESTED_CALL_INVOCATION_MARKER) && !admissionMeta;
}

function createDuplicateSeedError() {
  const error = new Error(DUPLICATE_SEED_ERROR_MESSAGE);
  error.code = DUPLICATE_SEED_ERROR_CODE;
  return error;
}

function createSeededSlotRow(slotId, seededAt) {
  return {
    slot_id: slotId,
    replica_id: SEED_SLOT_EMPTY_REPLICA,
    lease_expires_at: seededAt,
    partial_json: EMPTY_PARTIAL_JSON,
    computed_at: ZERO_TIMESTAMP,
  };
}

function maxSlotLeaseExpiry(slots) {
  let maxExpiry = ZERO_TIMESTAMP;
  for (const row of slots.values()) {
    const expiry = Number(row.lease_expires_at);
    if (expiry > maxExpiry) maxExpiry = expiry;
  }
  return maxExpiry;
}

function isEntryExpiredAt(entry, atMs, leaseMs) {
  const seedGraceExpiry = entry.seededAt + leaseMs;
  return Math.max(seedGraceExpiry, maxSlotLeaseExpiry(entry.slots)) <= atMs;
}

function isEntryReclaimableAt(entry, reclaimBefore) {
  return entry.seededAt <= reclaimBefore && maxSlotLeaseExpiry(entry.slots) <= reclaimBefore;
}

function reconcileExistingEntry(entry, slotIds, seededAt) {
  let hasMissingSlot = false;
  for (const slotId of slotIds) {
    if (!entry.slots.has(slotId)) hasMissingSlot = true;
  }
  if (!hasMissingSlot) {
    throw createDuplicateSeedError();
  }
  for (const existing of entry.slots.values()) {
    if (existing.replica_id !== SEED_SLOT_EMPTY_REPLICA ||
        Number(existing.computed_at) !== ZERO_TIMESTAMP) {
      throw createDuplicateSeedError();
    }
  }
  entry.seededAt = seededAt;
  entry.resultRow.computed_at = seededAt;
  for (const existing of entry.slots.values()) {
    existing.lease_expires_at = seededAt;
    existing.partial_json = EMPTY_PARTIAL_JSON;
    existing.computed_at = ZERO_TIMESTAMP;
  }
  for (const slotId of slotIds) {
    if (!entry.slots.has(slotId)) entry.slots.set(slotId, createSeededSlotRow(slotId, seededAt));
  }
  return {slotIds};
}

function createEphemeralReduceStore({
  createFailure,
  leaseMs,
  maxEntries = DEFAULT_MAX_EPHEMERAL_INVOCATIONS,
  reasons,
}) {
  const entries = new Map();
  let seedCountSinceSweep = 0;

  function sweepExpiredAt(atMs) {
    for (const [invocationId, entry] of entries.entries()) {
      if (isEntryExpiredAt(entry, atMs, leaseMs)) entries.delete(invocationId);
    }
    seedCountSinceSweep = 0;
  }

  function has(invocationId) {
    return entries.has(invocationId);
  }

  function seedInvocation(invocationId, slotIds, seededAt) {
    const existing = entries.get(invocationId);
    if (existing) return reconcileExistingEntry(existing, slotIds, seededAt);
    seedCountSinceSweep += 1;
    if (entries.size >= maxEntries || seedCountSinceSweep >= EPHEMERAL_SWEEP_INTERVAL) {
      sweepExpiredAt(seededAt);
    }
    if (entries.size >= maxEntries) {
      throw createFailure(reasons.SLOT_UNAVAILABLE, invocationId);
    }
    const slots = new Map();
    for (const slotId of slotIds) slots.set(slotId, createSeededSlotRow(slotId, seededAt));
    entries.set(invocationId, {
      seededAt,
      slots,
      resultRow: {
        result_id: invocationId,
        result_json: SEED_EMPTY_JSON,
        computed_at: seededAt,
        source_snapshot_json: SEED_EMPTY_JSON,
      },
    });
    return {slotIds};
  }

  function readSlotRows(invocationId) {
    const entry = entries.get(invocationId);
    if (!entry) return [];
    const rows = [];
    for (const row of entry.slots.values()) rows.push({...row});
    return rows;
  }

  function readResultRow(invocationId) {
    const entry = entries.get(invocationId);
    return entry ? {...entry.resultRow} : null;
  }

  function updateResultWitness(invocationId, witness, atMs) {
    const entry = entries.get(invocationId);
    if (!entry) return;
    entry.resultRow.computed_at = atMs;
    entry.resultRow.source_snapshot_json = JSON.stringify(witness ?? null);
  }

  function acquireReduceLease(invocationId, replicaId, slotId, atMs) {
    const entry = entries.get(invocationId);
    const row = entry?.slots.get(slotId);
    if (!row || (row.replica_id !== replicaId && Number(row.lease_expires_at) > atMs)) {
      throw createFailure(reasons.SLOT_UNAVAILABLE, invocationId);
    }
    if (row.replica_id !== replicaId) {
      row.partial_json = EMPTY_PARTIAL_JSON;
      row.computed_at = ZERO_TIMESTAMP;
    }
    const leaseExpiresAt = atMs + leaseMs;
    row.replica_id = replicaId;
    row.lease_expires_at = leaseExpiresAt;
    return {
      invocation_id: invocationId,
      slot_id: slotId,
      replica_id: replicaId,
      lease_expires_at: leaseExpiresAt,
    };
  }

  function releaseReduceLease(invocationId, replicaId, slotId) {
    const row = entries.get(invocationId)?.slots.get(slotId);
    if (row && row.replica_id === replicaId) row.lease_expires_at = ZERO_TIMESTAMP;
  }

  function publishPartial(invocationId, slotId, replicaId, partialJson, computedAt) {
    const row = entries.get(invocationId)?.slots.get(slotId);
    if (!row || row.replica_id !== replicaId) return;
    if (Number(row.computed_at) === ZERO_TIMESTAMP ||
        row.partial_json === EMPTY_PARTIAL_JSON ||
        row.partial_json === partialJson) {
      row.partial_json = partialJson;
      row.computed_at = Math.trunc(computedAt);
      return;
    }
    throw createFailure(reasons.DELIVERY_CONFLICT, invocationId);
  }

  function publishFinalSnapshot(invocationId, witness, computedAt) {
    entries.delete(invocationId);
    return {computedAt, witness};
  }

  function reclaimExpired(reclaimBefore) {
    for (const [invocationId, entry] of entries.entries()) {
      if (isEntryReclaimableAt(entry, reclaimBefore)) entries.delete(invocationId);
    }
  }

  return Object.freeze({
    acquireReduceLease,
    has,
    publishFinalSnapshot,
    publishPartial,
    readResultRow,
    readSlotRows,
    reclaimExpired,
    releaseReduceLease,
    seedInvocation,
    updateResultWitness,
  });
}

export {
  DEFAULT_MAX_EPHEMERAL_INVOCATIONS,
  createEphemeralReduceStore,
  isEphemeralNestedInvocation,
};

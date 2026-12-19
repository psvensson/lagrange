/**
 * Data-local call activation leases (sole owner of the lease grammar).
 *
 * A lease row is a BOUNDED demand signal: "a call shard resolved to this
 * node needs a ready Cell of this service there". The call invocation
 * owner publishes it when host-restricted route selection fails typed
 * HOST_CELL_UNAVAILABLE; the placement planner consumes LIVE leases as
 * deterministic activation pins. The invoker never schedules anything —
 * the planner remains the only placement decider, and an expired lease
 * simply stops pinning so the existing surplus cure reclaims the
 * activated replica.
 *
 * The demand is system-derived (from canonical partition topology), never
 * caller placement: the caller cannot name a node, only a Binding.
 */

import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {SQL} from '../constants/sql.js';

const ACTIVATION_LEASE_ID_SEPARATOR = '@';
const SQL_SINGLE_QUOTE_ESCAPE = '\'\'';
const SINGLE_AFFECTED_ROW = 1;
const ZERO_AFFECTED_ROWS = 0;
const MAX_KNOWN_LEASE_ENTRIES = 4096;
const TYPE_FUNCTION = 'function';
const TYPE_NUMBER = 'number';
const TYPE_OBJECT = 'object';
const TYPE_STRING = 'string';
const ACTIVATION_LEASE_RENEWAL_OUTCOME = Object.freeze({
  FRESH: 'fresh',
  NOT_LEASED: 'not_leased',
  RENEWED: 'renewed',
});
const ACTIVATION_LEASE_INSERT_COLUMNS =
  '(lease_id, service_id, node_id, lease_expires_at, requested_at) ' +
  `${SQL.VALUES} `;
const ACTIVATION_LEASE_SELECT_COLUMNS =
  'lease_id, service_id, node_id, lease_expires_at, requested_at';
const CALL_ACTIVATION_LEASE_ERROR_CODE = Object.freeze({
  LEASE_NOT_PERSISTED: 'CALL_ACTIVATION_LEASE_NOT_PERSISTED',
  QUERY_FAILED: 'CALL_ACTIVATION_LEASE_QUERY_FAILED',
});
const CALL_ACTIVATION_LEASE_MESSAGE = Object.freeze({
  CONSTRUCTOR_REQUIRES:
    'createCallActivationLeaseOwner requires executeInternal, leaseMs, ' +
    'and nowProvider',
  INVALID_NOW:
    'publishActivationLease requires nowProvider to return a finite number',
  LEASE_NOT_PERSISTED:
    'call activation lease row absent after authoritative publish',
  PUBLISH_REQUIRES:
    'publishActivationLease requires a service id and a node id',
  QUERY_FAILED: 'call activation lease query failed',
  READ_REQUIRES: 'readLease requires a service id and a node id',
  RENEW_REQUIRES:
    'renewActivationLeaseIfApproachingExpiry requires a service id and a ' +
    'node id',
});

function sqlLiteral(value) {
  return typeof value === TYPE_NUMBER && Number.isFinite(value) ?
    String(value) :
    `'${String(value).replace(/'/g, SQL_SINGLE_QUOTE_ESCAPE)}'`;
}

function isNonEmptyString(value) {
  return typeof value === TYPE_STRING && value.length > 0;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === TYPE_OBJECT;
}

function buildActivationLeaseId(serviceId, nodeId) {
  return `${serviceId}${ACTIVATION_LEASE_ID_SEPARATOR}${nodeId}`;
}

function extractAffectedRows(result) {
  const raw = result?.affectedRows;
  return Number.isSafeInteger(raw) && raw >= ZERO_AFFECTED_ROWS ? raw : null;
}

function attachFailureDiagnostics(error, result) {
  if (isNonEmptyString(result?.failureCode)) {
    error.failureCode = result.failureCode;
  }
  if (isPlainObject(result?.firstFailedParticipant)) {
    error.firstFailedParticipant = result.firstFailedParticipant;
  }
  if (Array.isArray(result?.participantFailures)) {
    error.participantFailures = result.participantFailures;
  }
  return error;
}

function assertQuerySuccess(result) {
  if (!isPlainObject(result) || result.success !== true) {
    const message = isNonEmptyString(result?.error) ?
      result.error :
      CALL_ACTIVATION_LEASE_MESSAGE.QUERY_FAILED;
    const error = new Error(message);
    error.code = isNonEmptyString(result?.errorCode) ?
      result.errorCode :
      CALL_ACTIVATION_LEASE_ERROR_CODE.QUERY_FAILED;
    throw attachFailureDiagnostics(error, result);
  }
  return result;
}

function createLeaseNotPersistedError(leaseId) {
  const error = new Error(CALL_ACTIVATION_LEASE_MESSAGE.LEASE_NOT_PERSISTED);
  error.code = CALL_ACTIVATION_LEASE_ERROR_CODE.LEASE_NOT_PERSISTED;
  error.leaseId = leaseId;
  return error;
}

/**
 * Planner-side pure reader: the node ids of this service's LIVE
 * activation leases, deduplicated. Reads only the canonical CDC-fed
 * cache rows — no parallel state.
 *
 * @param {object} options {systemTableCache, serviceId, nowMs}
 * @return {string[]} sorted live pinned node ids
 */
function liveActivationPinNodeIds({systemTableCache, serviceId, nowMs}) {
  const rows =
    systemTableCache?.getAll?.(SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES) ||
    [];
  const nodes = new Set();
  for (const row of rows) {
    if (row?.service_id === serviceId &&
        isNonEmptyString(row?.node_id) &&
        Number(row?.lease_expires_at) > nowMs) {
      nodes.add(row.node_id);
    }
  }
  return [...nodes].sort();
}

/**
 * Planner-side pure reader: node ids of this service's EXPIRED activation
 * leases (excluding any node that also holds a live lease). Lets surplus
 * reclamation reclaim expired temporary activations before disturbing
 * unpinned base incumbents, without ever resurrecting expired leases.
 *
 * @param {object} options {systemTableCache, serviceId, nowMs}
 * @return {string[]} sorted expired-lease node ids
 */
function classifyActivationLeaseRow(row, serviceId, nowMs) {
  if (row?.service_id !== serviceId || !isNonEmptyString(row?.node_id)) {
    return null;
  }
  const expiresAt = Number(row?.lease_expires_at);
  if (!Number.isFinite(expiresAt)) return null;
  return {expired: expiresAt <= nowMs, nodeId: row.node_id};
}

function expiredActivationLeaseNodeIds({systemTableCache, serviceId, nowMs}) {
  const rows =
    systemTableCache?.getAll?.(SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES) ||
    [];
  const live = new Set();
  const expired = new Set();
  for (const row of rows) {
    const entry = classifyActivationLeaseRow(row, serviceId, nowMs);
    if (!entry) continue;
    (entry.expired ? expired : live).add(entry.nodeId);
  }
  for (const nodeId of live) expired.delete(nodeId);
  return [...expired].sort();
}

const NO_FOLLOW_UP_PUBLISH = Object.freeze({scheduled: false});

function createFollowUpPublish(requestedAt, leaseExpiresAt) {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {
    leaseExpiresAt,
    promise,
    reject,
    requestedAt,
    resolve,
    scheduled: true,
  };
}

function enqueueFollowUpPublish(flight, requestedAt, leaseExpiresAt) {
  if (!flight.followUp.scheduled) {
    flight.followUp = createFollowUpPublish(requestedAt, leaseExpiresAt);
  } else if (leaseExpiresAt > flight.followUp.leaseExpiresAt) {
    flight.followUp.requestedAt = requestedAt;
    flight.followUp.leaseExpiresAt = leaseExpiresAt;
  }
  return flight.followUp.promise;
}

function readActivationLeaseSnapshot(systemTableCache, table, leaseId) {
  const row = systemTableCache?.get?.(table, leaseId);
  const expiresAt = Number(row?.lease_expires_at);
  if (!row || !Number.isFinite(expiresAt)) {
    return {present: false};
  }
  return {leaseExpiresAt: expiresAt, present: true};
}

function readInFlightTargetExpiry(activeFlight) {
  if (!activeFlight) {
    return {present: false};
  }
  const target = activeFlight.followUp.scheduled ?
    activeFlight.followUp.leaseExpiresAt :
    activeFlight.leaseExpiresAt;
  return Number.isFinite(target) ?
    {leaseExpiresAt: target, present: true} :
    {present: false};
}

function pruneKnownLeaseEntries(knownLeaseExpiryByLeaseId, nowMs) {
  if (knownLeaseExpiryByLeaseId.size < MAX_KNOWN_LEASE_ENTRIES) {
    return;
  }
  for (const [entryLeaseId, expiry] of knownLeaseExpiryByLeaseId.entries()) {
    if (expiry <= nowMs) {
      knownLeaseExpiryByLeaseId.delete(entryLeaseId);
    }
  }
  if (knownLeaseExpiryByLeaseId.size >= MAX_KNOWN_LEASE_ENTRIES) {
    const oldestKey = knownLeaseExpiryByLeaseId.keys().next().value;
    if (oldestKey !== undefined) {
      knownLeaseExpiryByLeaseId.delete(oldestKey);
    }
  }
}

function readActiveKnownLeaseExpiry(
  knownLeaseExpiryByLeaseId,
  leaseId,
  nowMs,
) {
  const localKnown = knownLeaseExpiryByLeaseId.get(leaseId);
  if (typeof localKnown !== TYPE_NUMBER || !Number.isFinite(localKnown)) {
    return {present: false};
  }
  if (localKnown <= nowMs) {
    knownLeaseExpiryByLeaseId.delete(leaseId);
    return {present: false};
  }
  return {leaseExpiresAt: localKnown, present: true};
}

function evaluateActivationLeaseRenewalState({
  halfLifeMs,
  inFlightByLeaseId,
  knownLeaseExpiryByLeaseId,
  leaseId,
  nowMs,
  snapshot,
}) {
  let maxExpiry = Number.NEGATIVE_INFINITY;
  if (snapshot.present) {
    maxExpiry = Math.max(maxExpiry, snapshot.leaseExpiresAt);
  }
  const known = readActiveKnownLeaseExpiry(
    knownLeaseExpiryByLeaseId,
    leaseId,
    nowMs,
  );
  if (known.present) {
    maxExpiry = Math.max(maxExpiry, known.leaseExpiresAt);
  }
  const inFlight = readInFlightTargetExpiry(inFlightByLeaseId.get(leaseId));
  if (inFlight.present) {
    maxExpiry = Math.max(maxExpiry, inFlight.leaseExpiresAt);
  }
  if (!(maxExpiry > nowMs)) {
    return Object.freeze({
      leaseId,
      outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.NOT_LEASED,
      shouldRenew: false,
    });
  }
  if (maxExpiry - nowMs > halfLifeMs) {
    return Object.freeze({
      leaseExpiresAt: maxExpiry,
      leaseId,
      outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.FRESH,
      shouldRenew: false,
    });
  }
  return Object.freeze({
    leaseExpiresAt: maxExpiry,
    leaseId,
    outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.RENEWED,
    shouldRenew: true,
  });
}

function createActivationLeaseRenewer({
  halfLifeMs,
  inFlightByLeaseId,
  knownLeaseExpiryByLeaseId,
  nowProvider,
  ownerOptions,
  publishActivationLease,
  table,
}) {
  const configuredProjection = ownerOptions?.systemTableCache ?? null;
  return async function renewActivationLeaseIfApproachingExpiry(
    serviceId,
    nodeId,
    renewOptions = {},
  ) {
    if (!isNonEmptyString(serviceId) || !isNonEmptyString(nodeId)) {
      throw new TypeError(CALL_ACTIVATION_LEASE_MESSAGE.RENEW_REQUIRES);
    }
    const nowMs = Number(nowProvider());
    if (!Number.isFinite(nowMs)) {
      throw new RangeError(CALL_ACTIVATION_LEASE_MESSAGE.INVALID_NOW);
    }
    const leaseId = buildActivationLeaseId(serviceId, nodeId);
    const snapshot = readActivationLeaseSnapshot(
      renewOptions?.systemTableCache ?? configuredProjection,
      table,
      leaseId,
    );
    const decision = evaluateActivationLeaseRenewalState({
      halfLifeMs,
      inFlightByLeaseId,
      knownLeaseExpiryByLeaseId,
      leaseId,
      nowMs,
      snapshot,
    });
    if (!decision.shouldRenew) {
      return decision.leaseExpiresAt === undefined ?
        Object.freeze({leaseId, outcome: decision.outcome}) :
        Object.freeze({
          leaseExpiresAt: decision.leaseExpiresAt,
          leaseId,
          outcome: decision.outcome,
        });
    }
    const renewed = await publishActivationLease(serviceId, nodeId);
    return Object.freeze({
      leaseExpiresAt: renewed.leaseExpiresAt,
      leaseId: renewed.leaseId,
      outcome: ACTIVATION_LEASE_RENEWAL_OUTCOME.RENEWED,
    });
  };
}

function createCallActivationLeaseOwner(options = {}) {
  const executeInternal = options.executeInternal;
  const leaseMs = options.leaseMs;
  const nowProvider = options.nowProvider;
  if (typeof executeInternal !== TYPE_FUNCTION ||
      !Number.isFinite(leaseMs) || leaseMs <= 0 ||
      typeof nowProvider !== TYPE_FUNCTION) {
    throw new TypeError(CALL_ACTIVATION_LEASE_MESSAGE.CONSTRUCTOR_REQUIRES);
  }
  const table = SYSTEM_TABLE_NAME.CALL_ACTIVATION_LEASES;
  const halfLifeMs = Math.max(1, Math.floor(leaseMs / 2));
  const inFlightByLeaseId = new Map();
  const knownLeaseExpiryByLeaseId = new Map();

  function recordKnownLeaseExpiry(leaseId, leaseExpiresAt, nowMs) {
    if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= nowMs) {
      return;
    }
    const prior = knownLeaseExpiryByLeaseId.get(leaseId);
    if (prior !== undefined && prior >= leaseExpiresAt) {
      return;
    }
    pruneKnownLeaseEntries(knownLeaseExpiryByLeaseId, nowMs);
    knownLeaseExpiryByLeaseId.set(leaseId, leaseExpiresAt);
  }

  async function readLeaseById(leaseId) {
    const result = assertQuerySuccess(
      await executeInternal(
        `${SQL.SELECT} ${ACTIVATION_LEASE_SELECT_COLUMNS} ` +
        `FROM ${table} ${SQL.WHERE} lease_id = ${sqlLiteral(leaseId)}`,
        [],
      ),
    );
    const rows = result.results || result.rows || [];
    return rows[0] || null;
  }

  async function readLease(serviceId, nodeId) {
    if (!isNonEmptyString(serviceId) || !isNonEmptyString(nodeId)) {
      throw new TypeError(CALL_ACTIVATION_LEASE_MESSAGE.READ_REQUIRES);
    }
    return readLeaseById(buildActivationLeaseId(serviceId, nodeId));
  }

  async function resolveAuthoritativeExpiry(leaseId, requestedExpiry) {
    const existing = await readLeaseById(leaseId);
    const storedExpiry = Number(existing?.lease_expires_at);
    if (!existing || !Number.isFinite(storedExpiry) ||
        storedExpiry < requestedExpiry) {
      throw createLeaseNotPersistedError(leaseId);
    }
    return storedExpiry;
  }

  async function persistActivationLease(
    serviceId, nodeId, leaseId, requestedAt, leaseExpiresAt,
  ) {
    const insertResult = assertQuerySuccess(
      await executeInternal(
        `${SQL.INSERT_OR_IGNORE_INTO} ${table} ` +
        ACTIVATION_LEASE_INSERT_COLUMNS +
        `(${sqlLiteral(leaseId)}, ${sqlLiteral(serviceId)}, ` +
        `${sqlLiteral(nodeId)}, ${leaseExpiresAt}, ${requestedAt})`,
        [],
      ),
    );
    if (extractAffectedRows(insertResult) === SINGLE_AFFECTED_ROW) {
      return Object.freeze({leaseExpiresAt, leaseId});
    }
    const updateResult = assertQuerySuccess(
      await executeInternal(
        `${SQL.UPDATE} ${table} ${SQL.SET} ` +
        `lease_expires_at = ${leaseExpiresAt}, ` +
        `requested_at = ${requestedAt} ` +
        `${SQL.WHERE} lease_id = ${sqlLiteral(leaseId)} ` +
        `${SQL.AND} lease_expires_at < ${leaseExpiresAt}`,
        [],
      ),
    );
    const effectiveExpiresAt =
      extractAffectedRows(updateResult) === SINGLE_AFFECTED_ROW ?
        leaseExpiresAt :
        await resolveAuthoritativeExpiry(leaseId, leaseExpiresAt);
    return Object.freeze({leaseExpiresAt: effectiveExpiresAt, leaseId});
  }

  function startInFlightPublish(
    flight, serviceId, nodeId, leaseId, requestedAt, leaseExpiresAt,
  ) {
    flight.leaseExpiresAt = leaseExpiresAt;
    const flightPromise = persistActivationLease(
      serviceId, nodeId, leaseId, requestedAt, leaseExpiresAt,
    ).then(
      (result) => {
        recordKnownLeaseExpiry(leaseId, result.leaseExpiresAt, requestedAt);
        const next = flight.followUp;
        flight.followUp = NO_FOLLOW_UP_PUBLISH;
        if (!next.scheduled) {
          inFlightByLeaseId.delete(leaseId);
          return result;
        }
        if (result.leaseExpiresAt >= next.leaseExpiresAt) {
          inFlightByLeaseId.delete(leaseId);
          next.resolve(result);
          return result;
        }
        const nextFlight = startInFlightPublish(
          flight, serviceId, nodeId, leaseId,
          next.requestedAt, next.leaseExpiresAt,
        );
        nextFlight.then(next.resolve, next.reject);
        return result;
      },
      (error) => {
        const next = flight.followUp;
        flight.followUp = NO_FOLLOW_UP_PUBLISH;
        if (!next.scheduled) {
          inFlightByLeaseId.delete(leaseId);
        } else {
          const nextFlight = startInFlightPublish(
            flight, serviceId, nodeId, leaseId,
            next.requestedAt, next.leaseExpiresAt,
          );
          nextFlight.then(next.resolve, next.reject);
        }
        throw error;
      },
    );
    flight.promise = flightPromise;
    return flightPromise;
  }

  /**
   * Publish or refresh the bounded activation lease for (service, node).
   * Uses single-flight in-flight coalescing per lease id (with zero post-settle
   * caching and monotonic chaining when a concurrent caller requests a later
   * expiry) backed by idempotent INSERT OR IGNORE followed by a monotonic
   * guarded UPDATE so concurrent publishers never race on the unique
   * (service_id, node_id) constraint and a lagging request can never shorten a
   * newer lease.
   *
   * @param {string} serviceId Binding-derived service definition id
   * @param {string} nodeId the shard host node needing a ready Cell
   * @return {Promise<object>} frozen {leaseId, leaseExpiresAt}
   */
  async function publishActivationLease(serviceId, nodeId) {
    if (!isNonEmptyString(serviceId) || !isNonEmptyString(nodeId)) {
      throw new TypeError(CALL_ACTIVATION_LEASE_MESSAGE.PUBLISH_REQUIRES);
    }
    const leaseId = buildActivationLeaseId(serviceId, nodeId);
    const requestedAt = Number(nowProvider());
    if (!Number.isFinite(requestedAt)) {
      throw new RangeError(CALL_ACTIVATION_LEASE_MESSAGE.INVALID_NOW);
    }
    const leaseExpiresAt = requestedAt + leaseMs;
    const active = inFlightByLeaseId.get(leaseId);
    if (active) {
      if (leaseExpiresAt <= active.leaseExpiresAt) {
        return active.promise;
      }
      return enqueueFollowUpPublish(active, requestedAt, leaseExpiresAt);
    }
    const flight = {
      followUp: NO_FOLLOW_UP_PUBLISH,
      leaseExpiresAt,
      promise: Promise.resolve(),
    };
    inFlightByLeaseId.set(leaseId, flight);
    return startInFlightPublish(
      flight, serviceId, nodeId, leaseId, requestedAt, leaseExpiresAt,
    );
  }

  /**
   * Renew an existing LIVE activation lease on a healthy shard hit only when
   * its remaining TTL has entered the second half-life (`0 < remaining <=
   * leaseMs / 2`). Unleased or already-expired hosts (e.g. unpinned base RF
   * replicas) emit zero writes; fresh or already-renewing leases coalesce
   * cleanly with zero follow-up storm.
   */
  const renewActivationLeaseIfApproachingExpiry = createActivationLeaseRenewer({
    halfLifeMs,
    inFlightByLeaseId,
    knownLeaseExpiryByLeaseId,
    nowProvider,
    ownerOptions: options,
    publishActivationLease,
    table,
  });

  return Object.freeze({
    publishActivationLease,
    readLease,
    renewActivationLeaseIfApproachingExpiry,
  });
}

export {
  ACTIVATION_LEASE_RENEWAL_OUTCOME,
  buildActivationLeaseId,
  createCallActivationLeaseOwner,
  expiredActivationLeaseNodeIds,
  liveActivationPinNodeIds,
};

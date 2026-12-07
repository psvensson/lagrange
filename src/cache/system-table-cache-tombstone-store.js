import {COLUMN} from '../constants/index.js';
import {
  getRecordHlc,
  getRecordTimestamp,
} from './system-table-cache-row-merge.js';

const TOMBSTONE_TTL_MS = 30000;
const TOMBSTONE_MAX_PER_TABLE = 1024;

function versionStampsOf(source) {
  const createdAt = Number(source?.[COLUMN.CREATED_AT]);
  return {
    hlc: getRecordHlc(source),
    updatedAt: getRecordTimestamp(source),
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : null,
  };
}

// Without an HLC pair, a write of the deleted incarnation (same creation
// identity) that is not strictly newer than the deleted row is a replay of
// the removed row, never a recreation.
function writeReplaysDeletedIncarnation(incoming, tombstone) {
  return Number.isFinite(tombstone.createdAt) &&
    incoming.createdAt === tombstone.createdAt &&
    Number.isFinite(incoming.updatedAt) &&
    Number.isFinite(tombstone.updatedAt) &&
    incoming.updatedAt <= tombstone.updatedAt;
}

function effectiveTimestampOf(stamps) {
  if (Number.isFinite(stamps?.hlc?.physical)) {
    return stamps.hlc.physical;
  }
  return Number.isFinite(stamps?.updatedAt) ? stamps.updatedAt : null;
}

function incomingFollowsAuthoritativeObservation(incoming, tombstone) {
  if (!Number.isFinite(tombstone.authoritativeObservedAtMs)) {
    return false;
  }
  const incomingTimestamp = effectiveTimestampOf(incoming);
  return Number.isFinite(incomingTimestamp) &&
    incomingTimestamp > tombstone.authoritativeObservedAtMs;
}

function writeFollowsAuthoritativeObservation(data, observedAtMs) {
  const incomingTimestamp = effectiveTimestampOf(versionStampsOf(data));
  return Number.isFinite(incomingTimestamp) &&
    incomingTimestamp > observedAtMs;
}

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeNonNegativeIntegerOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safePositiveIntegerOrNull(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function compareSamePartitionRaftPosition(
  incomingPartitionId,
  incomingLogIndex,
  frontierPartitionId,
  frontierAppliedIndex,
) {
  const inPartition = nonEmptyStringOrNull(incomingPartitionId);
  const basePartition = nonEmptyStringOrNull(frontierPartitionId);
  const inIndex = safePositiveIntegerOrNull(incomingLogIndex);
  const baseIndex = safeNonNegativeIntegerOrNull(frontierAppliedIndex);
  if (!inPartition || !basePartition || inPartition !== basePartition ||
      inIndex === null || baseIndex === null) {
    return null;
  }
  return inIndex - baseIndex;
}

function authoritativeRaftSupersedesOrder(tombstone, options) {
  const opts = options || {};
  const readOrder = compareSamePartitionRaftPosition(
    opts.incomingAuthoritativePartitionId,
    opts.incomingAuthoritativeAppliedIndex,
    tombstone.authoritativePartitionId,
    tombstone.authoritativeAppliedIndex,
  );
  if (readOrder !== null) {
    return readOrder;
  }
  return compareSamePartitionRaftPosition(
    opts.sourcePartition,
    opts.sourceLogIndex,
    tombstone.authoritativePartitionId,
    tombstone.authoritativeAppliedIndex,
  );
}

function incomingOutranksTombstoneStamps(incoming, tombstone) {
  if (incoming.hlc && tombstone.hlc) {
    return incoming.hlc.compare(tombstone.hlc) > 0;
  }
  const incomingTimestamp = effectiveTimestampOf(incoming);
  const tombstoneTimestamp = effectiveTimestampOf(tombstone);
  return Number.isFinite(incomingTimestamp) &&
    (!Number.isFinite(tombstoneTimestamp) || incomingTimestamp > tombstoneTimestamp);
}

function normalizeRaftPair(partitionId, appliedIndex) {
  const validPartition = nonEmptyStringOrNull(partitionId);
  const validIndex = safeNonNegativeIntegerOrNull(appliedIndex);
  return validPartition && validIndex !== null ?
    {partitionId: validPartition, appliedIndex: validIndex} :
    {partitionId: null, appliedIndex: null};
}

function authoritativeWriteSupersedesTombstone(incoming, tombstone, options = {}) {
  const raftOrder = authoritativeRaftSupersedesOrder(tombstone, options);
  if (raftOrder !== null) {
    return raftOrder > 0;
  }
  const incomingObservedAtMs = options.incomingAuthoritativeObservedAtMs ?? null;
  if (Number.isFinite(incomingObservedAtMs) &&
      Number.isFinite(tombstone.authoritativeObservedAtMs) &&
      incomingObservedAtMs > tombstone.authoritativeObservedAtMs) {
    return true;
  }
  return incomingFollowsAuthoritativeObservation(incoming, tombstone) &&
    incomingOutranksTombstoneStamps(incoming, tombstone);
}

function completeObservationSupersedesTombstone(observedAtMs, tombstone) {
  if (!Number.isFinite(observedAtMs)) {
    return false;
  }
  const causalBoundaries = [
    effectiveTimestampOf(tombstone),
    tombstone.authoritativeObservedAtMs,
  ].filter((value) => Number.isFinite(value));
  return causalBoundaries.length > 0 &&
    causalBoundaries.every((boundary) => observedAtMs > boundary);
}

function observationSupersedesDeletedAt(incomingObservedAtMs, deletedAtMs) {
  return Number.isFinite(incomingObservedAtMs) &&
    Number.isFinite(deletedAtMs) &&
    incomingObservedAtMs > deletedAtMs;
}

function writeFollowsDeletionTimestamp(incoming, tombstone) {
  if (writeReplaysDeletedIncarnation(incoming, tombstone)) {
    return false;
  }
  if (
    Number.isFinite(incoming.updatedAt) &&
    Number.isFinite(tombstone.updatedAt)
  ) {
    return incoming.updatedAt >= tombstone.updatedAt;
  }
  return true;
}

/**
 * Whether an incoming write proves that it follows a retained deletion.
 * Ordinary CDC tombstones preserve the equal-millisecond/no-version recreate
 * behavior. Leader-confirmed absence is fail closed when the incoming write
 * cannot establish a later causal version.
 * @param {Object} data
 * @param {Object} tombstone
 * @param {Object} [options]
 * @return {boolean}
 */
function ordinaryWriteRaftOrder(tombstone, options) {
  const readOrder = compareSamePartitionRaftPosition(
    options?.incomingAuthoritativePartitionId,
    options?.incomingAuthoritativeAppliedIndex,
    tombstone.sourcePartition,
    tombstone.sourceLogIndex,
  );
  if (readOrder !== null && readOrder !== 0) {
    return readOrder;
  }
  const cdcOrder = compareSamePartitionRaftPosition(
    options?.sourcePartition,
    options?.sourceLogIndex,
    tombstone.sourcePartition,
    tombstone.sourceLogIndex,
  );
  return cdcOrder !== null && cdcOrder !== 0 ? cdcOrder : null;
}

function writeSupersedesTombstone(data, tombstone, options = {}) {
  const incoming = versionStampsOf(data);
  if (tombstone.authoritativeAbsence === true) {
    return authoritativeWriteSupersedesTombstone(incoming, tombstone, options);
  }
  const raftOrder = ordinaryWriteRaftOrder(tombstone, options);
  if (raftOrder !== null) {
    return raftOrder > 0;
  }
  const incomingObservedAtMs = options?.incomingAuthoritativeObservedAtMs ?? null;
  if (observationSupersedesDeletedAt(incomingObservedAtMs, tombstone.deletedAtMs)) {
    return true;
  }
  if (incoming.hlc && tombstone.hlc) {
    return incoming.hlc.compare(tombstone.hlc) > 0;
  }
  return writeFollowsDeletionTimestamp(incoming, tombstone);
}

function sameTimestampFrontierPosition(existing, incomingPair) {
  if (incomingPair.partitionId === null || incomingPair.appliedIndex === null) {
    return {
      authoritativePartitionId: existing.authoritativePartitionId,
      authoritativeAppliedIndex: existing.authoritativeAppliedIndex,
    };
  }
  const samePartition = existing.authoritativePartitionId === incomingPair.partitionId &&
    Number.isSafeInteger(existing.authoritativeAppliedIndex);
  return {
    authoritativePartitionId: incomingPair.partitionId,
    authoritativeAppliedIndex: samePartition ?
      Math.max(existing.authoritativeAppliedIndex, incomingPair.appliedIndex) :
      incomingPair.appliedIndex,
  };
}

function isSamePartitionRaftRegression(existing, incomingPair) {
  return existing.authoritativePartitionId !== null &&
    existing.authoritativePartitionId === incomingPair.partitionId &&
    Number.isSafeInteger(existing.authoritativeAppliedIndex) &&
    incomingPair.appliedIndex !== null &&
    incomingPair.appliedIndex < existing.authoritativeAppliedIndex;
}

function existingTombstoneFrontier(existing) {
  const base = existing || {};
  const pair = normalizeRaftPair(
    base.authoritativePartitionId,
    base.authoritativeAppliedIndex,
  );
  return {
    authoritativeObservedAtMs: Number.isFinite(base.authoritativeObservedAtMs) ?
      base.authoritativeObservedAtMs : null,
    authoritativePartitionId: pair.partitionId,
    authoritativeAppliedIndex: pair.appliedIndex,
  };
}

function resolveAuthoritativeTombstoneFrontier(existing, options, incomingObserved) {
  const current = existingTombstoneFrontier(existing);
  const opts = options || {};
  const incomingPair = normalizeRaftPair(
    opts.authoritativePartitionId,
    opts.authoritativeAppliedIndex,
  );
  if (!Number.isFinite(incomingObserved) ||
      isSamePartitionRaftRegression(current, incomingPair) ||
      (current.authoritativeObservedAtMs !== null &&
        incomingObserved < current.authoritativeObservedAtMs)) {
    return current;
  }
  if (current.authoritativeObservedAtMs !== null &&
      incomingObserved === current.authoritativeObservedAtMs) {
    return {
      authoritativeObservedAtMs: current.authoritativeObservedAtMs,
      ...sameTimestampFrontierPosition(current, incomingPair),
    };
  }
  return {
    authoritativeObservedAtMs: incomingObserved,
    authoritativePartitionId: incomingPair.partitionId,
    authoritativeAppliedIndex: incomingPair.appliedIndex,
  };
}

function tableAbsenceRaftFence(options) {
  const opts = options || {};
  const readRaftOrder = compareSamePartitionRaftPosition(
    opts.incomingAuthoritativePartitionId,
    opts.incomingAuthoritativeAppliedIndex,
    opts.authoritativeTableAbsencePartitionId,
    opts.authoritativeTableAbsenceAppliedIndex,
  );
  if (readRaftOrder !== null && readRaftOrder !== 0) {
    return readRaftOrder < 0;
  }
  const cdcRaftOrder = compareSamePartitionRaftPosition(
    opts.sourcePartition,
    opts.sourceLogIndex,
    opts.authoritativeTableAbsencePartitionId,
    opts.authoritativeTableAbsenceAppliedIndex,
  );
  return cdcRaftOrder === null ? null : cdcRaftOrder <= 0;
}

function completeObservationRaftOrder(tombstone, options) {
  const frontierPartition = tombstone.authoritativeAbsence === true ?
    tombstone.authoritativePartitionId : tombstone.sourcePartition;
  const frontierIndex = tombstone.authoritativeAbsence === true ?
    tombstone.authoritativeAppliedIndex : tombstone.sourceLogIndex;
  return compareSamePartitionRaftPosition(
    options?.authoritativePartitionId,
    options?.authoritativeAppliedIndex,
    frontierPartition,
    frontierIndex,
  );
}

class SystemTableCacheTombstoneStore {
  /**
   * @param {Array<string>} tableNames
   * @param {Object} [options]
   * @param {Function} [options.onEvict]
   */
  constructor(tableNames, options = {}) {
    this.tables = new Map(tableNames.map((tableName) => [tableName, new Map()]));
    this.onEvict = typeof options.onEvict === 'function' ?
      options.onEvict :
      () => {};
    // The tombstone store is the cache's CHILD, not a time authority. Its
    // deletion instants, TTL and expiry checks are compared against the same
    // physical-time domain as everything else in the authoritative-absence
    // comparison, so it reads the clock its parent was given rather than
    // resolving one of its own. The ambient default keeps every caller that
    // supplies nothing byte-identical.
    this.timeSource = options.timeSource && typeof options.timeSource.now === 'function' ?
      options.timeSource :
      {now: () => Date.now()};
  }

  writeIsFencedByAuthoritativeTableAbsence(
    data,
    keyPresent,
    authoritativeObservedAtMs,
    incomingAuthoritativeObservedAtMs = null,
    options = null,
  ) {
    if (keyPresent === true) {
      return false;
    }
    const raftFenced = tableAbsenceRaftFence(options);
    if (raftFenced !== null) {
      return raftFenced;
    }
    if (
      Number.isFinite(incomingAuthoritativeObservedAtMs) &&
      Number.isFinite(authoritativeObservedAtMs) &&
      incomingAuthoritativeObservedAtMs >= authoritativeObservedAtMs
    ) {
      return false;
    }
    return Number.isFinite(authoritativeObservedAtMs) &&
      !writeFollowsAuthoritativeObservation(data, authoritativeObservedAtMs);
  }

  evict(tableName, tombstoneTable, key) {
    tombstoneTable.delete(key);
    this.onEvict(tableName, key);
  }

  clearKey(tableName, key) {
    const tombstoneTable = this.tables.get(tableName);
    if (tombstoneTable?.has(key)) {
      this.evict(tableName, tombstoneTable, key);
    }
  }

  evictIfExpired(tableName, tombstoneTable, key, tombstone, nowMs) {
    if (nowMs - tombstone.deletedAtMs <= TOMBSTONE_TTL_MS) {
      return false;
    }
    this.evict(tableName, tombstoneTable, key);
    return true;
  }

  prune(tableName, tombstoneTable) {
    const nowMs = this.timeSource.now();
    for (const [key, tombstone] of tombstoneTable) {
      this.evictIfExpired(
        tableName,
        tombstoneTable,
        key,
        tombstone,
        nowMs,
      );
    }
    while (tombstoneTable.size > TOMBSTONE_MAX_PER_TABLE) {
      this.evict(tableName, tombstoneTable, tombstoneTable.keys().next().value);
    }
  }

  record(tableName, key, data, options = {}) {
    const tombstoneTable = this.tables.get(tableName);
    const existing = tombstoneTable?.get(key);
    if (!tombstoneTable) {
      return;
    }
    const authoritativeAbsence = existing?.authoritativeAbsence === true ||
      options.authoritativeAbsence === true;
    const incomingObserved = Number.isFinite(options.authoritativeObservedAtMs) ?
      options.authoritativeObservedAtMs :
      (authoritativeAbsence ? this.timeSource.now() : null);
    const frontier = resolveAuthoritativeTombstoneFrontier(
      existing,
      options,
      incomingObserved,
    );
    if (existing && !writeSupersedesTombstone(data, existing, options)) {
      if (options.authoritativeAbsence === true) {
        tombstoneTable.delete(key);
        tombstoneTable.set(key, {
          ...existing,
          deletedAtMs: this.timeSource.now(),
          authoritativeAbsence,
          ...frontier,
        });
        this.prune(tableName, tombstoneTable);
      }
      return;
    }
    const incoming = versionStampsOf(data);
    tombstoneTable.delete(key);
    tombstoneTable.set(key, {
      hlc: incoming.hlc,
      updatedAt: incoming.updatedAt,
      createdAt: incoming.createdAt,
      deletedAtMs: this.timeSource.now(),
      sourcePartition: nonEmptyStringOrNull(options.sourcePartition),
      sourceLogIndex: safePositiveIntegerOrNull(options.sourceLogIndex),
      authoritativeAbsence,
      ...frontier,
    });
    this.prune(tableName, tombstoneTable);
  }

  writeIsFenced(tableName, key, data, options = {}) {
    const tombstoneTable = this.tables.get(tableName);
    const tombstone = tombstoneTable?.get(key);
    if (tombstone && !this.evictIfExpired(
      tableName, tombstoneTable, key, tombstone, this.timeSource.now(),
    )) {
      if (!writeSupersedesTombstone(data, tombstone, options)) {
        return true;
      }
      this.evict(tableName, tombstoneTable, key);
    }
    return this.writeIsFencedByAuthoritativeTableAbsence(
      data,
      options.keyPresent,
      options.authoritativeTableAbsenceObservedAtMs,
      options.incomingAuthoritativeObservedAtMs,
      options,
    );
  }

  completeObservationWriteIsFenced(
    tableName,
    key,
    observedAtMs,
    readStartedAtMs,
    options = {},
  ) {
    const tombstoneTable = this.tables.get(tableName);
    const tombstone = tombstoneTable?.get(key);
    if (!tombstone || this.evictIfExpired(
      tableName,
      tombstoneTable,
      key,
      tombstone,
      this.timeSource.now(),
    )) {
      return false;
    }
    const raftOrder = completeObservationRaftOrder(tombstone, options);
    if (raftOrder !== null) {
      if (raftOrder <= 0) {
        return true;
      }
      this.evict(tableName, tombstoneTable, key);
      return false;
    }
    if (
      !Number.isFinite(readStartedAtMs) ||
      !Number.isFinite(tombstone.deletedAtMs) ||
      tombstone.deletedAtMs >= readStartedAtMs ||
      !completeObservationSupersedesTombstone(observedAtMs, tombstone)
    ) {
      return true;
    }
    this.evict(tableName, tombstoneTable, key);
    return false;
  }

  /**
   * Hand one key's tombstone, exactly as it stands, to another store: the
   * private copy a cache previews a row on. Read-only here: nothing in this
   * store is evicted, pruned or touched, and an expired entry is handed over
   * as it is, for the receiving store to judge against the same clock.
   * @param {SystemTableCacheTombstoneStore} target
   * @param {string} tableName
   * @param {string} key
   */
  copyKeyTo(target, tableName, key) {
    const tombstone = this.tables.get(tableName)?.get(key);
    if (tombstone) {
      target.tables.get(tableName).set(key, {...tombstone});
    }
  }

  clear() {
    for (const tombstoneTable of this.tables.values()) {
      tombstoneTable.clear();
    }
  }
}

function firstSafeInteger(primary, secondary) {
  if (Number.isSafeInteger(primary)) return primary;
  return Number.isSafeInteger(secondary) ? secondary : null;
}

function firstNonEmptyString(primary, secondary) {
  if (typeof primary === 'string' && primary.length > 0) return primary;
  return typeof secondary === 'string' && secondary.length > 0 ? secondary : null;
}

function extractAuthoritativeWitnessPosition(options) {
  const opts = options || {};
  const witness = opts.readAuthorityWitness || {};
  return {
    appliedIndex: firstSafeInteger(opts.authoritativeAppliedIndex, witness.appliedIndex),
    partitionId: firstNonEmptyString(opts.authoritativePartitionId, witness.partitionId),
  };
}

function resolveIncomingObservedAtMs(options) {
  if (Number.isFinite(options.authoritativeObservedAtMs)) {
    return options.authoritativeObservedAtMs;
  }
  const witnessObserved = options.readAuthorityWitness ?
    options.readAuthorityWitness.observedAtMs : null;
  return Number.isFinite(witnessObserved) ? witnessObserved : null;
}

function buildDeleteTombstoneOptions(authoritativeAbsence, options) {
  const opts = options || {};
  const witnessPosition = extractAuthoritativeWitnessPosition(opts);
  return {
    authoritativeAbsence,
    authoritativeObservedAtMs: opts.authoritativeObservedAtMs,
    authoritativeAppliedIndex: witnessPosition.appliedIndex,
    authoritativePartitionId: witnessPosition.partitionId,
    sourcePartition: opts.sourcePartition,
    sourceLogIndex: opts.sourceLogIndex,
  };
}

function buildWriteFenceOptions(cache, table, tableName, key, opts, witnessPosition) {
  const frontier = cache.authoritativeAbsenceFrontierByTableName ?
    cache.authoritativeAbsenceFrontierByTableName.get(tableName) || null : null;
  return {
    keyPresent: table.has(key),
    authoritativeTableAbsenceObservedAtMs:
      cache.getLastAuthoritativeObservedAtMs(tableName),
    authoritativeTableAbsenceAppliedIndex: frontier ? frontier.appliedIndex : null,
    authoritativeTableAbsencePartitionId: frontier ? frontier.partitionId : null,
    incomingAuthoritativeObservedAtMs: resolveIncomingObservedAtMs(opts),
    incomingAuthoritativeAppliedIndex: witnessPosition.appliedIndex,
    incomingAuthoritativePartitionId: witnessPosition.partitionId,
    sourcePartition: opts.sourcePartition ?? null,
    sourceLogIndex: opts.sourceLogIndex ?? null,
    readAuthorityWitness: opts.readAuthorityWitness || null,
  };
}

function cacheWriteIsFenced(
  cache,
  table,
  tableName,
  operation,
  key,
  data,
  completeAuthoritativePresence,
  rawOptions,
  deleteOperation,
) {
  if (operation === deleteOperation) return false;
  const opts = rawOptions || {};
  const witnessPosition = extractAuthoritativeWitnessPosition(opts);
  if (completeAuthoritativePresence) {
    return cache.tombstoneStore.completeObservationWriteIsFenced(
      tableName, key,
      Math.floor(Number(opts.authoritativeObservedAtMs)),
      Math.floor(Number(opts.authoritativeReadStartedAtMs)),
      {
        authoritativeAppliedIndex: witnessPosition.appliedIndex,
        authoritativePartitionId: witnessPosition.partitionId,
      },
    );
  }
  return cache.tombstoneStore.writeIsFenced(
    tableName, key, data,
    buildWriteFenceOptions(cache, table, tableName, key, opts, witnessPosition),
  );
}

function resolveDeleteRaftPosition(authoritativeAbsence, options) {
  const opts = options || {};
  const witnessPos = extractAuthoritativeWitnessPosition(opts);
  const witnessPair = normalizeRaftPair(witnessPos.partitionId, witnessPos.appliedIndex);
  if (authoritativeAbsence || witnessPair.partitionId !== null) {
    return witnessPair;
  }
  return normalizeRaftPair(opts.sourcePartition, safePositiveIntegerOrNull(opts.sourceLogIndex));
}

function isDeleteSupersededByRaftObservation(
  cache,
  tableName,
  key,
  authoritativeAbsence,
  options,
) {
  const tableObs = cache.lastCdcObservationByTableName ?
    cache.lastCdcObservationByTableName.get(tableName) : null;
  const obs = tableObs ? tableObs.get(key) : null;
  const existingPair = normalizeRaftPair(
    obs ? obs.sourcePartition : null,
    safePositiveIntegerOrNull(obs ? obs.sourceLogIndex : null),
  );
  if (existingPair.partitionId === null) {
    return false;
  }
  const deletePos = resolveDeleteRaftPosition(authoritativeAbsence, options);
  return deletePos.partitionId === existingPair.partitionId &&
    deletePos.appliedIndex < existingPair.appliedIndex;
}

export {
  SystemTableCacheTombstoneStore,
  buildDeleteTombstoneOptions,
  cacheWriteIsFenced,
  isDeleteSupersededByRaftObservation,
};

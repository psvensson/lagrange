// Bounded per-session participant read dependency accumulator and read-only
// session views (exact PK keys and canonical PK-prefix spans).
// Exceeding either combined token-count or UTF-8 byte ceiling widens the
// session irreversibly to PARTICIPANT_READ_DEPENDENCY_SCOPE.PARTITION and
// releases all individual exact keys and prefix spans.

import {
  PARTICIPANT_READ_DEPENDENCY_BOUND as BOUND,
  PARTICIPANT_READ_DEPENDENCY_SCOPE as SCOPE,
} from './partition-participant-transaction-constants.js';
import {
  isCanonicalPrefixSpanToken,
  isReservedExactRowKey,
} from './partition-footprint-span.js';

const ZERO = 0;
const ONE = 1;
const TEXT_ENCODING = 'utf8';
const EMPTY_KEYS = Object.freeze([]);
const EMPTY_KEY_SET = Object.freeze(new Set());
const READ_ONLY_MUTATION_ERROR =
  'Participant session read dependencies are owned by ParticipantReadDependencyAccumulator';

const NONE_CANONICAL_RECORD = Object.freeze({readScope: SCOPE.NONE});
const PARTITION_CANONICAL_RECORD = Object.freeze({readScope: SCOPE.PARTITION});

const NONE_READ_DEPENDENCY_SNAPSHOT = Object.freeze({
  readScope: SCOPE.NONE,
  readKeys: EMPTY_KEYS,
  readKeysSet: EMPTY_KEY_SET,
  readPrefixSpans: EMPTY_KEYS,
  readPrefixSpansSet: EMPTY_KEY_SET,
  keyCount: ZERO,
  spanCount: ZERO,
  byteCount: ZERO,
  hasUnscopedRead: false,
  canonicalRecord: NONE_CANONICAL_RECORD,
});

const FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT = Object.freeze({
  readScope: SCOPE.PARTITION,
  readKeys: EMPTY_KEYS,
  readKeysSet: EMPTY_KEY_SET,
  readPrefixSpans: EMPTY_KEYS,
  readPrefixSpansSet: EMPTY_KEY_SET,
  keyCount: ZERO,
  spanCount: ZERO,
  byteCount: ZERO,
  hasUnscopedRead: true,
  canonicalRecord: PARTITION_CANONICAL_RECORD,
});

function resolveReadDependencyBounds(options) {
  const maxKeys = Number.isSafeInteger(options?.maxKeys) && options.maxKeys > ZERO ?
    options.maxKeys : BOUND.MAX_KEYS;
  const maxBytes = Number.isSafeInteger(options?.maxBytes) && options.maxBytes > ZERO ?
    options.maxBytes : BOUND.MAX_BYTES;
  return {maxKeys, maxBytes};
}

function collectNormalizedKeyArray(rawKeys) {
  if (rawKeys instanceof Set) return [...rawKeys];
  if (Array.isArray(rawKeys)) return [...rawKeys];
  return null;
}

class ParticipantReadDependencyAccumulator {
  #scope = SCOPE.NONE;
  #keys = new Set();
  #prefixSpans = new Set();
  #byteCount = ZERO;
  #overflowed = false;
  #revision = ZERO;
  #cachedSnapshot = null;
  #cachedSnapshotRevision = -ONE;
  #cachedSortedKeys = EMPTY_KEYS;
  #cachedKeySet = EMPTY_KEY_SET;
  #cachedKeysRevision = -ONE;
  #cachedSortedSpans = EMPTY_KEYS;
  #cachedSpanSet = EMPTY_KEY_SET;
  #cachedSpansRevision = -ONE;
  #snapshotBuildCount = ZERO;
  #maxKeys;
  #maxBytes;

  constructor(options = {}) {
    const {maxKeys, maxBytes} = resolveReadDependencyBounds(options);
    this.#maxKeys = maxKeys;
    this.#maxBytes = maxBytes;
  }

  get readScope() {
    return this.#scope;
  }
  get mode() {
    return this.#scope;
  }
  get hasUnscopedRead() {
    return this.#scope === SCOPE.PARTITION;
  }
  get overflowed() {
    return this.#overflowed;
  }
  get keyCount() {
    return this.#keys.size;
  }
  get spanCount() {
    return this.#prefixSpans.size;
  }
  get byteCount() {
    return this.#byteCount;
  }
  get maxKeys() {
    return this.#maxKeys;
  }
  get maxBytes() {
    return this.#maxBytes;
  }
  get revision() {
    return this.#revision;
  }
  get cachedSnapshot() {
    return this.#cachedSnapshot;
  }
  get cachedSnapshotRevision() {
    return this.#cachedSnapshotRevision;
  }
  get snapshotBuildCount() {
    return this.#snapshotBuildCount;
  }
  hasKey(rowKey) {
    return (this.#scope === SCOPE.KEYS || this.#scope === SCOPE.SPANS) && this.#keys.has(rowKey);
  }
  hasPrefixSpan(spanToken) {
    return this.#scope === SCOPE.SPANS && this.#prefixSpans.has(spanToken);
  }
  #ensureCachedKeys() {
    if (this.#scope !== SCOPE.KEYS && this.#scope !== SCOPE.SPANS) return EMPTY_KEYS;
    if (this.#cachedKeysRevision !== this.#revision) {
      this.#cachedSortedKeys = Object.freeze([...this.#keys].sort());
      this.#cachedKeySet = Object.freeze(new Set(this.#cachedSortedKeys));
      this.#cachedKeysRevision = this.#revision;
    }
    return this.#cachedSortedKeys;
  }
  #ensureCachedSpans() {
    if (this.#scope !== SCOPE.SPANS) return EMPTY_KEYS;
    if (this.#cachedSpansRevision !== this.#revision) {
      this.#cachedSortedSpans = Object.freeze([...this.#prefixSpans].sort());
      this.#cachedSpanSet = Object.freeze(new Set(this.#cachedSortedSpans));
      this.#cachedSpansRevision = this.#revision;
    }
    return this.#cachedSortedSpans;
  }
  keys() {
    return this.#ensureCachedKeys();
  }
  values() {
    return this.#keys.values();
  }
  prefixSpans() {
    return this.#ensureCachedSpans();
  }
  prefixSpanValues() {
    return this.#prefixSpans.values();
  }
  #widenScope(overflowed = false) {
    const nextOverflowed = this.#overflowed || Boolean(overflowed);
    if (this.#scope === SCOPE.PARTITION &&
        this.#keys.size === ZERO &&
        this.#prefixSpans.size === ZERO &&
        this.#byteCount === ZERO &&
        this.#overflowed === nextOverflowed) {
      return this.#scope;
    }
    this.#scope = SCOPE.PARTITION;
    this.#keys.clear();
    this.#prefixSpans.clear();
    this.#byteCount = ZERO;
    this.#overflowed = nextOverflowed;
    this.#revision += ONE;
    return this.#scope;
  }
  widenToPartitionScope() {
    return this.#widenScope(false);
  }
  recordPartitionRead() {
    return this.#widenScope(false);
  }
  #exceedsBudget(addedBytes) {
    return this.#keys.size + this.#prefixSpans.size + ONE > this.#maxKeys ||
      this.#byteCount + addedBytes > this.#maxBytes;
  }
  #tryAddKey(rowKey) {
    if (isReservedExactRowKey(rowKey)) {
      this.#widenScope(false);
      return false;
    }
    if (this.#keys.has(rowKey)) return true;
    const keyBytes = Buffer.byteLength(rowKey, TEXT_ENCODING);
    if (this.#exceedsBudget(keyBytes)) {
      this.#widenScope(true);
      return false;
    }
    this.#keys.add(rowKey);
    this.#byteCount += keyBytes;
    if (this.#scope === SCOPE.NONE) this.#scope = SCOPE.KEYS;
    this.#revision += ONE;
    return true;
  }
  #tryAddPrefixSpan(spanToken) {
    if (!isCanonicalPrefixSpanToken(spanToken)) {
      this.#widenScope(false);
      return false;
    }
    if (this.#prefixSpans.has(spanToken)) return true;
    const spanBytes = Buffer.byteLength(spanToken, TEXT_ENCODING);
    if (this.#exceedsBudget(spanBytes)) {
      this.#widenScope(true);
      return false;
    }
    this.#prefixSpans.add(spanToken);
    this.#byteCount += spanBytes;
    this.#scope = SCOPE.SPANS;
    this.#revision += ONE;
    return true;
  }
  recordKeyReads(keys) {
    if (this.#scope === SCOPE.PARTITION) return this.#scope;
    const list = collectNormalizedKeyArray(keys);
    if (list === null || list.length === ZERO) return this.#widenScope(false);
    for (let i = ZERO; i < list.length; i += ONE) {
      if (!this.#tryAddKey(list[i])) break;
    }
    return this.#scope;
  }
  #tryAddTokenList(tokens, addToken) {
    for (let i = ZERO; i < tokens.length; i += ONE) {
      if (!addToken(tokens[i])) return false;
    }
    return true;
  }
  recordReadFootprint(footprint) {
    if (this.#scope === SCOPE.PARTITION) return this.#scope;
    const rowKeys = Array.isArray(footprint?.rowKeys) ? footprint.rowKeys : EMPTY_KEYS;
    const prefixSpans = Array.isArray(footprint?.prefixSpans) ? footprint.prefixSpans : EMPTY_KEYS;
    if (footprint?.scoped !== true || (rowKeys.length === ZERO && prefixSpans.length === ZERO)) {
      return this.#widenScope(false);
    }
    if (this.#tryAddTokenList(rowKeys, (key) => this.#tryAddKey(key))) {
      this.#tryAddTokenList(prefixSpans, (span) => this.#tryAddPrefixSpan(span));
    }
    return this.#scope;
  }
  #buildScopedSnapshot() {
    const readKeys = this.#ensureCachedKeys();
    if (this.#scope === SCOPE.KEYS) {
      return Object.freeze({
        readScope: SCOPE.KEYS,
        readKeys,
        readKeysSet: this.#cachedKeySet,
        readPrefixSpans: EMPTY_KEYS,
        readPrefixSpansSet: EMPTY_KEY_SET,
        keyCount: readKeys.length,
        spanCount: ZERO,
        byteCount: this.#byteCount,
        hasUnscopedRead: false,
        canonicalRecord: Object.freeze({readScope: SCOPE.KEYS, readKeys}),
      });
    }
    const readPrefixSpans = this.#ensureCachedSpans();
    const canonicalRecord = readKeys.length > ZERO ?
      Object.freeze({readScope: SCOPE.SPANS, readKeys, readPrefixSpans}) :
      Object.freeze({readScope: SCOPE.SPANS, readPrefixSpans});
    return Object.freeze({
      readScope: SCOPE.SPANS,
      readKeys,
      readKeysSet: this.#cachedKeySet,
      readPrefixSpans,
      readPrefixSpansSet: this.#cachedSpanSet,
      keyCount: readKeys.length,
      spanCount: readPrefixSpans.length,
      byteCount: this.#byteCount,
      hasUnscopedRead: false,
      canonicalRecord,
    });
  }
  getSnapshot() {
    if (this.#cachedSnapshot !== null &&
        this.#cachedSnapshotRevision === this.#revision) {
      return this.#cachedSnapshot;
    }
    this.#snapshotBuildCount += ONE;
    const built = this.#scope === SCOPE.NONE ?
      NONE_READ_DEPENDENCY_SNAPSHOT :
      this.#scope === SCOPE.PARTITION ?
        FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT :
        this.#buildScopedSnapshot();
    this.#cachedSnapshot = built;
    this.#cachedSnapshotRevision = this.#revision;
    return built;
  }
  snapshot() {
    return this.getSnapshot();
  }
}

function throwReadOnlyMutation() {
  throw new TypeError(READ_ONLY_MUTATION_ERROR);
}

function createReadOnlyTokenSetView(getSize, hasToken, getValues) {
  return Object.freeze({
    get size() {
      return getSize();
    },
    has(token) {
      return hasToken(token);
    },
    values() {
      return getValues();
    },
    keys() {
      return getValues();
    },
    [Symbol.iterator]() {
      return getValues();
    },
    add: throwReadOnlyMutation,
    delete: throwReadOnlyMutation,
    clear: throwReadOnlyMutation,
  });
}

function attachSessionReadDependencyAccumulator(session, options = {}) {
  const accumulator = new ParticipantReadDependencyAccumulator(options);
  const keySetView = createReadOnlyTokenSetView(
    () => accumulator.keyCount,
    (rk) => accumulator.hasKey(rk),
    () => accumulator.values(),
  );
  const spanSetView = createReadOnlyTokenSetView(
    () => accumulator.spanCount,
    (span) => accumulator.hasPrefixSpan(span),
    () => accumulator.prefixSpanValues(),
  );
  Object.defineProperties(session, {
    readDependencies: {value: accumulator, enumerable: true, configurable: false, writable: false},
    readScope: {get: () => accumulator.readScope, enumerable: true, configurable: false},
    hasUnscopedRead: {
      get: () => accumulator.hasUnscopedRead, enumerable: true, configurable: false,
    },
    readRowKeys: {get: () => keySetView, enumerable: true, configurable: false},
    readPrefixSpans: {get: () => spanSetView, enumerable: true, configurable: false},
    readKeyCount: {get: () => accumulator.keyCount, enumerable: true, configurable: false},
    readPrefixSpanCount: {get: () => accumulator.spanCount, enumerable: true, configurable: false},
    readBytes: {get: () => accumulator.byteCount, enumerable: true, configurable: false},
    aggregateFootprintBytes: {
      get: () => (Number(session.bytes) || ZERO) + accumulator.byteCount,
      enumerable: true,
      configurable: false,
    },
  });
  return accumulator;
}

function recordSessionReadDependencyFootprint(session, footprint) {
  if (!session?.readDependencies) return FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT.readScope;
  return session.readDependencies.recordReadFootprint(footprint);
}

function widenSessionReadToPartition(session) {
  if (!session?.readDependencies) return FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT.readScope;
  return session.readDependencies.widenToPartitionScope();
}

function getSessionReadDependencySnapshot(session) {
  if (!session?.readDependencies) return FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT;
  return session.readDependencies.getSnapshot();
}

export {
  EMPTY_KEYS,
  EMPTY_KEY_SET,
  FAIL_CLOSED_READ_DEPENDENCY_SNAPSHOT,
  NONE_CANONICAL_RECORD,
  NONE_READ_DEPENDENCY_SNAPSHOT,
  PARTITION_CANONICAL_RECORD,
  ParticipantReadDependencyAccumulator,
  attachSessionReadDependencyAccumulator,
  collectNormalizedKeyArray,
  getSessionReadDependencySnapshot,
  recordSessionReadDependencyFootprint,
  resolveReadDependencyBounds,
  widenSessionReadToPartition,
};

import {types} from 'node:util';
import {
  NODE_LIVENESS_SEMANTIC_STATE,
  normalizeSemanticNowMs,
  normalizeThresholds,
  projectNodeLivenessSemantics,
  readNodeLivenessRowFacts,
  snapshotNodeLivenessRow,
} from './node-liveness-semantic-projection.js';
import {
  copyDenseOwnDataArray,
  copyStrictOwnDataRecord,
} from '../utils/strict-own-data.js';
import {compareNodeHeartbeatWatermarks} from '../node/node-readiness-policy.js';
import {COLUMN} from '../constants/index.js';

const MapConstructor = Map;
const SetConstructor = Set;
const mapPrototypeClear = Function.call.bind(Map.prototype.clear);
const mapPrototypeDelete = Function.call.bind(Map.prototype.delete);
const mapPrototypeEntries = Function.call.bind(Map.prototype.entries);
const mapPrototypeGet = Function.call.bind(Map.prototype.get);
const mapPrototypeKeys = Function.call.bind(Map.prototype.keys);
const mapPrototypeSet = Function.call.bind(Map.prototype.set);
const mapPrototypeValues = Function.call.bind(Map.prototype.values);
const mathMax = Math.max;
const numberMaxSafeInteger = Number.MAX_SAFE_INTEGER;
const numberIsFinite = Number.isFinite;
const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectIs = Object.is;
const objectIsFrozen = Object.isFrozen;
const objectKeys = Object.keys;
const WeakMapConstructor = WeakMap;
const isProxy = types.isProxy.bind(types);
const weakMapGet = Function.call.bind(WeakMap.prototype.get);
const weakMapSet = Function.call.bind(WeakMap.prototype.set);
const setPrototypeAdd = Function.call.bind(Set.prototype.add);
const setPrototypeClear = Function.call.bind(Set.prototype.clear);
const setPrototypeDelete = Function.call.bind(Set.prototype.delete);
const setPrototypeValues = Function.call.bind(Set.prototype.values);

const NODE_LIVENESS_OWNER_TIME_ERROR =
  'Node liveness owner requires numeric nowMs';
const EMPTY_EVIDENCE = objectFreeze({});

function normalizeNodeId(value) {
  return typeof value === 'string' ? value : '';
}

function nextGeneration(previousGeneration) {
  if (!numberIsFinite(previousGeneration)) return 1;
  return previousGeneration < numberMaxSafeInteger ?
    previousGeneration + 1 : numberMaxSafeInteger;
}

// The owner reuses only the shallow descriptor snapshot it admitted, held in
// its own field. A frozen input cannot change its own keys, descriptors or
// value references; a mutable row is admitted again on every ingress. Live
// evidence and decisions are evaluated separately on every projection.
function ownerNodeRowSnapshot(owner, row) {
  const admitted = weakMapGet(owner.admittedNodeRows, row);
  if (admitted) return admitted;
  const snapshot = snapshotNodeLivenessRow(row);
  if (!snapshot) return null;
  weakMapSet(owner.admittedNodeRows, snapshot, snapshot);
  // Strict admission rejects proxies before any integrity-level inspection.
  if (objectIsFrozen(row)) weakMapSet(owner.admittedNodeRows, row, snapshot);
  return snapshot;
}

// Snapshot the nested row at both evidence ingresses before any watermark
// comparison or row-fact read. A rejected caller row answers that caller only;
// it cannot execute an accessor or become the shared evidence identity.
function admitNodeEvidence(owner, evidence) {
  const raw = copyStrictOwnDataRecord(evidence);
  const rawRow = raw ? raw.nodeRow : undefined;
  const source = objectFreeze({
    ...(raw || objectCreate(null)),
    nodeRow: ownerNodeRowSnapshot(owner, rawRow),
  });
  return {admitted: raw !== null, rawRow, source};
}

function copyNodeEvidence(owner, evidence) {
  return admitNodeEvidence(owner, evidence).source;
}

const EVIDENCE_NODE_ROW_FIELD = 'nodeRow';
const ADMITTED_FAST_PATH_MISS = Symbol('admitted_fast_path_miss');

function readProjectionEvidence(owner, nodeId) {
  const recorded = mapPrototypeGet(owner.sourceEvidenceByNodeId, nodeId);
  if (recorded) return recorded;
  const rawEvidence = owner.readNodeEvidence(nodeId) || EMPTY_EVIDENCE;
  return copyNodeEvidence(owner, rawEvidence);
}

function isProjectionCurrentBeforeNextChange(existing, normalizedNowMs) {
  return Boolean(existing) && (
    !numberIsFinite(existing.projection.nextSemanticChangeAtMs) ||
    normalizedNowMs < existing.projection.nextSemanticChangeAtMs
  );
}

function readAdmittedFastPathProjection(owner, key, evidence, normalizedNowMs) {
  if (evidence === null || evidence === undefined) return ADMITTED_FAST_PATH_MISS;
  if (mapPrototypeGet(owner.lastAdmittedInputEvidenceByNodeId, key) !== evidence) {
    return ADMITTED_FAST_PATH_MISS;
  }
  const existing = mapPrototypeGet(owner.recordsByNodeId, key);
  return isProjectionCurrentBeforeNextChange(existing, normalizedNowMs) ?
    existing.projection : ADMITTED_FAST_PATH_MISS;
}

function isImmutableAdmittedRawRow(owner, rawRow) {
  if (rawRow === null || rawRow === undefined) return true;
  if (typeof rawRow !== 'object' || isProxy(rawRow)) return false;
  return objectIsFrozen(rawRow) &&
    weakMapGet(owner.admittedNodeRows, rawRow) !== undefined;
}

function isImmutableAdmittedInputEvidence(
  owner, admitted, rawRow, evidence, normalizedSource,
) {
  if (!admitted || !objectIsFrozen(evidence)) {
    return false;
  }
  if (!isImmutableAdmittedRawRow(owner, rawRow)) {
    return false;
  }
  const keys = objectKeys(normalizedSource);
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index];
    if (key === EVIDENCE_NODE_ROW_FIELD) continue;
    const value = normalizedSource[key];
    if (value !== null && typeof value === 'object') return false;
  }
  return true;
}

function rememberAdmittedInputEvidence(
  owner, key, admitted, rawRow, evidence, source,
) {
  if (isImmutableAdmittedInputEvidence(owner, admitted, rawRow, evidence, source)) {
    mapPrototypeSet(owner.lastAdmittedInputEvidenceByNodeId, key, evidence);
  } else {
    mapPrototypeDelete(owner.lastAdmittedInputEvidenceByNodeId, key);
  }
}

function nodeLivenessRowFactsEqual(left, right) {
  return left.lastHeartbeatMs === right.lastHeartbeatMs &&
    left.readyLeaseExpiresAtMs === right.readyLeaseExpiresAtMs &&
    left.readyLeaseValueState === right.readyLeaseValueState &&
    left.hasReadyLeaseField === right.hasReadyLeaseField &&
    left.status === right.status &&
    left.connectionState === right.connectionState;
}

function areNormalizedNodeRowsEqual(leftRow, rightRow) {
  if (leftRow === rightRow) return true;
  if (!leftRow || !rightRow) return false;
  return nodeLivenessRowFactsEqual(
    readNodeLivenessRowFacts(leftRow),
    readNodeLivenessRowFacts(rightRow),
  );
}

function areNormalizedLivenessEvidencesEqual(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  const leftKeys = objectKeys(left);
  const rightKeys = objectKeys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index];
    if (key === EVIDENCE_NODE_ROW_FIELD) {
      if (!areNormalizedNodeRowsEqual(left.nodeRow, right.nodeRow)) return false;
      continue;
    }
    if (!objectIs(left[key], right[key])) return false;
  }
  return true;
}

// Whether caller-held evidence may replace the node row the shared
// projection last projected. Two views of one node must never alternate the
// projection (each alternation is a global planning-identity rotation), so
// the candidate is current only when it is strictly newer by heartbeat
// watermark, or at the same watermark with the same content the projection
// reads (status, connection state, heartbeat, lease and its clearing). A
// candidate without a heartbeat is never current over a projected row that
// has one, and an absent row never replaces a present one: a row's absence
// or a same-watermark content change reaches the projection from its
// source, whose change clears the recorded evidence (fix-f4, F-1).
function toHeartbeatWatermarkRow(facts) {
  const row = objectCreate(null);
  row[COLUMN.LAST_HEARTBEAT] = facts.lastHeartbeatMs;
  row[COLUMN.READY_LEASE_EXPIRES_AT] = facts.readyLeaseExpiresAtMs;
  row[COLUMN.CONNECTION_STATE] = facts.connectionState;
  return objectFreeze(row);
}

function isEvidenceRowCurrent(projectedRow, candidateRow) {
  if (projectedRow === null || projectedRow === undefined) return true;
  if (candidateRow === null || candidateRow === undefined) return false;
  const projected = readNodeLivenessRowFacts(projectedRow);
  const candidate = readNodeLivenessRowFacts(candidateRow);
  if (candidate.readyLeaseValueState === NODE_LIVENESS_SEMANTIC_STATE.INVALID) return false;
  if (projected.lastHeartbeatMs !== null) {
    if (candidate.lastHeartbeatMs === null) return false;
  } else if (candidate.lastHeartbeatMs !== null) {
    return true;
  }
  // The watermark owner compares its canonical row representation; it must
  // never receive a caller-owned object as a numeric fact to coerce.
  const order = compareNodeHeartbeatWatermarks(
    toHeartbeatWatermarkRow(projected), toHeartbeatWatermarkRow(candidate));
  if (order !== 0) return order > 0;
  return nodeLivenessRowFactsEqual(projected, candidate);
}

function readSupplementalEvidence(records, nodeId) {
  return mapPrototypeGet(records, nodeId) || EMPTY_EVIDENCE;
}

function buildProjectionRecord(previous, result) {
  const semanticChanged = !previous ||
    previous.semanticSignature !== result.semanticSignature;
  const generation = semanticChanged ?
    nextGeneration(previous?.generation) : previous.generation;
  return {
    record: objectFreeze({
      generation,
      projection: result.projection,
      semanticSignature: result.semanticSignature,
    }),
    semanticChanged,
  };
}

function deliverSemanticChange(observer, change, firstError) {
  try {
    observer(change);
  } catch (error) {
    return firstError || error;
  }
  return firstError;
}

class NodeLivenessSemanticProjectionOwner {
  constructor(options = {}) {
    const source = copyStrictOwnDataRecord(options) || {};
    this.localNodeId = normalizeNodeId(source.localNodeId) || null;
    this.timeSource = source.timeSource || null;
    this.now = typeof source.now === 'function' ?
      source.now :
      () => this.timeSource?.now();
    this.setTimeoutFn = typeof source.setTimeoutFn === 'function' ?
      source.setTimeoutFn :
      (callback, delayMs) => this.timeSource?.setTimeout(callback, delayMs);
    this.clearTimeoutFn = typeof source.clearTimeoutFn === 'function' ?
      source.clearTimeoutFn :
      (handle) => this.timeSource?.clearTimeout(handle);
    this.readNodeEvidence = typeof source.readNodeEvidence === 'function' ?
      source.readNodeEvidence :
      () => objectFreeze({nodeRow: null});
    this.thresholds = normalizeThresholds(source.thresholds);
    this.onSemanticChange = typeof source.onSemanticChange === 'function' ?
      source.onSemanticChange : null;
    this.recordsByNodeId = new MapConstructor();
    this.sourceEvidenceByNodeId = new MapConstructor();
    this.lastAdmittedInputEvidenceByNodeId = new MapConstructor();
    this.projectedEvidenceRowByNodeId = new MapConstructor();
    this.admittedNodeRows = new WeakMapConstructor();
    this.transportGraceEvidenceByNodeId = new MapConstructor();
    this.provisioningTrustEvidenceByNodeId = new MapConstructor();
    this.pendingSemanticChangesBySequence = new MapConstructor();
    this.listeners = new SetConstructor();
    this.semanticChangeEnqueueSequence = 0;
    this.semanticChangeDispatchSequence = 0;
    this.dispatchingSemanticChanges = false;
    this.timerHandle = null;
    this.timerDeadlineAtMs = null;
    this.timerRevision = 0;
    this.stopped = false;
  }

  projectNodeLiveness(nodeId, nowMs = this.now()) {
    let normalizedNowMs;
    try {
      normalizedNowMs = normalizeSemanticNowMs(nowMs);
    } catch {
      throw new TypeError(NODE_LIVENESS_OWNER_TIME_ERROR);
    }
    const key = normalizeNodeId(nodeId);
    const existing = mapPrototypeGet(this.recordsByNodeId, key);
    if (this.stopped) return existing?.projection || null;
    if (
      !existing ||
      (numberIsFinite(existing.projection.nextSemanticChangeAtMs) &&
        normalizedNowMs >= existing.projection.nextSemanticChangeAtMs)
    ) {
      return this.reprojectNode(key, normalizedNowMs);
    }
    return existing.projection;
  }

  recordNodeSourceChange(nodeId, nowMs = this.now()) {
    if (this.stopped) return null;
    const key = normalizeNodeId(nodeId);
    mapPrototypeDelete(this.sourceEvidenceByNodeId, key);
    mapPrototypeDelete(this.lastAdmittedInputEvidenceByNodeId, key);
    return this.reprojectNode(key, normalizeSemanticNowMs(nowMs));
  }

  projectNodeLivenessFromEvidence(
    nodeId,
    evidence,
    nowMs = this.now(),
  ) {
    if (this.stopped) return null;
    const key = normalizeNodeId(nodeId);
    const normalizedNowMs = normalizeSemanticNowMs(nowMs);
    const fastHit = readAdmittedFastPathProjection(
      this, key, evidence, normalizedNowMs,
    );
    if (fastHit !== ADMITTED_FAST_PATH_MISS) return fastHit;
    const {admitted, rawRow, source} = admitNodeEvidence(this, evidence);
    // The shared projection (the planning identity's liveness input) moves
    // forward only: evidence older than, or absent against, the row it last
    // projected answers this caller alone, is not recorded, and publishes
    // no semantic change. Recorded, two readers holding different views of
    // one node (the planning build's cache row, the publication-planning
    // read's missing or authoritative row) flipped the projection several
    // times per second and rotated the planning identity (fix-f4).
    if (!isEvidenceRowCurrent(
      mapPrototypeGet(this.projectedEvidenceRowByNodeId, key),
      source.nodeRow,
    )) {
      return this.evaluateNodeLiveness(key, source, normalizedNowMs)
        .projection;
    }
    const existing = mapPrototypeGet(this.recordsByNodeId, key);
    const previousEvidence = mapPrototypeGet(this.sourceEvidenceByNodeId, key);
    if (
      isProjectionCurrentBeforeNextChange(existing, normalizedNowMs) &&
      previousEvidence &&
      areNormalizedLivenessEvidencesEqual(previousEvidence, source)
    ) {
      rememberAdmittedInputEvidence(
        this, key, admitted, rawRow, evidence, source,
      );
      return existing.projection;
    }
    mapPrototypeSet(this.sourceEvidenceByNodeId, key, objectFreeze(source));
    rememberAdmittedInputEvidence(
      this, key, admitted, rawRow, evidence, source,
    );
    return this.reprojectNode(key, normalizedNowMs);
  }

  recordAllSourceChanges(nowMs = this.now()) {
    if (this.stopped) return;
    const normalizedNowMs = normalizeSemanticNowMs(nowMs);
    mapPrototypeClear(this.lastAdmittedInputEvidenceByNodeId);
    let firstError = null;
    try {
      for (const nodeId of mapPrototypeKeys(this.recordsByNodeId)) {
        mapPrototypeDelete(this.sourceEvidenceByNodeId, nodeId);
        mapPrototypeDelete(this.lastAdmittedInputEvidenceByNodeId, nodeId);
        try {
          this.reprojectNode(nodeId, normalizedNowMs, false);
        } catch (error) {
          firstError = firstError || error;
        }
      }
    } finally {
      this.armEarliestTimer(normalizedNowMs);
    }
    if (firstError) throw firstError;
  }

  recordTransportGraceEvidence(nodeId, evidence = {}, nowMs = this.now()) {
    if (this.stopped) return null;
    const key = normalizeNodeId(nodeId);
    mapPrototypeDelete(this.lastAdmittedInputEvidenceByNodeId, key);
    const source = copyStrictOwnDataRecord(evidence) || {};
    mapPrototypeSet(this.transportGraceEvidenceByNodeId, key, objectFreeze({
      transportGraceEligible: source.eligible === true,
      transportGraceStartedAtMs: source.startedAtMs,
    }));
    return this.reprojectNode(key, normalizeSemanticNowMs(nowMs));
  }

  recordProvisioningTrustGraceEvidence(
    nodeId,
    evidence = {},
    nowMs = this.now(),
  ) {
    if (this.stopped) return null;
    const key = normalizeNodeId(nodeId);
    mapPrototypeDelete(this.lastAdmittedInputEvidenceByNodeId, key);
    const source = copyStrictOwnDataRecord(evidence) || {};
    mapPrototypeSet(this.provisioningTrustEvidenceByNodeId, key, objectFreeze({
      provisioningTrustGraceEligible: source.eligible === true,
      provisioningTrustGraceStartedAtMs: source.startedAtMs,
    }));
    return this.reprojectNode(key, normalizeSemanticNowMs(nowMs));
  }

  getNodeLivenessGeneration(nodeId, nowMs = this.now()) {
    const key = normalizeNodeId(nodeId);
    const existing = mapPrototypeGet(this.recordsByNodeId, key);
    if (existing && !this.stopped) this.projectNodeLiveness(key, nowMs);
    return mapPrototypeGet(this.recordsByNodeId, key)?.generation || 0;
  }

  getNodeLivenessSemanticIdentity(nodeId, nowMs = this.now()) {
    const projection = this.projectNodeLiveness(nodeId, nowMs);
    const record = mapPrototypeGet(
      this.recordsByNodeId,
      normalizeNodeId(nodeId),
    );
    return objectFreeze({
      generation: record?.generation || 0,
      semanticSignature: record?.semanticSignature || '',
      projection,
    });
  }

  getNodeLivenessProjections(nodeIds, nowMs = this.now()) {
    const projections = objectCreate(null);
    const normalizedNowMs = normalizeSemanticNowMs(nowMs);
    const values = copyDenseOwnDataArray(nodeIds) || [];
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      const row = copyStrictOwnDataRecord(value);
      const key = row ?
        normalizeNodeId(row.node_id ?? row.nodeId) :
        normalizeNodeId(value);
      if (key) projections[key] = this.projectNodeLiveness(key, normalizedNowMs);
    }
    return objectFreeze(projections);
  }

  subscribe(listener) {
    if (typeof listener !== 'function' || this.stopped) return () => {};
    setPrototypeAdd(this.listeners, listener);
    return () => setPrototypeDelete(this.listeners, listener);
  }

  reprojectNode(nodeId, nowMs, rearm = true) {
    if (this.stopped || !numberIsFinite(nowMs)) return null;
    const evidence = readProjectionEvidence(this, nodeId);
    mapPrototypeSet(
      this.projectedEvidenceRowByNodeId,
      nodeId,
      evidence.nodeRow ?? null,
    );
    const result = this.evaluateNodeLiveness(nodeId, evidence, nowMs);
    const previous = mapPrototypeGet(this.recordsByNodeId, nodeId);
    const {record, semanticChanged} = buildProjectionRecord(previous, result);
    mapPrototypeSet(this.recordsByNodeId, nodeId, record);
    if (rearm) this.armEarliestTimer(nowMs);
    if (semanticChanged) {
      this.publishSemanticChange(nodeId, previous || null, record);
    }
    return mapPrototypeGet(this.recordsByNodeId, nodeId)?.projection ||
      record.projection;
  }

  evaluateNodeLiveness(nodeId, evidence, nowMs) {
    const transportGraceEvidence = readSupplementalEvidence(
      this.transportGraceEvidenceByNodeId,
      nodeId,
    );
    const provisioningTrustEvidence = readSupplementalEvidence(
      this.provisioningTrustEvidenceByNodeId,
      nodeId,
    );
    return projectNodeLivenessSemantics({
      ...evidence,
      ...transportGraceEvidence,
      ...provisioningTrustEvidence,
      localNodeId: this.localNodeId,
      nodeId,
      nowMs,
      thresholds: this.thresholds,
    });
  }

  publishSemanticChange(nodeId, previous, current) {
    const change = objectFreeze({
      generation: current.generation,
      nodeId,
      previousProjection: previous?.projection || null,
      projection: current.projection,
    });
    if (!this.dispatchingSemanticChanges) {
      this.semanticChangeEnqueueSequence = 0;
      this.semanticChangeDispatchSequence = 0;
      mapPrototypeClear(this.pendingSemanticChangesBySequence);
    }
    this.semanticChangeEnqueueSequence++;
    mapPrototypeSet(
      this.pendingSemanticChangesBySequence,
      this.semanticChangeEnqueueSequence,
      change,
    );
    if (this.dispatchingSemanticChanges) return;

    this.dispatchingSemanticChanges = true;
    let firstError = null;
    try {
      while (this.semanticChangeDispatchSequence <
        this.semanticChangeEnqueueSequence) {
        this.semanticChangeDispatchSequence++;
        const queuedChange = mapPrototypeGet(
          this.pendingSemanticChangesBySequence,
          this.semanticChangeDispatchSequence,
        );
        mapPrototypeDelete(
          this.pendingSemanticChangesBySequence,
          this.semanticChangeDispatchSequence,
        );
        if (!queuedChange) continue;
        if (this.onSemanticChange) {
          firstError = deliverSemanticChange(
            this.onSemanticChange,
            queuedChange,
            firstError,
          );
        }
        for (const listener of setPrototypeValues(this.listeners)) {
          firstError = deliverSemanticChange(
            listener,
            queuedChange,
            firstError,
          );
        }
      }
    } finally {
      this.dispatchingSemanticChanges = false;
      mapPrototypeClear(this.pendingSemanticChangesBySequence);
    }
    if (firstError) throw firstError;
  }

  findEarliestDeadline() {
    let earliest = null;
    for (const record of mapPrototypeValues(this.recordsByNodeId)) {
      const deadlineAtMs = record.projection.nextSemanticChangeAtMs;
      if (!numberIsFinite(deadlineAtMs)) continue;
      if (earliest === null || deadlineAtMs < earliest) earliest = deadlineAtMs;
    }
    return earliest;
  }

  clearTimer() {
    this.timerRevision++;
    if (this.timerHandle !== null) this.clearTimeoutFn(this.timerHandle);
    this.timerHandle = null;
    this.timerDeadlineAtMs = null;
  }

  armEarliestTimer(nowMs) {
    if (this.stopped) return;
    const deadlineAtMs = this.findEarliestDeadline();
    if (
      this.timerHandle !== null &&
      this.timerDeadlineAtMs === deadlineAtMs
    ) {
      return;
    }
    this.clearTimer();
    if (!numberIsFinite(deadlineAtMs)) return;
    const revision = this.timerRevision;
    const delayMs = mathMax(0, deadlineAtMs - nowMs);
    const handle = this.setTimeoutFn(() => {
      if (this.stopped || revision !== this.timerRevision) return;
      this.timerHandle = null;
      this.timerDeadlineAtMs = null;
      this.reprojectDueNodes(normalizeSemanticNowMs(this.now()));
    }, delayMs);
    this.timerHandle = handle ?? null;
    this.timerDeadlineAtMs = deadlineAtMs;
    if (typeof this.timerHandle?.unref === 'function') this.timerHandle.unref();
  }

  reprojectDueNodes(nowMs) {
    if (this.stopped || !numberIsFinite(nowMs)) return;
    let firstError = null;
    try {
      for (const [nodeId, record] of mapPrototypeEntries(this.recordsByNodeId)) {
        const deadlineAtMs = record.projection.nextSemanticChangeAtMs;
        if (numberIsFinite(deadlineAtMs) && nowMs >= deadlineAtMs) {
          try {
            this.reprojectNode(nodeId, nowMs, false);
          } catch (error) {
            firstError = firstError || error;
          }
        }
      }
    } finally {
      this.armEarliestTimer(nowMs);
    }
    if (firstError) throw firstError;
  }

  shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    setPrototypeClear(this.listeners);
    mapPrototypeClear(this.sourceEvidenceByNodeId);
    mapPrototypeClear(this.lastAdmittedInputEvidenceByNodeId);
    mapPrototypeClear(this.projectedEvidenceRowByNodeId);
    mapPrototypeClear(this.transportGraceEvidenceByNodeId);
    mapPrototypeClear(this.provisioningTrustEvidenceByNodeId);
    mapPrototypeClear(this.pendingSemanticChangesBySequence);
  }
}

export {
  NODE_LIVENESS_SEMANTIC_STATE,
  NodeLivenessSemanticProjectionOwner,
};

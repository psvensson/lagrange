// Bounded falsifiable model prototype for TransactionCustodyBarrier.
// Companion to solve/specs/consensus-and-execution-economics/transaction-custody.md.
// Zero src/ imports, zero external I/O, deterministic execution.
// Verifies W1-W6 plus negative-control mutants proving each witness fails RED.

import {describe, it} from 'node:test';
import assert from 'node:assert/strict';

const MIN_KEY = 0;
const MAX_KEY = 1000;

const BARRIER_STATE = Object.freeze({
  MIGRATING: 'MIGRATING',
  RETIRED_AND_ENFORCED: 'RETIRED_AND_ENFORCED',
});

const CODE = Object.freeze({
  OK: 'OK',
  BARRIER_AUTHORITY_UNAVAILABLE: 'BARRIER_AUTHORITY_UNAVAILABLE',
  BARRIER_EPOCH_CHANGED_STALE: 'BARRIER_EPOCH_CHANGED_STALE',
  CUSTODY_BARRIER_STALE: 'CUSTODY_BARRIER_STALE',
  CUTOVER_PAUSED: 'CUTOVER_PAUSED',
  DECIDE_BARRIER_EPOCH_MISMATCH: 'DECIDE_BARRIER_EPOCH_MISMATCH',
  MISSING_PREPARED_STATE: 'MISSING_PREPARED_STATE',
  TX_ALREADY_ABORTED: 'TX_ALREADY_ABORTED',
  CUSTODY_ROUTING_STALE: 'CUSTODY_ROUTING_STALE',
  CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION: 'CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION',
  ATTESTATION_STALE_TERM: 'ATTESTATION_STALE_TERM',
  ATTESTATION_UNCERTIFIED: 'ATTESTATION_UNCERTIFIED',
  IDEMPOTENT_ALREADY_PROMOTED: 'IDEMPOTENT_ALREADY_PROMOTED',
  SHARD_UNAVAILABLE: 'SHARD_UNAVAILABLE',
  RETIRED_MEMBER_FENCED: 'membership_recovery_retired_member_fenced',
  CONTROL_OWNER_UNAVAILABLE: 'CONTROL_OWNER_UNAVAILABLE',
});

const EPOCH_2_SPEC = Object.freeze({
  barrierEpoch: 2,
  targetBuildDigest: 'build-2',
  schemaDigest: 'schema-2',
  enforcerDigest: 'enforcer-2',
});

function clone(value) {
  return structuredClone(value);
}

function keyInRange(key, range) {
  return key >= range.startKey && key < range.endKey;
}

function rangesCoverKeyspace(ranges) {
  if (ranges.length === 0) return false;
  const sorted = [...ranges].sort((a, b) => a.startKey - b.startKey);
  if (sorted[0].startKey !== MIN_KEY) return false;
  let cursor = MIN_KEY;
  for (const range of sorted) {
    if (range.startKey !== cursor || range.endKey <= range.startKey) return false;
    cursor = range.endKey;
  }
  return cursor === MAX_KEY;
}

function createMetaNode(id, initialState) {
  return {id, up: true, partitioned: false, term: 1, logIndex: 1, state: clone(initialState)};
}

class MetaCoreCluster {
  constructor(initialRanges, faults = {}) {
    this.faults = faults;
    const initialState = {
      activeBarrier: {
        barrierEpoch: 1, protocolVersion: 'v1', targetBuildDigest: 'build-1',
        schemaDigest: 'schema-1', enforcerDigest: 'enforcer-1',
        state: BARRIER_STATE.RETIRED_AND_ENFORCED, promotedAtIndex: 1,
      },
      pendingBarrier: null,
      attestations: {},
      shardRanges: clone(initialRanges),
      custodyRoutingEpoch: 1,
      shardOwnerTerms: Object.fromEntries(initialRanges.map((r) => [r.shardId, r.ownerTerm])),
    };
    this.nodes = new Map(['M1', 'M2', 'M3'].map((id) => [id, createMetaNode(id, initialState)]));
    this.leaderId = 'M1';
    this.inflightReadIndex = null;
    this.metrics = this._emptyMetrics();
  }

  _emptyMetrics() {
    return {raftWrites: 0, barrierWrites: 0, readIndexRounds: 0, readRequests: 0, fsyncs: 0};
  }

  resetMetrics() {
    this.metrics = this._emptyMetrics();
  }

  _majorityPeers(nodeId) {
    const node = this.nodes.get(nodeId);
    if (!node || !node.up) return [];
    return [...this.nodes.values()].filter((p) => p.up && p.partitioned === node.partitioned);
  }

  hasQuorum(nodeId = this.leaderId) {
    return this._majorityPeers(nodeId).length >= 2;
  }

  _leaderNode() {
    const leader = this.nodes.get(this.leaderId);
    if (!leader || !leader.up || !this.hasQuorum(this.leaderId)) {
      throw new Error(CODE.BARRIER_AUTHORITY_UNAVAILABLE);
    }
    return leader;
  }

  _commitWrite(mutator, {isBarrierWrite = false} = {}) {
    const leader = this._leaderNode();
    const peers = this._majorityPeers(this.leaderId);
    leader.logIndex += 1;
    mutator(leader.state, leader.logIndex);
    for (const peer of peers) {
      peer.logIndex = leader.logIndex;
      peer.term = leader.term;
      peer.state = clone(leader.state);
    }
    this.metrics.raftWrites += 1;
    this.metrics.fsyncs += 1;
    if (isBarrierWrite) this.metrics.barrierWrites += 1;
  }

  get activeBarrier() {
    return clone(this._leaderNode().state.activeBarrier);
  }

  get pendingBarrier() {
    return clone(this._leaderNode().state.pendingBarrier);
  }

  get custodyRoutingEpoch() {
    return this._leaderNode().state.custodyRoutingEpoch;
  }

  partitionLeader(nodeId, newLeaderId) {
    this.nodes.get(nodeId).partitioned = true;
    this.nodes.get(newLeaderId).term += 1;
    this.leaderId = newLeaderId;
  }

  crashAndFailover(crashedId, nextLeaderId) {
    this.nodes.get(crashedId).up = false;
    this.nodes.get(nextLeaderId).term += 1;
    this.leaderId = nextLeaderId;
  }

  rollingRestartAll() {
    for (const id of ['M1', 'M2', 'M3']) {
      const node = this.nodes.get(id);
      if (this.leaderId === id) {
        const replacement = ['M1', 'M2', 'M3'].find((other) => other !== id);
        this.leaderId = replacement;
        this.nodes.get(replacement).term += 1;
      }
      node.up = false;
      assert.equal(this.hasQuorum(this.leaderId), true);
      const leader = this._leaderNode();
      node.up = true;
      node.term = leader.term;
      node.logIndex = leader.logIndex;
      node.state = clone(leader.state);
    }
    return {ok: true, leaderId: this.leaderId};
  }

  registerShardTerm(shardId, term) {
    this._commitWrite((state) => {
      state.shardOwnerTerms[shardId] = term;
    });
  }

  resolveShardRange(custodyKey) {
    return this._leaderNode().state.shardRanges.find((r) => keyInRange(custodyKey, r)) || null;
  }

  async readCustodyBarrier({targetNode = this.leaderId, controlOwnerShard = null} = {}) {
    this.metrics.readRequests += 1;
    if (this.faults.requireControlOwnerRpcOnRelease && controlOwnerShard) {
      const probe = controlOwnerShard.pingControlOwner();
      if (!probe.ok) return {ok: false, code: CODE.CONTROL_OWNER_UNAVAILABLE};
    }
    if (targetNode !== this.leaderId || this.faults.disableReadIndexCoalescing) {
      return this._executeReadIndexRound(targetNode);
    }
    if (!this.inflightReadIndex) {
      this.inflightReadIndex = new Promise((resolve) => {
        queueMicrotask(() => {
          const result = this._executeReadIndexRound(targetNode);
          this.inflightReadIndex = null;
          resolve(result);
        });
      });
    }
    return this.inflightReadIndex;
  }

  _executeReadIndexRound(targetNode) {
    const node = this.nodes.get(targetNode);
    if (!node || !node.up) return {ok: false, code: CODE.BARRIER_AUTHORITY_UNAVAILABLE};
    if (!this.hasQuorum(targetNode)) {
      if (this.faults.allowLocalLeaderReadFallback) {
        return {ok: true, code: CODE.OK, barrier: clone(node.state.activeBarrier)};
      }
      return {ok: false, code: CODE.BARRIER_AUTHORITY_UNAVAILABLE};
    }
    this.metrics.readIndexRounds += 1;
    return {ok: true, code: CODE.OK, barrier: clone(node.state.activeBarrier)};
  }

  stageBarrierMigration(spec, {metaCoreHomogeneous = true} = {}) {
    this._commitWrite((state) => {
      state.pendingBarrier = {
        ...spec,
        protocolVersion: 'v1',
        state: BARRIER_STATE.MIGRATING,
        metaCoreHomogeneous,
      };
    }, {isBarrierWrite: true});
  }

  setMetaCoreHomogeneous(homogeneous) {
    this._commitWrite((state, logIndex) => {
      if (!state.pendingBarrier) return;
      state.pendingBarrier.metaCoreHomogeneous = homogeneous;
      this._tryPromoteLocked(state, logIndex);
    }, {isBarrierWrite: true});
  }

  recordShardAttestation(attestation) {
    const state = this._leaderNode().state;
    if (state.activeBarrier.barrierEpoch >= attestation.barrierEpoch) {
      return {ok: true, code: CODE.IDEMPOTENT_ALREADY_PROMOTED};
    }
    const check = this._validateAttestation(state, attestation);
    if (!check.ok) return check;
    let promoted = false;
    this._commitWrite((draft, logIndex) => {
      draft.attestations[`${attestation.barrierEpoch}:${attestation.shardId}`] = clone(attestation);
      promoted = this._tryPromoteLocked(draft, logIndex);
    }, {isBarrierWrite: true});
    return {ok: true, code: CODE.OK, promoted};
  }

  _validateAttestation(state, att) {
    const pending = state.pendingBarrier;
    if (!pending || pending.barrierEpoch !== att.barrierEpoch) {
      return {ok: false, code: CODE.CUSTODY_BARRIER_STALE};
    }
    if (!this.faults.skipAttestationTermCheck) {
      if (!att.quorumCertified) return {ok: false, code: CODE.ATTESTATION_UNCERTIFIED};
      const expectedTerm = state.shardOwnerTerms[att.shardId] || 0;
      if (att.sealTerm < expectedTerm) return {ok: false, code: CODE.ATTESTATION_STALE_TERM};
    }
    return {ok: true};
  }

  _tryPromoteLocked(state, logIndex) {
    const pending = state.pendingBarrier;
    if (!pending || !pending.metaCoreHomogeneous) return false;
    const matching = Object.values(state.attestations).filter(
      (att) => att.barrierEpoch === pending.barrierEpoch &&
        att.targetBuildDigest === pending.targetBuildDigest &&
        att.schemaDigest === pending.schemaDigest &&
        att.enforcerDigest === pending.enforcerDigest,
    );
    if (!rangesCoverKeyspace(matching.map((att) => att.keyRange))) return false;
    state.activeBarrier = {
      barrierEpoch: pending.barrierEpoch,
      protocolVersion: pending.protocolVersion,
      targetBuildDigest: pending.targetBuildDigest,
      schemaDigest: pending.schemaDigest,
      enforcerDigest: pending.enforcerDigest,
      state: BARRIER_STATE.RETIRED_AND_ENFORCED,
      promotedAtIndex: logIndex,
    };
    state.pendingBarrier = null;
    for (const range of state.shardRanges) {
      range.sealedBarrierEpoch = state.activeBarrier.barrierEpoch;
    }
    return true;
  }

  canSplitCustodyShard(shardId) {
    const state = this._leaderNode().state;
    const pending = state.pendingBarrier;
    if (!pending || this.faults.allowUnsealedSplit) return {ok: true, code: CODE.OK};
    if (!state.attestations[`${pending.barrierEpoch}:${shardId}`]) {
      return {ok: false, code: CODE.CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION};
    }
    return {ok: true, code: CODE.OK};
  }

  commitCustodySplit(sourceShardId, childRanges) {
    const gate = this.canSplitCustodyShard(sourceShardId);
    if (!gate.ok) return gate;
    this._commitWrite((state) => {
      const nextEpoch = state.custodyRoutingEpoch + 1;
      const remaining = state.shardRanges.filter((r) => r.shardId !== sourceShardId);
      const inserted = childRanges.map((child) => ({
        ...child, routingEpoch: nextEpoch, sealedBarrierEpoch: state.activeBarrier.barrierEpoch,
      }));
      state.shardRanges = [...remaining, ...inserted].sort((a, b) => a.startKey - b.startKey);
      state.custodyRoutingEpoch = nextEpoch;
      for (const child of inserted) state.shardOwnerTerms[child.shardId] = child.ownerTerm;
    }, {isBarrierWrite: false});
    return {ok: true, code: CODE.OK, custodyRoutingEpoch: this.custodyRoutingEpoch};
  }
}

class CustodyShard {
  constructor(shardId, range, {term = 1, faults = {}} = {}) {
    this.shardId = shardId;
    this.range = clone(range);
    this.faults = faults;
    this.membership = {configKey: `${shardId}-cfg-1`, genIdx: 1, term};
    this.quorumAvailable = true;
    this.retiredMemberFenced = false;
    this.logIndex = 1;
    this.pinIndex = null;
    this.sqlTransactions = new Map();
    this.sqlTransactionParticipants = new Map();
    this.rpcCount = 0;
  }

  setQuorumAvailable(available) {
    this.quorumAvailable = available;
  }

  fenceRetiredMember() {
    this.retiredMemberFenced = true;
    this.quorumAvailable = false;
  }

  bumpLocalMembershipGeneration(configKey) {
    this.membership = {
      configKey, genIdx: this.membership.genIdx + 1, term: this.membership.term + 1,
    };
    return clone(this.membership);
  }

  pingControlOwner() {
    this.rpcCount += 1;
    if (this.retiredMemberFenced) return {ok: false, code: CODE.RETIRED_MEMBER_FENCED};
    if (!this.quorumAvailable) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    return {ok: true, code: CODE.OK};
  }

  _checkActiveMutation(callerTerm = this.membership.term) {
    this.rpcCount += 1;
    if (this.retiredMemberFenced) return {ok: false, code: CODE.RETIRED_MEMBER_FENCED};
    if (!this.quorumAvailable) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    if (callerTerm < this.membership.term) return {ok: false, code: CODE.CUSTODY_ROUTING_STALE};
    if (this.pinIndex !== null && !this.faults.disableTopologyExclusion) {
      return {ok: false, code: CODE.CUSTODY_ROUTING_STALE};
    }
    return {ok: true};
  }

  beginTransaction({txId, custodyKey, barrierEpoch, participants, callerTerm}) {
    const check = this._checkActiveMutation(callerTerm);
    if (!check.ok) return check;
    this.logIndex += 1;
    this.sqlTransactions.set(txId, {txId, custodyKey, barrierEpoch, state: 'PREPARING'});
    this.sqlTransactionParticipants.set(
      txId, participants.map((partitionId) => ({partitionId, settled: false})),
    );
    return {ok: true, code: CODE.OK};
  }

  commitDecision({txId, decision, callerTerm}) {
    const check = this._checkActiveMutation(callerTerm);
    if (!check.ok) return check;
    const tx = this.sqlTransactions.get(txId);
    if (!tx) return {ok: false, code: CODE.MISSING_PREPARED_STATE};
    if (tx.state === 'COMMITTED' || tx.state === 'ABORTED') {
      return {ok: true, code: CODE.OK, state: tx.state};
    }
    this.logIndex += 1;
    tx.state = decision === 'COMMIT' ? 'COMMITTED_UNSETTLED' : 'ABORTED_UNSETTLED';
    return {ok: true, code: CODE.OK, state: tx.state};
  }

  recordSettlement({txId, partitionId}) {
    this.rpcCount += 1;
    if (!this.quorumAvailable) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    const parts = this.sqlTransactionParticipants.get(txId) || [];
    for (const part of parts) {
      if (part.partitionId === partitionId) part.settled = true;
    }
    const tx = this.sqlTransactions.get(txId);
    if (tx && parts.every((p) => p.settled)) {
      tx.state = tx.state === 'COMMITTED_UNSETTLED' ? 'COMMITTED' : 'ABORTED';
    }
    return {ok: true, code: CODE.OK};
  }

  lookupDecision(txId) {
    this.rpcCount += 1;
    if (this.retiredMemberFenced) return {ok: false, code: CODE.RETIRED_MEMBER_FENCED};
    if (!this.quorumAvailable) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    const tx = this.sqlTransactions.get(txId);
    if (!tx) return {ok: false, code: CODE.MISSING_PREPARED_STATE};
    return {ok: true, code: CODE.OK, tx: clone(tx)};
  }

  unresolvedWorkingSet() {
    const activeStates = new Set(['PREPARING', 'COMMITTED_UNSETTLED', 'ABORTED_UNSETTLED']);
    return [...this.sqlTransactions.values()]
      .filter((tx) => activeStates.has(tx.state))
      .map(clone);
  }

  commitShardBarrierSeal(spec) {
    if (!this.quorumAvailable || this.retiredMemberFenced) {
      return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    }
    this.logIndex += 1;
    return {
      ok: true,
      attestation: {
        ...spec,
        shardId: this.shardId,
        keyRange: clone(this.range),
        sealTerm: this.membership.term,
        sealIndex: this.logIndex,
        shardMembershipGeneration: clone(this.membership),
        quorumCertified: true,
      },
    };
  }

  pinForTopologyExclusion() {
    if (!this.quorumAvailable) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    this.logIndex += 1;
    if (!this.faults.disableTopologyExclusion) this.pinIndex = this.logIndex;
    return {ok: true, pinIndex: this.logIndex};
  }

  snapshotRange(childRange) {
    const txs = new Map();
    const parts = new Map();
    for (const [txId, tx] of this.sqlTransactions.entries()) {
      if (keyInRange(tx.custodyKey, childRange)) {
        txs.set(txId, clone(tx));
        parts.set(txId, clone(this.sqlTransactionParticipants.get(txId) || []));
      }
    }
    return {txs, parts};
  }

  loadSnapshot({txs, parts}) {
    this.sqlTransactions = clone(txs);
    this.sqlTransactionParticipants = clone(parts);
  }
}

class DataPartition {
  constructor(partitionId, {barrierEpoch = 1, faults = {}} = {}) {
    this.partitionId = partitionId;
    this.faults = faults;
    this.admission = {barrierEpoch, buildDigest: `build-${barrierEpoch}`};
    this.cutoverPaused = false;
    this.participantTransactions = new Map();
    this.committedRows = new Map();
  }

  raiseParticipantCutoverPause() {
    this.cutoverPaused = true;
  }

  restart() {
    this.cutoverPaused = false;
  }

  beginOrPrepare({txId, custodyKey, barrierEpoch, write}) {
    if (this.cutoverPaused) return {ok: false, code: CODE.CUTOVER_PAUSED};
    if (barrierEpoch < this.admission.barrierEpoch) {
      return {ok: false, code: CODE.CUSTODY_BARRIER_STALE};
    }
    if (barrierEpoch > this.admission.barrierEpoch) {
      this.raiseParticipantCutoverPause();
      return {ok: false, code: CODE.CUTOVER_PAUSED};
    }
    const existing = this.participantTransactions.get(txId);
    if (existing && existing.state === 'ABORTED') {
      return {ok: false, code: CODE.TX_ALREADY_ABORTED};
    }
    this.participantTransactions.set(txId, {
      txId,
      custodyKey: this.faults.disableCustodyKeyPersistence ? null : custodyKey,
      barrierEpoch,
      state: 'PREPARED',
      stagedWrite: write ? clone(write) : null,
    });
    return {ok: true, code: CODE.OK};
  }

  decide({txId, decision, barrierEpoch}) {
    if (this.faults.rejectStaleEpochDecide && barrierEpoch < this.admission.barrierEpoch) {
      return {ok: false, code: CODE.CUSTODY_BARRIER_STALE};
    }
    const row = this.participantTransactions.get(txId);
    if (!row) return this._decideAbsentRow(txId, decision, barrierEpoch);
    if (barrierEpoch !== row.barrierEpoch) {
      return {ok: false, code: CODE.DECIDE_BARRIER_EPOCH_MISMATCH};
    }
    return this._applyExistingRowDecision(row, decision);
  }

  _decideAbsentRow(txId, decision, barrierEpoch) {
    if (decision !== 'ROLLBACK') return {ok: false, code: CODE.MISSING_PREPARED_STATE};
    if (barrierEpoch > this.admission.barrierEpoch) {
      this.raiseParticipantCutoverPause();
      return {ok: false, code: CODE.CUTOVER_PAUSED};
    }
    this.participantTransactions.set(txId, {
      txId, custodyKey: null, barrierEpoch, state: 'ABORTED', stagedWrite: null,
    });
    return {ok: true, code: CODE.OK, state: 'ABORTED'};
  }

  _applyExistingRowDecision(row, decision) {
    if (row.state === 'COMMITTED' || row.state === 'ABORTED') {
      return {ok: true, code: CODE.OK, state: row.state};
    }
    if (decision === 'COMMIT') {
      if (row.stagedWrite) this.committedRows.set(row.stagedWrite.key, row.stagedWrite.value);
      row.state = 'COMMITTED';
      return {ok: true, code: CODE.OK, state: 'COMMITTED'};
    }
    row.state = 'ABORTED';
    return {ok: true, code: CODE.OK, state: 'ABORTED'};
  }

  async runCutover(meta, {betweenPauseAndResume = null, controlOwnerShard = null} = {}) {
    const pre = await meta.readCustodyBarrier({controlOwnerShard});
    if (!pre.ok) return pre;
    this.cutoverPaused = true;
    if (betweenPauseAndResume) await betweenPauseAndResume();
    const post = await meta.readCustodyBarrier({controlOwnerShard});
    if (!post.ok) return post;
    if (post.barrier.barrierEpoch !== pre.barrier.barrierEpoch) {
      this.cutoverPaused = false;
      return {
        ok: false, code: CODE.BARRIER_EPOCH_CHANGED_STALE, observedEpoch: post.barrier.barrierEpoch,
      };
    }
    this.admission = {
      barrierEpoch: post.barrier.barrierEpoch, buildDigest: post.barrier.targetBuildDigest,
    };
    this.cutoverPaused = false;
    return {ok: true, code: CODE.OK, barrierEpoch: this.admission.barrierEpoch};
  }

  recoverOrphan(txId, meta, shardMap) {
    const row = this.participantTransactions.get(txId);
    if (!row || row.state !== 'PREPARED') return {ok: true, code: CODE.OK};
    const lookup = row.custodyKey === null ?
      this._scanAllShardsFallback(txId, shardMap) :
      this._lookupSingleOwnerShard(txId, row.custodyKey, meta, shardMap);
    if (!lookup.ok) return lookup;
    const decision = lookup.tx.state.startsWith('COMMITTED') ? 'COMMIT' : 'ROLLBACK';
    const applied = this.decide({txId, decision, barrierEpoch: lookup.tx.barrierEpoch});
    if (!applied.ok) return applied;
    lookup.shard.recordSettlement({txId, partitionId: this.partitionId});
    return {ok: true, code: CODE.OK, ownerShardId: lookup.shard.shardId};
  }

  _lookupSingleOwnerShard(txId, custodyKey, meta, shardMap) {
    const range = meta.resolveShardRange(custodyKey);
    const shard = range ? shardMap.get(range.shardId) : null;
    if (!shard) return {ok: false, code: CODE.SHARD_UNAVAILABLE};
    const res = shard.lookupDecision(txId);
    return res.ok ? {ok: true, tx: res.tx, shard} : res;
  }

  _scanAllShardsFallback(txId, shardMap) {
    let found = null;
    for (const shard of shardMap.values()) {
      const res = shard.lookupDecision(txId);
      if (!res.ok && res.code === CODE.SHARD_UNAVAILABLE) return res;
      if (res.ok) found = {ok: true, tx: res.tx, shard};
    }
    return found || {ok: false, code: CODE.MISSING_PREPARED_STATE};
  }
}

function splitCustodyShard(meta, shardMap, sourceId, midKey, leftId, rightId, faults) {
  const gate = meta.canSplitCustodyShard(sourceId);
  if (!gate.ok) return gate;
  const source = shardMap.get(sourceId);
  const pin = source.pinForTopologyExclusion();
  if (!pin.ok) return pin;
  const leftRange = {startKey: source.range.startKey, endKey: midKey};
  const rightRange = {startKey: midKey, endKey: source.range.endKey};
  const left = new CustodyShard(leftId, leftRange, {term: 1, faults});
  const right = new CustodyShard(rightId, rightRange, {term: 1, faults});
  left.loadSnapshot(source.snapshotRange(leftRange));
  right.loadSnapshot(source.snapshotRange(rightRange));
  shardMap.set(leftId, left);
  shardMap.set(rightId, right);
  const flip = meta.commitCustodySplit(sourceId, [
    {shardId: leftId, ...leftRange, ownerTerm: 1},
    {shardId: rightId, ...rightRange, ownerTerm: 1},
  ]);
  return {
    ok: flip.ok, code: flip.code, pinIndex: pin.pinIndex,
    leftUnresolved: left.unresolvedWorkingSet(), rightUnresolved: right.unresolvedWorkingSet(),
  };
}

function createTwoShardWorld(faults = {}) {
  const ranges = [
    {shardId: 'S1', startKey: 0, endKey: 500, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
    {shardId: 'S2', startKey: 500, endKey: 1000, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
  ];
  const meta = new MetaCoreCluster(ranges, faults);
  const s1 = new CustodyShard('S1', {startKey: 0, endKey: 500}, {term: 1, faults});
  const s2 = new CustodyShard('S2', {startKey: 500, endKey: 1000}, {term: 1, faults});
  const shardMap = new Map([['S1', s1], ['S2', s2]]);
  meta.resetMetrics();
  return {meta, s1, s2, shardMap};
}

function promoteEpochTwo(meta, shards) {
  meta.stageBarrierMigration(EPOCH_2_SPEC, {metaCoreHomogeneous: true});
  for (const shard of shards) {
    meta.recordShardAttestation(shard.commitShardBarrierSeal(EPOCH_2_SPEC).attestation);
  }
}

async function runWitness1(faults = {}) {
  const {meta, s1, s2, shardMap} = createTwoShardWorld(faults);
  const p1 = new DataPartition('P1', {barrierEpoch: 1, faults});
  const p2 = new DataPartition('P2', {barrierEpoch: 1, faults});

  assert.equal(s1.beginTransaction({
    txId: 'TX_A', custodyKey: 120, barrierEpoch: 1, participants: ['P1'],
  }).ok, true);
  assert.equal(p1.beginOrPrepare({
    txId: 'TX_A', custodyKey: 120, barrierEpoch: 1, write: {key: 'k1', value: 'v1'},
  }).ok, true);
  assert.equal(s1.commitDecision({txId: 'TX_A', decision: 'COMMIT'}).ok, true);

  s2.setQuorumAvailable(false);
  const split = splitCustodyShard(meta, shardMap, 'S1', 250, 'S1a', 'S1b', faults);
  assert.equal(split.ok, true);
  assert.equal(split.leftUnresolved.length, 1);

  const staleBegin = s1.beginTransaction({
    txId: 'TX_STALE', custodyKey: 100, barrierEpoch: 1, participants: ['P1'], callerTerm: 1,
  });
  assert.equal(staleBegin.code, CODE.CUSTODY_ROUTING_STALE);

  const staleDecide = s1.commitDecision({txId: 'TX_A', decision: 'ROLLBACK', callerTerm: 1});
  assert.equal(staleDecide.code, CODE.CUSTODY_ROUTING_STALE);

  assert.equal((await p2.runCutover(meta)).ok, true);

  p1.restart();
  const recovery = p1.recoverOrphan('TX_A', meta, shardMap);
  assert.equal(recovery.ok, true);
  assert.equal(recovery.ownerShardId, 'S1a');
  assert.equal(p1.committedRows.get('k1'), 'v1');
  assert.equal(meta.custodyRoutingEpoch, 2);
  assert.equal(meta.activeBarrier.barrierEpoch, 1);
  assert.equal(meta.metrics.barrierWrites, 0);
  assert.equal(s2.rpcCount, 0);
  assert.equal(shardMap.get('S1b').rpcCount, 0);
}

async function runWitness2(faults = {}) {
  const {meta, s1, s2} = createTwoShardWorld(faults);
  meta.partitionLeader('M1', 'M2');
  promoteEpochTwo(meta, [s1, s2]);

  const staleRead = await meta.readCustodyBarrier({targetNode: 'M1'});
  assert.equal(staleRead.ok, false);
  assert.equal(staleRead.code, CODE.BARRIER_AUTHORITY_UNAVAILABLE);

  const freshRead = await meta.readCustodyBarrier({targetNode: 'M2'});
  assert.equal(freshRead.ok, true);
  assert.equal(freshRead.barrier.barrierEpoch, 2);
}

async function runWitness3(faults = {}) {
  const {meta, s1, s2} = createTwoShardWorld(faults);
  const p2 = new DataPartition('P2', {barrierEpoch: 1, faults});
  const p3 = new DataPartition('P3', {barrierEpoch: 1, faults});

  assert.equal(p2.beginOrPrepare({
    txId: 'TX_2', custodyKey: 40, barrierEpoch: 1, write: {key: 'k2', value: 'v2'},
  }).ok, true);
  assert.equal(p3.beginOrPrepare({
    txId: 'TX_2B', custodyKey: 60, barrierEpoch: 1, write: {key: 'k2b', value: 'v2b'},
  }).ok, true);

  const firstAttempt = await p2.runCutover(meta, {
    betweenPauseAndResume: () => promoteEpochTwo(meta, [s1, s2]),
  });
  assert.equal(firstAttempt.code, CODE.BARRIER_EPOCH_CHANGED_STALE);

  assert.equal((await p2.runCutover(meta)).ok, true);
  assert.equal(p2.admission.barrierEpoch, 2);

  assert.equal(
    p2.beginOrPrepare({txId: 'TX_OLD', custodyKey: 41, barrierEpoch: 1}).code,
    CODE.CUSTODY_BARRIER_STALE,
  );
  const futureBegin = p3.beginOrPrepare({txId: 'TX_NEW', custodyKey: 42, barrierEpoch: 2});
  assert.equal(futureBegin.code, CODE.CUTOVER_PAUSED);
  assert.equal(p3.cutoverPaused, true);

  assert.equal(p2.decide({txId: 'TX_2', decision: 'COMMIT', barrierEpoch: 1}).ok, true);
  assert.equal(p2.committedRows.get('k2'), 'v2');

  assert.equal(p3.decide({txId: 'TX_2B', decision: 'COMMIT', barrierEpoch: 1}).ok, true);
  assert.equal(p3.committedRows.get('k2b'), 'v2b');

  assert.equal(p2.decide({txId: 'TX_ABSENT', decision: 'ROLLBACK', barrierEpoch: 1}).ok, true);
  assert.equal(
    p2.beginOrPrepare({txId: 'TX_ABSENT', custodyKey: 43, barrierEpoch: 2}).code,
    CODE.TX_ALREADY_ABORTED,
  );
}

function runWitness4(faults = {}) {
  const {meta, s1, s2, shardMap} = createTwoShardWorld(faults);
  s2.bumpLocalMembershipGeneration('S2-cfg-2');
  meta.registerShardTerm('S2', s2.membership.term);

  meta.stageBarrierMigration(EPOCH_2_SPEC, {metaCoreHomogeneous: false});
  assert.equal(meta.activeBarrier.state, BARRIER_STATE.RETIRED_AND_ENFORCED);
  assert.equal(meta.activeBarrier.barrierEpoch, 1);

  const blockedSplit = splitCustodyShard(meta, shardMap, 'S1', 250, 'S1a', 'S1b', faults);
  assert.equal(blockedSplit.code, CODE.CUSTODY_TOPOLOGY_BLOCKED_BY_BARRIER_MIGRATION);

  const seal1 = s1.commitShardBarrierSeal(EPOCH_2_SPEC);
  assert.equal(meta.recordShardAttestation(seal1.attestation).ok, true);

  meta.crashAndFailover('M1', 'M2');
  assert.equal(meta.pendingBarrier.barrierEpoch, 2);
  assert.equal(meta.activeBarrier.barrierEpoch, 1);

  const staleTermSpoof = meta.recordShardAttestation({
    ...EPOCH_2_SPEC, shardId: 'S2', keyRange: {startKey: 500, endKey: 1000},
    sealTerm: 1, sealIndex: 99, quorumCertified: true,
  });
  assert.equal(staleTermSpoof.code, CODE.ATTESTATION_STALE_TERM);

  const uncertifiedSpoof = meta.recordShardAttestation({
    ...EPOCH_2_SPEC, shardId: 'S2', keyRange: {startKey: 500, endKey: 1000},
    sealTerm: 2, sealIndex: 99, quorumCertified: false,
  });
  assert.equal(uncertifiedSpoof.code, CODE.ATTESTATION_UNCERTIFIED);

  const seal2 = s2.commitShardBarrierSeal(EPOCH_2_SPEC);
  assert.equal(meta.recordShardAttestation(seal2.attestation).promoted, false);
  assert.equal(meta.activeBarrier.barrierEpoch, 1);

  meta.setMetaCoreHomogeneous(true);
  assert.equal(meta.activeBarrier.barrierEpoch, 2);
  assert.equal(meta.activeBarrier.state, BARRIER_STATE.RETIRED_AND_ENFORCED);
  assert.equal(meta.pendingBarrier, null);

  const replay = meta.recordShardAttestation(seal1.attestation);
  assert.equal(replay.code, CODE.IDEMPOTENT_ALREADY_PROMOTED);
}

async function runWitness5(faults = {}) {
  const {meta, s1, s2} = createTwoShardWorld(faults);
  const p2 = new DataPartition('P2', {barrierEpoch: 1, faults});
  s1.fenceRetiredMember();

  assert.equal(meta.rollingRestartAll().ok, true);
  s2.bumpLocalMembershipGeneration('S2-cfg-2');
  assert.equal(s2.beginTransaction({
    txId: 'TX_S2', custodyKey: 700, barrierEpoch: 1, participants: ['P2'],
  }).ok, true);
  assert.equal(p2.beginOrPrepare({
    txId: 'TX_S2', custodyKey: 700, barrierEpoch: 1, write: {key: 'k5', value: 'v5'},
  }).ok, true);
  assert.equal(s2.commitDecision({txId: 'TX_S2', decision: 'COMMIT'}).ok, true);
  assert.equal(p2.decide({txId: 'TX_S2', decision: 'COMMIT', barrierEpoch: 1}).ok, true);

  p2.restart();
  const cutover = await p2.runCutover(meta, {controlOwnerShard: s1});
  assert.equal(cutover.ok, true);
  assert.equal(meta.metrics.barrierWrites, 0);
  assert.equal(s1.rpcCount, 0);
}

async function runWitness6(faults = {}) {
  const ranges = [
    {shardId: 'S1', startKey: 0, endKey: 250, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
    {shardId: 'S2', startKey: 250, endKey: 500, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
    {shardId: 'S3', startKey: 500, endKey: 750, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
    {shardId: 'S4', startKey: 750, endKey: 1000, routingEpoch: 1, sealedBarrierEpoch: 1, ownerTerm: 1},
  ];
  const meta = new MetaCoreCluster(ranges, faults);
  const shards = ranges.map((r) => new CustodyShard(r.shardId, r, {term: 1, faults}));
  const partitions = Array.from(
    {length: 50}, (_, idx) => new DataPartition(`P${idx + 1}`, {barrierEpoch: 1, faults}),
  );
  meta.resetMetrics();

  for (let i = 0; i < 500; i += 1) {
    const custodyKey = (i * 19) % MAX_KEY;
    const shard = shards[Math.floor(custodyKey / 250)];
    const pA = partitions[i % 50];
    const pB = partitions[(i + 1) % 50];
    const txId = `TX_${i}`;
    assert.equal(shard.beginTransaction({
      txId, custodyKey, barrierEpoch: 1, participants: [pA.partitionId, pB.partitionId],
    }).ok, true);
    assert.equal(pA.beginOrPrepare({
      txId, custodyKey, barrierEpoch: 1, write: {key: `a_${i}`, value: i},
    }).ok, true);
    assert.equal(pB.beginOrPrepare({
      txId, custodyKey, barrierEpoch: 1, write: {key: `b_${i}`, value: i},
    }).ok, true);
    assert.equal(shard.commitDecision({txId, decision: 'COMMIT'}).ok, true);
    assert.equal(pA.decide({txId, decision: 'COMMIT', barrierEpoch: 1}).ok, true);
    assert.equal(pB.decide({txId, decision: 'COMMIT', barrierEpoch: 1}).ok, true);
    shard.recordSettlement({txId, partitionId: pA.partitionId});
    shard.recordSettlement({txId, partitionId: pB.partitionId});
  }

  const txPhaseMetrics = clone(meta.metrics);
  assert.equal(txPhaseMetrics.raftWrites, 0);
  assert.equal(txPhaseMetrics.readIndexRounds, 0);
  assert.equal(txPhaseMetrics.readRequests, 0);

  const cutoverResults = await Promise.all(partitions.map((p) => p.runCutover(meta)));
  assert.equal(cutoverResults.every((r) => r.ok), true);
  assert.equal(meta.metrics.readRequests, 100);
  assert.equal(meta.metrics.raftWrites, 0);
  assert.equal(meta.metrics.fsyncs, 0);
  assert.ok(
    meta.metrics.readIndexRounds <= 10,
    `expected <= 10 coalesced ReadIndex rounds, got ${meta.metrics.readIndexRounds}`,
  );
  return {txPhaseMetrics, burstMetrics: clone(meta.metrics)};
}

describe('TransactionCustodyBarrier bounded discriminating model (W1-W6)', () => {
  it('W1: concurrent split + held COMMIT + dead S2 + P2 cutover + P1 orphan recovery', async () => {
    await runWitness1();
    await assert.rejects(() => runWitness1({disableTopologyExclusion: true}));
    await assert.rejects(() => runWitness1({disableCustodyKeyPersistence: true}));
  });

  it('W2: split-brain meta-core leader fails closed on stale barrier read', async () => {
    await runWitness2();
    await assert.rejects(() => runWitness2({allowLocalLeaderReadFallback: true}));
  });

  it('W3: barrier epoch bump mid-cutover preserves in-flight E=1 COMMIT and fences BEGIN', async () => {
    await runWitness3();
    await assert.rejects(() => runWitness3({rejectStaleEpochDecide: true}));
  });

  it('W4: unsealed split refusal, meta-core crash durability, spoofed attestation rejection', () => {
    runWitness4();
    assert.throws(() => runWitness4({allowUnsealedSplit: true}));
    assert.throws(() => runWitness4({skipAttestationTermCheck: true}));
  });

  it('W5: retired member fenced on S1 never blocks meta-core, S2, or P2 rolling restart', async () => {
    await runWitness5();
    await assert.rejects(() => runWitness5({requireControlOwnerRpcOnRelease: true}));
  });

  it('W6: 500 multi-partition TXs (0 meta-core IO) + 50 concurrent cutovers coalesced', async () => {
    const census = await runWitness6();
    assert.equal(census.txPhaseMetrics.raftWrites, 0);
    assert.equal(census.txPhaseMetrics.readIndexRounds, 0);
    assert.equal(census.burstMetrics.readRequests, 100);
    assert.equal(census.burstMetrics.readIndexRounds, 2);
    assert.equal(census.burstMetrics.raftWrites, 0);
    await assert.rejects(() => runWitness6({disableReadIndexCoalescing: true}));
  });
});

// W07 test-only witness. The frozen schedule and classification are recorded
// in native-runtime-service-w07-20261015/WITNESS-PLAN.md. No release command
// is modeled here. The service endpoint is actual native propose entry, not
// proposal acceptance, forwarding, commitment or application.
// Restaged (raft-owner-authority corrective, item T): the frozen blob
// (quest runtime-captured-inbound-extent, debc16f4) held B's turn on the send
// of a proposal B forwarded as a follower and took a forwarded proposal as the
// refusal case's valid tail. A replica that does not lead now refuses a
// proposal and forwards nothing (raft-rs-proposal-term.js), so B leads the
// term after the captured heartbeat's and its turn waits on its own held
// append; the valid tail is B's acknowledgement of the leader's own entry.
// Every assertion is kept on the same schedule positions.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';

import {VirtualTimeSource} from '../../../src/time/time-source.js';
import {RAFT_MEMBERSHIP_OPERATION, RAFT_OPERATION_OUTCOME} from
  '../../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../../src/raft/raft-rs-ingress-constants.js';
import {encodeProposal} from '../../../src/raft/raft-rs-proposal-codec.js';
import {RAFT_RS_SQL} from '../../../src/raft/raft-rs-durable-store-constants.js';
import {RUNTIME_PHASE} from '../../../src/raft/raft-rs-runtime-owner-constants.js';
import {setActualCoreEntryObserver, setCoreFaultInjector,
  setNativeInboundStageObserver} from '../../../src/raft/raft-rs-runtime-owner.js';
import {PARTITION_TIMING, PartitionNodeCluster} from './partition-node-cluster.js';
import {turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {settleDelivered} from './transfer-leadership-driver.js';
import {leadNextTerm, nativeAppendsOf} from './runtime-captured-inbound-companion-fixture.js';

const REPLICAS = ['w07-a', 'w07-b', 'w07-c'];
const [A, B, C] = REPLICAS;
const ARRIVALS = 4;
const SERVICE_BOUND = 1;
const MICROTASK_GUARD = 256;
const SETUP_ROUNDS = 12;
const CLOCK_START = 1000;

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return {promise, resolve};
}

// This runs no clock, port operation or transport helper. Failure here is a
// setup/seam failure, never the service-bound RED. The fixed guard only lets
// already-scheduled Promise continuations run; it cannot enter Raft itself.
async function observe(predicate, label) {
  for (let turn = 0; turn < MICROTASK_GUARD; turn += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.fail(`seam guard: ${label}`);
}

function processSetupInbox(cluster, replica) {
  for (const envelope of cluster.replica(replica).inbox.splice(0)) {
    cluster.node(replica).step(envelope);
  }
  settleDelivered(cluster.node(replica), cluster.partitionId);
  return cluster.node(replica).readStatus();
}

function form(cluster) {
  assert.equal(cluster.settle(() => cluster.leaderReplicaId() === A), true);
  cluster.propose(A, {setup: cluster.partitionId});
  assert.equal(cluster.settle(() => REPLICAS.every((id) =>
    cluster.replica(id).appliedCommands.length === 1)), true);
  for (let round = 0; round < SETUP_ROUNDS; round += 1) {
    if (REPLICAS.every((id) => cluster.replica(id).inbox.length === 0)) return;
    for (const id of REPLICAS) processSetupInbox(cluster, id);
  }
  assert.fail('setup: RF3 transport did not quiesce');
}

// Capture an unmodified actual A -> B heartbeat. Manual ticks and status
// reads below are SETUP ONLY. Other native outputs remain in fixture inboxes.
function captureHeartbeat(cluster) {
  for (let turn = 0; turn < SETUP_ROUNDS; turn += 1) {
    cluster.node(A).tick();
    const inbox = cluster.replica(B).inbox;
    const at = inbox.findIndex((item) =>
      item.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT);
    if (at !== -1) return inbox.splice(at, 1)[0];
  }
  assert.fail('setup: no native heartbeat captured');
}

// {bLeads}: B leads the term after the captured heartbeat's (leadNextTerm),
// and replyType is B's real native reply to a stepped copy of it.
function fixture(name, {bLeads = false} = {}) {
  const events = [];
  const gates = [];
  const owned = [];
  const clocks = new Map(REPLICAS.map((id) =>
    [id, new VirtualTimeSource({startMs: CLOCK_START})]));
  const control = {hold: null, capture: false};
  const cluster = new PartitionNodeCluster({
    partitionId: name, replicaIds: REPLICAS,
    substrateFor: (id) => ({timeSource: clocks.get(id)}),
    sendFor: (from, address, packet) => {
      if (from !== B) return undefined;
      if (control.capture) {
        events.push({kind: 'native-send', hash: hash(packet),
          message: packet.message});
      }
      if (!control.hold?.(packet)) return undefined;
      const gate = deferred();
      const ordinal = gates.length + 1;
      gates.push({...gate, packet, address});
      events.push({kind: 'native-send-held', ordinal: gates.length,
        hash: hash(packet), message: packet.message});
      return own({owned}, gate.promise.then(() => {
        cluster.queue(from, address, packet);
        events.push({kind: 'native-send-released', ordinal});
      }));
    },
  });
  try {
    form(cluster);
    const heartbeat = captureHeartbeat(cluster);
    const replyType = bLeads ? leadNextTerm(cluster, A, B) :
      RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE;
    const peer = cluster.raftPeerIdOf(B);
    for (const clock of clocks.values()) clock.advance(0);
    return {cluster, events, gates, clocks, control, heartbeat, peer, owned, replyType};
  } catch (error) {
    setCoreFaultInjector(null);
    setActualCoreEntryObserver(null);
    setNativeInboundStageObserver(null);
    cluster.dispose();
    throw error;
  }
}

// These callbacks append records and retain message references plus capture-time
// hashes without mutation. The fault seam supplies the args omitted
// by actualCoreEntryObserver, paired with that observer's sequence/generation.
function installObservers(f, fault = () => undefined) {
  let entry = null;
  setActualCoreEntryObserver((observation) => {
    entry = observation;
    f.events.push({kind: 'core-entry', ...observation});
  });
  setCoreFaultInjector((groupId, operation, args) => {
    if (groupId === f.cluster.partitionId && operation === 'step') {
      f.events.push({kind: 'core-step', ...entry,
        hash: hash(args[0]), message: args[0]});
    }
    if (groupId === f.cluster.partitionId && operation === 'propose') {
      f.events.push({kind: 'core-propose', ...entry,
        bytes: Buffer.from(args[0]).toString('hex')});
    }
    fault(groupId, operation);
  });
  setNativeInboundStageObserver((event) => {
    if (event.groupId === f.cluster.partitionId) {
      f.events.push({kind: 'inbound-stage', ...event});
    }
  });
}

function deliver(f, ordinal) {
  const envelopeHash = hash(f.heartbeat);
  const result = turnChainValue(f.cluster.node(B).step(f.heartbeat));
  f.events.push({kind: 'delivery', ordinal,
    provenance: ordinal === 1 ? 'captured-native-heartbeat' :
      'deliberate-exact-duplicate', envelopeHash, result});
  assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assert.equal(result.reason, 'inbound-enqueued');
  assert.equal(hash(f.heartbeat), envelopeHash, 'delivery does not change bytes');
}

function proposalEntry(f, command) {
  const bytes = Buffer.from(encodeProposal(command)).toString('hex');
  return f.events.find((event) => event.kind === 'core-propose' && event.bytes === bytes);
}

function steps(f) {
  return f.events.filter((event) => event.kind === 'core-step' &&
    event.message.to === f.peer);
}

function own(f, result) {
  const record = {settled: false};
  f.owned.push(record);
  Promise.resolve(result).then(() => {
    record.settled = true;
  }, () => {
    record.settled = true;
  });
  return result;
}

async function finish(t, f) {
  // Freeze measured evidence before cleanup. Cleanup is never service proof.
  t.diagnostic(JSON.stringify({w07: f.cluster.partitionId, events: f.events}));
  f.control.hold = null;
  for (const gate of f.gates) gate.resolve();
  let cleanupFailure = null;
  try {
    await observe(() => f.owned.every((record) => record.settled),
      'cleanup: known invocation continuations settle');
    // Native/SQLite calls are synchronous; the only held async work here is
    // the fixture send Promise chain. Let that already-released chain unwind
    // without firing any clock or calling any port, including on future PASS.
    for (let turn = 0; turn < MICROTASK_GUARD; turn += 1) await Promise.resolve();
  } catch (error) {
    cleanupFailure = error;
  }
  setCoreFaultInjector(null);
  setActualCoreEntryObserver(null);
  setNativeInboundStageObserver(null);
  if (cleanupFailure === null) {
    try {
      f.cluster.dispose();
    } catch (error) {
      cleanupFailure = error;
    }
  }
  t.diagnostic(JSON.stringify({w07Cleanup: f.cluster.partitionId,
    settled: cleanupFailure === null, retainedDirectory: cleanupFailure ?
      f.cluster.directory : null, error: cleanupFailure?.message ?? null}));
  // Preserve the original failure if both measurement and cleanup failed.
  if (cleanupFailure && !f.failure) throw cleanupFailure;
}

// Restaged after item C (a replica that does not lead refuses a proposal and
// forwards nothing): B leads the term after the captured heartbeat's, its
// predecessor proposal's turn waits on the held send of its first real native
// append (before: the MsgPropose B forwarded as a follower), and each stepped
// copy of the captured heartbeat has its real native reply f.replyType.
async function serviceCase(t, arrivals) {
  const f = fixture(`w07-service-${arrivals}`, {bLeads: true});
  const predecessor = {w07: 'already-owned-appended-proposal'};
  const selected = {w07: 'queued-ordinary-proposal'};
  try {
    installObservers(f);
    f.control.capture = true;
    f.control.hold = (packet) => (f.gates.length === 0 &&
      packet.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND) ||
      packet.message.msgType === f.replyType;
    const first = own(f, turnChainValue(f.cluster.node(B).propose(predecessor)));
    await observe(() => f.gates.length === 1, 'predecessor native append is held');
    assert.ok(proposalEntry(f, predecessor));
    f.events.push({kind: 'measurement-cut', arrivals, serviceBound: SERVICE_BOUND,
      predecessor: 'core-entered, Ready awaits its native append send'});
    const queued = own(f, turnChainValue(f.cluster.node(B).propose(selected)));
    if (arrivals > 0) deliver(f, 1);
    f.gates[0].resolve();
    const predecessorResult = await first;
    assert.equal(predecessorResult.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    f.events.push({kind: 'predecessor-result', result: predecessorResult});
    for (let ordinal = 1; ordinal <= arrivals; ordinal += 1) {
      // Only the B-owned zero-time inbound wake is dispatched. No tick,
      // readStatus, settle or deliverAll participates in this interval.
      f.clocks.get(B).advance(0);
      await observe(() => f.gates.filter((gate) => gate.packet.message.msgType ===
        f.replyType).length >= ordinal,
      `native heartbeat reply ${ordinal}`);
      if (ordinal < arrivals) deliver(f, ordinal + 1);
      const replies = f.gates.filter((gate) => gate.packet.message.msgType ===
        f.replyType);
      replies[ordinal - 1].resolve();
    }
    await observe(() => Boolean(proposalEntry(f, selected)), 'selected native propose entry');
    const result = await queued;
    f.events.push({kind: 'measurement-end', result});
    assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.deepEqual([predecessor, selected].map((command) =>
      nativeAppendsOf(f, command).length > 0), [true, true],
    'both callable proposals generated actual native outputs (their appends)');
    const predecessorBytes = Buffer.from(encodeProposal(predecessor)).toString('hex');
    assert.equal(f.events.filter((event) => event.kind === 'core-propose' &&
      event.bytes === predecessorBytes).length, 1, 'predecessor enters exactly once');
    const selectedBytes = Buffer.from(encodeProposal(selected)).toString('hex');
    assert.equal(f.events.filter((event) => event.kind === 'core-propose' &&
      event.bytes === selectedBytes).length, 1, 'selected proposal enters exactly once');
    const entered = steps(f);
    assert.equal(entered.length, arrivals, 'no accepted remainder disappears');
    assert.deepEqual(entered.map((event) => event.hash),
      Array(arrivals).fill(hash(f.heartbeat.message)), 'each occurrence retains exact bytes');
    assert.equal(f.events.filter((event) => event.kind === 'inbound-stage' &&
      event.stage === 'accepted' && event.replicaIdentity === B).length, arrivals);
    assert.equal(f.gates.filter((gate) => gate.packet.message.msgType ===
      f.replyType).length, arrivals,
    'each stepped heartbeat produces its real native reply');
    const before = entered.filter((event) =>
      event.sequence < proposalEntry(f, selected).sequence).length;
    f.events.push({kind: 'service-observation', inboundBeforeSelected: before,
      bound: SERVICE_BOUND, preservation: 'passed'});
    assert.ok(before <= SERVICE_BOUND,
      `semantic service RED: ${before} post-cut inbound steps precede selected propose; bound ${
        SERVICE_BOUND}`);
  } catch (error) {
    f.failure = error;
    throw error;
  } finally {
    await finish(t, f);
  }
}

test('W07 quiet input: existing queued proposal completes', (t) => serviceCase(t, 0));

test('W07 replacement: suspended invocation cannot enter the replacement generation', async (t) => {
  const f = fixture('w07-generation');
  const triggerId = 'w07-replacement-trigger';
  const triggerClock = new VirtualTimeSource({startMs: CLOCK_START});
  let trigger = null;
  const selected = {w07: 'must-not-enter-after-replacement'};
  let trapped = false;
  try {
    trigger = new PartitionNodeCluster({partitionId: triggerId, replicaIds: [triggerId],
      substrateFor: () => ({timeSource: triggerClock})});
    trigger.node(triggerId).startScheduling();
    installObservers(f, (groupId, operation) => {
      if (groupId === triggerId &&
          (operation === 'tick' || operation === 'tick_and_poll_ready') && !trapped) {
        trapped = true;
        f.events.push({kind: 'declared-one-shot-native-trap'});
        throw new globalThis.WebAssembly.RuntimeError('W07 declared shared runtime replacement');
      }
    });
    f.control.capture = true;
    f.control.hold = (packet) => f.gates.length === 0 &&
      packet.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE;
    deliver(f, 1);
    const pending = own(f, turnChainValue(f.cluster.node(B).propose(selected)));
    await observe(() => f.gates.length === 1, 'old generation native response held');
    const originalGeneration = steps(f)[0].runtimeGeneration;
    deliver(f, 2);
    f.events.push({kind: 'measurement-cut', originalGeneration,
      ownedRemainder: hash(f.heartbeat), pending: selected});
    // Two explicitly declared owned-clock ticks: first injects the native
    // trap, second invokes the existing shared reconstruction owner.
    triggerClock.advance(PARTITION_TIMING.tickIntervalMs);
    assert.equal(trapped, true);
    triggerClock.advance(PARTITION_TIMING.tickIntervalMs);
    assert.ok(f.events.some((event) => event.kind === 'core-entry' &&
      event.operation === 'create_node' && event.runtimeGeneration > originalGeneration),
    'seam: the actual shared runtime reconstructed before resumption');
    const resumeAt = f.events.length;
    f.gates[0].resolve();
    const result = await pending;
    assert.equal(f.events.slice(resumeAt).some((event) => event.kind === 'core-entry' &&
      event.groupId === f.cluster.partitionId), false,
    'stale continuation enters no target primitive before the new owned-clock turn');
    f.events.push({kind: 'old-invocation-result', result});
    assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(result.phase, RUNTIME_PHASE.GENERATION_CHANGED);
    assert.equal(proposalEntry(f, selected), undefined);
    f.clocks.get(B).advance(0);
    await observe(() => steps(f).length === 2, 'accepted remainder serviced after reconstruction');
    assert.deepEqual(steps(f).map((event) => event.hash),
      [hash(f.heartbeat.message), hash(f.heartbeat.message)]);
    assert.ok(steps(f)[1].runtimeGeneration > originalGeneration,
      'only the reconstructed runtime enters the preserved remainder');
    await observe(() => f.events.filter((event) => event.kind === 'native-send' &&
      event.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE).length === 2,
    'preserved second occurrence produces an actual native reply');
    assert.equal(f.events.filter((event) => event.kind === 'inbound-stage' &&
      event.stage === 'accepted' && event.replicaIdentity === B).length, 2);
    f.events.push({kind: 'measurement-end', preservedRemainder: true});
  } catch (error) {
    f.failure = error;
    throw error;
  } finally {
    trigger?.node(triggerId).stopScheduling();
    await finish(t, f);
    trigger?.dispose();
  }
});

test('W07 refusal: a native per-message refusal preserves the preaccepted tail', async (t) => {
  const f = fixture('w07-refusal');
  try {
    // Re-quiesce the setup heartbeat before changing membership.
    for (const id of REPLICAS) processSetupInbox(f.cluster, id);
    f.cluster.node(A).proposeConfChange({type: RAFT_MEMBERSHIP_OPERATION.REMOVE_PEER,
      replicaIdentity: C});
    processSetupInbox(f.cluster, B);
    processSetupInbox(f.cluster, C);
    const acknowledgements = f.cluster.replica(A).inbox.splice(0).filter((envelope) =>
      envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE);
    const cPeer = f.cluster.raftPeerIdOf(C);
    const refused = acknowledgements.find((envelope) => envelope.message.from === cPeer);
    const accepted = acknowledgements.find((envelope) => envelope.message.from !== cPeer);
    assert.ok(refused && accepted, 'setup: actual B/C removal acknowledgements');
    f.cluster.node(A).step(accepted);
    settleDelivered(f.cluster.node(A), f.cluster.partitionId);
    f.cluster.node(A).readStatus();
    // Restaged after item C (a follower refuses a proposal and forwards
    // nothing): the valid tail is B's actual acknowledgement of the leader's
    // own tail entry (before: B's forwarded proposal of it). With C removed,
    // A and B are the voters, so only that acknowledgement commits the tail.
    const tail = {w07: 'preaccepted-tail'};
    await turnChainValue(f.cluster.node(A).propose(tail));
    processSetupInbox(f.cluster, B);
    const valid = f.cluster.replica(A).inbox.splice(0).filter((envelope) =>
      envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE &&
      envelope.message.reject !== true).at(-1);
    assert.ok(valid, 'setup: actual B acknowledgement of the leader\'s tail');
    installObservers(f);
    const selected = {w07: 'after-refused-and-valid-preaccepted'};
    f.events.push({kind: 'measurement-cut', nativeOrigin: [refused, valid]});
    for (const envelope of [refused, valid]) {
      assert.equal(f.cluster.node(A).step(envelope).result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }
    const result = await own(f, turnChainValue(f.cluster.node(A).propose(selected)));
    f.events.push({kind: 'measurement-end', result});
    assert.equal(result.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    const entered = f.events.filter((event) => event.kind === 'core-step');
    assert.deepEqual(entered.map((event) => event.hash),
      [hash(refused.message), hash(valid.message)]);
    assert.ok(entered.every((event) => event.sequence < proposalEntry(f, selected).sequence),
      'both preaccepted messages precede the command, preserving CA1/M9');
    const rows = f.cluster.replica(A).db.prepare(RAFT_RS_SQL.SELECT_LOG_ENTRIES)
      .all(f.cluster.partitionId);
    const tailBytes = Buffer.from(encodeProposal(tail)).toString('base64');
    const selectedBytes = Buffer.from(encodeProposal(selected)).toString('base64');
    const tailRows = rows.filter((row) => row.data === tailBytes);
    const selectedRows = rows.filter((row) => row.data === selectedBytes);
    assert.equal(tailRows.length, 1, 'the tail was actually durably appended');
    assert.equal(selectedRows.length, 1);
    assert.ok(tailRows[0].log_index < selectedRows[0].log_index);
    const durableCommit = f.cluster.replica(A).db.prepare(RAFT_RS_SQL.SELECT_HARD_STATE)
      .get(f.cluster.partitionId).commit_index;
    assert.ok(BigInt(durableCommit) >= BigInt(tailRows[0].log_index),
      'the valid preaccepted acknowledgement was stepped: it durably committed the tail');
    f.events.push({kind: 'passive-durable-tail-proof', tailRows, selectedRows});
    // Ended interval: both steps and the selected command already entered.
    // This diagnostic read cannot rescue their measured service.
    const status = f.cluster.node(A).readStatus();
    const refusal = status.inboundStepRefusals.find((event) => event.from === cPeer);
    assert.equal(refusal?.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
    assert.equal(refusal?.phase, 'step');
    assert.equal(refusal?.msgType, RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE);
    assert.equal(refusal?.refusalCount, 1);
    assert.match(refusal?.reason, /peer not found/u);
    f.events.push({kind: 'post-measurement-refusal', refusal});
  } catch (error) {
    f.failure = error;
    throw error;
  } finally {
    await finish(t, f);
  }
});

test('W07 finite recurring inbound: preserve all bytes and service captured round',
  (t) => serviceCase(t, ARRIVALS));

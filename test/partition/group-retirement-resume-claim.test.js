/**
 * Witnesses of the group-retirement resume's ownership claim on the REAL
 * workflow owners (ManagedSplitWorkflow, ManagedMergeWorkflow: their
 * constructors attach the resume, their PRODUCTION recovery rebuilds the
 * workflow from the durable `tables` row, their PRODUCTION claim persistence
 * compare-and-swaps the full serialized metadata on that row). Re-verifier
 * findings 2026-10-04:
 *
 * B3a a restarted split owner recovers the claim triple (fence, owner,
 *     lease) from the record, so its resume claim wins and it drives.
 * B3b two merge owners resume one retiring record: the loser re-reads the
 *     durable row after its refused claim, writes at most 2 claims, arms ONE
 *     timer at the winner's lease expiry (logged once), and logs a spent
 *     wait (WARN, last observed owner/lease) when that timer fires on a
 *     still-retiring record - never a zero-delay loop.
 * Mk  the lease re-scan reads the CURRENT record: a record that left its
 *     retiring state meanwhile is not claimed and logs no spent wait.
 * Mj  an owner already driving the workflow neither claims nor re-runs the
 *     step on further record changes.
 * Mi  an aborted record whose targets have no partition rows left is not
 *     resumed.
 * RC  a refused claim with no live foreign lease logs one WARN per record
 *     version and arms no timer; the next record change resumes it.
 *
 * Owner clock and scheduler are injected: nothing here waits on wall time.
 */
import {test} from '../../src/test-helpers/tap.js';
import {WAIT_BOUND_SPENT_EVENT} from
  '../../src/logging/wait-bound-spent.js';
import {ManagedSplitWorkflow} from
  '../../src/partition/managed-split-workflow.js';
import {ManagedMergeWorkflow} from
  '../../src/partition/managed-merge-workflow.js';
import {PARTITION_TRANSITION_STATE} from
  '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  assertWorkflowRecordHeld,
  renewWorkflowOwnershipCore,
} from '../../src/partition/managed-workflow-ownership-core.js';
import {
  RECORD_CHANGE_OUTCOME,
  recordChangeRefusedError,
} from '../../src/partition/managed-workflow-record-store.js';
import {
  isRetryableManagedSplitExecutionFailure,
} from '../../src/partition/managed-split-retry-policy.js';
import {CDC_ERROR_CODE} from '../../src/cdc/cdc-constants.js';
import {tablesColumnOf} from './tables-row-defaults.js';

const TABLE_ID = 'tbl-claim';
const WORKFLOW_ID = 'wf-claim-1';
const NOW = 1_000_000;
const LEASE_MS = 60_000;
const TURNS = 200;

function parsePartitionTransition(tableInfo) {
  const state = tableInfo?.partition_transition_state;
  const raw = tableInfo?.partition_transition_metadata;
  if (!state || !raw) return null;
  try {
    return {state, metadata: typeof raw === 'string' ? JSON.parse(raw) : raw};
  } catch {
    return null;
  }
}

async function turns(count = TURNS) {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// The durable `tables` rows and the CAS write the claim persistence uses
// (a replicated write lands a turn later; its change event a turn after).
// The store every owner of the current test writes through (the resume runs
// from the constructor, so the gateway is the class's own accessor).
let activeStore = null;
for (const Klass of [ManagedSplitWorkflow, ManagedMergeWorkflow]) {
  Klass.prototype.getControlPlaneSystemTableGateway = function() {
    const nodeId = this.nodeId;
    return {updateSystemTableRow: (...args) => {
      activeStore.writer = nodeId;
      return activeStore.gateway.updateSystemTableRow(...args);
    }};
  };
}

function createStore() {
  const store = {rows: new Map(), listeners: new Set(), writes: []};
  activeStore = store;
  store.gateway = {
    async updateSystemTableRow(_table, where, update) {
      await new Promise((resolve) => setImmediate(resolve));
      const row = store.rows.get(where.table_id);
      const ok = Boolean(row) && Object.entries(where)
        .every(([key, value]) => tablesColumnOf(row, key) === value);
      store.writes.push({by: store.writer, ok});
      if (!ok) return {success: true, affectedRows: 0};
      Object.assign(row, update);
      setImmediate(() => store.emit({...row}));
      return {success: true, affectedRows: 1};
    },
  };
  store.emit = (row) => {
    for (const listener of [...store.listeners]) {
      listener('tables', 'UPDATE', row);
    }
  };
  return store;
}

function createScheduler() {
  const scheduler = {armed: [],
    setTimeout(fn, ms) {
      const timer = {fn, ms, cleared: false};
      scheduler.armed.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    pending() {
      return scheduler.armed.filter((timer) => !timer.cleared);
    },
    fireAll() {
      for (const timer of scheduler.pending()) {
        timer.cleared = true;
        timer.fn();
      }
    },
  };
  return scheduler;
}

const FAMILY = Object.freeze({
  split: {
    Klass: ManagedSplitWorkflow,
    names: {sourcePartitionId: 'p1', targetPartitionIds: ['p1-l', 'p1-r']},
    state: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    participants: [[SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
      SPLIT_ACK_STATUS.CLEANUP_COMPLETED]],
    finalize: 'finalizeSplitDissolutionIfReady',
    teardown: 'teardownAbortedSplitChildren',
  },
  merge: {
    Klass: ManagedMergeWorkflow,
    names: {sourcePartitionIds: ['pa', 'pb'], targetPartitionIds: ['pm']},
    state: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    participants: ['pa', 'pb'].map((id) => [buildMergeSourceParticipantKey(id),
      MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED]),
    finalize: 'finalizeMergeDissolutionIfReady',
    teardown: 'teardownAbortedMergeTarget',
  },
});

const REQUIRED_TOPOLOGY_BINDINGS = Object.freeze({
  resolveProvisionTargetNodeIds: () => [],
  getRoutablePartitionServiceNodeIds: () => [],
  calculateQuorumReplicaCount: () => 1,
  waitForTablePartitionMetadata: async () => {},
  provisionInitialTablePartition: async () => {},
  startSplitReplicationOnSourcePartition: async () => {},
  startMergeReplicationOnSourcePartition: async () => {},
  listTablePartitionRows: () => [],
  listPartitionServiceRows: () => [],
  deliverReplicaRemoval: async () => null,
  readCommittedGroupMembers: async () => ({
    replicaIds: [], nodeIdsByReplicaId: {},
  }),
});

/**
 * One owner process of a family over the store: the real class, its step
 * entries counted (the step itself is witnessed in test/node).
 */
function openOwner(store, family, nodeId, {clock, scheduler,
  partitionRows = null}) {
  const spec = FAMILY[family];
  const log = [];
  const sink = (level) => (message, fields) =>
    log.push({level, message, fields});
  const owner = new spec.Klass({
    ...REQUIRED_TOPOLOGY_BINDINGS,
    nodeId, now: () => clock.now, workflowLeaseMs: LEASE_MS,
    logger: {debug() {}, info: sink('info'), warn: sink('warn'),
      error: sink('error')},
    listTableInfos: () => [...store.rows.values()].map((row) => ({...row})),
    parsePartitionTransition,
    getPartitionInfo: (id) => (partitionRows === null ||
      partitionRows.has(id) ? {partition_id: id, table_id: TABLE_ID} : null),
    getTableInfo: () => ({...store.rows.get(TABLE_ID)}),
    observeSystemRows: (listener) => {
      const scoped = (...args) => {
        if (!owner.dead) listener(...args);
      };
      store.listeners.add(scoped);
      return () => store.listeners.delete(scoped);
    },
    groupRetirementScheduler: scheduler,
  });
  owner.log = log;
  owner.steps = 0;
  // An incomplete step, as production leaves one: a member unacknowledged,
  // handed to the re-drive (whose own re-runs are counted apart).
  owner.redriveRuns = 0;
  const step = async (workflowId) => {
    owner.steps += 1;
    if (owner.holdStep) {
      await owner.holdStep;
    }
    const attempt =
      owner.resolveWorkflowState(workflowId)?.metadata?.workflowAttempt;
    owner.groupRetirementRedrive.report({workflowId, partitionId: 'p',
      attempt,
      unacknowledged: [{replicaId: 'r-x', nodeId: 'n-x'}],
      redrive: async () => {
        owner.redriveRuns += 1;
      }});
    return false;
  };
  owner[spec.finalize] = step;
  owner[spec.teardown] = step;
  return owner;
}

function abortedCleanupMetadata(family, issuedChildren, pendingChildren, pendingTargets) {
  if (family === 'split') {
    return {
      workflowAttempt: 1,
      splitIssuedChildren: issuedChildren,
      splitIssuedSiblings: [],
      splitDescriptorCleanup: {
        tableId: TABLE_ID,
        workflowAttempt: 1,
        decisionFence: 3,
        pendingChildren,
        pendingSiblings: [],
        receipts: issuedChildren.filter((id) => !pendingChildren.includes(id))
          .map((partitionId) => ({
            action: 'finalizeChild',
            tableId: TABLE_ID,
            partitionId,
            workflowId: WORKFLOW_ID,
            workflowAttempt: 1,
            disposition: 'deleted',
          })),
      },
    };
  }
  return {
    workflowAttempt: 1,
    mergeIssuedTargets: issuedChildren,
    mergeTargetCleanup: {
      tableId: TABLE_ID,
      workflowAttempt: 1,
      decisionFence: 3,
      pendingTargets: [...pendingTargets],
      completedTargets: issuedChildren.filter((id) => !pendingTargets.includes(id)),
    },
  };
}

// The record a previous owner left (fence 3), written as that owner's own
// persistence serializes it.
function installRecord(store, family, {ownerId = 'dead-owner',
  leaseExpiresAt = NOW - 5000, aborted = false,
  pendingChildren = ['p1-l', 'p1-r'],
  pendingTargets = ['pm']} = {}) {
  const spec = FAMILY[family];
  const writer = new spec.Klass({
    ...REQUIRED_TOPOLOGY_BINDINGS,
    nodeId: 'n0', now: () => NOW,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    listTableInfos: () => [], parsePartitionTransition});
  const issuedChildren = spec.names.targetPartitionIds;
  const metadata = {workflowId: WORKFLOW_ID, targetPartitionVersion: 2,
    ...spec.names,
    ...(aborted ?
      abortedCleanupMetadata(family, issuedChildren, pendingChildren, pendingTargets) : {})};
  const state = aborted ? PARTITION_TRANSITION_STATE.FAILED : spec.state;
  const workflow = writer.workflowCoordinator.createWorkflowRecord({
    workflowId: WORKFLOW_ID, ownerKey: 'k', tableId: TABLE_ID,
    partitionId: 'p', step: state, status: state, metadata, fenceToken: 3,
    workflowOwnerId: ownerId, leaseExpiresAt});
  workflow.participants = new Map(spec.participants.map(([key, status]) =>
    [key, {workflowId: WORKFLOW_ID, participantId: key, participantKey: key,
      status, fenceToken: 3, acknowledgedAt: 1, createdAt: 1,
      updatedAt: 1}]));
  writer.workflowCoordinator.setWorkflowState(workflow);
  store.rows.set(TABLE_ID, {table_id: TABLE_ID,
    active_partition_version: aborted ? 1 : 2,
    partition_transition_state: state,
    partition_transition_metadata: JSON.stringify(
      writer.buildPersistedTransitionMetadata(workflow))});
}

function hydrate(store) {
  store.emit({...store.rows.get(TABLE_ID)});
}

function storedClaim(store) {
  const metadata = JSON.parse(
    store.rows.get(TABLE_ID).partition_transition_metadata);
  return {fence: metadata.workflowFenceToken,
    ownerId: metadata.workflowOwnerId,
    leaseExpiresAt: metadata.workflowLeaseExpiresAt};
}

// The resume's lease timers (the re-drive's fallback timers share the
// scheduler; its backoff never exceeds 30 s, a lease wait is the lease).
function leaseTimers(scheduler) {
  return scheduler.pending().filter((timer) => timer.ms > 30_000);
}

// The foreign-lease wait's spent report (one wait_bound_spent ERROR).
function foreignLeaseSpentOf(owner) {
  return owner.log.filter((line) => line.level === 'error' &&
    line.fields?.event === WAIT_BOUND_SPENT_EVENT &&
    line.fields.wait === 'awaitForeignLease.leaseExpiresAt');
}

// The first report's fields (empty sections when there is none).
function firstFieldsOf(lines) {
  return lines[0]?.fields ?? {lastObserved: {}, scope: {}};
}

function linesOf(owner, level, pattern) {
  return owner.log.filter((line) => line.level === level &&
    pattern.test(line.message));
}

for (const family of ['split', 'merge']) {
  test(`B3a ${family}: a restarted owner recovers the claim triple and its ` +
    'resume claim wins', async (t) => {
    const store = createStore();
    const clock = {now: NOW};
    const scheduler = createScheduler();
    // The restarted owner starts with an empty coordinator; its view
    // hydrates after construction.
    const owner = openOwner(store, family, 'n1', {clock, scheduler});
    installRecord(store, family);
    hydrate(store);
    await turns();
    const recovered = owner.workflowCoordinator.getWorkflowById(WORKFLOW_ID);
    t.equal(store.writes.filter((write) => write.ok).length, 1,
      'one accepted claim write');
    t.equal(store.writes.filter((write) => !write.ok).length, 0,
      'no refused claim write');
    t.equal(storedClaim(store).fence, 4, 'the claim advanced the fence');
    t.equal(storedClaim(store).ownerId, owner.workflowOwnerId,
      'the record names the restarted owner');
    t.equal(recovered.fenceToken, 4, 'it drives on the claimed fence');
    t.equal(owner.steps, 1, 'the step ran once');
    t.equal(linesOf(owner, 'warn', /resumed from the durable record/u)
      .length, 1, 'the resume is one WARN');
    t.same(leaseTimers(scheduler), [], 'no lease timer armed');
  });
}

test('B3b two merge owners: the loser re-reads the durable row, writes at ' +
  'most 2 claims, arms one lease timer, and logs a spent wait when it fires',
async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  const a = openOwner(store, 'merge', 'nA', {clock, scheduler});
  const b = openOwner(store, 'merge', 'nB', {clock, scheduler});
  installRecord(store, 'merge');
  hydrate(store);
  await turns();
  clock.now += 2000;
  await turns();
  const winner = storedClaim(store).ownerId === a.workflowOwnerId ? a : b;
  const loser = winner === a ? b : a;
  const loserNode = loser === a ? 'nA' : 'nB';
  const loserWrites = store.writes.filter((write) => write.by === loserNode);
  t.ok(loserWrites.length <= 2, 'the loser wrote at most 2 claims ' +
    `(${loserWrites.length})`);
  t.equal(winner.steps, 1, 'the winner drove the step once');
  t.equal(loser.steps, 0, 'the loser did not drive');
  t.ok(loser.log.length <= 2, 'the loser logged at most 2 lines ' +
    `(${loser.log.length})`);
  const awaiting = linesOf(loser, 'info', /awaits a foreign owner/u);
  t.equal(awaiting.length, 1, 'the foreign-lease wait is logged once');
  t.equal(awaiting[0]?.fields?.ownerId, winner.workflowOwnerId,
    'it names the winner');
  t.equal(leaseTimers(scheduler).length, 1,
    'exactly one lease timer is armed');
  t.equal(leaseTimers(scheduler)[0].ms,
    storedClaim(store).leaseExpiresAt - NOW,
    'at the winner\'s lease expiry, never zero');
  // The winner's lease ends with the record still retiring.
  winner.dead = true;
  clock.now = storedClaim(store).leaseExpiresAt + 1;
  scheduler.fireAll();
  await turns();
  const spent = foreignLeaseSpentOf(loser);
  t.equal(spent.length, 1, 'the spent wait is one wait_bound_spent ERROR');
  const fields = firstFieldsOf(spent);
  t.equal(fields.awaited, 'foreign-lease-expiry', 'naming what was awaited');
  t.equal(fields.lastObserved.lastOwnerId, winner.workflowOwnerId,
    'and the last observed owner');
  t.equal(fields.scope.workflowId, WORKFLOW_ID, 'scoped to the workflow');
  t.equal(loser.steps, 1, 'after the spent wait the loser claimed and drove');
});

test('Mk the lease re-scan reads the current record: a record that left its ' +
  'retiring state is not claimed', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'split', {ownerId: 'live-foreign',
    leaseExpiresAt: NOW + LEASE_MS});
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  await turns();
  t.equal(scheduler.pending().length, 1, 'setup: a live foreign lease timer');
  t.equal(store.writes.length, 0, 'no claim against a live foreign lease');
  // The foreign owner finished: the record left its retiring state.
  const row = store.rows.get(TABLE_ID);
  store.rows.set(TABLE_ID, {...row, partition_transition_state: null,
    partition_transition_metadata: null});
  clock.now = NOW + LEASE_MS + 1;
  scheduler.fireAll();
  await turns();
  t.equal(store.writes.length, 0, 'no claim after the record cleared');
  t.equal(owner.steps, 0, 'nothing driven');
  t.same(foreignLeaseSpentOf(owner), [],
    'no spent-wait report for a record that finished');
});

test('Mj an owner already driving neither claims nor re-runs on further ' +
  'record changes', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  // The step stays in flight (a long dissolution).
  let release = null;
  owner.holdStep = new Promise((resolve) => {
    release = resolve;
  });
  installRecord(store, 'split');
  hydrate(store);
  await turns();
  t.equal(owner.steps, 1, 'setup: the step is running');
  const writes = store.writes.length;
  for (let change = 0; change < 5; change += 1) {
    hydrate(store);
    await turns(20);
  }
  t.equal(owner.steps, 1, 'no second run while it runs');
  release();
  owner.holdStep = null;
  await turns();
  // The step returned incomplete: its re-drive tracks it.
  for (let change = 0; change < 5; change += 1) {
    hydrate(store);
    await turns(20);
  }
  t.equal(owner.steps, 1, 'no second run while its re-drive tracks it');
  t.equal(store.writes.length, writes, 'no further claim write');
});

test('Mi an aborted record whose cleanup manifest is settled is not ' +
  'resumed', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'merge', {aborted: true, pendingTargets: []});
  const owner = openOwner(store, 'merge', 'n1', {clock, scheduler,
    partitionRows: new Set()});
  hydrate(store);
  await turns();
  t.equal(store.writes.length, 0, 'settled merge cleanup manifest claims nothing');
  t.equal(owner.steps, 0, 'settled merge cleanup manifest runs no teardown');
  installRecord(store, 'merge', {aborted: true, pendingTargets: ['pm']});
  hydrate(store);
  await turns();
  t.equal(owner.steps, 1, 'control: pending merge cleanup manifest resumes teardown');

  const splitStore = createStore();
  installRecord(splitStore, 'split', {aborted: true, pendingChildren: []});
  const settledSplit = openOwner(splitStore, 'split', 'n3', {clock, scheduler,
    partitionRows: new Set()});
  hydrate(splitStore);
  await turns();
  t.equal(splitStore.writes.length, 0, 'settled split cleanup manifest claims nothing');
  t.equal(settledSplit.steps, 0, 'settled split cleanup manifest runs no teardown');
  installRecord(splitStore, 'split', {aborted: true, pendingChildren: ['p1-l']});
  hydrate(splitStore);
  await turns();
  t.equal(settledSplit.steps, 1, 'pending split cleanup manifest resumes teardown');
});

test('RC a refused claim with no live foreign lease: one WARN per record ' +
  'version, no timer, the next record change resumes it', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'split');
  // Every claim write is refused (the storage did not take it).
  const update = store.gateway.updateSystemTableRow;
  store.gateway.updateSystemTableRow = async () => {
    store.writes.push({by: 'n1', ok: false});
    return {success: true, affectedRows: 0};
  };
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  for (let change = 0; change < 3; change += 1) {
    hydrate(store);
    await turns(20);
  }
  t.equal(linesOf(owner, 'warn', /claim refused with no live foreign/u)
    .length, 1, 'one WARN for one record version');
  t.ok(store.writes.length <= 4, 'one claim per record change, no loop ' +
    `(${store.writes.length})`);
  t.same(scheduler.pending(), [], 'no timer at all');
  t.equal(owner.steps, 0, 'nothing driven');
  store.gateway.updateSystemTableRow = update;
  hydrate(store);
  await turns();
  t.equal(owner.steps, 1, 'the next record change resumed it');
});

test('P6 the driver\'s lease lapsed, it wrote progress, the others were ' +
  'refused on stale witnesses, then it died: one immediate re-claim with the ' +
  'refreshed witness drives it - no timer, bounded claim writes',
async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  const a = openOwner(store, 'merge', 'nA', {clock, scheduler});
  installRecord(store, 'merge');
  hydrate(store);
  await turns();
  t.equal(a.steps, 1, 'setup: A claimed and drives');
  const b = openOwner(store, 'merge', 'nB', {clock, scheduler});
  const c = openOwner(store, 'merge', 'nC', {clock, scheduler});
  hydrate(store);
  await turns();
  t.equal(b.steps + c.steps, 0, 'setup: A\'s live lease holds B and C');
  // A never renews during the retirement: its lease lapses, then it records
  // a member's answer (the claim fields untouched), and dies.
  clock.now = storedClaim(store).leaseExpiresAt + 1000;
  const writesBefore = store.writes.length;
  const row = store.rows.get(TABLE_ID);
  const metadata = JSON.parse(row.partition_transition_metadata);
  const key = Object.keys(metadata.participants)[0];
  metadata.participants[key] = {...metadata.participants[key], checkpoint: {
    requiredReplicaIds: ['r1', 'r2'], dissolvedReplicaIds: ['r1']}};
  row.partition_transition_metadata = JSON.stringify(metadata);
  a.dead = true;
  store.emit({...row});
  await turns();
  t.equal(b.steps + c.steps, 1,
    'exactly one of B and C re-claimed on the refreshed witness and drives');
  const claim = storedClaim(store);
  t.ok([b, c].some((owner) => owner.workflowOwnerId === claim.ownerId),
    'the record names it the owner, on a new fence');
  t.equal(claim.fence, 5, 'the fence advanced once');
  t.ok(store.writes.length - writesBefore <= 4,
    `bounded claim writes (${store.writes.length - writesBefore})`);
  // Further changes of the same record version claim nothing more.
  hydrate(store);
  await turns();
  t.equal(b.steps + c.steps, 1, 'no second driver');
  t.same(leaseTimers(scheduler).filter((timer) =>
    timer.ms > LEASE_MS + 1), [], 'no timer beyond the new owner\'s lease');
});

test('RF a resume that throws is one WARN, never silent', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'split');
  store.gateway.updateSystemTableRow = async () => {
    throw new Error('control plane unavailable');
  };
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  await turns();
  const failed = linesOf(owner, 'warn', /resume failed/u);
  t.equal(failed.length, 1, 'one WARN');
  t.match(failed[0]?.fields?.error ?? '', /control plane unavailable/u,
    'naming the error');
  t.equal(owner.steps, 0, 'nothing driven');
});

test('assertWorkflowRecordHeld: UNCONFIRMED (submitError=null) throws ' +
  'superseded=false and preserves cause so redrive retries, while ' +
  'SUPERSEDED/REFUSED throws superseded=true and settles', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'split');
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  owner.readAuthoritativeWorkflowRecord = async () => store.rows.get(TABLE_ID);
  hydrate(store);
  await turns();
  t.equal(owner.steps, 1, 'setup: owner claimed workflow');

  // Inject UNCONFIRMED with submitError=null and transient failed submission.
  const transientSubmission = {
    success: false,
    errorCode: 'LEADER_UNAVAILABLE',
    error: 'tables leader temporarily unavailable',
  };
  const realUpdate = store.gateway.updateSystemTableRow;
  store.gateway.updateSystemTableRow = async () => transientSubmission;
  owner.readAuthoritativeWorkflowRecord = async () => {
    throw new Error('authoritative reader down');
  };
  const unconfirmedErr = await assertWorkflowRecordHeld(
    owner, WORKFLOW_ID, new Set([PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE]),
  ).then(() => null, (error) => error);
  t.ok(unconfirmedErr, 'UNCONFIRMED renewal throws');
  t.equal(unconfirmedErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED,
    'throws recordChangeOutcome=unconfirmed');
  t.equal(unconfirmedErr.superseded, false,
    'UNCONFIRMED must set superseded=false so redrive retries instead of settling');
  t.same(unconfirmedErr.unacknowledged, [], 'carries empty unacknowledged array');
  t.equal(unconfirmedErr.cause, transientSubmission,
    'preserves failed submission as Error.cause even when submitError===null');
  t.equal(isRetryableManagedSplitExecutionFailure(unconfirmedErr), true,
    'transient UNCONFIRMED submission is retryable');

  // Verify production reportIncompleteGroupRetirement tracks transient UNCONFIRMED.
  let redriven = 0;
  owner.reportIncompleteGroupRetirement(WORKFLOW_ID, 'p1-unconfirmed', unconfirmedErr,
    async () => {
      redriven += 1;
    });
  await turns(20);
  t.ok(redriven >= 1, 'UNCONFIRMED (superseded=false) triggers redrive instead of settling');
  t.ok(owner.groupRetirementRedrive.unacknowledged().some(
    (entry) => entry.partitionId === 'p1-unconfirmed'),
  'UNCONFIRMED entry stays tracked in groupRetirementRedrive');

  // Genuine state refusal (REFUSED): superseded=true -> settles.
  store.gateway.updateSystemTableRow = realUpdate;
  owner.readAuthoritativeWorkflowRecord = async () => store.rows.get(TABLE_ID);
  const refusedErr = await assertWorkflowRecordHeld(
    owner, WORKFLOW_ID, new Set([PARTITION_TRANSITION_STATE.FAILED]),
  ).then(() => null, (error) => error);
  t.ok(refusedErr, 'state mismatch throws');
  t.equal(refusedErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.REFUSED);
  t.equal(refusedErr.superseded, true, 'REFUSED sets superseded=true');
  owner.reportIncompleteGroupRetirement(WORKFLOW_ID, 'p1-unconfirmed', refusedErr,
    async () => {});
  t.equal(owner.groupRetirementRedrive.unacknowledged().some(
    (entry) => entry.partitionId === 'p1-unconfirmed'), false,
  'superseded=true settles and removes entry from redrive');

  // Genuine foreign takeover (SUPERSEDED): superseded=true.
  const row = store.rows.get(TABLE_ID);
  const meta = JSON.parse(row.partition_transition_metadata);
  meta.workflowOwnerId = 'foreign-owner';
  meta.workflowFenceToken += 1;
  meta.workflowLeaseExpiresAt = NOW + LEASE_MS;
  row.partition_transition_metadata = JSON.stringify(meta);
  row.partition_transition_generation = (row.partition_transition_generation ?? 0) + 1;
  const supersededErr = await assertWorkflowRecordHeld(
    owner, WORKFLOW_ID, new Set([PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE]),
  ).then(() => null, (error) => error);
  t.ok(supersededErr, 'foreign takeover throws');
  t.equal(supersededErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.SUPERSEDED);
  t.equal(supersededErr.superseded, true, 'SUPERSEDED sets superseded=true');
});

test('reportIncompleteGroupRetirement and reportIncompleteMergeRetirement ' +
  'report raw thrown retryable submitErrors without .unacknowledged and ' +
  'ignore non-retryable programming errors', async (t) => {
  for (const [family, method] of [
    ['split', 'reportIncompleteGroupRetirement'],
    ['merge', 'reportIncompleteMergeRetirement'],
  ]) {
    const store = createStore();
    const clock = {now: NOW};
    const scheduler = createScheduler();
    const owner = openOwner(store, family, 'n1', {clock, scheduler});
    let redriveCount = 0;
    const rawSubmitError = new Error('Message timeout while updating tables');
    owner[method](WORKFLOW_ID, 'p-submit', rawSubmitError, async () => {
      redriveCount += 1;
    });
    await turns(20);
    t.ok(redriveCount >= 1,
      `${family}: raw retryable submitError without .unacknowledged schedules redrive`);
    t.ok(owner.groupRetirementRedrive.unacknowledged().some(
      (entry) => entry.partitionId === 'p-submit'),
    `${family}: raw retryable submitError is tracked with empty unacknowledged`);

    let bugRedrive = 0;
    owner[method](WORKFLOW_ID, 'p-bug', new TypeError('null deref'), async () => {
      bugRedrive += 1;
    });
    await turns(10);
    t.equal(bugRedrive, 0, `${family}: non-retryable programming error is ignored`);
    t.equal(owner.groupRetirementRedrive.unacknowledged().some(
      (entry) => entry.partitionId === 'p-bug'), false,
    `${family}: programming error is not tracked in redrive`);
  }
});

test('abortMergeOnSourceFailure: UNCONFIRMED abort record write schedules ' +
  'groupRetirementRedrive and heals to FAILED on retry', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  const owner = openOwner(store, 'merge', 'n1', {clock, scheduler});
  owner.getCDCIntegrationService = () => store.gateway;
  owner.teardownAbortedMergeTarget = async () => {};
  owner.restoreAbortedMergeSiblings = async () => {};
  owner.readAuthoritativeWorkflowRecord = async () => store.rows.get(TABLE_ID);
  const meta = {
    workflowId: WORKFLOW_ID,
    workflowAttempt: 1,
    targetPartitionVersion: 2,
    sourcePartitionIds: ['pa', 'pb'],
    targetPartitionIds: ['pm'],
    participants: {
      [buildMergeSourceParticipantKey('pa')]: {
        status: MERGE_ACK_STATUS.BACKFILL_FAILED, fenceToken: 1, acknowledgedAt: NOW,
      },
      [buildMergeSourceParticipantKey('pb')]: {
        status: MERGE_ACK_STATUS.SNAPSHOT_STARTED, fenceToken: 1, acknowledgedAt: NOW,
      },
    },
    workflowOwnerId: owner.workflowOwnerId,
    workflowFenceToken: 1,
    workflowLeaseExpiresAt: NOW + LEASE_MS,
  };
  store.rows.set(TABLE_ID, {
    table_id: TABLE_ID,
    active_partition_version: 1,
    pending_partition_version: 2,
    partition_transition_state: PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
    partition_transition_metadata: JSON.stringify(meta),
    partition_transition_generation: 1,
  });
  owner.resolveWorkflowState(WORKFLOW_ID);

  // First abort write returns UNCONFIRMED (zero rows + unreachable authoritative read).
  const realUpdate = store.gateway.updateSystemTableRow;
  let failAbortOnce = true;
  store.gateway.updateSystemTableRow = async (...args) => {
    if (failAbortOnce) {
      failAbortOnce = false;
      return {success: true, affectedRows: 0};
    }
    return realUpdate(...args);
  };
  owner.readAuthoritativeWorkflowRecord = async () => {
    if (!failAbortOnce && store.rows.get(TABLE_ID).partition_transition_state !==
        PARTITION_TRANSITION_STATE.FAILED) {
      throw new Error('tables leader unreachable during abort');
    }
    return store.rows.get(TABLE_ID);
  };

  let abortErr = null;
  try {
    await owner.abortMergeOnSourceFailure(WORKFLOW_ID, MERGE_ACK_STATUS.BACKFILL_FAILED);
  } catch (error) {
    abortErr = error;
  }
  t.ok(abortErr, 'initial UNCONFIRMED merge abort rejects');
  t.equal(abortErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  t.equal(abortErr.superseded, false);

  // Restore authoritative reader and let groupRetirementRedrive heal the abort.
  owner.readAuthoritativeWorkflowRecord = async () => store.rows.get(TABLE_ID);
  await turns(50);
  scheduler.fireAll();
  await turns(50);
  t.equal(store.rows.get(TABLE_ID).partition_transition_state,
    PARTITION_TRANSITION_STATE.FAILED,
    'groupRetirementRedrive retried abortMergeOnSourceFailure and landed FAILED');
  t.same(owner.groupRetirementRedrive.unacknowledged(), [],
    'settled merge abort removes entry from groupRetirementRedrive');
});

function buildNonRetryableRedriveCases() {
  return [
    ['TypeError', new TypeError('null deref')],
    ['UNCONFIRMED + thrown SHUT_DOWN', recordChangeRefusedError(WORKFLOW_ID, {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      submitError: Object.assign(new Error('CDC closed'), {code: CDC_ERROR_CODE.SHUT_DOWN}),
    })],
    ['UNCONFIRMED + resolved SHUT_DOWN', recordChangeRefusedError(WORKFLOW_ID, {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      submitError: null,
      submission: {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'},
    })],
    ['UNCONFIRMED + retryable=false', recordChangeRefusedError(WORKFLOW_ID, {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      submitError: Object.assign(new Error('non-retryable fatal'), {retryable: false}),
    })],
    ['REFUSED (superseded=false)', recordChangeRefusedError(WORKFLOW_ID, {
      outcome: RECORD_CHANGE_OUTCOME.REFUSED,
      refusal: {reason: 'state-not-expected'},
    })],
  ];
}

test('B2: non-retryable failures never enter GroupRetirementRedrive across ' +
  'reportIncomplete*, runMergeAbortWithRedrive, abortSplitOnSourceFailure, ' +
  'and aborted target/child/sibling teardown', async (t) => {
  const nonRetryableCases = buildNonRetryableRedriveCases();

  // 1. reportIncompleteGroupRetirement & reportIncompleteMergeRetirement
  for (const [family, method] of [
    ['split', 'reportIncompleteGroupRetirement'],
    ['merge', 'reportIncompleteMergeRetirement'],
  ]) {
    const store = createStore();
    const owner = openOwner(store, family, 'n1', {clock: {now: NOW}, scheduler: createScheduler()});
    for (const [label, error] of nonRetryableCases) {
      let ran = 0;
      owner[method](WORKFLOW_ID, `p-${label}`, error, async () => {
        ran += 1;
      });
      await turns(10);
      t.equal(ran, 0, `${family} ${method} ${label}: must not schedule redrive`);
    }
    t.same(owner.groupRetirementRedrive.unacknowledged(), [],
      `${family} ${method}: zero entries tracked for non-retryable failures`);

    // Legitimate acknowledgementRefused still schedules redrive.
    let ackRefusedRan = 0;
    const ackRefusedErr = Object.assign(new Error('outcome refused'), {
      acknowledgementRefused: {workflowId: WORKFLOW_ID, result: 'stale_fence'},
      superseded: false,
      unacknowledged: [],
      acknowledgedReplicaIds: [],
    });
    owner[method](WORKFLOW_ID, 'p-ack-refused', ackRefusedErr, async () => {
      ackRefusedRan += 1;
    });
    await turns(10);
    t.ok(ackRefusedRan >= 1, `${family} ${method}: acknowledgementRefused schedules redrive`);
  }

  // 2. runMergeAbortWithRedrive
  for (const [label, error] of nonRetryableCases) {
    const store = createStore();
    const owner = openOwner(store, 'merge', 'n1', {clock: {now: NOW}, scheduler: createScheduler()});
    owner.runMergeAbortStep = async () => {
      throw error;
    };
    const wf = {
      workflowId: WORKFLOW_ID,
      ownerKey: 'merge-k',
      metadata: {workflowAttempt: 1, sourcePartitionIds: ['pa', 'pb']},
    };
    const caught = await owner.runMergeAbortWithRedrive(
      wf, MERGE_ACK_STATUS.BACKFILL_FAILED, ':owner-step',
    ).then(() => null, (err) => err);
    t.equal(caught, error, `runMergeAbortWithRedrive ${label}: rethrows`);
    await turns(10);
    t.same(owner.groupRetirementRedrive.unacknowledged(), [],
      `runMergeAbortWithRedrive ${label}: must NOT enter groupRetirementRedrive`);
  }

  // 3. abortSplitOnSourceFailure
  const splitAuth = {
    workflowId: WORKFLOW_ID,
    workflowAttempt: 1,
    participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
    fenceToken: 1,
  };
  for (const [label, error] of nonRetryableCases) {
    const store = createStore();
    const owner = openOwner(store, 'split', 'n1', {clock: {now: NOW}, scheduler: createScheduler()});
    owner.resolveWorkflowState = () => ({
      workflowId: WORKFLOW_ID,
      ownerKey: 'p1',
      status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      metadata: {
        sourcePartitionId: 'p1',
        workflowAttempt: 1,
        splitSourceFailure: splitAuth,
      },
    });
    owner.runSplitAbortStep = async () => {
      throw error;
    };
    const caught = await owner.abortSplitOnSourceFailure(WORKFLOW_ID, splitAuth)
      .then(() => null, (err) => err);
    t.equal(caught, error, `abortSplitOnSourceFailure ${label}: rethrows`);
    await turns(10);
    t.same(owner.groupRetirementRedrive.unacknowledged(), [],
      `abortSplitOnSourceFailure ${label}: must NOT enter groupRetirementRedrive`);
  }

  // 4. teardownAbortedSplitChild, finalizeAbortedSplitSibling, teardownAbortedMergeTarget
  for (const [label, error] of nonRetryableCases) {
    const splitStore = createStore();
    const splitOwner = openOwner(splitStore, 'split', 'n1', {
      clock: {now: NOW}, scheduler: createScheduler(),
    });
    splitOwner.dispatchSplitReplicaRemovals = async () => {
      throw error;
    };
    await splitOwner.teardownAbortedSplitChild(WORKFLOW_ID, {
      workflowId: WORKFLOW_ID, tableId: TABLE_ID,
      status: PARTITION_TRANSITION_STATE.FAILED, metadata: {workflowAttempt: 1},
    }, 'p1-l');
    await turns(10);
    t.same(splitOwner.groupRetirementRedrive.unacknowledged(), [],
      `teardownAbortedSplitChild ${label}: must NOT enter groupRetirementRedrive`);

    splitOwner.workflowCoordinator.getWorkflowById = () => {
      throw error;
    };
    await splitOwner.finalizeAbortedSplitSibling({
      workflowId: WORKFLOW_ID, tableId: TABLE_ID,
      status: PARTITION_TRANSITION_STATE.FAILED, metadata: {workflowAttempt: 1},
    }, {partitionId: 'p-sib'});
    await turns(10);
    t.same(splitOwner.groupRetirementRedrive.unacknowledged(), [],
      `finalizeAbortedSplitSibling ${label}: must NOT enter groupRetirementRedrive`);

    const mergeStore = createStore();
    const mergeOwner = openOwner(mergeStore, 'merge', 'n1', {
      clock: {now: NOW}, scheduler: createScheduler(),
    });
    delete mergeOwner.teardownAbortedMergeTarget;
    mergeOwner.dispatchSourceReplicaRemovals = async () => {
      throw error;
    };
    await mergeOwner.teardownAbortedMergeTarget(WORKFLOW_ID, {
      workflowId: WORKFLOW_ID,
      tableId: TABLE_ID,
      status: PARTITION_TRANSITION_STATE.FAILED,
      metadata: {
        workflowId: WORKFLOW_ID,
        workflowAttempt: 1,
        mergeIssuedTargets: ['pm'],
        mergeTargetCleanup: {
          tableId: TABLE_ID, workflowAttempt: 1, decisionFence: 1,
          pendingTargets: ['pm'], completedTargets: [],
        },
      },
    });
    await turns(10);
    t.same(mergeOwner.groupRetirementRedrive.unacknowledged(), [],
      `teardownAbortedMergeTarget ${label}: must NOT enter groupRetirementRedrive`);
  }

  // 5. superseded=true always reports so GroupRetirementRedrive settles cleanly.
  const supersededErr = recordChangeRefusedError(WORKFLOW_ID, {
    outcome: RECORD_CHANGE_OUTCOME.SUPERSEDED,
    refusal: {reason: 'stale_fence'},
  });
  const settleStore = createStore();
  const settleMerge = openOwner(settleStore, 'merge', 'n1', {
    clock: {now: NOW}, scheduler: createScheduler(),
  });
  settleMerge.groupRetirementRedrive.report({
    workflowId: WORKFLOW_ID, partitionId: 'pa', attempt: 1,
    unacknowledged: [], redrive: async () => {},
  });
  settleMerge.runMergeAbortStep = async () => {
    throw supersededErr;
  };
  await settleMerge.runMergeAbortWithRedrive(
    {workflowId: WORKFLOW_ID, ownerKey: 'merge-k',
      metadata: {workflowAttempt: 1, sourcePartitionIds: ['pa', 'pb']}},
    MERGE_ACK_STATUS.BACKFILL_FAILED, ':owner-step',
  ).catch(() => {});
  t.same(settleMerge.groupRetirementRedrive.unacknowledged(), [],
    'runMergeAbortWithRedrive: superseded=true settles prior tracked entry');

  const settleSplit = openOwner(createStore(), 'split', 'n1', {
    clock: {now: NOW}, scheduler: createScheduler(),
  });
  settleSplit.groupRetirementRedrive.report({
    workflowId: WORKFLOW_ID, partitionId: 'p1', attempt: 1,
    unacknowledged: [], redrive: async () => {},
  });
  settleSplit.resolveWorkflowState = () => ({
    workflowId: WORKFLOW_ID, ownerKey: 'p1',
    status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    metadata: {sourcePartitionId: 'p1', workflowAttempt: 1, splitSourceFailure: splitAuth},
  });
  settleSplit.runSplitAbortStep = async () => {
    throw supersededErr;
  };
  await settleSplit.abortSplitOnSourceFailure(WORKFLOW_ID, splitAuth).catch(() => {});
  t.same(settleSplit.groupRetirementRedrive.unacknowledged(), [],
    'abortSplitOnSourceFailure: superseded=true settles prior tracked entry');
});

test('B5 Probe 6: claimWorkflow thrown submitError shapes UNCONFIRMED for ' +
  'assertWorkflowRecordHeld and renewWorkflowOwnershipCore (redrives transient, ' +
  'never redrives SHUT_DOWN or retryable=false)', async (t) => {
  const store = createStore();
  const clock = {now: NOW};
  const scheduler = createScheduler();
  installRecord(store, 'split');
  const owner = openOwner(store, 'split', 'n1', {clock, scheduler});
  owner.readAuthoritativeWorkflowRecord = async () => store.rows.get(TABLE_ID);
  hydrate(store);
  await turns();
  t.equal(owner.steps, 1, 'setup: owner claimed workflow');

  // Transient thrown submitError + failing authoritative re-read -> UNCONFIRMED retryable -> redrives.
  const transientErr = new Error('transient tables write failed');
  store.gateway.updateSystemTableRow = async () => {
    throw transientErr;
  };
  owner.readAuthoritativeWorkflowRecord = async () => {
    throw new Error('authoritative reader down');
  };
  const heldTransient = await assertWorkflowRecordHeld(
    owner, WORKFLOW_ID, new Set([PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE]),
  ).then(() => null, (error) => error);
  t.ok(heldTransient, 'assertWorkflowRecordHeld rejects on thrown transient submitError');
  t.equal(heldTransient.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  t.equal(heldTransient.cause, transientErr);
  t.equal(heldTransient.superseded, false);
  t.equal(isRetryableManagedSplitExecutionFailure(heldTransient), true);

  let redriveCount = 0;
  owner.reportIncompleteGroupRetirement(WORKFLOW_ID, 'p-probe6-transient', heldTransient,
    async () => {
      redriveCount += 1;
    });
  await turns(20);
  t.ok(redriveCount >= 1, 'transient thrown UNCONFIRMED schedules redrive');

  const renewTransient = await renewWorkflowOwnershipCore(
    owner, WORKFLOW_ID, 'ownership lost',
  ).then(() => null, (error) => error);
  t.ok(renewTransient, 'renewWorkflowOwnershipCore rejects on thrown transient submitError');
  t.equal(renewTransient.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  t.equal(renewTransient.cause, transientErr);
  t.equal(renewTransient.superseded, false);
  t.equal(isRetryableManagedSplitExecutionFailure(renewTransient), true);

  // Non-retryable thrown submitError (SHUT_DOWN or retryable=false) -> NEVER schedules redrive.
  for (const [label, fatalErr] of [
    ['SHUT_DOWN', Object.assign(new Error('CDC writer closed'), {code: CDC_ERROR_CODE.SHUT_DOWN})],
    ['retryable=false', Object.assign(new Error('non-retryable fatal'), {retryable: false})],
  ]) {
    store.gateway.updateSystemTableRow = async () => {
      throw fatalErr;
    };
    const heldFatal = await assertWorkflowRecordHeld(
      owner, WORKFLOW_ID, new Set([PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE]),
    ).then(() => null, (error) => error);
    t.equal(heldFatal.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
    t.equal(heldFatal.cause, fatalErr);
    t.equal(heldFatal.superseded, false);
    t.equal(isRetryableManagedSplitExecutionFailure(heldFatal), false,
      `Probe 6 ${label}: isRetryableManagedSplitExecutionFailure is false`);
    let fatalRedrive = 0;
    owner.reportIncompleteGroupRetirement(WORKFLOW_ID, `p-probe6-${label}`, heldFatal,
      async () => {
        fatalRedrive += 1;
      });
    await turns(10);
    t.equal(fatalRedrive, 0, `Probe 6 ${label}: redrive is NOT scheduled`);
    t.equal(owner.groupRetirementRedrive.unacknowledged().some(
      (entry) => entry.partitionId === `p-probe6-${label}`), false,
    `Probe 6 ${label}: entry is NOT tracked in groupRetirementRedrive`);
  }
});

// Every waiting reason on the placement admission path has a clearing
// trigger that exists in code, and the four owner events fire when their
// condition clears (quest replica-placement-admission-owner, design
// sections 2.3 and 2.7, constraint every-refusal-has-a-clearing-trigger; WP-E
// falsifier F11 and owner decision D5 condition 1).
//
// REAL: the owners that produce each trigger - the partition write path and
// its participant cutover pause, the PressureGovernor, the storage capacity
// projection - and the one refusal-to-trigger table. DOUBLES: the consensus
// port (the test commits), the transport pressure sensor and the capacity
// owner's cache rows.
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {REPLICA_OPERATIONS_SCHEMA, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION, COLUMN, TABLES} from '../../src/constants/index.js';
import {ServeEligibilityOwner} from '../../src/control-plane/serve-eligibility-owner.js';
import {PRESSURE_GOVERNOR_ACTION, PRESSURE_WORK_CLASS, PressureGovernor} from
  '../../src/control-plane/pressure-governor.js';
import {PRESSURE_GOVERNOR_EVENT} from
  '../../src/control-plane/pressure-governor-release-watch.js';
import {PARTITION_SERVICE_EVENT, PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {PLACEMENT_ADMISSION_ERROR} from
  '../../src/partition/partition-placement-admission-constants.js';
import {requestPlacementAdmission} from
  '../../src/partition/partition-placement-admission.js';
import {StorageCapacityAccountingService} from
  '../../src/rebalancer/storage-capacity-accounting-service.js';
import {
  PLACEMENT_CLEARING_TRIGGER, PLACEMENT_DEFINITE_ANSWER_CODES, PLACEMENT_REFUSAL,
  PLACEMENT_TRIGGER, PLACEMENT_WAITING_CLEARING_TRIGGER, PLACEMENT_WAITING_REASON,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  awaitProposal, clearFixtureSingletons, resetFixtureSingletons,
  resumeFixtureParticipantAdmission, shutdownAll, startLeader,
} from '../test-helpers/participant-transaction-fixture.js';
import {LEDGER_PARTITION_ID, NODE, placementStatement} from
  '../partition/placement-admission-fixture.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

const POLL_WAIT_MS = 60;
const CAPACITY_OWNER = StorageCapacityAccountingService.prototype;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Where each trigger is subscribed: the owner API that must exist in code
// (the static half of the WP-G check, pinned here so a removed owner API
// fails at once). RESYNC is the one declared cadence and clears nothing.
const TRIGGER_SOURCES = Object.freeze({
  [PLACEMENT_TRIGGER.LEDGER_COMMIT]: () =>
    typeof PARTITION_SERVICE_EVENT.ENTRY_COMMITTED === 'string' &&
    typeof PartitionService.prototype.on === 'function',
  [PLACEMENT_TRIGGER.NODES_OR_FORMATION]: () =>
    typeof ServeEligibilityOwner.prototype.subscribe === 'function',
  [PLACEMENT_TRIGGER.SERVICES_CHANGED]: () =>
    typeof SystemTableCache.prototype.onCacheApplyChange === 'function',
  [PLACEMENT_TRIGGER.PARTITIONS_CHANGED]: () =>
    typeof SystemTableCache.prototype.onCacheApplyChange === 'function',
  [PLACEMENT_TRIGGER.TARGET_CAPACITY_CHANGED]: () => typeof CAPACITY_OWNER
    .subscribeCapacitySemanticChanges === 'function',
  [PLACEMENT_TRIGGER.WRITE_PATH_RELEASED]: () =>
    typeof PARTITION_SERVICE_EVENT.WRITE_PATH_RELEASED === 'string',
  [PLACEMENT_TRIGGER.PRESSURE_RELEASED]: () =>
    typeof PressureGovernor.prototype.watchPressureRelease === 'function',
  [PLACEMENT_TRIGGER.LEADERSHIP_START]: () =>
    typeof PartitionService.prototype.setRebalancerLeadershipSink === 'function',
});

// Every code the admission path can answer, enumerated from its owners'
// vocabularies (never hand-listed): the admission owner's own refusals, the
// applier's committed refusals, the owner pass's waiting reasons and the write
// kernel's answers the owner returns unchanged.
const ADMISSION_PATH_VOCABULARIES = Object.freeze({
  PLACEMENT_ADMISSION_ERROR,
  PLACEMENT_REFUSAL,
  PLACEMENT_WAITING_REASON,
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
});
const PROBE_VOCABULARY = 'PROBE';
const PROBE_CODE = 'placement_probe_code_without_trigger_row';

function unmappedCodesOf(vocabularies) {
  return Object.entries(vocabularies).flatMap(([vocabulary, codes]) =>
    Object.entries(codes)
      .filter(([, code]) => !Object.hasOwn(PLACEMENT_CLEARING_TRIGGER, code))
      .map(([name, code]) => `${vocabulary}.${name}=${code}`));
}

// The independent second statement of the DEFINITE set (N4): this test's own
// list, one reason per code. A code moved into or out of the owner's
// PLACEMENT_DEFINITE_ANSWER_CODES fails here until this list is changed too,
// deliberately, with its reason.
const PINNED_DEFINITE_ANSWERS = Object.freeze(new Map([
  [PLACEMENT_ADMISSION_ERROR.ORIGIN, 'a command from another origin is never this owner\'s'],
  [PLACEMENT_ADMISSION_ERROR.BYTES, 'invalid or colliding bytes never become valid by waiting'],
  [PLACEMENT_ADMISSION_ERROR.EXPLICIT_REPLICA,
    'an explicit physical replica id on ADD/REPLACE is never admissible'],
  [PLACEMENT_ADMISSION_ERROR.TARGET, 'a command for another table never becomes this table\'s'],
  [PLACEMENT_ADMISSION_ERROR.REMOVE_INTENT_UNSCOPED, 'an unscoped REMOVE stays unscoped'],
  [PLACEMENT_ADMISSION_ERROR.RESULT, 'a settled record whose result is unreadable stays so'],
  [PLACEMENT_REFUSAL.RETAINED_IDENTITY_CHANGED, 'the retained identity is replaced, not retried'],
  [PLACEMENT_REFUSAL.RETAINED_ROW_CHANGED, 'the retained row changed: replaced, not retried'],
  [PLACEMENT_REFUSAL.RETAINED_ADMISSION_REQUIRED, 'the grant belongs to the original owner'],
  [PLACEMENT_REFUSAL.HOLD_NOT_HELD, 'a release of a row that holds nothing has nothing to wait for'],
  [PLACEMENT_REFUSAL.TARGET_CLAIM_TAKEN, 'a runtime-service identity is claimed for ever'],
  [PLACEMENT_REFUSAL.ALREADY_FOUNDED, 'the provisioning owner adopts the founders\' ids'],
  [PLACEMENT_REFUSAL.SYSTEM_PARTITION_SEED_FOUNDED, 'permanent by partition kind'],
  [PLACEMENT_REFUSAL.LEDGER_PARTITION_REQUIRED, 'the canonical ledger partition never changes'],
]));

test('F11: every code on the admission path maps to a definite answer (null) or a ' +
  'trigger whose subscription exists, and none clears on RESYNC or a retry delay', () => {
  assert.deepEqual(unmappedCodesOf(ADMISSION_PATH_VOCABULARIES), []);
  // The check names a code added to a vocabulary without a row.
  assert.ok(unmappedCodesOf({...ADMISSION_PATH_VOCABULARIES,
    [PROBE_VOCABULARY]: {PROBE_CODE}})
    .includes(`${PROBE_VOCABULARY}.PROBE_CODE=${PROBE_CODE}`));
  // No row survives its code: every row names a code of a vocabulary.
  const codes = new Set(Object.values(ADMISSION_PATH_VOCABULARIES)
    .flatMap((vocabulary) => Object.values(vocabulary)));
  assert.deepEqual(Object.keys(PLACEMENT_CLEARING_TRIGGER)
    .filter((code) => !codes.has(code)), []);
  // The DEFINITE set is exactly the owner's declaration: a code reaches null
  // only through PLACEMENT_DEFINITE_ANSWER_CODES, never through a waiting row,
  // and no code is declared both ways or twice.
  const definite = new Set(PLACEMENT_DEFINITE_ANSWER_CODES);
  assert.equal(definite.size, PLACEMENT_DEFINITE_ANSWER_CODES.length, 'declared once');
  assert.deepEqual([...definite].sort(), [...PINNED_DEFINITE_ANSWERS.keys()].sort(),
    'the owner\'s DEFINITE declaration equals this test\'s pinned list');
  assert.ok([...PINNED_DEFINITE_ANSWERS.values()].every((reason) => reason.length > 0));
  assert.deepEqual(Object.keys(PLACEMENT_CLEARING_TRIGGER)
    .filter((code) => PLACEMENT_CLEARING_TRIGGER[code] === null).sort(),
  [...definite].sort(), 'the null rows are exactly the declared DEFINITE codes');
  assert.deepEqual(Object.keys(PLACEMENT_WAITING_CLEARING_TRIGGER)
    .filter((code) => definite.has(code)), [], 'no code is both DEFINITE and waiting');
  const declaredTriggers = new Set(Object.values(PLACEMENT_TRIGGER));
  assert.deepEqual(Object.entries(PLACEMENT_WAITING_CLEARING_TRIGGER)
    .filter(([, trigger]) => !declaredTriggers.has(trigger)), [],
  'every waiting code names a declared trigger (never null)');
  const triggers = Object.values(PLACEMENT_CLEARING_TRIGGER);
  assert.equal(triggers.includes(PLACEMENT_TRIGGER.RESYNC), false);
  assert.equal(Object.keys(PLACEMENT_CLEARING_TRIGGER).some((reason) =>
    /retry/iu.test(reason)), false);
  const used = new Set(triggers.filter((trigger) => trigger !== null));
  assert.deepEqual([...used].filter((trigger) => !TRIGGER_SOURCES[trigger]?.()), []);
  assert.equal(
    PLACEMENT_CLEARING_TRIGGER[PLACEMENT_REFUSAL.RUNTIME_TARGET_AT_CAPACITY],
    PLACEMENT_TRIGGER.LEDGER_COMMIT,
  );
});

test('WRITE_PATH_RELEASED: the cutover pause refuses the admission typed and its release ' +
  'emits the event once', async () => {
  const {leader, proposed} = await startLeader({tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    schema: REPLICA_OPERATIONS_SCHEMA, releaseAdmission: false}, LEDGER_PARTITION_ID);
  try {
    const released = [];
    leader.on(PARTITION_SERVICE_EVENT.WRITE_PATH_RELEASED, (event) => released.push(event));
    const body = placementStatement({partitionId: 'tables-p1', target: NODE.B});
    const paused = await requestPlacementAdmission(leader, {entryId: 'paused-1', body});
    assert.equal(paused.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED);
    assert.equal(PLACEMENT_CLEARING_TRIGGER[paused.failureCode],
      PLACEMENT_TRIGGER.WRITE_PATH_RELEASED);
    assert.equal(proposed.length, 0);
    assert.deepEqual(released, []);
    await resumeFixtureParticipantAdmission(leader);
    assert.equal(released.length, 1);
    assert.equal(released[0].partitionId, LEDGER_PARTITION_ID);
    // Resuming an open admission is no new release.
    await resumeFixtureParticipantAdmission(leader);
    assert.equal(released.length, 1);
    void requestPlacementAdmission(leader, {entryId: 'paused-2', body});
    assert.ok(await awaitProposal(proposed, (entry) => entry.entryId === 'paused-2'));
  } finally {
    await shutdownAll(leader);
  }
});

test('PRESSURE_RELEASED: a watcher of a deferred request is told once when the governor ' +
  'stops deferring it, never while pressure lasts', async () => {
  const sensor = {backpressured: true};
  const governor = new PressureGovernor({nodeId: 'pressure-node',
    messageRouter: {getOutboundPressureSummary: () => ({...sensor})}});
  try {
    const request = {workClass: PRESSURE_WORK_CLASS.INTERACTIVE,
      resourceKeys: ['transport:outbound']};
    assert.equal(governor.evaluate(request).action, PRESSURE_GOVERNOR_ACTION.DEFER);
    const releases = [];
    const cancelled = [];
    governor.watchPressureRelease(request, (event) => releases.push(event));
    const cancel = governor.watchPressureRelease(request, (event) => cancelled.push(event));
    cancel();
    await sleep(POLL_WAIT_MS);
    assert.deepEqual(releases, []);
    sensor.backpressured = false;
    await sleep(POLL_WAIT_MS);
    assert.equal(releases.length, 1);
    assert.equal(releases[0].event, PRESSURE_GOVERNOR_EVENT.PRESSURE_RELEASED);
    assert.equal(releases[0].decision.action, PRESSURE_GOVERNOR_ACTION.ALLOW);
    assert.deepEqual(cancelled, []);
    // Told once: the watch is spent and the poll stops.
    sensor.backpressured = true;
    await sleep(POLL_WAIT_MS);
    sensor.backpressured = false;
    await sleep(POLL_WAIT_MS);
    assert.equal(releases.length, 1);
    assert.equal(governor.admissionPollTimer, null);
  } finally {
    governor.dispose();
  }
});

test('TARGET_CAPACITY_CHANGED: capacity freed by a released reservation reaches the ' +
  'capacity owner\'s subscribers', () => {
  const timeSource = new VirtualTimeSource({startMs: 1_000});
  const operation = {[COLUMN.OPERATION_ID]: 'operation-a', [COLUMN.STATUS]: 'pending',
    type: 'ADD', workflow_step: 'PENDING'};
  const rowsByTable = new Map([
    [TABLES.NODES, [{[COLUMN.NODE_ID]: NODE.B, [COLUMN.STORAGE_BUDGET_BYTES]: 1_000}]],
    [TABLES.PARTITIONS, []], [TABLES.SERVICES, []],
    [TABLES.STORAGE_RESERVATIONS, [{[COLUMN.AMPLIFICATION_FACTOR]: 1,
      [COLUMN.ESTIMATED_BYTES]: 900, [COLUMN.EXPIRES_AT]: 1_000 + 60_000,
      [COLUMN.OPERATION_ID]: 'operation-a', [COLUMN.RESERVATION_ID]: 'reservation-a',
      [COLUMN.STATUS]: 'active', [COLUMN.TARGET_NODE_ID]: NODE.B}]],
    [TABLES.REPLICA_OPERATIONS, [operation]],
  ]);
  const service = new StorageCapacityAccountingService({timeSource,
    systemTableCache: {getAll: (tableName) => rowsByTable.get(tableName) || []}});
  try {
    const changes = [];
    service.subscribeCapacitySemanticChanges((change) => changes.push(change));
    const held = service.getCapacitySemanticIdentity(NODE.B);
    assert.equal(held.projection.capacity.reservedBytes, 900);
    const baseline = changes.length;
    // The reservation is released by its own committed row change.
    const released = {...rowsByTable.get(TABLES.STORAGE_RESERVATIONS)[0],
      [COLUMN.STATUS]: 'released'};
    rowsByTable.set(TABLES.STORAGE_RESERVATIONS, [released]);
    service.recordCapacitySourceChange(TABLES.STORAGE_RESERVATIONS, CDC_OPERATION.UPDATE,
      released);
    assert.equal(changes.length, baseline + 1);
    const [change] = changes.slice(baseline);
    assert.equal(change.nodeId, NODE.B);
    assert.equal(change.projection.capacity.reservedBytes, 0);
    assert.equal(PLACEMENT_CLEARING_TRIGGER[PLACEMENT_WAITING_REASON
      .TARGET_STORAGE_CONSTRAINED], PLACEMENT_TRIGGER.TARGET_CAPACITY_CHANGED);
  } finally {
    service.shutdownCapacitySemanticProjection();
  }
});

/**
 * TX1 (quest replicated-transaction-decision-and-apply) seam falsifiers for the
 * query lane: the coordinator and engine obligations of seam-2026-10-10.md
 * (revision-4 to -10 sections) and design-leg-a-v10-2026-10-10.md section
 * 11. They are recorded here, not repaired: the query owner owns the change, and
 * every falsifier is red on the sealed head. Moved out of the participant witness
 * file partition-transaction-replicated-apply-v3.test.js in revision 5.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {afterEach, beforeEach, test} from 'node:test';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {PARTITION_SERVICE_OPERATION} from
  '../../src/partition/partition-service-constants.js';
import {COMMIT_MODE, PARTICIPANT_COMMIT_OUTCOME} from '../../src/constants/transactions.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG} from '../../src/query/query-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  DistributedTransactionCoordinator,
  TRANSACTION_STATUS,
} from '../../src/query/distributed/distributed-transaction-coordinator.js';
import {resolveParticipantCommitMiss} from
  '../../src/query/distributed/distributed-transaction-protocol.js';
import {createMigrationWorkflowOwners} from '../../src/migration/migration-composition.js';
import {SeedCacheHydrationPhase} from '../../src/bootstrap/phases/seed-cache-hydration-phase.js';
import {
  EPOCH, REPLICAS, TABLE, applyCommitted, committedQueryOf, identityOf, pick,
  shutdownAll, startReplica, statementOutcomeOf,
} from '../test-helpers/participant-transaction-fixture.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {
  discoverWithAuthority,
  recoveryDecisionColumns,
  recoveryRowsOf,
} from '../test-helpers/transaction-recovery-rows-fixture.js';

import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
const NO_PERSISTENCE = 'TRANSACTION_STATE_PERSISTENCE_UNAVAILABLE';
const QUIET = Object.freeze({info() {}, warn() {}, error() {}, debug() {}});
const PRIMARY_KEY_COLLISION = Object.freeze({code: 'SQLITE_CONSTRAINT_PRIMARYKEY',
  message: 'UNIQUE constraint failed: sql_transactions.transaction_id'});

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.getInstance().initialize({level: 'error'});
});
afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

function twoParticipantCoordinator(overrides) {
  const calls = {prepare: [], commit: [], rollback: []};
  const coordinator = new DistributedTransactionCoordinator({
    participantRetryMaxRetries: 0,
    sleep: async () => {},
    beginParticipant: async () => {},
    prepareParticipant: async (sessionId, partitionId) => {
      calls.prepare.push(partitionId);
      return {
        preparedDigest: `digest-${partitionId}`,
        prepareIndex: 1,
        prepareTerm: 1,
      };
    },
    commitParticipant: async (sessionId, partitionId) => {
      calls.commit.push(partitionId);
    },
    rollbackParticipant: async (sessionId, partitionId) => {
      calls.rollback.push(partitionId);
    },
    ...overrides(calls),
  });
  return {coordinator, calls};
}
const statusOf = (coordinator, sessionId) =>
  coordinator.getTransaction(sessionId)?.status ?? 'ended';

// --- identity (seam B) ---

test('TX1 seam W10a: two coordinators on the same node, in the same incarnation, with the same ' +
  'clock, mint distinct 128-bit random transaction identities', () => {
  const sameNode = {now: () => 1000, nodeId: 'node-a', bootIncarnation: 1};
  const ids = [new DistributedTransactionCoordinator(sameNode),
    new DistributedTransactionCoordinator(sameNode)]
    .map((coordinator) => coordinator.createTransactionId('default'));
  assert.deepEqual({distinct: ids[0] !== ids[1],
    random128: ids.map((id) => /^[0-9a-f]{32}$/u.test(id))},
  {distinct: true, random128: [true, true]},
  'no node, incarnation, sequence, session or clock component (seam B)');
});

// Superseded by quest scenario-a-read-only-obligation-lifecycle (A2R, R09):
// insert-once sql_transactions registration is deferred from BEGIN to the first
// AUTHORITATIVE enlistment (before any participant fanout), and primary-key
// collision fails closed without re-minting because BEGIN already returned
// transactionId to the caller.
test('TX1 seam W10c (superseded by A2R): first authoritative enlistment persists the identity ' +
  'insert-once before any fanout with no coalescing key, and refuses typed on collision or error ' +
  'without re-minting', async () => {
  const enlistWith = async (failFirst) => {
    const calls = [];
    const coordinator = new DistributedTransactionCoordinator({
      beginParticipant: async () => {},
      persistTransaction: async (record, options) => {
        calls.push({id: record.transactionId, insertOnce: options?.insertOnce === true});
        if (calls.length === 1) {
          throw Object.assign(new Error(failFirst.message), {code: failFirst.code});
        }
      },
    });
    const begun = await coordinator.begin('w10c');
    assert.equal(begun.success, true);
    const enlisted = await coordinator.enlistParticipants('w10c', ['p1'], begun.transactionId);
    return {success: enlisted.success === true, errorCode: enlisted.errorCode ?? null,
      attempts: calls.length, insertOnce: calls.map((call) => call.insertOnce)};
  };
  // The engine's own persistence of the row, through a gateway that records it.
  const submitted = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    autoStartDistributedTransactionRecovery: false,
    controlPlaneSystemTableGateway: {
      supportsMutationSubmission: () => true,
      readRows: async () => ({rows: []}),
      submitMutation: async (mutation, options) => {
        submitted.push({tableName: mutation.tableName, operation: mutation.operation,
          coalescingKey: options?.coalescingKey ?? null});
        return {success: true};
      }}});
  engine.transactionCoordinator.beginParticipant = async () => {};
  const keyBegun = await engine.transactionCoordinator.begin('w10c-key');
  await engine.transactionCoordinator.enlistParticipants('w10c-key', ['p1'],
    keyBegun.transactionId);
  const facts = {collision: await enlistWith(PRIMARY_KEY_COLLISION),
    otherError: await enlistWith({code: 'GATEWAY_UNAVAILABLE', message: 'gateway down'}),
    engineRow: submitted.find((entry) => entry.tableName === 'sql_transactions') ?? null};
  assert.deepEqual(facts, {
    collision: {success: false, errorCode: 'SQLITE_CONSTRAINT_PRIMARYKEY', attempts: 1,
      insertOnce: [true]},
    otherError: {success: false, errorCode: 'GATEWAY_UNAVAILABLE', attempts: 1,
      insertOnce: [true]},
    engineRow: {tableName: 'sql_transactions', operation: 'insert', coalescingKey: null}},
  'deferred registration fails closed without re-minting, and the insert-once row ' +
  'carries no coalescing key a pending UPSERT could replace');
});

// --- the decision (seams C, C', U, G) ---

test('TX1 seam S1: once a transaction is COMMITTING, an exceeded budget never rolls a ' +
  'participant back, and the caller learns the commit point was reached', async () => {
  let nowMs = 1_000;
  const {coordinator, calls} = twoParticipantCoordinator((record) => ({
    now: () => nowMs,
    participantRetryMaxRetries: 1,
    commitParticipant: async (sessionId, partitionId) => {
      record.commit.push(partitionId);
      if (partitionId === 'p2') {
        nowMs += 120_000;
        throw new Error('commit answer lost');
      }
    },
  }));
  await coordinator.begin('s1');
  await coordinator.enlistParticipants('s1', ['p1', 'p2']);
  const result = await coordinator.commit('s1');
  assert.deepEqual({rollbackCalls: calls.rollback, status: statusOf(coordinator, 's1'),
    commitPointReached: result.commitPointReached ?? null},
  {rollbackCalls: [], status: TRANSACTION_STATUS.COMMITTING, commitPointReached: true},
  'the client answer is in doubt (TRANSACTION_OUTCOME_UNKNOWN), never a rollback');
});

test('TX1 seam S3: a non-timeout commit failure after COMMITTING keeps the transaction ' +
  'COMMITTING; re-driving it never prepares or rolls back again', async () => {
  const {coordinator, calls} = twoParticipantCoordinator((record) => ({
    commitParticipant: async (sessionId, partitionId) => {
      record.commit.push(partitionId);
      if (partitionId === 'p2' && record.commit.length <= 2) {
        throw new Error('commit answer lost');
      }
    },
  }));
  await coordinator.begin('s3');
  await coordinator.enlistParticipants('s3', ['p1', 'p2']);
  await coordinator.commit('s3');
  const statusAfterFailure = statusOf(coordinator, 's3');
  const preparesBefore = calls.prepare.length;
  await coordinator.commit('s3');
  assert.deepEqual({statusAfterFailure, reprepares: calls.prepare.length - preparesBefore,
    rollbackCalls: calls.rollback}, {statusAfterFailure: TRANSACTION_STATUS.COMMITTING,
    reprepares: 0, rollbackCalls: []}, 'protocol.js:396-398 sets FAILED, :299-310 re-prepares');
});

test('TX1 seam S4a: recovery completes a transaction left FAILED after its COMMIT decision',
  async () => {
    const {coordinator, calls} = twoParticipantCoordinator(() => ({}));
    discoverWithAuthority(coordinator, recoveryRowsOf({
      transactionId: 't-s4',
      sessionId: 's4',
      partitions: ['p1', 'p2'],
      participantStatuses: {
        p1: TRANSACTION_STATUS.COMMITTED,
        p2: TRANSACTION_STATUS.COMMITTING,
      },
      overrides: {
        status: TRANSACTION_STATUS.FAILED,
        ...recoveryDecisionColumns('t-s4', ['p1', 'p2']),
      },
    }));
    await coordinator.resumeRecoveredTransactions();
    assert.deepEqual({commitCalls: calls.commit, rollbackCalls: calls.rollback,
      active: coordinator.hasActiveTransaction('s4')},
    {commitCalls: ['p1', 'p2'], rollbackCalls: [], active: false},
    'recovery.js:297-306 and :404-410 skip FAILED, stranding PREPARED reservations');
  });

// Superseded (PO-2, D7): two recovering coordinators on an undecided PREPARED
// row converge on the one insert-once ROLLBACK decision; on a row with a
// recorded COMMIT decision, both complete COMMIT without writing a new decision.
test('TX1 seam S8: two recovering coordinators driving one transaction record exactly one ' +
  'insert-once decision (seam G)', async () => {
  const decisions = new Map();
  let decisionRecord = null;
  const recovering = () => twoParticipantCoordinator(() => ({
    persistTransactionDecision: async (record) => {
      if (decisions.has(record.transactionId)) {
        throw Object.assign(new Error(PRIMARY_KEY_COLLISION.message),
          {code: PRIMARY_KEY_COLLISION.code});
      }
      decisionRecord = record;
      decisions.set(record.transactionId, record.decision);
    },
    readTransactionDecision: async () => decisionRecord,
  }));
  const undecidedRows = recoveryRowsOf({
    transactionId: 't-s8',
    sessionId: 's8',
    partitions: ['p1'],
    status: TRANSACTION_STATUS.PREPARED,
  });
  const pair = [recovering(), recovering()];
  for (const {coordinator} of pair) {
    discoverWithAuthority(coordinator, undecidedRows);
  }
  await Promise.all(pair.map(({coordinator}) => coordinator.resumeRecoveredTransactions()));

  const decidedRows = recoveryRowsOf({
    transactionId: 't-s8-commit',
    sessionId: 's8-commit',
    partitions: ['p1'],
    status: TRANSACTION_STATUS.PREPARED,
    overrides: recoveryDecisionColumns('t-s8-commit', ['p1']),
  });
  const decidedPair = [recovering(), recovering()];
  for (const {coordinator} of decidedPair) {
    discoverWithAuthority(coordinator, decidedRows);
  }
  await Promise.all(decidedPair.map(({coordinator}) => coordinator.resumeRecoveredTransactions()));

  assert.deepEqual({
    decisions: [...decisions.entries()],
    undecidedRollbacks: pair.flatMap(({calls}) => calls.rollback),
    undecidedCommits: pair.flatMap(({calls}) => calls.commit),
    decidedCommits: decidedPair.flatMap(({calls}) => calls.commit),
    decidedRollbacks: decidedPair.flatMap(({calls}) => calls.rollback),
  }, {
    decisions: [['t-s8', 'ROLLBACK']],
    undecidedRollbacks: ['p1', 'p1'],
    undecidedCommits: [],
    decidedCommits: ['p1', 'p1'],
    decidedRollbacks: [],
  }, 'concurrent recovery converges on the first inserted decision (finding F-REC)');
});

// --- outcomes, persistence, wire, retained answers, 1PC (seams D, S4b, A, E, F) ---

test('TX1 seam S2: a two-phase NO_TRANSACTION commit miss is resolved by an outcome read, ' +
  'never assumed COMMITTED', async () => {
  const reads = [];
  const owner = {resolveParticipantCommitOutcome: async (...args) => {
    reads.push(args);
    return PARTICIPANT_COMMIT_OUTCOME.UNKNOWN;
  }};
  const error = new Error(QUERY_ERROR_MSG.NO_TRANSACTION_COMMIT);
  error.errorCode = QUERY_ERROR_CODE.NO_TRANSACTION;
  const resolution = await resolveParticipantCommitMiss.call(owner,
    {sessionId: 's2', transactionEpoch: EPOCH, commitMode: COMMIT_MODE.TWO_PHASE_COMMIT},
    TRANSACTION_STATUS.COMMITTING, 'p1', error);
  assert.deepEqual({resolution, reads: reads.length},
    {resolution: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN, reads: 1},
    'protocol.js resolveParticipantCommitMiss must read the participant outcome');
});

test('TX1 seam S4b: an engine that cannot persist transaction state refuses an explicit BEGIN ' +
  'and a multi-partition statement, typed, before any fanout, and still runs a single-partition ' +
  'DIRECT_AUTOCOMMIT write', async () => {
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    autoStartDistributedTransactionRecovery: false});
  const openFor = async (sessionId, partitions) => {
    const transaction = await engine.openWriteTransaction(sessionId, {operationId: sessionId,
      partitionStatements: new Map(partitions.map((partition) => [partition, {}]))});
    const result = await engine.executeWriteTransaction(transaction, () => ({}),
      async () => ({success: true}));
    return {ownership: transaction.ownership, success: result?.success === true,
      errorCode: transaction.failure?.errorCode ?? transaction.failure?.code ?? null};
  };
  const facts = {direct: await openFor('s4b-direct', ['p1']),
    begin: pick(await engine.transactionCoordinator.begin('s4b')
      .catch((error) => ({success: false, errorCode: error?.code ?? error?.message})),
    ['success', 'errorCode']),
    multiPartition: await openFor('s4b-multi', ['p1', 'p2'])};
  assert.deepEqual(facts, {direct: {ownership: 'DIRECT_AUTOCOMMIT', success: true,
    errorCode: null}, begin: {success: false, errorCode: NO_PERSISTENCE},
  multiPartition: {ownership: 'STATEMENT_AUTOCOMMIT', success: false,
    errorCode: NO_PERSISTENCE}},
  'sql-query-engine.js:115-117 skips persistence silently; DIRECT_AUTOCOMMIT stays unaffected');
});

// Drive the real executeCutoverTransaction through `engine`: its BEGIN, COMMIT and ROLLBACK
// reach the engine; its two row UPDATEs (tables-p1 and schema_migration_partitions-p1)
// enlist an authoritative participant on the real coordinator (matching real cutover writes
// under A2R deferred registration, R09) while participant transport stays stubbed.
async function cutoverThrough(engine) {
  const control = [];
  engine.transactionCoordinator.beginParticipant = async () => {};
  engine.transactionCoordinator.prepareParticipant = async (_sessionId, partitionId) => ({
    preparedDigest: `digest-${partitionId}`.padEnd(64, '0'),
    prepareIndex: 1,
    prepareTerm: 1,
  });
  engine.transactionCoordinator.commitParticipant = async () => {};
  engine.transactionCoordinator.rollbackParticipant = async () => {};
  const sqlCore = {executeQuery: async (sql, params, options) => {
    if (!/^(BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
      if (options?.sessionId &&
          engine.transactionCoordinator.hasActiveTransaction(options.sessionId)) {
        await engine.transactionCoordinator.enlistParticipants(options.sessionId, ['tables-p1']);
      }
      return {success: true, rows: []};
    }
    const answer = await engine.executeQuery(sql, params, options);
    control.push({sql, success: answer?.success === true,
      errorCode: answer?.errorCode ?? answer?.code ?? null});
    return answer;
  }};
  const {migrationCoordinator} = createMigrationWorkflowOwners({sqlCore, systemTableCache: {},
    transactionCoordinator: engine.transactionCoordinator, logger: QUIET, now: () => 1});
  await migrationCoordinator.executeCutoverTransaction({migration_id: 'm-s4c', table_id: 't-s4c',
    target_schema: '{"schema":{}}'}, [{partition_id: 'p-s4c'}]).catch(() => null);
  return (statement) => control.find((entry) => entry.sql === statement) ?? null;
}
// The seed construction (seed-cache-hydration-phase.js:220-234), copied: no gateway, no CDC.
const SEED_ENGINE_OPTIONS = Object.freeze({migrationAutoWire: false,
  autoStartDistributedTransactionRecovery: false, unrefRetryDelayTimers: true});

test('TX1 seam S4c: the schema-migration cutover on the seed-hydration engine is refused typed ' +
  'or persisted, never run with its row unpersisted; with persistence it commits and submits ' +
  'its row; the production phase calls the setter on its engine after both CDC branches, ' +
  'with no await in between, before it publishes the engine to the partitions',
async () => {
  const engine = new SQLQueryEngine(SEED_ENGINE_OPTIONS);
  const seed = await cutoverThrough(engine);
  const persists = engine.canPersistDistributedTransactionState();
  const gateway = createTransactionPersistenceGateway();
  try {
    const withGateway = await cutoverThrough(new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      ...SEED_ENGINE_OPTIONS,
      controlPlaneSystemTableGateway: gateway}));
    const submitted = gateway.mutations.map((mutation) => mutation.tableName);
    // Option 1 is final (owner decision): the phase hands its SQL engine the CDC service it
    // created or upgraded, through the existing setter, after both branches. A positive
    // pattern: renaming or reordering makes it fail, never pass (round-7 N7-10).
    const phase = fs.readFileSync('src/bootstrap/phases/seed-cache-hydration-phase.js', 'utf8');
    const setter = phase.search(/cdcQueryEngine\.setCDCIntegrationService\(\s*cdcIntegrationService\s*\)/u);
    const bothBranches = Math.max(phase.indexOf('CDCIntegrationSetup.createForNormal('),
      phase.indexOf('CDCIntegrationSetup.upgrade('));
    // ... and before the composition is published to the partitions (round-8 N8-4).
    const wiring = phase.indexOf('partition.sqlQueryEngine = cdcQueryEngine');
    const begin = seed('BEGIN');
    assert.deepEqual({refusedTyped: begin?.success === false && begin.errorCode === NO_PERSISTENCE,
      silentlyUnpersisted: begin?.success === true && !persists,
      withPersistence: {begin: withGateway('BEGIN')?.success ?? null,
        commit: withGateway('COMMIT')?.success ?? null,
        rowSubmitted: submitted.includes('sql_transactions')},
      phaseSafe: bothBranches > 0 && setter > bothBranches && setter < wiring &&
        !/\bawait\b/u.test(phase.slice(bothBranches, setter))},
    {refusedTyped: !persists, silentlyUnpersisted: false,
      withPersistence: {begin: true, commit: true, rowSubmitted: true}, phaseSafe: true},
    'migration-coordinator-stage-methods.js:507/542 runs BEGIN..COMMIT through executeQuery; ' +
    'the seed engine has no persistence (sql-query-engine-transaction-recovery-methods.js:168-174)');
  } finally {
    gateway.db.close();
  }
});

// Run the production seed-hydration phase with stub delegates and return what its SQL
// engine holds; `existing` selects the CDC upgrade branch, null the creation branch.
async function seedPhaseEngine(existing) {
  const partition = {};
  // What the engine held when the phase published it to the partition (round-8 N8-4).
  let atPublication = null;
  Object.defineProperty(partition, 'sqlQueryEngine', {configurable: true, enumerable: true,
    get: () => atPublication?.engine ?? null,
    set: (engine) => {
      atPublication = {engine, service: engine?.cdcIntegrationService ?? null};
    }});
  let cdc = existing;
  const d = {getLogger: () => QUIET, getConfig: () => ({}), getNodeId: () => 'node-s4d',
    getPartitionServices: () => new Map([['p-s4d', partition]]),
    getMessageGroupServices: () => new Map(),
    getSystemTableCache: () => ({find: () => null}),
    getLeaderMessageGroupService: () => ({}),
    createCdcPipelineReadinessGate: () => ({waitForReady: async () => {}}),
    getMessageRouter: () => ({on() {}, off() {}, registerHandler() {}}),
    getRebalanceCoordinator: () => null, getCdcIntegrationService: () => cdc,
    setCdcIntegrationService: (service) => {
      cdc = service;
    },
    getEpochManager: () => null, setSystemTableCacheRef() {}, swapSystemTableWriter() {},
    setRpcClient() {}, getTablePolicyService: () => ({}), setTablePolicyService() {},
    getTimeSource: () => null};
  const phase = new SeedCacheHydrationPhase({delegates: d});
  Object.assign(phase, {hydrateFromLocalPartitions: async () => ({success: true, tables: {},
    errors: []}), verifyCacheHydration() {}, waitForSystemServiceLeadersInCache: async () => {},
  ensureLatencyTopologyOwners() {}, subscribeToInitialSystemTableCDC: async () => {}});
  await phase.phaseCacheHydration();
  const engine = partition.sqlQueryEngine;
  return {holdsPhaseService: Boolean(cdc) && engine?.cdcIntegrationService === cdc,
    heldAtPublication: Boolean(cdc) && atPublication?.service === cdc,
    persists: engine?.canPersistDistributedTransactionState() === true,
    migrationWired: Boolean(engine?.migrationCoordinator)};
}

test('TX1 seam S4d: the production seed-hydration phase gives its SQL engine the CDC service it ' +
  'created or upgraded before publishing the engine, so the engine persists transaction ' +
  'state, with the migration owners still wired (both construction branches)', async () => {
  const upgraded = {nodeId: 'node-s4d', setSqlQueryEngine() {}, setSystemTableCache() {},
    setCacheMutationTarget() {}, setPartitionServicesProvider() {}, setMessageRouter() {},
    setEpochManager() {}, upsertSystemTableRow: async () => ({success: true})};
  const facts = {created: await seedPhaseEngine(null), upgraded: await seedPhaseEngine(upgraded)};
  const wired = {holdsPhaseService: true, heldAtPublication: true, persists: true,
    migrationWired: true};
  assert.deepEqual(facts, {created: wired, upgraded: wired},
    'seed-cache-hydration-phase.js:220-254 builds the engine, then the CDC service, and never ' +
    'hands the service to the engine');
});

// --- F-DET: a separate owner's witness, bound to no TX1 receipt (design v8 L11) ---

test('TX1 seam FDET: an ordinary committed write with a nondeterministic function stores the ' +
  'same outcome and value on every replica (refused identically at apply, or frozen to a ' +
  'literal before fanout by the query owner)', async () => {
  const perReplica = [];
  for (const replicaId of [REPLICAS[1], REPLICAS[2]]) {
    const replica = await startReplica(replicaId);
    try {
      applyCommitted(replica, committedQueryOf('fdet', `INSERT INTO ${TABLE} (id, value) ` +
        'VALUES (\'fdet\', hex(randomblob(8)))'));
      perReplica.push({outcome: statementOutcomeOf(replica, 'fdet').outcome,
        values: replica.db.prepare(`SELECT value FROM ${TABLE} WHERE id = 'fdet'`).all()
          .map((row) => row.value)});
    } finally {
      await shutdownAll(replica);
    }
  }
  assert.deepEqual(perReplica[0], perReplica[1],
    'finding F-DET: today each replica evaluates the function itself');
});

test('TX1 seam S5: every participant request carries the transaction identity (seam A)',
  async () => {
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      autoStartDistributedTransactionRecovery: false});
    let request = null;
    engine.queryExecutor = {executeOnPartition: async (...args) => {
      request = args[6].buildRequest();
      return {success: true};
    }};
    await engine.deliverTransactionOperation('s5', 'p1', PARTITION_SERVICE_OPERATION.COMMIT, {
      transactionEpoch: EPOCH, ...identityOf('t-s5', {partitionId: 'p1'})});
    assert.deepEqual(pick(request, ['transactionId', 'participantId', 'commitMode',
      'transactionEpoch']), {transactionId: 't-s5', participantId: 't-s5:p1',
      commitMode: COMMIT_MODE.TWO_PHASE_COMMIT, transactionEpoch: EPOCH},
    'sql-query-engine.js:569-627 sends only sessionId (and an optional epoch)');
  });

// Superseded (PO-2): prepared digests are validated on PREPARE and carried in
// the durable decision record before fan-out, never on PREPARED participant rows.
test('TX1 seam S6: each participant\'s PREPARE answer (digest, index, term) is validated and ' +
  'its prepared digest is recorded in the durable COMMIT decision before fan-out (seam E)', async () => {
  const persistedParticipants = [];
  const decisions = [];
  const {coordinator, calls} = twoParticipantCoordinator(() => ({
    prepareParticipant: async (sessionId, partitionId) => ({success: true,
      preparedDigest: `digest-${partitionId}`, prepareIndex: 5, prepareTerm: 2}),
    persistParticipant: async (record) => {
      persistedParticipants.push(record);
    },
    persistTransactionDecision: async (record) => {
      decisions.push({record, commitsDeliveredBeforeDecision: calls.commit.length});
    },
  }));
  const begun = await coordinator.begin('s6');
  await coordinator.enlistParticipants('s6', ['p1', 'p2']);
  await coordinator.commit('s6');
  const settledP1 = persistedParticipants.find((record) => record.partitionId === 'p1');
  assert.deepEqual({
    decisionCount: decisions.length,
    commitsDeliveredBeforeDecision: decisions[0]?.commitsDeliveredBeforeDecision ?? null,
    decisionParticipants: JSON.parse(decisions[0]?.record.decisionText ?? '{}').participants,
    participantEvidenceColumns: pick(settledP1, ['preparedDigest', 'prepareIndex', 'prepareTerm']),
  }, {
    decisionCount: 1,
    commitsDeliveredBeforeDecision: 0,
    decisionParticipants: [
      [`${begun.transactionId}:p1`, 'digest-p1'],
      [`${begun.transactionId}:p2`, 'digest-p2'],
    ],
    participantEvidenceColumns: {
      preparedDigest: null,
      prepareIndex: null,
      prepareTerm: null,
    },
  }, 'the decision text carries each participant\'s prepared digest before fan-out');
});

test('TX1 seam S7: a single-participant transaction prepares before its decision (seam F, ' +
  'prepare-first, agreed and final)', async () => {
  const order = [];
  const coordinator = new DistributedTransactionCoordinator({
    beginParticipant: async () => {},
    prepareParticipant: async () => {
      order.push('prepare');
      return {
        preparedDigest: 'digest-p1',
        prepareIndex: 1,
        prepareTerm: 1,
      };
    },
    commitParticipant: async () => {
      order.push('commit');
    },
    resolveParticipantCommitOutcome: async () => PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  });
  await coordinator.begin('s7');
  await coordinator.enlistParticipants('s7', ['p1']);
  await coordinator.commit('s7');
  assert.deepEqual(order, ['prepare', 'commit'], 'prepare-first single participant');
});

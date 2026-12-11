/**
 * Generic Core witnesses and negative controls for distributed transaction
 * outcome settlement, recovery custody, topology-liveness fast abort, and
 * PGWire cross-ingress alignment (E2, E3, E4, R28/R29).
 *
 * Covers Witnesses #5, #6, #7, #8, #11, pre-commit freeze fail-closed rules
 * (E3), and PGWire SQLSTATE alignment (E4).
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  COMMIT_MODE,
  PARTICIPANT_COMMIT_OUTCOME,
  TABLES,
} from '../../src/constants/index.js';
import {PARTITION_TRANSITION_STATE} from
  '../../src/partition/partition-constants.js';
import {
  PARTICIPANT_TRANSACTION_DECISION as TX_DECISION,
  PARTICIPANT_TRANSACTION_FAILURE_CODE as TX_CODE,
  PARTICIPANT_TRANSACTION_SQL,
  PARTICIPANT_TRANSACTION_STATE as TX_STATE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {PARTITION_MEMBERSHIP_RECOVERY_ERROR} from
  '../../src/partition/partition-membership-recovery-constants.js';
import {
  answerParticipantSessionQuery,
  routeParticipantTransactionRequest,
} from '../../src/partition/partition-participant-transaction-request.js';
import {
  APPLICATION_DATABASE_ERROR_CODE as APP_ERROR_CODE,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME as APP_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT as APP_SETTLEMENT,
  ApplicationDatabaseError,
  recoverApplicationCallbackError,
} from '../../src/public-api.js';
import {createBoundApplicationDatabaseRuntime} from
  '../../src/query/application-database.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from
  '../../src/query/query-constants.js';
import {
  NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES,
  dispositionOf,
  isIrrecoverableActiveParticipantSessionFailure,
  isNonRetryableTopologyParticipantFailure,
  participantFailureOf,
} from '../../src/query/sql-query-engine-participant-wire.js';
import {createPartitionTargetRetryTracker} from
  '../../src/query/query-executor-partition-candidate-state.js';
import {isDeterministicNonRetryableReadFailure} from
  '../../src/query/query-executor-partition-failure.js';
import {
  PARTICIPANT_ANSWER_DISPOSITION,
  TRANSACTION_RECOVERY_OWNER_KEY,
  TRANSACTION_STATUS,
} from '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {validateObservedTableEpochs} from
  '../../src/query/distributed/distributed-transaction-participant-set.js';
import {
  TRANSACTION_SETTLEMENT_FIELD,
  TRANSACTION_SETTLEMENT_STATE,
  readTransactionSettlement,
} from '../../src/query/distributed/distributed-transaction-settlement-outcome.js';
import {
  PG_ERROR_CODE,
  PG_TRANSACTION_STATE,
} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {resolveFailedStatementOutcome} from
  '../../src/runtime/pgwire-transaction-outcome.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {answerParticipantTransactionRequest} from
  '../test-helpers/participant-protocol-double.js';
import {onFixtureLeader} from
  '../test-helpers/participant-transaction-fixture.js';
import {createTestTransactionCoordinator} from
  '../test-helpers/transaction-coordinator-unit-fixture.js';
import {
  discoverWithAuthority,
  recoveryDecisionColumns,
  recoveryRowsOf,
} from '../test-helpers/transaction-recovery-rows-fixture.js';
import {createSplitRetirementCluster} from
  './select-split-retirement-test-support.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();
const logging = LoggingService.getInstance();
if (!logging.isInitialized()) logging.initialize({level: 'error'});

const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, tenant TEXT, name TEXT)';
const EXPECTED_ROLLED_BACK = Object.freeze({
  outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK,
  storageRetrySafe: true,
});
const EXPECTED_UNRESOLVED = Object.freeze({
  outcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  settlement: TRANSACTION_SETTLEMENT_STATE.UNRESOLVED,
  storageRetrySafe: false,
});

async function captureRejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

async function flushEventLoop(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function waitPromptIdle(coord) {
  while (coord.recoverySweepInFlight || coord.promptRecoveryScheduled) await flushEventLoop(2);
}

function makeTwoNodeCache(partitionId = 'p1') {
  const services = [
    {service_id: `${partitionId}-r1`, service_type: 'partition', partition_id: partitionId,
      node_id: 'node1', raft_role: 'leader', address: `node1/partition/${partitionId}`,
      status: 'active'},
    {service_id: `${partitionId}-r2`, service_type: 'partition', partition_id: partitionId,
      node_id: 'node2', raft_role: 'follower', address: `node2/partition/${partitionId}`,
      status: 'active'},
  ];
  const partitions = [{partition_id: partitionId, leader_node_id: 'node1'}];
  return {
    partitions,
    services,
    get: (type, key) => (type === 'partitions' ?
      partitions.find((p) => p.partition_id === key) || null : null),
    filter: (type, pred) => (type === 'services' ? services.filter(pred) :
      type === 'partitions' ? partitions.filter(pred) : []),
  };
}

function makeRedirectExecutor(redirectAnswer, partitionId = 'p1') {
  const deliveries = [];
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    messageRouter: {
      async deliver(address) {
        deliveries.push(address);
        if (address === `node1/partition/${partitionId}`) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            redirect: 'LEADER_REDIRECT',
            leaderAddress: `node2/partition/${partitionId}`,
            partitionId,
          });
        }
        return buildDeliveryEnvelope({acknowledged: true}, redirectAnswer);
      },
    },
    systemCache: makeTwoNodeCache(partitionId),
  });
  executor.queryTimeoutMs = 30_000;
  executor.leaderRetryDelayMs = 200;
  return {executor, deliveries};
}

function makeTwoPartitionItemsCluster() {
  return createSplitRetirementCluster({
    tables: [{
      name: 'items', primaryKey: ['id'], ddl: ITEMS_DDL, version: 1,
      partitions: [
        {partitionId: 'items-p-sib', start: null, end: 100,
          rows: [{id: 10, tenant: 't1', name: 'sib-row'}]},
        {partitionId: 'items-p-src', start: 100, end: null,
          rows: [{id: 120, tenant: 't1', name: 'src-left'},
            {id: 220, tenant: 't1', name: 'src-right'}]},
      ],
    }],
  });
}

function txIdentityOf(transactionId, partitionId = 'p1') {
  return {
    transactionId,
    participantId: `${transactionId}:${partitionId}`,
    commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
    transactionEpoch: 1,
  };
}

function rollbackAnswerOf(partitionId, request) {
  return answerParticipantTransactionRequest(
    {operation: QUERY_OPERATION.ROLLBACK, ...request},
    partitionId,
  );
}

function createTombstonedParticipantService(transactionId, partitionId) {
  const db = new Database(':memory:');
  db.exec(PARTICIPANT_TRANSACTION_SQL.CREATE_TABLE);
  db.prepare(PARTICIPANT_TRANSACTION_SQL.INSERT_ROW).run({
    transactionId, participantId: `${transactionId}:${partitionId}`,
    sessionId: 'sess-aborted', commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
    transactionEpoch: 7, state: TX_STATE.ROLLED_BACK, operationsText: null,
    validationText: null, preparedDigest: null, prepareEntryId: null,
    prepareIndex: null, prepareTerm: null, decision: TX_DECISION.ROLLBACK,
    decisionDigest: 'd'.repeat(64),
    decisionEntryId: `${transactionId}:${partitionId}:decision`,
    decisionIndex: 5, decisionTerm: 1, refusalCause: null, refusalDetail: null,
  });
  return {
    db, partitionId, replicaId: `${partitionId}-r1`, replicaIds: [`${partitionId}-r1`],
    leadershipTenure: 1, raft: {readStatus: () => ({role: 'leader', term: 1})},
    hasKnownRemoteLeaderWitness: () => false,
    getPendingCommittedWriteOutcome: () => null,
    participantTransactionSessions: new Map(),
  };
}

test('Witness #5 + Negative Controls: durable ROLLBACK pending cleanup, custody handoff, ' +
  'delayed requests, and single-flight prompt recovery', async (t) => {
  // Part A: Durable ROLLBACK + 1 participant failure -> custody handoff & E2 invariants.
  let failP2 = true;
  let storedDecision = null;
  const coordinator = createTestTransactionCoordinator({
    participantRetryMaxRetries: 0,
    sleep: async () => {},
    beginParticipant: async () => {},
    rollbackParticipant: async (_sid, pid, req) => {
      if (pid === 'p2' && failP2) {
        throw participantFailureOf(QUERY_OPERATION.ROLLBACK, {
          failureCode: TX_CODE.TOPOLOGY_UNAVAILABLE,
          error: 'p2 temporarily unavailable',
        });
      }
      return rollbackAnswerOf(pid, req);
    },
    persistTransactionDecision: async (record) => {
      storedDecision = {...record};
    },
    readTransactionRecoveryState: async (transactionId) => ({
      state: 'available',
      transaction: {
        transaction_id: transactionId, session_id: 'sess-w5-a',
        status: TRANSACTION_STATUS.ROLLING_BACK, transaction_epoch: 1, timeout_deadline: 1,
        transaction_mode: 'EXPLICIT', participant_set_state: 'FROZEN',
        participant_set_text: storedDecision.participantSetText,
        commit_mode: COMMIT_MODE.TWO_PHASE_COMMIT, frozen_participant_count: 2,
        decision: storedDecision.decision, decision_text: storedDecision.decisionText,
        decision_digest: storedDecision.decisionDigest, created_at: 1, updated_at: 2,
      },
      participants: [
        {
          transaction_id: transactionId,
          participant_id: `${transactionId}:p1`,
          partition_id: 'p1',
          status: TRANSACTION_STATUS.ROLLED_BACK,
        },
        {
          transaction_id: transactionId,
          participant_id: `${transactionId}:p2`,
          partition_id: 'p2',
          status: TRANSACTION_STATUS.FAILED,
        },
      ],
    }),
  });
  const begun = await coordinator.begin('sess-w5-a');
  await coordinator.enlistParticipants('sess-w5-a', ['p1', 'p2']);
  const closedRollback = await coordinator.closeSession('sess-w5-a');

  t.equal(closedRollback.success, false);
  t.equal(storedDecision?.decision, TX_DECISION.ROLLBACK, 'durable ROLLBACK recorded');
  t.equal(coordinator.hasRecoveryCustodyForTransaction(begun.transactionId), true);
  t.equal(coordinator.workflowCoordinator.getWorkflowById(begun.transactionId)?.ownerKey,
    TRANSACTION_RECOVERY_OWNER_KEY);
  t.equal(coordinator.hasActiveTransaction('sess-w5-a'), false);
  t.same(readTransactionSettlement(closedRollback), {
    outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
    settlement: TRANSACTION_SETTLEMENT_STATE.ABORT_DECIDED_CLEANUP_PENDING,
    storageRetrySafe: true,
  });

  // Negative Control: fail closed to UNRESOLVED when durable decision is NOT recorded.
  const noDecCoord = createTestTransactionCoordinator({
    participantRetryMaxRetries: 0,
    sleep: async () => {},
    beginParticipant: async () => {},
    persistTransactionDecision: async () => {
      throw new Error('decision store unavailable');
    },
    readTransactionDecision: async () => null,
  });
  const noDecBegun = await noDecCoord.begin('sess-w5-neg');
  await noDecCoord.enlistParticipants('sess-w5-neg', ['p1']);
  const noDecRes = await noDecCoord.rollback('sess-w5-neg', {
    expectedTransactionId: noDecBegun.transactionId,
  });
  t.equal(noDecRes.errorCode, QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT);
  t.same(readTransactionSettlement(noDecRes), EXPECTED_UNRESOLVED);
  t.equal(readTransactionSettlement(null), null);
  t.equal(readTransactionSettlement({}), null);

  // Negative Control: repeated requestPromptRecoveryPass() coalesces single-flight with no timer.
  await waitPromptIdle(coordinator);
  t.equal(coordinator.hasRecoveryCustodyForTransaction(begun.transactionId), true,
    'custody retained after failed prompt pass while p2 remains unavailable');
  failP2 = false;
  coordinator.clearRecoverySweepDeferState();
  let sweepCalls = 0;
  const origSweep = coordinator.runRecoverySweep.bind(coordinator);
  coordinator.runRecoverySweep = async (...args) => {
    sweepCalls += 1;
    return origSweep(...args);
  };
  for (let i = 0; i < 5; i += 1) coordinator.requestPromptRecoveryPass();
  t.equal(coordinator.recoverySweepTimer, null, 'prompt handoff creates no extra interval timer');
  await flushEventLoop(6);
  t.equal(sweepCalls, 1, 'repeated prompt notifications coalesce into one single-flight sweep');
  t.equal(coordinator.hasRecoveryCustodyForTransaction(begun.transactionId), false,
    'prompt recovery settled cleanup and released custody');

  // Part B: ApplicationDatabase exposes abort_decided_cleanup_pending & refuses callback unwrap.
  const cluster = makeTwoPartitionItemsCluster();
  cluster.engine.transactionCoordinator.participantRetryMaxRetries = 0;
  cluster.engine.transactionCoordinator.sleep = async () => {};
  let failSrcRollback = true;
  const srcPart = cluster.partitions.get('items-p-src');
  const origSrcTx = srcPart.handleTransactionMessage.bind(srcPart);
  srcPart.handleTransactionMessage = async (payload) => {
    if (payload.operation === QUERY_OPERATION.ROLLBACK && failSrcRollback) {
      return {
        success: false, operation: QUERY_OPERATION.ROLLBACK, partitionId: srcPart.partitionId,
        transactionId: payload.transactionId, participantId: payload.participantId,
        failureCode: TX_CODE.TOPOLOGY_UNAVAILABLE, error: 'participant rollback unavailable',
      };
    }
    return origSrcTx(payload);
  };
  const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
  try {
    const db = runtime.openApplicationDatabase({applicationId: 'example-app'});
    const appErr = await captureRejection(db.transaction(async (tx) => {
      await tx.query('INSERT INTO items (id, tenant, name) VALUES (?, ?, ?)', [15, 't1', 'a']);
      await tx.query('INSERT INTO items (id, tenant, name) VALUES (?, ?, ?)', [150, 't1', 'b']);
      throw new Error('callback abort before cleanup');
    }));
    t.ok(appErr instanceof ApplicationDatabaseError);
    t.equal(appErr.transactionOutcome, APP_OUTCOME.NOT_COMMITTED);
    t.equal(appErr.transactionSettlement, APP_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING);
    t.equal(appErr.storageRetrySafe, true);
    t.ok(appErr.rollbackError instanceof ApplicationDatabaseError);
    t.equal(recoverApplicationCallbackError(appErr).recovered, false,
      'does NOT unwrap callback error while cleanup is pending');

    const clusterCoord = cluster.engine.transactionCoordinator;
    await waitPromptIdle(clusterCoord);
    failSrcRollback = false;
    clusterCoord.clearRecoverySweepDeferState();
    clusterCoord.requestPromptRecoveryPass();
    await flushEventLoop(6);
    const txRes = await cluster.gateway.readAuthoritativeRows(
      TABLES.SQL_TRANSACTIONS, 'SELECT status, decision FROM sql_transactions', [],
    );
    t.equal(txRes.rows[0]?.decision, TX_DECISION.ROLLBACK);
    t.equal(txRes.rows[0]?.status, TRANSACTION_STATUS.ROLLED_BACK,
      'prompt recovery settles durable row to ROLLED_BACK');
  } finally {
    await runtime.close();
    await cluster.engine.shutdown();
    cluster.close();
  }

  // Part C: Delayed/replayed PREPARE and QUERY after durable ROLLBACK tombstone cannot resurrect.
  const svc = createTombstonedParticipantService('tx-w5-tombstone', 'p1');
  try {
    const id = {
      sessionId: 'sess-aborted', transactionId: 'tx-w5-tombstone',
      participantId: 'tx-w5-tombstone:p1', commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
      transactionEpoch: 7,
    };
    const delayedPrepare = await routeParticipantTransactionRequest(svc, {
      ...id, operation: QUERY_OPERATION.PREPARE,
    });
    t.equal(delayedPrepare.success, false);
    t.equal(delayedPrepare.failureCode, TX_CODE.TERMINAL);
    t.equal(delayedPrepare.outcome, PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED);

    const delayedQuery = answerParticipantSessionQuery(svc, {
      ...id, type: 'QUERY', sql: 'INSERT INTO items (id) VALUES (1)', params: [],
    });
    t.equal(delayedQuery.success, false);
    t.equal(delayedQuery.failureCode, TX_CODE.TERMINAL);
  } finally {
    svc.db.close();
  }
});

test('Witness #6: pre-PREPARE leader change destroying volatile ACTIVE state fails fast',
  async (t) => {
    t.equal(isIrrecoverableActiveParticipantSessionFailure({failureCode: TX_CODE.NOT_ACTIVE}),
      true);
    t.equal(dispositionOf({failureCode: TX_CODE.NOT_ACTIVE}),
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);

    let beginCalls = 0;
    let prepareCalls = 0;
    const rollbackDecisions = [];
    const coordinator = createTestTransactionCoordinator({
      participantRetryMaxRetries: 3,
      sleep: async () => {},
      beginParticipant: async () => {
        beginCalls += 1;
      },
      prepareParticipant: async () => {
        prepareCalls += 1;
        throw participantFailureOf(QUERY_OPERATION.PREPARE, {
          failureCode: TX_CODE.NOT_ACTIVE,
          error: `Participant transaction request refused: ${TX_CODE.NOT_ACTIVE}`,
        });
      },
      rollbackParticipant: async (_sid, _pid, req) => {
        rollbackDecisions.push(req.decision);
        return rollbackAnswerOf('p1', req);
      },
    });
    const begun = await coordinator.begin('sess-w6');
    await coordinator.enlistParticipants('sess-w6', ['p1']);
    const commitRes = await coordinator.commit('sess-w6', {
      expectedTransactionId: begun.transactionId,
    });

    t.equal(commitRes.success, false);
    t.equal(beginCalls, 1, 'coordinator never reopens an empty participant session');
    t.equal(prepareCalls, 1, 'NOT_ACTIVE on PREPARE sends exactly 1 PREPARE (not 4)');
    t.same(rollbackDecisions, [TX_DECISION.ROLLBACK]);
    t.equal(commitRes[COMMIT_POINT_REACHED_FIELD], false);
    t.same(readTransactionSettlement(commitRes), EXPECTED_ROLLED_BACK);

    // Redirected WRITE hitting LEADER_REDIRECT -> NOT_ACTIVE aborts immediately.
    const {executor: writeExec, deliveries: writeDeliveries} = makeRedirectExecutor({
      success: false,
      failureCode: TX_CODE.NOT_ACTIVE,
      error: `Participant transaction request refused: ${TX_CODE.NOT_ACTIVE}`,
    });
    const writeRes = await writeExec.executeOnPartition(
      'p1', 'INSERT INTO items (id) VALUES (?)', [1], false, true, false, {
        sessionId: 'sess-w6-write', timeoutMs: 30_000,
        transactionIdentity: txIdentityOf('tx-w6-w'),
      },
    );
    t.equal(writeRes.success, false);
    t.equal(writeDeliveries.length, 2, 'redirected WRITE aborts after 1 redirect (no 30s burn)');
    t.equal(writeRes.failureCode, TX_CODE.NOT_ACTIVE);
    t.not(writeRes.errorCode, QUERY_ERROR_CODE.TIMEOUT);

    // Transactional SELECT hitting NOT_ACTIVE fails fast without multi-round fanout retries.
    t.equal(isDeterministicNonRetryableReadFailure({failureCode: TX_CODE.NOT_ACTIVE}), true);
    let readDeliveries = 0;
    const readExec = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: {
        async deliver() {
          readDeliveries += 1;
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false, failureCode: TX_CODE.NOT_ACTIVE,
            error: `Participant transaction request refused: ${TX_CODE.NOT_ACTIVE}`,
          });
        },
      },
      systemCache: makeTwoNodeCache('p1'),
    });
    readExec.readRetryAttempts = 3;
    const readRes = await readExec.executeOnPartition(
      'p1', 'SELECT id FROM items WHERE id = ?', [1], true, true, false, {
        sessionId: 'sess-w6-read', timeoutMs: 5_000,
        transactionIdentity: txIdentityOf('tx-w6-r'),
      },
    );
    t.equal(readRes.success, false);
    t.equal(readDeliveries, 1, 'transactional SELECT aborts on first NOT_ACTIVE answer');
    t.equal(readRes.failureCode, TX_CODE.NOT_ACTIVE);
  });

test('Witness #7: leader change AFTER durable PREPARE retries bound COMMIT atomically',
  async (t) => {
    t.equal(dispositionOf({failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER}),
      PARTICIPANT_ANSWER_DISPOSITION.DEFER);
    t.equal(dispositionOf({
      failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN,
      entryId: 'entry-w7',
    }), PARTICIPANT_ANSWER_DISPOSITION.UNKNOWN);

    const p2Commits = [];
    const rollbackCalls = [];
    const coordinator = createTestTransactionCoordinator({
      participantRetryMaxRetries: 3,
      sleep: async () => {},
      beginParticipant: async () => {},
      commitParticipant: async (_sid, pid, req) => {
        if (pid === 'p2') {
          p2Commits.push({decisionDigest: req.decisionDigest, preparedDigest: req.preparedDigest});
          if (p2Commits.length === 1) {
            throw participantFailureOf(QUERY_OPERATION.COMMIT, {
              failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER,
              error: 'leader stepped down after prepare',
            });
          }
          if (p2Commits.length === 2) {
            throw participantFailureOf(QUERY_OPERATION.COMMIT, {
              failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN,
              entryId: 'entry-w7',
              error: 'commit reply lost during election',
            });
          }
        }
        return answerParticipantTransactionRequest({operation: QUERY_OPERATION.COMMIT, ...req},
          pid);
      },
      rollbackParticipant: async () => {
        rollbackCalls.push('unexpected');
      },
    });

    const begun = await coordinator.begin('sess-w7');
    await coordinator.enlistParticipants('sess-w7', ['p1', 'p2']);
    const commitRes = await coordinator.commit('sess-w7', {
      expectedTransactionId: begun.transactionId,
    });
    t.equal(commitRes.success, true, 'bound COMMIT succeeds on new leader after durable PREPARE');
    t.equal(p2Commits.length, 3, 'NOT_LEADER and OUTCOME_UNKNOWN retried cleanly');
    t.equal(new Set(p2Commits.map((c) => c.decisionDigest)).size, 1);
    t.equal(new Set(p2Commits.map((c) => c.preparedDigest)).size, 1);
    t.same(rollbackCalls, [], 'no rollback issued after durable COMMIT decision');
  });

test('Witness #8: split cutover fences abort unsealed PREPARE, redirected writes, ' +
  'retry-detail merges, and mid-tx epoch jumps', async (t) => {
  for (const code of [
    TX_CODE.TOPOLOGY_TRANSITION_ACTIVE,
    TX_CODE.REMOVAL_FENCED,
    PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
    QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
  ]) {
    t.equal(NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES.has(code), true);
    t.equal(isNonRetryableTopologyParticipantFailure({failureCode: code}), true);
  }
  t.equal(isNonRetryableTopologyParticipantFailure({
    failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER,
  }), false);

  for (const fenceCode of [TX_CODE.TOPOLOGY_TRANSITION_ACTIVE, TX_CODE.REMOVAL_FENCED]) {
    t.equal(dispositionOf({failureCode: fenceCode, deferRetry: true}),
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED, `${fenceCode} is REFUSED, never DEFER`);
    let prepareCalls = 0;
    const coord = createTestTransactionCoordinator({
      participantRetryMaxRetries: 3,
      sleep: async () => {},
      beginParticipant: async () => {},
      prepareParticipant: async () => {
        prepareCalls += 1;
        throw participantFailureOf(QUERY_OPERATION.PREPARE, {
          failureCode: fenceCode, deferRetry: true, error: `refused: ${fenceCode}`,
        });
      },
      rollbackParticipant: async (_sid, pid, req) =>
        answerParticipantTransactionRequest({operation: QUERY_OPERATION.ROLLBACK, ...req}, pid),
    });
    const begun = await coord.begin(`sess-w8-${fenceCode}`);
    await coord.enlistParticipants(`sess-w8-${fenceCode}`, ['p1']);
    const res = await coord.commit(`sess-w8-${fenceCode}`, {
      expectedTransactionId: begun.transactionId,
    });
    t.equal(prepareCalls, 1, `${fenceCode}: 1 PREPARE, no 60s budget burn`);
    t.equal(res[COMMIT_POINT_REACHED_FIELD], false);
    t.same(readTransactionSettlement(res), EXPECTED_ROLLED_BACK);
  }

  // Redirected WRITE hitting STALE_PARTITION_EPOCH aborts immediately.
  const {executor, deliveries} = makeRedirectExecutor({
    success: false,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    error: 'Stale partition epoch',
    deferRetry: true,
  });
  const staleWrite = await executor.executeOnPartition(
    'p1', 'UPDATE items SET name = ? WHERE id = ?', ['v2', 1], false, true, false, {
      sessionId: 'sess-w8-redir', timeoutMs: 30_000,
      transactionIdentity: txIdentityOf('tx-w8-r'),
    },
  );
  t.equal(staleWrite.success, false);
  t.equal(deliveries.length, 2, 'redirected STALE_PARTITION_EPOCH aborts after 1 redirect');
  t.equal(staleWrite.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);

  // mergeFailureRetryDetails never contaminates definitive refusal with prior deferRetry.
  const tracker = createPartitionTargetRetryTracker({
    now: () => 1000,
    defaultRetryDelayMs: 50,
    waitForRetryBudget: async () => true,
  });
  const priorDeferred = {errorCode: 'NOT_LEADER', deferRetry: true, retryAfterMs: 250};
  tracker.recordTargetFailure('node1/partition/p1', priorDeferred);
  for (const definitive of [
    {failureCode: TX_CODE.NOT_ACTIVE, errorCode: null},
    {errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH},
  ]) {
    const merged = tracker.mergeFailureRetryDetails(priorDeferred, definitive);
    t.not(merged.deferRetry, true);
    t.equal(merged.retryAfterMs ?? null, null);
  }

  // Non-pristine explicit tx epoch pinning rejects mid-tx V->V+1 jump.
  const cluster = makeTwoPartitionItemsCluster();
  try {
    const sessionId = 'sess-w8-pin';
    const begun = await cluster.engine.executeQuery('BEGIN', [], {sessionId});
    const first = await cluster.engine.executeQuery(
      'UPDATE items SET name = ? WHERE id = ?', ['v1-staged', 10],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    t.equal(first.success, true);

    cluster.applySplitOnAuthority({
      tableName: 'items', newVersion: 2, sourcePartitionId: 'items-p-src',
      dissolutionMode: 'complete', syncLocalCache: true,
      keepSiblings: [{partitionId: 'items-p-sib', start: null, end: 100}],
      children: [
        {partitionId: 'items-p-left', start: 100, end: 200,
          rows: [{id: 120, tenant: 't1', name: 'v2-left'}]},
        {partitionId: 'items-p-right', start: 200, end: null,
          rows: [{id: 220, tenant: 't1', name: 'v2-right'}]},
      ],
    });
    const secondSelect = await cluster.engine.executeQuery(
      'SELECT id, name FROM items WHERE id = ?', [220],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    t.equal(secondSelect.success, false);
    t.equal(secondSelect.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);

    const secondWrite = await cluster.engine.executeQuery(
      'UPDATE items SET name = ? WHERE id = ?', ['v2-mixed', 220],
      {sessionId, expectedTransactionId: begun.transactionId},
    );
    t.equal(secondWrite.success, false);
    t.equal(secondWrite.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);

    const rb = await cluster.engine.executeQuery('ROLLBACK', [], {
      sessionId, expectedTransactionId: begun.transactionId,
    });
    t.equal(rb.success, true);
  } finally {
    await cluster.engine.shutdown();
    cluster.close();
  }
});

test('Witness #11 + Negative Control: restart during ROLLING_BACK recovery and E3 freeze failures',
  async (t) => {
    const rollbackCalls = [];
    const commitCalls = [];
    const recoveredCoord = createTestTransactionCoordinator({
      now: () => 5000,
      sleep: async () => {},
      commitParticipant: async (_sid, pid) => {
        commitCalls.push(pid);
      },
      rollbackParticipant: async (_sid, pid, req) => {
        rollbackCalls.push({pid, decision: req.decision, decisionDigest: req.decisionDigest});
        return rollbackAnswerOf(pid, req);
      },
    });
    const decisionCols = recoveryDecisionColumns('tx-w11-rb', ['p1', 'p2'], TX_DECISION.ROLLBACK);
    discoverWithAuthority(recoveredCoord, recoveryRowsOf({
      transactionId: 'tx-w11-rb', sessionId: 'sess-w11', partitions: ['p1', 'p2'],
      participantStatus: TRANSACTION_STATUS.ROLLING_BACK,
      overrides: {status: TRANSACTION_STATUS.ROLLING_BACK, ...decisionCols},
    }));

    t.equal(recoveredCoord.hasActiveTransaction('sess-w11'), false, 'WORKFLOW_ID_ONLY isolation');
    t.equal(recoveredCoord.hasRecoveryCustodyForTransaction('tx-w11-rb'), true);
    t.equal(recoveredCoord.workflowCoordinator.getWorkflowById('tx-w11-rb')?.ownerKey,
      TRANSACTION_RECOVERY_OWNER_KEY);

    const clientCommit = await recoveredCoord.commit('sess-w11', {
      expectedTransactionId: 'tx-w11-rb',
    });
    t.equal(clientCommit.errorCode, QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT);
    t.same(readTransactionSettlement(clientCommit), EXPECTED_UNRESOLVED);
    t.same(commitCalls, []);

    const replay = await recoveredCoord.resumeRecoveredTransactions();
    t.equal(replay.resumed, 1);
    t.equal(replay.failed, 0);
    t.same(rollbackCalls.map((c) => c.pid).sort(), ['p1', 'p2']);
    t.ok(rollbackCalls.every((c) => c.decision === TX_DECISION.ROLLBACK &&
      c.decisionDigest === decisionCols.decision_digest));
    t.equal(recoveredCoord.hasRecoveryCustodyForTransaction('tx-w11-rb'), false);

    // E3-a: Pre-persist validation throw in freezeParticipantSet while ACTIVE & !recoveryDiscovered
    // performs canonical rollback cleanup.
    const valRollbacks = [];
    const valCoord = createTestTransactionCoordinator({
      sleep: async () => {},
      beginParticipant: async () => {},
      rollbackParticipant: async (_sid, pid, req) => {
        valRollbacks.push(pid);
        return rollbackAnswerOf(pid, req);
      },
    });
    const origFreeze = valCoord.freezeParticipantSet.bind(valCoord);
    let threwOnce = false;
    valCoord.freezeParticipantSet = async (tx, options = {}) => {
      if (!threwOnce && options.advanceToPreparing !== false) {
        threwOnce = true;
        throw new Error('pre-persist freeze validation error');
      }
      return origFreeze(tx, options);
    };
    const valBegun = await valCoord.begin('sess-e3-a');
    await valCoord.enlistParticipants('sess-e3-a', ['p1']);
    let valFailed = false;
    try {
      valFailed = (await valCoord.commit('sess-e3-a', {
        expectedTransactionId: valBegun.transactionId,
      })).success === false;
    } catch (_err) {
      valFailed = true;
    }
    t.equal(valFailed, true);
    t.same(valRollbacks, ['p1'], 'canonical rollback cleanup ran for ACTIVE non-recovered tx');
    t.equal(valCoord.hasActiveTransaction('sess-e3-a'), false);

    // E3-b1: local persistAdmittedParticipantSet throw before PREPARE retains recovery custody,
    // never issues competing rollback, and never treats commitPointReached:false alone as
    // storageRetrySafe:true.
    const persistRollbacks = [];
    const persistCoord = createTestTransactionCoordinator({
      sleep: async () => {},
      beginParticipant: async () => {},
      persistTransactionParticipantSet: async () => {
        throw new Error('freeze write answer lost');
      },
      rollbackParticipant: async (_sid, pid) => {
        persistRollbacks.push(pid);
      },
    });
    const persistBegun = await persistCoord.begin('sess-e3-b');
    await persistCoord.enlistParticipants('sess-e3-b', ['p1']);
    const persistFailure = await persistCoord.commit('sess-e3-b', {
      expectedTransactionId: persistBegun.transactionId,
    }).catch((err) => err);
    const wf = persistCoord.workflowCoordinator.getWorkflowById(persistBegun.transactionId);
    t.equal(wf?.recoveryDiscovered, true);
    t.equal(persistCoord.recoveredTransactionIds.has(persistBegun.transactionId), true);
    t.equal(persistFailure?.[COMMIT_POINT_REACHED_FIELD], false,
      'locally-begun pre-PREPARE freeze failure preserves PO-2 commitPointReached: false');
    t.equal(readTransactionSettlement(persistFailure)?.settlement,
      TRANSACTION_SETTLEMENT_STATE.UNRESOLVED);
    t.equal(readTransactionSettlement(persistFailure)?.storageRetrySafe, false,
      'E3: commitPointReached: false alone never grants storageRetrySafe: true');
    t.same(persistRollbacks, [], 'must NOT issue competing rollback');

    // E3-b2: row restored from persisted state (recoverFromSystemTables) NEVER stamps
    // commitPointReached: false on failed COMMIT and stays outcome UNKNOWN.
    const persistedRowCoord = createTestTransactionCoordinator({
      sleep: async () => {},
      readTransaction: async () => ({found: false}),
    });
    persistedRowCoord.recoverFromSystemTables({
      transactions: [{
        transaction_id: 'tx-e3-b2',
        session_id: 'sess-e3-b2',
        transaction_epoch: 1,
        status: 'ACTIVE',
        transaction_mode: 'EXPLICIT',
        participant_set_state: 'OPEN',
        commit_mode: 'NOT_SELECTED',
        frozen_participant_count: 0,
        participant_set_text: 'tx-e3-b2:p1',
        created_at: 1,
        updated_at: 1,
        timeout_deadline: 9999999999999,
      }],
      participants: [{
        transaction_id: 'tx-e3-b2',
        participant_id: 'tx-e3-b2:p1',
        partition_id: 'p1',
        status: 'ACTIVE',
        created_at: 1,
        updated_at: 1,
      }],
    });
    const persistedRowCommit = await persistedRowCoord.commit('sess-e3-b2', {
      expectedTransactionId: 'tx-e3-b2',
    });
    t.equal(persistedRowCommit.success, false);
    t.not(persistedRowCommit[COMMIT_POINT_REACHED_FIELD], false,
      'recoveredFromPersistedState row must NEVER stamp commitPointReached: false');
    t.same(readTransactionSettlement(persistedRowCommit), EXPECTED_UNRESOLVED);
  });

test('E4 PGWire cross-ingress alignment: 40001 only when storage-retry-safe, 08007 on uncertainty',
  (t) => {
    const unknownSettlement = {[TRANSACTION_SETTLEMENT_FIELD]: EXPECTED_UNRESOLVED};
    const safeRolledBack = {[TRANSACTION_SETTLEMENT_FIELD]: EXPECTED_ROLLED_BACK};

    t.equal(resolveFailureSqlState({
      errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT, ...safeRolledBack,
    }), PG_ERROR_CODE.SERIALIZATION_FAILURE);

    const unsafeConflict = {errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT, ...unknownSettlement};
    t.not(resolveFailureSqlState(unsafeConflict), PG_ERROR_CODE.SERIALIZATION_FAILURE,
      'never maps unresolved/unknown outcome to 40001');
    t.equal(resolveFailureSqlState(unsafeConflict), PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN);

    for (const [stateBefore, statementType, holds] of [
      [PG_TRANSACTION_STATE.IN_TRANSACTION, 'COMMIT', false],
      [PG_TRANSACTION_STATE.IDLE, 'UPDATE', false],
      [PG_TRANSACTION_STATE.FAILED, 'ROLLBACK', true],
    ]) {
      const outcome = resolveFailedStatementOutcome({
        stateBefore, statementType, engineHoldsTransaction: () => holds,
        failure: {
          errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE, ...unknownSettlement,
        },
      });
      t.equal(outcome.kind, 'error', `${statementType}: error response`);
      t.equal(outcome.sqlState, PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN,
        `${statementType}: preserves 08007 uncertainty`);
    }

    const notActiveSqlState = resolveFailureSqlState({
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      firstFailedParticipant: {failureCode: TX_CODE.NOT_ACTIVE}, ...safeRolledBack,
    });
    t.not(notActiveSqlState, PG_ERROR_CODE.INTERNAL_ERROR, 'NOT_ACTIVE never maps to XX000');
    t.equal(resolveFailureSqlState({failureCode: TX_CODE.NOT_ACTIVE}),
      PG_ERROR_CODE.SERIALIZATION_FAILURE);

    // NB2: Explicit sqlState 40001 with non-retryable settlement MUST NOT return 40001.
    const explicitNonRetryable = resolveFailureSqlState({
      sqlState: PG_ERROR_CODE.SERIALIZATION_FAILURE,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_CONFLICT,
      [TRANSACTION_SETTLEMENT_FIELD]: Object.freeze({
        outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
        settlement: TRANSACTION_SETTLEMENT_STATE.COMMITTED,
        storageRetrySafe: false,
      }),
    });
    t.not(explicitNonRetryable, PG_ERROR_CODE.SERIALIZATION_FAILURE,
      'explicit sqlState 40001 with storageRetrySafe: false is rejected');
    t.end();
  });

test('Review Regressions B3a, B3b, B3c: recoveryDiscovered rollbackOwned custody handoff, ' +
  'adopted COMMIT refusal, and thrown runRollbackProtocol settlement', async (t) => {
  // B3a: Probe 4 - recoveryDiscovered tx with failed redriven ROLLBACK.
  const makeProbe4Coordinator = (sessionId) => {
    let txId = null;
    const coord = createTestTransactionCoordinator({
      now: () => 5000,
      participantRetryMaxRetries: 0,
      sleep: async () => {},
      beginParticipant: async () => {},
      rollbackParticipant: async () => {
        throw participantFailureOf(QUERY_OPERATION.ROLLBACK, {
          failureCode: TX_CODE.TOPOLOGY_UNAVAILABLE,
          error: 'p1 rollback unavailable',
        });
      },
      readTransactionRecoveryState: async (id) => {
        const rows = recoveryRowsOf({
          transactionId: id, sessionId, partitions: ['p1'],
          participantStatus: TRANSACTION_STATUS.ROLLING_BACK,
          overrides: {
            status: TRANSACTION_STATUS.ROLLING_BACK,
            ...recoveryDecisionColumns(id, ['p1'], TX_DECISION.ROLLBACK),
          },
        });
        return {state: 'available', transaction: rows.transactions[0],
          participants: rows.participants};
      },
    });
    return {
      coord,
      async prepareLiveDiscovered() {
        const begun = await coord.begin(sessionId);
        txId = begun.transactionId;
        await coord.enlistParticipants(sessionId, ['p1']);
        const tx = coord.workflowCoordinator.getWorkflowByOwnerKey(sessionId);
        tx.recoveryDiscovered = true;
        coord.recoveredTransactionIds.add(txId);
        return txId;
      },
    };
  };

  // B3a-1: With relinquishSessionCustody: true -> handoff & abort_decided_cleanup_pending.
  const rel = makeProbe4Coordinator('sess-b3a-rel');
  const relTxId = await rel.prepareLiveDiscovered();
  const relRes = await rel.coord.rollback('sess-b3a-rel', {
    expectedTransactionId: relTxId,
    relinquishSessionCustody: true,
  });
  t.equal(relRes.success, false);
  t.equal(rel.coord.hasActiveTransaction('sess-b3a-rel'), false,
    'session relinquished custody to recovery');
  t.equal(rel.coord.workflowCoordinator.getWorkflowById(relTxId)?.ownerKey,
    TRANSACTION_RECOVERY_OWNER_KEY);
  t.equal(rel.coord.hasRecoveryCustodyForTransaction(relTxId), true);
  t.ok(rel.coord.promptRecoveryScheduled === true || rel.coord.recoverySweepInFlight === true,
    'prompt recovery pass scheduled on handoff');
  t.same(readTransactionSettlement(relRes), {
    outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
    settlement: TRANSACTION_SETTLEMENT_STATE.ABORT_DECIDED_CLEANUP_PENDING,
    storageRetrySafe: true,
  });
  rel.coord.stopRecoverySweep();

  // B3a-2: Without relinquishSessionCustody -> session retains tx; storageRetrySafe stays false.
  const keep = makeProbe4Coordinator('sess-b3a-keep');
  const keepTxId = await keep.prepareLiveDiscovered();
  const keepRes = await keep.coord.rollback('sess-b3a-keep', {
    expectedTransactionId: keepTxId,
  });
  t.equal(keepRes.success, false);
  t.equal(keep.coord.hasActiveTransaction('sess-b3a-keep'), true,
    'session still holds tx when custody is not relinquished');
  t.equal(keep.coord.hasRecoveryCustodyForTransaction(keepTxId), false,
    'no recovery custody while live session still owns tx');
  t.same(readTransactionSettlement(keepRes), EXPECTED_UNRESOLVED,
    'never claims storageRetrySafe: true while session retains tx');
  keep.coord.stopRecoverySweep();

  // B3b: Probe 5 - recoveryDiscovered tx where authoritative recovery adopts COMMIT.
  const commitCoord = createTestTransactionCoordinator({
    now: () => 5000,
    sleep: async () => {},
    beginParticipant: async () => {},
    commitParticipant: async (_sid, pid, req) =>
      answerParticipantTransactionRequest({operation: QUERY_OPERATION.COMMIT, ...req}, pid),
    readTransactionRecoveryState: async (id) => {
      const rows = recoveryRowsOf({
        transactionId: id, sessionId: 'sess-b3b', partitions: ['p1'],
        participantStatus: TRANSACTION_STATUS.PREPARED,
        overrides: {
          status: TRANSACTION_STATUS.COMMITTING,
          ...recoveryDecisionColumns(id, ['p1'], TX_DECISION.COMMIT),
        },
      });
      return {state: 'available', transaction: rows.transactions[0],
        participants: rows.participants};
    },
  });
  const b3bBegun = await commitCoord.begin('sess-b3b');
  await commitCoord.enlistParticipants('sess-b3b', ['p1']);
  commitCoord.workflowCoordinator.getWorkflowByOwnerKey('sess-b3b').recoveryDiscovered = true;
  const b3bRes = await commitCoord.rollback('sess-b3b', {
    expectedTransactionId: b3bBegun.transactionId,
    relinquishSessionCustody: true,
  });
  t.ok(b3bRes && typeof b3bRes === 'object', 'rollback refusal is never null');
  t.equal(b3bRes.success, false);
  t.equal(b3bRes.errorCode, QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED);
  t.same(readTransactionSettlement(b3bRes), {
    outcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
    settlement: TRANSACTION_SETTLEMENT_STATE.COMMITTED,
    storageRetrySafe: false,
  });

  // B3c: Thrown runRollbackProtocol stamps UNKNOWN / storageRetrySafe: false on thrown error.
  const throwCoord = createTestTransactionCoordinator({
    sleep: async () => {},
    beginParticipant: async () => {},
  });
  const b3cBegun = await throwCoord.begin('sess-b3c');
  await throwCoord.enlistParticipants('sess-b3c', ['p1']);
  throwCoord.runRollbackProtocol = async () => {
    throw new Error('rollback protocol failure');
  };
  const b3cThrown = await captureRejection(throwCoord.rollback('sess-b3c', {
    expectedTransactionId: b3cBegun.transactionId,
    relinquishSessionCustody: true,
  }));
  t.ok(b3cThrown instanceof Error);
  t.same(readTransactionSettlement(b3cThrown), EXPECTED_UNRESOLVED);
});

test('Review Regressions B4, NB3, NB4: multi-partition STATEMENT_AUTOCOMMIT unresolved ' +
  'rollback, pure validateObservedTableEpochs, and unsealed PREPARE topology deferRetry: false',
async (t) => {
  // B4: Multi-partition STATEMENT_AUTOCOMMIT staging failure + unresolved automatic ROLLBACK.
  const cluster = makeTwoPartitionItemsCluster();
  const coord = cluster.engine.transactionCoordinator;
  coord.participantRetryMaxRetries = 0;
  coord.sleep = async () => {};
  const origDeliver = cluster.engine.messageRouter.deliver.bind(cluster.engine.messageRouter);
  let failSrcUpdate = true;
  cluster.engine.messageRouter.deliver = async (address, message) => {
    const pid = address.split('/')[2];
    if (failSrcUpdate && pid === 'items-p-src' &&
        message.type === 'QUERY' && message.sql?.startsWith('UPDATE')) {
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: false,
        error: 'staging write conflict',
        errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
        failureCode: TX_CODE.STATEMENT_FAILED,
        partitionId: 'items-p-src',
      });
    }
    return origDeliver(address, message);
  };
  const origPersistDecision = coord.persistTransactionDecision.bind(coord);
  const origReadDecision = coord.readTransactionDecision?.bind(coord) ?? null;
  let failDecisionPersist = true;
  coord.persistTransactionDecision = async (record) => {
    if (failDecisionPersist) throw new Error('decision store unavailable');
    return origPersistDecision(record);
  };
  coord.readTransactionDecision = async (txId) => {
    if (failDecisionPersist) return null;
    return origReadDecision ? origReadDecision(txId) : null;
  };
  const rollbackSpyCalls = [];
  const origRollback = coord.rollback.bind(coord);
  coord.rollback = async (sessionId, options) => {
    rollbackSpyCalls.push({sessionId, options});
    return origRollback(sessionId, options);
  };
  const commitSpyCalls = [];
  const origCommit = coord.commit.bind(coord);
  coord.commit = async (sessionId, options) => {
    commitSpyCalls.push({sessionId, options});
    return origCommit(sessionId, options);
  };
  const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
  try {
    const db = runtime.openApplicationDatabase({applicationId: 'example-app'});
    const b4Err = await captureRejection(db.query('UPDATE items SET name = ?', ['v2']));
    t.ok(b4Err instanceof ApplicationDatabaseError);
    t.equal(b4Err.code, APP_ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN);
    t.equal(b4Err.transactionOutcome, APP_OUTCOME.UNKNOWN);
    t.equal(b4Err.transactionSettlement, APP_SETTLEMENT.UNRESOLVED);
    t.equal(b4Err.storageRetrySafe, false,
      'unresolved STATEMENT_AUTOCOMMIT rollback never reports storageRetrySafe: true');
    t.equal(b4Err.deferred, false);
    t.equal(b4Err.retryAfterMs, null);
    t.ok(rollbackSpyCalls.length >= 1, 'STATEMENT_AUTOCOMMIT invoked automatic rollback');
    t.equal(typeof rollbackSpyCalls[0].options?.expectedTransactionId, 'string');
    t.ok(rollbackSpyCalls[0].options.expectedTransactionId.length > 0);
    t.equal(rollbackSpyCalls[0].options?.relinquishSessionCustody, true);

    // STATEMENT_AUTOCOMMIT commit also passes expectedTransactionId and relinquishSessionCustody.
    failSrcUpdate = false;
    failDecisionPersist = false;
    const okRes = await db.query('UPDATE items SET name = ?', ['v3']);
    t.ok(okRes.affectedRows >= 1);
    t.ok(commitSpyCalls.length >= 1, 'STATEMENT_AUTOCOMMIT invoked commit');
    t.equal(typeof commitSpyCalls[0].options?.expectedTransactionId, 'string');
    t.ok(commitSpyCalls[0].options.expectedTransactionId.length > 0);
    t.equal(commitSpyCalls[0].options?.relinquishSessionCustody, true);
  } finally {
    await runtime.close();
    await cluster.engine.shutdown();
    cluster.close();
  }

  // NB3: Failing multi-table validateObservedTableEpochs must not partially mutate earlier tables.
  const tx = {observedTableEpochs: new Map([['table_b', 1]])};
  const epochFailure = validateObservedTableEpochs(tx, [['table_a', 3], ['table_b', 2]]);
  t.ok(epochFailure && epochFailure.success === false);
  t.equal(epochFailure.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
  t.equal(tx.observedTableEpochs.has('table_a'), false,
    'failing multi-table epoch check must not partially mutate earlier table_a');
  t.equal(tx.observedTableEpochs.get('table_b'), 1, 'existing table_b epoch preserved');

  // NB4: Direct routeParticipantTransactionRequest unsealed PREPARE topology refusal deferRetry.
  await onFixtureLeader(async (leader) => {
    const id = {
      sessionId: 'sess-nb4',
      transactionId: 'tx-nb4-topology',
      participantId: `tx-nb4-topology:${leader.partitionId}`,
      commitMode: COMMIT_MODE.NOT_SELECTED,
      transactionEpoch: 7,
    };
    const begun = await routeParticipantTransactionRequest(leader, {
      ...id,
      operation: QUERY_OPERATION.BEGIN,
    });
    t.equal(begun.success, true, 'active unsealed participant session opened');
    leader.splitReplication = {phase: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE};
    const prep = await routeParticipantTransactionRequest(leader, {
      ...id,
      commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
      operation: QUERY_OPERATION.PREPARE,
    });
    t.equal(prep.success, false);
    t.equal(prep.failureCode, TX_CODE.TOPOLOGY_TRANSITION_ACTIVE);
    t.equal(prep.deferRetry, false,
      'unsealed PREPARE under active topology transition returns deferRetry: false');
  });
});

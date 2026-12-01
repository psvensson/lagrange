import {test} from '../../src/test-helpers/tap.js';
import {
  TRANSACTION_STATUS,
} from '../../src/query/distributed/distributed-transaction-coordinator.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
} from '../../src/query/query-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  COMMIT_MODE,
  PARTICIPANT_COMMIT_OUTCOME,
  PARTICIPANT_SET_STATE,
  TRANSACTION_MODE,
} from '../../src/constants/index.js';
import {DurableWorkflowCoordinator} from
  '../../src/workflow/durable-workflow-coordinator.js';

import {createTestTransactionCoordinator, recordedCommit} from
  '../test-helpers/transaction-coordinator-unit-fixture.js';
import {
  RECOVERY_PREPARE_EVIDENCE,
  discoverWithAuthority,
} from '../test-helpers/transaction-recovery-rows-fixture.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}

function frozenTransactionDecision(participantCount) {
  return {
    transaction_mode: TRANSACTION_MODE.EXPLICIT,
    participant_set_state: PARTICIPANT_SET_STATE.FROZEN,
    commit_mode: COMMIT_MODE.TWO_PHASE_COMMIT,
    frozen_participant_count: participantCount,
  };
}

const OPEN_TRANSACTION_DECISION = Object.freeze({
  transaction_mode: TRANSACTION_MODE.EXPLICIT,
  participant_set_state: PARTICIPANT_SET_STATE.OPEN,
  commit_mode: COMMIT_MODE.NOT_SELECTED,
  frozen_participant_count: 0,
});

test('DistributedTransactionCoordinator - enlists participants and commits', async (t) => {
  const calls = [];
  const coordinator = createTestTransactionCoordinator({
    beginParticipant: async (sessionId, partitionId) => {
      calls.push(`begin:${sessionId}:${partitionId}`);
    },
    commitParticipant: async (sessionId, partitionId) => {
      calls.push(`commit:${sessionId}:${partitionId}`);
    },
    rollbackParticipant: async (sessionId, partitionId) => {
      calls.push(`rollback:${sessionId}:${partitionId}`);
    },
    now: () => 1000,
  });

  const beginResult = await coordinator.begin('s1');
  t.equal(beginResult.success, true);
  // Superseded (TX1 design 2.1, seam B/S, W10a): the identity is 128 random
  // bits with no session, clock or sequence component.
  t.match(beginResult.transactionId, /^[0-9a-f]{32}$/u);

  const enlistResult = await coordinator.enlistParticipants('s1', ['p1', 'p2']);
  t.equal(enlistResult.success, true);
  t.same(enlistResult.participants.sort(), ['p1', 'p2']);

  const commitResult = await coordinator.commit('s1');
  t.equal(commitResult.success, true);
  t.same(commitResult.participants.sort(), ['p1', 'p2']);
  t.equal(coordinator.hasActiveTransaction('s1'), false);
  t.same(calls, [
    'begin:s1:p1',
    'begin:s1:p2',
    'commit:s1:p1',
    'commit:s1:p2',
  ]);
});

test(
  'DistributedTransactionCoordinator - commit failure surfaces failed participants',
  async (t) => {
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {},
      commitParticipant: async (_sessionId, partitionId) => {
        if (partitionId === 'p2') {
          throw new Error('commit failed');
        }
      },
      rollbackParticipant: async () => {},
    });

    await coordinator.begin('s2');
    await coordinator.enlistParticipants('s2', ['p1', 'p2']);
    const commitResult = await coordinator.commit('s2');

    t.equal(commitResult.success, false);
    t.equal(commitResult.failedParticipants.length, 1);
    t.equal(commitResult.failedParticipants[0].partitionId, 'p2');
  },
);

test('DistributedTransactionCoordinator - rollback clears active transaction', async (t) => {
  const calls = [];
  const coordinator = createTestTransactionCoordinator({
    beginParticipant: async () => {},
    commitParticipant: async () => {},
    rollbackParticipant: async (_sessionId, partitionId) => {
      calls.push(partitionId);
    },
  });

  await coordinator.begin('s3');
  await coordinator.enlistParticipants('s3', ['p1', 'p2']);
  const rollbackResult = await coordinator.rollback('s3');

  t.equal(rollbackResult.success, true);
  t.same(calls.sort(), ['p1', 'p2']);
  t.equal(coordinator.hasActiveTransaction('s3'), false);
});

test('DistributedTransactionCoordinator - rollback failure stays in rollback ' +
  'lane for replay', async (t) => {
  const calls = [];
  let failPartition = 'p2';
  const coordinator = createTestTransactionCoordinator({
    beginParticipant: async () => {},
    commitParticipant: async () => {},
    rollbackParticipant: async (_sessionId, partitionId) => {
      calls.push(partitionId);
      if (partitionId === failPartition) {
        throw new Error('rollback failed');
      }
    },
  });

  await coordinator.begin('s3-retry');
  await coordinator.enlistParticipants('s3-retry', ['p1', 'p2']);

  const firstRollback = await coordinator.rollback('s3-retry');

  t.equal(firstRollback.success, false);
  t.equal(coordinator.hasActiveTransaction('s3-retry'), true);
  t.equal(
    coordinator.getTransaction('s3-retry')?.status,
    TRANSACTION_STATUS.ROLLING_BACK,
    'failed rollback should remain recoverable instead of becoming terminal',
  );

  failPartition = null;
  const secondRollback = await coordinator.rollback('s3-retry');

  t.equal(secondRollback.success, true);
  t.equal(coordinator.hasActiveTransaction('s3-retry'), false);
  t.equal(calls[0], 'p1');
  t.ok(
    calls.slice(1).every((partitionId) => partitionId === 'p2'),
    'replayed rollback should only revisit the unfinished participant',
  );
});

test(
  'DistributedTransactionCoordinator - defers recovery sweep on retryable control-plane persistence failures',
  async (t) => {
    const nowMs = 10_000;
    const sweepRows = {
      transactions: [
        {
          transaction_id: 'tx-recover-1',
          session_id: 'recover-session-1',
          status: TRANSACTION_STATUS.ACTIVE,
          transaction_epoch: 1,
          ...OPEN_TRANSACTION_DECISION,
          participant_set_text: '[["tx-recover-1:p1","p1"]]',
          timeout_deadline: nowMs - 1,
          created_at: 1,
          updated_at: 1,
        },
      ],
      participants: [
        {
          participant_id: 'tx-recover-1:p1',
          transaction_id: 'tx-recover-1',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.ACTIVE,
          created_at: 1,
          updated_at: 1,
        },
      ],
      writeOperations: [],
    };
    const coordinator = createTestTransactionCoordinator({
      now: () => nowMs,
      loadRecoveryStateForSweep: async () => sweepRows,
      readTransactionRecoveryState: async () => ({
        state: 'available',
        transaction: sweepRows.transactions[0],
        participants: sweepRows.participants,
      }),
      beginParticipant: async () => {},
      rollbackParticipant: async () => {},
      persistTransaction: async () => {
        const error = new Error(
          'Distributed operation failed due to participant failures',
        );
        error.errorCode = 'DISTRIBUTED_PARTICIPANT_FAILURE';
        throw error;
      },
    });

    const firstSweep = await coordinator.runRecoverySweep();

    t.equal(firstSweep.swept, 1);
    t.equal(firstSweep.resolved, 0);
    t.equal(firstSweep.failed, 0);
    t.equal(firstSweep.deferred, 1);
    t.equal(firstSweep.results.length, 1);
    t.equal(firstSweep.results[0].deferred, true);
    t.equal(
      coordinator.getRecoveryObligation('tx-recover-1') !== null,
      true,
      'retryable recovery failures should remain eligible for a later sweep',
    );
    t.equal(coordinator.hasActiveTransaction('recover-session-1'), false,
      'the recovered obligation never occupies its row\'s session');

    const secondSweep = await coordinator.runRecoverySweep();

    t.equal(secondSweep.swept, 0);
    t.equal(secondSweep.failed, 0);
    t.equal(secondSweep.deferred, 1);
    t.equal(
      secondSweep.deferredUntilMs > nowMs,
      true,
      'subsequent sweeps should back off while the defer window is active',
    );
  },
);

test('DistributedTransactionCoordinator - supports recovery payloads', async (t) => {
  const coordinator = createTestTransactionCoordinator();
  coordinator.recover([
    {
      session_id: 's4',
      transaction_id: 'tx-s4-1',
      status: TRANSACTION_STATUS.PREPARED,
      transactionEpoch: 1,
      ...frozenTransactionDecision(1),
      participants: ['p1'],
      writeOperations: [{operationId: 'op-1'}],
      createdAt: 1,
    },
  ]);

  const tx = coordinator.getRecoveryObligation('tx-s4-1');
  t.equal(tx.transactionId, 'tx-s4-1');
  t.equal(tx.status, TRANSACTION_STATUS.PREPARED);
  t.same(tx.participants, ['p1']);
  t.equal(tx.writeOperations.length, 1);
  t.equal(tx.writeOperations[0].operationId, 'op-1');
  t.equal(coordinator.hasActiveTransaction('s4'), false);
});

test('DistributedTransactionCoordinator - prepare failure reports stage and participant',
  async (t) => {
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {},
      prepareParticipant: async (_sessionId, partitionId) => {
        if (partitionId === 'p2') {
          throw new Error('prepare failed');
        }
      },
      commitParticipant: async () => {},
      rollbackParticipant: async () => {},
    });

    await coordinator.begin('s5');
    await coordinator.enlistParticipants('s5', ['p1', 'p2']);
    const result = await coordinator.commit('s5');

    t.equal(result.success, false);
    t.equal(result.stage, TRANSACTION_STATUS.PREPARING);
    t.equal(result.failedParticipants.length, 1);
    t.equal(result.failedParticipants[0].partitionId, 'p2');
    t.equal(coordinator.hasActiveTransaction('s5'), false);
  });

test('DistributedTransactionCoordinator - emits persistence callbacks', async (t) => {
  const persistedTransactions = [];
  const persistedParticipants = [];
  const persistedWriteOperations = [];

  const coordinator = createTestTransactionCoordinator({
    beginParticipant: async () => {},
    prepareParticipant: async () => {},
    commitParticipant: async () => {},
    rollbackParticipant: async () => {},
    persistTransaction: async (record) => {
      persistedTransactions.push(record.status);
    },
    persistParticipant: async (record) => {
      persistedParticipants.push({
        partitionId: record.partitionId,
        status: record.status,
      });
    },
    persistWriteOperation: async (record) => {
      persistedWriteOperations.push({
        operationId: record.operationId,
        status: record.status,
      });
    },
  });

  await coordinator.begin('s6');
  await coordinator.enlistParticipants('s6', ['p1']);
  await coordinator.recordWriteOperation('s6', {
    operationId: 'op-1',
    statementType: 'UPDATE',
    partitionIds: ['p1'],
    idempotencyKey: 'idem-op-1',
    payloadHash: 'hash-op-1',
  });
  await coordinator.markWriteOperationResult('s6', 'op-1', {
    success: true,
    retryCount: 1,
  });
  await coordinator.commit('s6');

  t.ok(persistedTransactions.includes(TRANSACTION_STATUS.ACTIVE));
  t.equal(persistedTransactions.includes(TRANSACTION_STATUS.PREPARED), false);
  t.ok(persistedTransactions.includes(TRANSACTION_STATUS.COMMITTED));
  t.ok(persistedParticipants.some((entry) =>
    entry.partitionId === 'p1' && entry.status === 'COMMITTED'));
  t.equal(persistedWriteOperations.length, 0,
    'transactional write operations are tracked in memory without sql_write_operations persistence');
});

test('DistributedTransactionCoordinator - recovers from canonical system table rows',
  async (t) => {
    const coordinator = createTestTransactionCoordinator();
    coordinator.recoverFromSystemTables({
      transactions: [{
        transaction_id: 'tx-s7-1',
        session_id: 's7',
        status: TRANSACTION_STATUS.PREPARED,
        transaction_epoch: 1,
        ...frozenTransactionDecision(1),
        created_at: 1,
        updated_at: 2,
      }],
      participants: [{
        participant_id: 'tx-s7-1:p1',
        transaction_id: 'tx-s7-1',
        partition_id: 'p1',
        status: 'PREPARED',
        created_at: 1,
        updated_at: 2,
      }],
      writeOperations: [{
        operation_id: 'op-2',
        transaction_id: 'tx-s7-1',
        statement_type: 'DELETE',
        status: 'PENDING',
        idempotency_key: 'idem-op-2',
        payload_hash: 'hash-op-2',
        partition_ids: '["p1"]',
        retry_count: 0,
        created_at: 1,
        updated_at: 2,
      }],
    });

    const tx = coordinator.getRecoveryObligation('tx-s7-1');
    t.equal(tx.transactionId, 'tx-s7-1');
    t.same(tx.participants, ['p1']);
    t.equal(tx.writeOperations.length, 1);
    t.same(tx.writeOperations[0].partitionIds, ['p1']);
    t.equal(coordinator.hasActiveTransaction('s7'), false);
  });

test('DistributedTransactionCoordinator - uses injected workflow coordinator',
  async (t) => {
    const workflowCoordinator = new DurableWorkflowCoordinator();
    const coordinator = createTestTransactionCoordinator({
      workflowCoordinator,
      beginParticipant: async () => {},
      commitParticipant: async () => {},
      rollbackParticipant: async () => {},
      now: () => 1000,
    });

    await coordinator.begin('s8');
    await coordinator.enlistParticipants('s8', ['p1']);

    const workflow = workflowCoordinator.getWorkflowByOwnerKey('s8');
    t.ok(workflow, 'transaction state should be owned by the injected workflow coordinator');
    t.equal(workflow.transactionId, coordinator.getTransaction('s8').transactionId);
    t.ok(
      workflow.participants.has('p1'),
      'participant state should be persisted through the injected workflow coordinator',
    );
  });

// Superseded (PO-2, D7): only a recorded COMMIT decision resumes the commit
// lane; an undecided PREPARED row (or an expired live undecided PREPARED
// transaction encountered by the recovery sweep) rolls back after its deadline.
test('DistributedTransactionCoordinator - recovery replay resumes commit lane',
  async (t) => {
    const prepareCalls = [];
    const commitCalls = [];
    const rollbackCalls = [];
    const persistedStatuses = [];
    const coordinator = createTestTransactionCoordinator({
      now: () => 1000,
      prepareParticipant: async (sessionId, partitionId) => {
        prepareCalls.push(`${sessionId}:${partitionId}`);
      },
      commitParticipant: async (sessionId, partitionId) => {
        commitCalls.push(`${sessionId}:${partitionId}`);
      },
      rollbackParticipant: async (sessionId, partitionId) => {
        rollbackCalls.push(`${sessionId}:${partitionId}`);
      },
      persistTransaction: async (record) => {
        persistedStatuses.push(record.status);
      },
    });

    discoverWithAuthority(coordinator, {
      transactions: [
        {
          transaction_id: 'tx-recover-commit-1',
          ...recordedCommit('tx-recover-commit-1', ['p1', 'p2']),
          session_id: 'recover-commit-1',
          status: TRANSACTION_STATUS.PREPARED,
          transaction_epoch: 1,
          timeout_deadline: 100,
          participant_set_text: JSON.stringify([
            ['tx-recover-commit-1:p1', 'p1'],
            ['tx-recover-commit-1:p2', 'p2'],
          ]),
          ...frozenTransactionDecision(2),
          created_at: 1,
          updated_at: 1,
        },
        {
          transaction_id: 'tx-recover-undecided-prepared-1',
          session_id: 'recover-undecided-prepared-1',
          status: TRANSACTION_STATUS.PREPARED,
          transaction_epoch: 1,
          timeout_deadline: 100,
          participant_set_text: JSON.stringify([
            ['tx-recover-undecided-prepared-1:p1', 'p1'],
            ['tx-recover-undecided-prepared-1:p2', 'p2'],
          ]),
          ...frozenTransactionDecision(2),
          created_at: 1,
          updated_at: 1,
        },
      ],
      participants: [
        {
          participant_id: 'tx-recover-commit-1:p1',
          transaction_id: 'tx-recover-commit-1',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.PREPARED,
          prepared_digest: RECOVERY_PREPARE_EVIDENCE.preparedDigest,
          prepare_index: RECOVERY_PREPARE_EVIDENCE.prepareIndex,
          prepare_term: RECOVERY_PREPARE_EVIDENCE.prepareTerm,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-commit-1:p2',
          transaction_id: 'tx-recover-commit-1',
          partition_id: 'p2',
          status: TRANSACTION_STATUS.PREPARED,
          prepared_digest: RECOVERY_PREPARE_EVIDENCE.preparedDigest,
          prepare_index: RECOVERY_PREPARE_EVIDENCE.prepareIndex,
          prepare_term: RECOVERY_PREPARE_EVIDENCE.prepareTerm,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-undecided-prepared-1:p1',
          transaction_id: 'tx-recover-undecided-prepared-1',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.PREPARED,
          prepared_digest: RECOVERY_PREPARE_EVIDENCE.preparedDigest,
          prepare_index: RECOVERY_PREPARE_EVIDENCE.prepareIndex,
          prepare_term: RECOVERY_PREPARE_EVIDENCE.prepareTerm,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-undecided-prepared-1:p2',
          transaction_id: 'tx-recover-undecided-prepared-1',
          partition_id: 'p2',
          status: TRANSACTION_STATUS.PREPARED,
          prepared_digest: RECOVERY_PREPARE_EVIDENCE.preparedDigest,
          prepare_index: RECOVERY_PREPARE_EVIDENCE.prepareIndex,
          prepare_term: RECOVERY_PREPARE_EVIDENCE.prepareTerm,
          created_at: 1,
          updated_at: 1,
        },
      ],
    });

    const recovery = await coordinator.resumeRecoveredTransactions();
    t.equal(recovery.totalRecovered, 2);
    t.equal(recovery.resumed, 2);
    t.equal(recovery.failed, 0);
    t.same(prepareCalls, []);
    t.same(commitCalls.sort(), ['recover-commit-1:p1', 'recover-commit-1:p2']);
    t.same(rollbackCalls.sort(), [
      'recover-undecided-prepared-1:p1',
      'recover-undecided-prepared-1:p2',
    ]);
    t.ok(persistedStatuses.includes(TRANSACTION_STATUS.COMMITTED));
    t.ok(persistedStatuses.includes(TRANSACTION_STATUS.ROLLED_BACK));
    t.equal(coordinator.hasActiveTransaction('recover-commit-1'), false);
    t.equal(coordinator.hasActiveTransaction('recover-undecided-prepared-1'), false);

    // Live-owner sweep of an expired undecided PREPARED transaction rolls back
    // rather than constructing a new COMMIT decision after timeout.
    let liveNow = 1000;
    const liveCommits = [];
    const liveRollbacks = [];
    const liveDecisions = [];
    const liveCoordinator = createTestTransactionCoordinator({
      now: () => liveNow,
      transactionBudgetMs: 50,
      beginParticipant: async () => {},
      commitParticipant: async (sessionId, partitionId) => {
        liveCommits.push(`${sessionId}:${partitionId}`);
      },
      rollbackParticipant: async (sessionId, partitionId) => {
        liveRollbacks.push(`${sessionId}:${partitionId}`);
      },
      persistTransactionDecision: async (record) => {
        liveDecisions.push(record.decision);
      },
    });
    await liveCoordinator.begin('live-expired-prepared');
    await liveCoordinator.enlistParticipants('live-expired-prepared', ['p1']);
    const liveTx = liveCoordinator.workflowCoordinator.getWorkflowByOwnerKey(
      'live-expired-prepared',
    );
    await liveCoordinator.freezeParticipantSet(liveTx);
    liveTx.status = TRANSACTION_STATUS.PREPARED;
    liveTx.participants.get('p1').status = TRANSACTION_STATUS.PREPARED;
    liveTx.participants.get('p1').preparedDigest =
      RECOVERY_PREPARE_EVIDENCE.preparedDigest;
    liveNow = 2000;
    const liveSweep = await liveCoordinator.runRecoverySweep();
    t.equal(liveSweep.swept, 1);
    t.equal(liveSweep.resolved, 1);
    t.equal(liveSweep.results[0].sweepPath, 'ROLLBACK');
    t.equal(liveSweep.results[0].statusAfter, TRANSACTION_STATUS.ROLLED_BACK);
    t.same(liveCommits, []);
    t.same(liveRollbacks, ['live-expired-prepared:p1']);
    t.same(liveDecisions, ['ROLLBACK']);
    t.equal(liveCoordinator.hasActiveTransaction('live-expired-prepared'), false);
  });

// Superseded (TX1 seam D, S2; design 9.2 row
// distributed-transaction-coordinator :442-502): a two-phase commit miss is no
// longer assumed COMMITTED; the participant's durable outcome is read, and a
// COMMITTED outcome settles the participant.
test('DistributedTransactionCoordinator - recovery replay resolves ' +
  'participant commit misses by the participant outcome', async (t) => {
  const commitCalls = [];
  const retryDiagnostics = [];
  const outcomeReads = [];
  const coordinator = createTestTransactionCoordinator({
    onParticipantRetry: (diagnostic) => {
      retryDiagnostics.push(diagnostic);
    },
    resolveParticipantCommitOutcome: async (sessionId, partitionId) => {
      outcomeReads.push(`${sessionId}:${partitionId}`);
      return PARTICIPANT_COMMIT_OUTCOME.COMMITTED;
    },
    commitParticipant: async (sessionId, partitionId) => {
      commitCalls.push(`${sessionId}:${partitionId}`);
      if (partitionId === 'p1') {
        const error = new Error(QUERY_ERROR_MSG.NO_TRANSACTION_COMMIT);
        error.errorCode = QUERY_ERROR_CODE.NO_TRANSACTION;
        throw error;
      }
    },
  });

  discoverWithAuthority(coordinator, {
    transactions: [{
      transaction_id: 'tx-recover-idempotent-commit-1',
      ...recordedCommit('tx-recover-idempotent-commit-1', ['p1', 'p2']),
      session_id: 'recover-idempotent-commit-1',
      status: TRANSACTION_STATUS.COMMITTING,
      transaction_epoch: 1,
      timeout_deadline: 100,
      participant_set_text: JSON.stringify([
        ['tx-recover-idempotent-commit-1:p1', 'p1'],
        ['tx-recover-idempotent-commit-1:p2', 'p2'],
      ]),
      ...frozenTransactionDecision(2),
      created_at: 1,
      updated_at: 1,
    }],
    participants: [
      {
        participant_id: 'tx-recover-idempotent-commit-1:p1',
        transaction_id: 'tx-recover-idempotent-commit-1',
        partition_id: 'p1',
        status: TRANSACTION_STATUS.COMMITTING,
        created_at: 1,
        updated_at: 1,
      },
      {
        participant_id: 'tx-recover-idempotent-commit-1:p2',
        transaction_id: 'tx-recover-idempotent-commit-1',
        partition_id: 'p2',
        status: TRANSACTION_STATUS.ACTIVE,
        created_at: 1,
        updated_at: 1,
      },
    ],
  });

  const recovery = await coordinator.resumeRecoveredTransactions();

  t.equal(recovery.totalRecovered, 1);
  t.equal(recovery.resumed, 1);
  t.equal(recovery.failed, 0);
  t.equal(retryDiagnostics.length, 0,
    'a commit miss resolved COMMITTED is not retried');
  t.same(outcomeReads, ['recover-idempotent-commit-1:p1'],
    'the miss is resolved by one outcome read');
  t.same(commitCalls.sort(), [
    'recover-idempotent-commit-1:p1',
    'recover-idempotent-commit-1:p2',
  ]);
  t.equal(coordinator.hasActiveTransaction('recover-idempotent-commit-1'), false);
});

test('DistributedTransactionCoordinator - recovery replay only commits pending participants',
  async (t) => {
    const commitCalls = [];
    const coordinator = createTestTransactionCoordinator({
      commitParticipant: async (sessionId, partitionId) => {
        commitCalls.push(`${sessionId}:${partitionId}`);
      },
    });

    discoverWithAuthority(coordinator, {
      transactions: [{
        transaction_id: 'tx-recover-commit-2',
        ...recordedCommit('tx-recover-commit-2', ['p1', 'p2']),
        session_id: 'recover-commit-2',
        status: TRANSACTION_STATUS.COMMITTING,
        transaction_epoch: 1,
        timeout_deadline: 100,
        participant_set_text: JSON.stringify([
          ['tx-recover-commit-2:p1', 'p1'],
          ['tx-recover-commit-2:p2', 'p2'],
        ]),
        ...frozenTransactionDecision(2),
        created_at: 1,
        updated_at: 1,
      }],
      participants: [
        {
          participant_id: 'tx-recover-commit-2:p1',
          transaction_id: 'tx-recover-commit-2',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.COMMITTED,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-commit-2:p2',
          transaction_id: 'tx-recover-commit-2',
          partition_id: 'p2',
          status: TRANSACTION_STATUS.COMMITTING,
          created_at: 1,
          updated_at: 1,
        },
      ],
    });

    const recovery = await coordinator.resumeRecoveredTransactions();
    t.equal(recovery.totalRecovered, 1);
    t.equal(recovery.resumed, 1);
    t.equal(recovery.failed, 0);
    t.same(commitCalls.sort(), ['recover-commit-2:p1', 'recover-commit-2:p2']);
    t.equal(coordinator.hasActiveTransaction('recover-commit-2'), false);
  });

test('DistributedTransactionCoordinator - recovery replay rolls back preparing transactions',
  async (t) => {
    const commitCalls = [];
    const rollbackCalls = [];
    const coordinator = createTestTransactionCoordinator({
      now: () => 1000,
      commitParticipant: async (sessionId, partitionId) => {
        commitCalls.push(`${sessionId}:${partitionId}`);
      },
      rollbackParticipant: async (sessionId, partitionId) => {
        rollbackCalls.push(`${sessionId}:${partitionId}`);
      },
    });

    discoverWithAuthority(coordinator, {
      transactions: [{
        transaction_id: 'tx-recover-preparing-1',
        session_id: 'recover-preparing-1',
        status: TRANSACTION_STATUS.PREPARING,
        transaction_epoch: 1,
        timeout_deadline: 100,
        participant_set_text: JSON.stringify([
          ['tx-recover-preparing-1:p1', 'p1'],
          ['tx-recover-preparing-1:p2', 'p2'],
        ]),
        ...frozenTransactionDecision(2),
        created_at: 1,
        updated_at: 1,
      }],
      participants: [
        {
          participant_id: 'tx-recover-preparing-1:p1',
          transaction_id: 'tx-recover-preparing-1',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.PREPARING,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-preparing-1:p2',
          transaction_id: 'tx-recover-preparing-1',
          partition_id: 'p2',
          status: TRANSACTION_STATUS.ACTIVE,
          created_at: 1,
          updated_at: 1,
        },
      ],
    });

    const recovery = await coordinator.resumeRecoveredTransactions();
    t.equal(recovery.totalRecovered, 1);
    t.equal(recovery.resumed, 1);
    t.equal(recovery.failed, 0);
    t.same(commitCalls, []);
    t.same(rollbackCalls.sort(), ['recover-preparing-1:p1', 'recover-preparing-1:p2']);
    t.equal(coordinator.hasActiveTransaction('recover-preparing-1'), false);
  });

test('DistributedTransactionCoordinator - recovery replay resumes rollback lane',
  async (t) => {
    const rollbackCalls = [];
    const coordinator = createTestTransactionCoordinator({
      now: () => 1000,
      rollbackParticipant: async (sessionId, partitionId) => {
        rollbackCalls.push(`${sessionId}:${partitionId}`);
      },
    });

    discoverWithAuthority(coordinator, {
      transactions: [{
        transaction_id: 'tx-recover-rollback-1',
        session_id: 'recover-rollback-1',
        status: TRANSACTION_STATUS.ROLLING_BACK,
        transaction_epoch: 1,
        timeout_deadline: 100,
        participant_set_text: JSON.stringify([
          ['tx-recover-rollback-1:p1', 'p1'],
          ['tx-recover-rollback-1:p2', 'p2'],
        ]),
        ...OPEN_TRANSACTION_DECISION,
        created_at: 1,
        updated_at: 1,
      }],
      participants: [
        {
          participant_id: 'tx-recover-rollback-1:p1',
          transaction_id: 'tx-recover-rollback-1',
          partition_id: 'p1',
          status: TRANSACTION_STATUS.ACTIVE,
          created_at: 1,
          updated_at: 1,
        },
        {
          participant_id: 'tx-recover-rollback-1:p2',
          transaction_id: 'tx-recover-rollback-1',
          partition_id: 'p2',
          status: TRANSACTION_STATUS.ROLLED_BACK,
          created_at: 1,
          updated_at: 1,
        },
      ],
    });

    const recovery = await coordinator.resumeRecoveredTransactions();
    t.equal(recovery.totalRecovered, 1);
    t.equal(recovery.resumed, 1);
    t.equal(recovery.failed, 0);
    t.same(rollbackCalls.sort(), ['recover-rollback-1:p1', 'recover-rollback-1:p2']);
    t.equal(coordinator.hasActiveTransaction('recover-rollback-1'), false);
  });

// Superseded (TX1 owner decision 2026-10-10, design 11.2, seam F, S7):
// prepare-first for a single participant too; the ONE_PHASE_COMMIT fast path
// is retired.
test('DistributedTransactionCoordinator - freezes before prepare-first',
  async (t) => {
    const prepareCalls = [];
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {},
      prepareParticipant: async (sessionId, partitionId) => {
        prepareCalls.push(`${sessionId}:${partitionId}`);
      },
      commitParticipant: async () => {},
      resolveParticipantCommitOutcome: async () =>
        PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
    });

    await coordinator.begin('one-phase', {
      commitMode: COMMIT_MODE.TWO_PHASE_COMMIT,
    });
    await coordinator.enlistParticipants('one-phase', ['p1']);
    const result = await coordinator.commit('one-phase');

    t.equal(result.success, true);
    t.equal(result.commitMode, COMMIT_MODE.TWO_PHASE_COMMIT,
      'the coordinator selects prepare-first');
    t.same(prepareCalls, ['one-phase:p1'],
      'a single participant prepares before the decision');
    t.same(result.decisionTrace.map((entry) => entry.event), [
      'PARTICIPANT_SET_FROZEN',
      'COMMIT_MODE_SELECTED',
    ]);
  });

test('DistributedTransactionCoordinator - final second participant selects two phase',
  async (t) => {
    const prepareCalls = [];
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {},
      prepareParticipant: async (_sessionId, partitionId) => {
        prepareCalls.push(partitionId);
      },
      commitParticipant: async () => {},
      resolveParticipantCommitOutcome: async () =>
        PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
    });

    await coordinator.begin('two-phase');
    await coordinator.enlistParticipants('two-phase', ['p1']);
    await coordinator.enlistParticipants('two-phase', ['p2']);
    const result = await coordinator.commit('two-phase');

    t.equal(result.commitMode, COMMIT_MODE.TWO_PHASE_COMMIT);
    t.same(prepareCalls.sort(), ['p1', 'p2']);
  });

test('DistributedTransactionCoordinator - rejects enlistment after freeze',
  async (t) => {
    const participantBegins = [];
    let frozenEnlistResult;
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async (_sessionId, partitionId) => {
        participantBegins.push(partitionId);
      },
      commitParticipant: async () => {},
      persistTransaction: async (record) => {
        if (
          record.participantSetState === PARTICIPANT_SET_STATE.FROZEN &&
          !frozenEnlistResult
        ) {
          frozenEnlistResult = await coordinator.enlistParticipantsOwned(
            'frozen-enlist',
            ['p2'],
          );
        }
      },
    });

    await coordinator.begin('frozen-enlist');
    await coordinator.enlistParticipants('frozen-enlist', ['p1']);
    await coordinator.commit('frozen-enlist');

    t.equal(
      frozenEnlistResult.errorCode,
      QUERY_ERROR_CODE.TRANSACTION_PARTICIPANTS_FROZEN,
    );
    t.same(participantBegins, ['p1']);
  });

test('DistributedTransactionCoordinator - commit queues behind paused enlistment',
  async (t) => {
    let releaseBegin;
    const beginPaused = new Promise((resolve) => {
      releaseBegin = resolve;
    });
    let beginReached;
    const beginReachedPromise = new Promise((resolve) => {
      beginReached = resolve;
    });
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {
        beginReached();
        await beginPaused;
      },
      commitParticipant: async () => {},
    });

    await coordinator.begin('queued-freeze');
    const enlistPromise = coordinator.enlistParticipants(
      'queued-freeze',
      ['p1'],
    );
    await beginReachedPromise;
    const commitPromise = coordinator.commit('queued-freeze');
    t.equal(
      coordinator.getTransaction('queued-freeze').participantSetState,
      PARTICIPANT_SET_STATE.OPEN,
      'commit cannot freeze while participant begin is in flight',
    );
    releaseBegin();
    await enlistPromise;
    const commitResult = await commitPromise;

    t.same(commitResult.participants, ['p1']);
  });

// Superseded (TX1 design 11.2 and seams C', D): the single participant is
// prepared first, so its COMMIT follows a recorded COMMIT decision. A commit
// miss reads the participant's durable outcome: COMMITTED completes it; any
// other outcome leaves the decided transaction COMMITTING for recovery (a
// recorded COMMIT is never rolled back, and NOT_COMMITTED from a participant
// after it is an alarm, not a rollback).
test('DistributedTransactionCoordinator - single-participant commit miss',
  async (t) => {
    const buildCoordinator = (outcome) =>
      createTestTransactionCoordinator({
        participantRetryMaxRetries: 0,
        beginParticipant: async () => {},
        commitParticipant: async () => {
          const error = new Error(QUERY_ERROR_MSG.NO_TRANSACTION_COMMIT);
          error.errorCode = QUERY_ERROR_CODE.NO_TRANSACTION;
          throw error;
        },
        resolveParticipantCommitOutcome: async () => outcome,
      });

    const committed = buildCoordinator(PARTICIPANT_COMMIT_OUTCOME.COMMITTED);
    await committed.begin('one-phase-ack-lost');
    await committed.enlistParticipants('one-phase-ack-lost', ['p1']);
    t.equal((await committed.commit('one-phase-ack-lost')).success, true,
      'durable committed outcome closes commit-before-ack replay');

    const notCommitted = buildCoordinator(
      PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
    );
    await notCommitted.begin('one-phase-restart-before-delivery');
    await notCommitted.enlistParticipants(
      'one-phase-restart-before-delivery',
      ['p1'],
    );
    const notCommittedResult = await notCommitted.commit(
      'one-phase-restart-before-delivery',
    );
    t.equal(notCommittedResult.success, false);
    t.equal(notCommittedResult.deferred, true);
    t.equal(notCommittedResult.commitPointReached, true);
    t.equal(
      notCommitted.getTransaction('one-phase-restart-before-delivery').status,
      TRANSACTION_STATUS.COMMITTING,
    );

    const unknown = buildCoordinator(PARTICIPANT_COMMIT_OUTCOME.UNKNOWN);
    await unknown.begin('one-phase-unknown');
    await unknown.enlistParticipants('one-phase-unknown', ['p1']);
    const unknownResult = await unknown.commit('one-phase-unknown');
    t.equal(unknownResult.deferred, true);
    t.equal(
      unknown.getTransaction('one-phase-unknown').status,
      TRANSACTION_STATUS.COMMITTING,
    );
  });

test('DistributedTransactionCoordinator - recovery rejects incomplete frozen set',
  async (t) => {
    const coordinator = createTestTransactionCoordinator();
    t.throws(() => coordinator.recoverFromSystemTables({
      transactions: [{
        transaction_id: 'tx-incomplete-frozen',
        session_id: 'incomplete-frozen',
        status: TRANSACTION_STATUS.COMMITTING,
        transaction_mode: TRANSACTION_MODE.EXPLICIT,
        participant_set_state: PARTICIPANT_SET_STATE.FROZEN,
        commit_mode: COMMIT_MODE.TWO_PHASE_COMMIT,
        frozen_participant_count: 2,
        created_at: 1,
        updated_at: 1,
      }],
      participants: [{
        transaction_id: 'tx-incomplete-frozen',
        partition_id: 'p1',
        status: TRANSACTION_STATUS.COMMITTING,
      }],
    }), {
      message: QUERY_ERROR_MSG.TRANSACTION_RECOVERY_INCOMPLETE,
    });
  });

// Superseded (TX1 design 9.2 derivation 4): ONE_PHASE_COMMIT is retired with
// the fast path; a recovered legacy row naming it is refused as incomplete
// (its disposition is the cutover's L6 precondition), never installed.
const RETIRED_ONE_PHASE_COMMIT_MODE = 'ONE_PHASE_COMMIT';

test('DistributedTransactionCoordinator - recovery rejects a legacy 1PC row',
  async (t) => {
    const coordinator = createTestTransactionCoordinator();
    const payload = {
      transactions: [{
        transaction_id: 'tx-invalid-one-phase',
        session_id: 'invalid-one-phase',
        status: TRANSACTION_STATUS.COMMITTING,
        transaction_mode: TRANSACTION_MODE.EXPLICIT,
        participant_set_state: PARTICIPANT_SET_STATE.FROZEN,
        commit_mode: RETIRED_ONE_PHASE_COMMIT_MODE,
        frozen_participant_count: 2,
        created_at: 1,
        updated_at: 1,
      }],
      participants: ['p1', 'p2'].map((partitionId) => ({
        transaction_id: 'tx-invalid-one-phase',
        partition_id: partitionId,
        status: TRANSACTION_STATUS.COMMITTING,
      })),
    };

    t.throws(() => coordinator.recoverFromSystemTables(payload), {
      message: QUERY_ERROR_MSG.TRANSACTION_RECOVERY_INCOMPLETE,
    });
    t.equal(coordinator.hasActiveTransaction('invalid-one-phase'), false,
      'invalid recovery must not install a live transaction');
    t.throws(() => coordinator.recoverFromSystemTables(payload), {
      message: QUERY_ERROR_MSG.TRANSACTION_RECOVERY_INCOMPLETE,
    });
    t.equal(coordinator.hasActiveTransaction('invalid-one-phase'), false,
      'repeated recovery must reject the same poison state');
  });

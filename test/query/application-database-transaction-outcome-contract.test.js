/**
 * Generic Core witnesses and negative controls for the Application Database
 * transaction outcome contract (E1-E4, R28/R29 Core application independence).
 *
 * Covers Witnesses #1, #2, #3, #4, #9, #10, #12 and all associated negative
 * controls (forged provenance, earlier SQL failure, unresolved/commit-decided
 * rollback, ambiguous commit/autocommit, identity mismatch, topology leaks).
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON as RECOVERY_REASON,
  APPLICATION_DATABASE_ERROR_CODE as ERROR_CODE,
  APPLICATION_DATABASE_FAILURE_PROVENANCE as PROVENANCE,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME as TX_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT as TX_SETTLEMENT,
  ApplicationDatabaseError,
  recoverApplicationCallbackError,
} from '../../src/public-api.js';
import {PARTICIPANT_COMMIT_OUTCOME} from '../../src/constants/index.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE as TX_CODE,
  PARTICIPANT_TRANSACTION_REFUSAL_CAUSE as REFUSAL_CAUSE,
  PARTICIPANT_TRANSACTION_STATE as TX_STATE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {createBoundApplicationDatabaseRuntime} from
  '../../src/query/application-database.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from
  '../../src/query/query-constants.js';
import {
  TRANSACTION_SETTLEMENT_FIELD,
  TRANSACTION_SETTLEMENT_STATE,
  readTransactionSettlement,
} from '../../src/query/distributed/distributed-transaction-settlement-outcome.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {findTopologyLeaks} from
  '../../src/test-helpers/topology-leak-check.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createTestTransactionCoordinator} from
  '../test-helpers/transaction-coordinator-unit-fixture.js';
import {createSplitRetirementCluster} from
  './select-split-retirement-test-support.js';

const APP_ID = 'example-app';
const FAKE_NODE_ID = '6a6be293-dbd7-4a81-999d-1153f09d18e1';
const FAKE_PARTITION_ID = 'records-p99';
const FAKE_ADDRESS = `${FAKE_NODE_ID}/partition/${FAKE_PARTITION_ID}-r1`;
const FORBIDDEN_TOPOLOGY = Object.freeze([
  FAKE_NODE_ID,
  FAKE_PARTITION_ID,
  FAKE_ADDRESS,
]);
const RECORDS_DDL =
  'CREATE TABLE records (id INTEGER PRIMARY KEY, group_key TEXT, label TEXT)';

class DomainValidationError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'DomainValidationError';
    this.detail = detail;
  }
}

function createCore(handler = null) {
  const calls = [];
  let seq = 0;
  return {
    calls,
    async executeQuery(sql, params, options) {
      calls.push({sql, params, options});
      if (handler) return handler(sql, params, options, calls);
      if (sql === 'BEGIN') {
        seq += 1;
        return {success: true, transactionId: `tx-core-${seq}`};
      }
      return {success: true};
    },
  };
}

async function captureRejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

function assertCleanTopology(t, error, extraForbidden = []) {
  const forbiddenValues = [...FORBIDDEN_TOPOLOGY, ...extraForbidden];
  t.same(findTopologyLeaks(error, {forbiddenValues}), [], 'error leaks zero topology');
  if (typeof error?.toJSON === 'function') {
    t.same(findTopologyLeaks(error.toJSON(), {forbiddenValues}), [],
      'toJSON() leaks zero topology');
  }
}

function assertRecovery(t, error, expected) {
  const recovery = recoverApplicationCallbackError(error);
  t.equal(Object.getPrototypeOf(recovery), null, 'recovery has null prototype');
  t.equal(Object.isFrozen(recovery), true, 'recovery is frozen');
  t.equal(recovery.recovered, expected.recovered);
  if (expected.recovered) {
    t.ok(Object.is(recovery.error, expected.error), 'recovers exact thrown value');
  } else if (expected.reason) {
    t.equal(recovery.reason, expected.reason);
  }
  return recovery;
}

function assertRolledBackEnvelope(t, error, expectedCode, expectedProvenance) {
  t.ok(error instanceof ApplicationDatabaseError, 'throws ApplicationDatabaseError');
  t.equal(Object.isFrozen(error), true, 'envelope is frozen');
  if (expectedCode) t.equal(error.code, expectedCode);
  if (expectedProvenance) t.equal(error.provenance, expectedProvenance);
  t.equal(error.transactionOutcome, TX_OUTCOME.NOT_COMMITTED);
  t.equal(error.transactionSettlement, TX_SETTLEMENT.ROLLED_BACK);
  t.equal(error.storageRetrySafe, true);
  t.equal(error.rollbackError, null);
}

function assertUnknownEnvelope(t, error, label = '') {
  t.ok(error instanceof ApplicationDatabaseError, label);
  t.equal(error.transactionOutcome, TX_OUTCOME.UNKNOWN, label);
  t.equal(error.transactionSettlement, TX_SETTLEMENT.UNRESOLVED, label);
  t.equal(error.storageRetrySafe, false, label);
  t.equal(error.deferred, false, label);
  t.equal(error.retryAfterMs, null, label);
}

function makeRecordsCluster(initialRows = []) {
  return createSplitRetirementCluster({
    tables: [{
      name: 'records',
      primaryKey: ['id'],
      ddl: RECORDS_DDL,
      version: 1,
      partitions: [{partitionId: 'records-p1', start: null, end: null, rows: initialRows}],
    }],
  });
}

function settlementPayload(outcome, settlement, storageRetrySafe) {
  return {
    [TRANSACTION_SETTLEMENT_FIELD]: Object.freeze({outcome, settlement, storageRetrySafe}),
  };
}

test('Public API barrel exports exact transaction outcome contract enums and helper', (t) => {
  t.equal(typeof ApplicationDatabaseError, 'function');
  t.equal(typeof recoverApplicationCallbackError, 'function');
  t.same(PROVENANCE, {
    APPLICATION_CALLBACK: 'application_callback',
    SQL_STATEMENT: 'sql_statement',
    TRANSACTION_ADMISSION: 'transaction_admission',
    INFRASTRUCTURE_AUTHORITY: 'infrastructure_authority',
    ROLLBACK_FAILURE: 'rollback_failure',
    AMBIGUOUS_OUTCOME: 'ambiguous_outcome',
  });
  t.same(TX_OUTCOME, {
    NOT_COMMITTED: 'not_committed',
    COMMITTED: 'committed',
    UNKNOWN: 'unknown',
  });
  t.same(TX_SETTLEMENT, {
    NOT_STARTED: 'not_started',
    ROLLED_BACK: 'rolled_back',
    ABORT_DECIDED_CLEANUP_PENDING: 'abort_decided_cleanup_pending',
    COMMITTED: 'committed',
    UNRESOLVED: 'unresolved',
  });
  t.same(RECOVERY_REASON, {
    NOT_CORE_ERROR: 'not_core_error',
    NOT_CALLBACK_FAILURE: 'not_callback_failure',
    ROLLBACK_NOT_COMPLETED: 'rollback_not_completed',
    UNRESOLVED_ROLLBACK_FAILURE: 'unresolved_rollback_failure',
  });
  t.end();
});

test('Witness #1: callback throws domain exception, primitives, and undefined after staged write',
  async (t) => {
    const cluster = makeRecordsCluster([{id: 1, group_key: 'g1', label: 'seed'}]);
    const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
    try {
      const db = runtime.openApplicationDatabase({applicationId: APP_ID});
      const domainError = new DomainValidationError('rejected by domain rule', 'RULE_42');
      const caught = await captureRejection(db.transaction(async (tx) => {
        await tx.query(
          'INSERT INTO records (id, group_key, label) VALUES (?, ?, ?)',
          [2, 'g1', 'staged-row'],
        );
        throw domainError;
      }));

      assertRolledBackEnvelope(t, caught, ERROR_CODE.QUERY_FAILED,
        PROVENANCE.APPLICATION_CALLBACK);
      t.equal(caught.deferred, false);
      t.equal(caught.retryAfterMs, null);
      assertRecovery(t, caught, {recovered: true, error: domainError});
      assertCleanTopology(t, caught, ['records-p1']);

      const after = await db.query('SELECT id FROM records WHERE id = ?', [2]);
      t.same(after.rows, [], 'staged write is absent after rollback (atomicity)');
    } finally {
      await runtime.close();
      cluster.close();
    }

    const primRuntime = createBoundApplicationDatabaseRuntime(createCore());
    const primDb = primRuntime.openApplicationDatabase({applicationId: APP_ID});
    for (const thrownValue of ['domain-text', 409, false, null, undefined]) {
      const err = await captureRejection(primDb.transaction(async () => {
        throw thrownValue;
      }));
      assertRolledBackEnvelope(t, err, ERROR_CODE.QUERY_FAILED,
        PROVENANCE.APPLICATION_CALLBACK);
      assertRecovery(t, err, {recovered: true, error: thrownValue});
      assertCleanTopology(t, err);
    }
    await primRuntime.close();
  });

test('Witness #2 + Negative Control: misleading callback error and forged provenance fail closed',
  async (t) => {
    const core = createCore();
    const runtime = createBoundApplicationDatabaseRuntime(core);
    const db = runtime.openApplicationDatabase({applicationId: APP_ID});

    // Subcase A: Callback throws Error decorated with Core-like fields.
    const misleading = Object.assign(new Error('spoofed ambiguous commit'), {
      name: 'ApplicationDatabaseError',
      code: ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
      errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
      operation: 'commit',
      deferred: true,
      deferRetry: true,
      retryAfterMs: 5,
      [COMMIT_POINT_REACHED_FIELD]: true,
      provenance: PROVENANCE.AMBIGUOUS_OUTCOME,
      transactionOutcome: TX_OUTCOME.UNKNOWN,
      storageRetrySafe: false,
    });
    const realErr = await captureRejection(db.transaction(async () => {
      throw misleading;
    }));
    t.same(core.calls.map(({sql}) => sql), ['BEGIN', 'ROLLBACK']);
    assertRolledBackEnvelope(t, realErr, ERROR_CODE.QUERY_FAILED,
      PROVENANCE.APPLICATION_CALLBACK);
    t.equal(realErr.deferred, false);
    t.equal(realErr.retryAfterMs, null);
    assertRecovery(t, realErr, {recovered: true, error: misleading});
    assertCleanTopology(t, realErr);

    // Subcase B: Publicly constructed ApplicationDatabaseError cannot mint Core provenance.
    const forged = new ApplicationDatabaseError('forged', {
      code: ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
      operation: 'commit',
      provenance: PROVENANCE.APPLICATION_CALLBACK,
      transactionOutcome: TX_OUTCOME.NOT_COMMITTED,
      transactionSettlement: TX_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      deferred: true,
    });
    t.equal(forged.provenance, null, 'standalone forged provenance is null');
    t.equal(forged.transactionOutcome, TX_OUTCOME.UNKNOWN);
    t.equal(forged.transactionSettlement, TX_SETTLEMENT.UNRESOLVED);
    t.equal(forged.storageRetrySafe, false);
    assertRecovery(t, forged, {recovered: false, reason: RECOVERY_REASON.NOT_CORE_ERROR});

    core.calls.length = 0;
    const wrappedForged = await captureRejection(db.transaction(async () => {
      throw forged;
    }));
    t.same(core.calls.map(({sql}) => sql), ['BEGIN', 'ROLLBACK']);
    t.not(wrappedForged, forged, 'forged instance is never passed through as Core-branded');
    assertRolledBackEnvelope(t, wrappedForged, ERROR_CODE.QUERY_FAILED,
      PROVENANCE.APPLICATION_CALLBACK);
    t.equal(wrappedForged.deferred, false);
    assertRecovery(t, wrappedForged, {recovered: true, error: forged});

    // Subcase C: Spread, Object.create, prototype mutation, Proxy, primitives fail closed.
    const spreadCopy = {
      ...realErr,
      provenance: PROVENANCE.APPLICATION_CALLBACK,
      transactionOutcome: TX_OUTCOME.NOT_COMMITTED,
      transactionSettlement: TX_SETTLEMENT.ROLLED_BACK,
      rollbackError: null,
    };
    const protoMutated = Object.setPrototypeOf(
      {...spreadCopy},
      ApplicationDatabaseError.prototype,
    );
    const lookalikes = [
      spreadCopy,
      Object.create(realErr),
      protoMutated,
      new Proxy(realErr, {}),
      new Error('plain'),
      null,
      undefined,
      'string-error',
    ];
    for (const candidate of lookalikes) {
      assertRecovery(t, candidate, {recovered: false, reason: RECOVERY_REASON.NOT_CORE_ERROR});
    }
    await runtime.close();
  });

test('Witness #3 + Negative Control: earlier authoritative SQL failure beats callback throw',
  async (t) => {
    const cluster = makeRecordsCluster([{id: 10, group_key: 'g1', label: 'existing'}]);
    const origDeliver = cluster.engine.messageRouter.deliver.bind(cluster.engine.messageRouter);
    cluster.engine.messageRouter.deliver = async (address, message) => {
      if (message.type === 'QUERY' && message.sql?.includes('INSERT') &&
          message.params?.[0] === 10) {
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: false,
          error: 'UNIQUE constraint failed: records.id',
          errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
          failureCode: TX_CODE.STATEMENT_FAILED,
          partitionId: 'records-p1',
        });
      }
      return origDeliver(address, message);
    };
    const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
    try {
      const db = runtime.openApplicationDatabase({applicationId: APP_ID});
      const caught = await captureRejection(db.transaction(async (tx) => {
        await tx.query(
          'INSERT INTO records (id, group_key, label) VALUES (?, ?, ?)',
          [20, 'g1', 'staged-before-conflict'],
        );
        try {
          await tx.query(
            'INSERT INTO records (id, group_key, label) VALUES (?, ?, ?)',
            [10, 'g1', 'duplicate-pk'],
          );
        } catch (_sqlFailure) {
          throw new DomainValidationError('callback replacement error', 'E2');
        }
      }));

      assertRolledBackEnvelope(t, caught, QUERY_ERROR_CODE.WRITE_CONFLICT);
      t.not(caught.provenance, PROVENANCE.APPLICATION_CALLBACK);
      t.ok(
        [PROVENANCE.SQL_STATEMENT, PROVENANCE.INFRASTRUCTURE_AUTHORITY]
          .includes(caught.provenance),
        `authoritative provenance preserved (${caught.provenance})`,
      );
      assertRecovery(t, caught, {recovered: false, reason: RECOVERY_REASON.NOT_CALLBACK_FAILURE});
      assertCleanTopology(t, caught, ['records-p1']);

      const verify = await db.query('SELECT id FROM records WHERE id = ?', [20]);
      t.same(verify.rows, [], 'earlier staged write rolled back cleanly');
    } finally {
      await runtime.close();
      cluster.close();
    }
  });

test('Witness #4 + Negative Control: unresolved rollback and COMMIT-decided rollback fail closed',
  async (t) => {
    // Subcase A: Callback throws and ROLLBACK fails without durable abort.
    const unresolvedCore = createCore(async (sql) => {
      if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w4-a'};
      if (sql === 'ROLLBACK') {
        return {
          success: false,
          error: `rollback failed on ${FAKE_ADDRESS}`,
          errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
        };
      }
      return {success: true};
    });
    const runtimeA = createBoundApplicationDatabaseRuntime(unresolvedCore);
    const dbA = runtimeA.openApplicationDatabase({applicationId: APP_ID});
    const cbErr = Object.assign(new DomainValidationError('callback aborted', 'CB_4'), {
      deferred: true,
      retryAfterMs: 15,
    });
    const errA = await captureRejection(dbA.transaction(async () => {
      throw cbErr;
    }));
    assertUnknownEnvelope(t, errA, 'unresolved callback rollback');
    t.ok(errA.cause !== null && errA.cause !== undefined, 'original failure retained in cause');
    t.ok(errA.rollbackError instanceof ApplicationDatabaseError, 'rollbackError retained');
    assertRecovery(t, errA, {
      recovered: false,
      reason: RECOVERY_REASON.UNRESOLVED_ROLLBACK_FAILURE,
    });
    assertCleanTopology(t, errA);
    await runtimeA.close();

    // Subcase B: Primary SQL failure with deferred/retryAfterMs + unresolved rollback clears both.
    const sqlUnresolvedCore = createCore(async (sql) => {
      if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w4-b'};
      if (sql === 'SELECT conflict') {
        return {
          success: false,
          error: 'transient conflict',
          errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
          deferred: true,
          retryAfterMs: 11,
        };
      }
      if (sql === 'ROLLBACK') {
        return {
          success: false,
          error: 'rollback transport error',
          errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
        };
      }
      return {success: true};
    });
    const runtimeB = createBoundApplicationDatabaseRuntime(sqlUnresolvedCore);
    const dbB = runtimeB.openApplicationDatabase({applicationId: APP_ID});
    const errB = await captureRejection(dbB.transaction(async (tx) => {
      await tx.query('SELECT conflict');
    }));
    t.equal(errB.code, QUERY_ERROR_CODE.WRITE_CONFLICT);
    assertUnknownEnvelope(t, errB, 'unresolved SQL rollback clears deferred/retryAfterMs');
    t.ok(errB.rollbackError instanceof ApplicationDatabaseError);
    assertRecovery(t, errB, {recovered: false});
    assertCleanTopology(t, errB);
    await runtimeB.close();

    // Subcase C: ROLLBACK encounters TRANSACTION_COMMIT_DECIDED.
    const commitDecidedCore = createCore(async (sql) => {
      if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w4-c'};
      if (sql === 'ROLLBACK') {
        return {
          success: false,
          error: 'Transaction already decided COMMIT',
          errorCode: QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED,
          ...settlementPayload(
            PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
            TRANSACTION_SETTLEMENT_STATE.COMMITTED,
            false,
          ),
        };
      }
      return {success: true};
    });
    const runtimeC = createBoundApplicationDatabaseRuntime(commitDecidedCore);
    const dbC = runtimeC.openApplicationDatabase({applicationId: APP_ID});
    const errC = await captureRejection(dbC.transaction(async () => {
      throw new DomainValidationError('abort after commit decided', 'CB_C');
    }));
    t.equal(errC.transactionOutcome, TX_OUTCOME.COMMITTED);
    t.equal(errC.transactionSettlement, TX_SETTLEMENT.COMMITTED);
    t.equal(errC.storageRetrySafe, false);
    t.equal(errC.deferred, false);
    t.equal(errC.retryAfterMs, null);
    t.ok(errC.rollbackError instanceof ApplicationDatabaseError);
    assertRecovery(t, errC, {recovered: false});
    assertCleanTopology(t, errC);
    await runtimeC.close();
  });

test('Witness #9 + Negative Control: ambiguous COMMIT and multi-partition autocommit stay unknown',
  async (t) => {
    const commitCases = [
      {
        label: 'commitPointReached true with deferred retry',
        answer: {
          success: false,
          error: `commit answer lost at ${FAKE_ADDRESS}`,
          errorCode: QUERY_ERROR_CODE.TIMEOUT,
          stage: 'COMMITTING',
          deferred: true,
          retryAfterMs: 25,
          [COMMIT_POINT_REACHED_FIELD]: true,
        },
      },
      {
        label: 'TRANSACTION_DECISION_IN_DOUBT with deferred true',
        answer: {
          success: false,
          error: 'Transaction decision is in doubt',
          errorCode: QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
          stage: 'PREPARING',
          deferred: true,
          retryAfterMs: 30,
        },
      },
      {
        label: 'thrown transport error during COMMIT',
        throwError: Object.assign(new Error(`connection closed to ${FAKE_ADDRESS}`), {
          code: 'TRANSPORT_LOST',
          partitionId: FAKE_PARTITION_ID,
          participantNodeId: FAKE_NODE_ID,
          participantAddress: FAKE_ADDRESS,
        }),
      },
    ];

    for (const entry of commitCases) {
      const core = createCore(async (sql) => {
        if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w9'};
        if (sql === 'COMMIT') {
          if (entry.throwError) throw entry.throwError;
          return entry.answer;
        }
        return {success: true};
      });
      const runtime = createBoundApplicationDatabaseRuntime(core);
      const db = runtime.openApplicationDatabase({applicationId: APP_ID});
      const err = await captureRejection(db.transaction(async (tx) => {
        await tx.query('INSERT INTO records (id) VALUES (1)');
      }));

      t.same(core.calls.map(({sql}) => sql),
        ['BEGIN', 'INSERT INTO records (id) VALUES (1)', 'COMMIT'],
        `${entry.label}: never issues ROLLBACK after COMMIT`);
      t.equal(err.code, ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN, entry.label);
      t.equal(err.provenance, PROVENANCE.AMBIGUOUS_OUTCOME, entry.label);
      assertUnknownEnvelope(t, err, entry.label);
      assertRecovery(t, err, {recovered: false, reason: RECOVERY_REASON.NOT_CALLBACK_FAILURE});
      assertCleanTopology(t, err);
      await runtime.close();
    }

    // Multi-partition autocommit db.query() with commitPointReached or IN_DOUBT + deferred: true.
    const autocommitCases = [
      {
        success: false,
        errorCode: QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
        error: `decision in doubt on ${FAKE_PARTITION_ID}`,
        deferred: true,
        retryAfterMs: 40,
      },
      {
        success: false,
        errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
        error: `participant commit timeout on ${FAKE_ADDRESS}`,
        deferred: true,
        retryAfterMs: 20,
        [COMMIT_POINT_REACHED_FIELD]: true,
      },
      {
        success: false,
        errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
        error: 'write outcome unknown',
        deferred: true,
        participantFailures: [{
          partitionId: FAKE_PARTITION_ID,
          failureCode: 'partition_write_outcome_unknown',
        }],
      },
    ];
    for (const answer of autocommitCases) {
      const runtime = createBoundApplicationDatabaseRuntime(createCore(async () => answer));
      const db = runtime.openApplicationDatabase({applicationId: APP_ID});
      const err = await captureRejection(
        db.query('UPDATE records SET label = ? WHERE group_key = ?', ['v2', 'g1']),
      );
      t.equal(err.code, ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN);
      t.equal(err.provenance, PROVENANCE.AMBIGUOUS_OUTCOME);
      assertUnknownEnvelope(t, err, 'autocommit unknown');
      assertCleanTopology(t, err);
      await runtime.close();
    }
  });

test('Witness #10: COMMIT definitively refused before commit point rolls back atomically',
  async (t) => {
    const cluster = makeRecordsCluster([{id: 1, group_key: 'g1', label: 'v0'}]);
    const partition = cluster.partitions.get('records-p1');
    const origHandleTx = partition.handleTransactionMessage.bind(partition);
    partition.handleTransactionMessage = async (payload) => {
      if (payload.operation === QUERY_OPERATION.PREPARE) {
        partition.participantTransactionSessions.delete(payload.transactionId);
        return {
          success: false,
          operation: QUERY_OPERATION.PREPARE,
          partitionId: partition.partitionId,
          transactionId: payload.transactionId,
          participantId: payload.participantId,
          durable: true,
          state: TX_STATE.REFUSED,
          outcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
          failureCode: TX_CODE.PREPARE_REFUSED,
          refusalCause: REFUSAL_CAUSE.CONFLICT,
          error: `Participant transaction request refused: ${TX_CODE.PREPARE_REFUSED}`,
        };
      }
      return origHandleTx(payload);
    };
    const runtime = createBoundApplicationDatabaseRuntime(cluster.engine);
    try {
      const db = runtime.openApplicationDatabase({applicationId: APP_ID});
      const err = await captureRejection(db.transaction(async (tx) => {
        await tx.query(
          'INSERT INTO records (id, group_key, label) VALUES (?, ?, ?)',
          [55, 'g1', 'pre-commit-refused'],
        );
      }));

      assertRolledBackEnvelope(t, err);
      t.not(err.code, ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN,
        'definite pre-commit refusal is NOT TRANSACTION_OUTCOME_UNKNOWN');
      t.not(err.provenance, PROVENANCE.APPLICATION_CALLBACK);
      assertRecovery(t, err, {recovered: false, reason: RECOVERY_REASON.NOT_CALLBACK_FAILURE});
      assertCleanTopology(t, err, ['records-p1']);

      const after = await db.query('SELECT id FROM records WHERE id = ?', [55]);
      t.same(after.rows, [], 'staged write is absent after pre-commit refusal');
    } finally {
      await runtime.close();
      cluster.close();
    }
  });

test('Witness #12: unawaited and concurrent callback statements fail deterministically on drain',
  async (t) => {
    // Subcase A: Callback fires unawaited failing statement and returns normally.
    const coreA = createCore(async (sql) => {
      if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w12-a'};
      if (sql === 'INSERT bad') {
        return {
          success: false,
          error: 'conflict on bad insert',
          errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
        };
      }
      return {success: true};
    });
    const runtimeA = createBoundApplicationDatabaseRuntime(coreA);
    const dbA = runtimeA.openApplicationDatabase({applicationId: APP_ID});
    const errA = await captureRejection(dbA.transaction((tx) => {
      void tx.query('INSERT bad').catch(() => undefined);
      return 'returned-normally';
    }));
    t.same(coreA.calls.map(({sql}) => sql), ['BEGIN', 'INSERT bad', 'ROLLBACK']);
    assertRolledBackEnvelope(t, errA, QUERY_ERROR_CODE.WRITE_CONFLICT);
    t.not(errA.provenance, PROVENANCE.APPLICATION_CALLBACK);
    assertRecovery(t, errA, {recovered: false, reason: RECOVERY_REASON.NOT_CALLBACK_FAILURE});
    assertCleanTopology(t, errA);
    await runtimeA.close();

    // Subcase B: In-flight slow failing SQL + queued second SQL while callback throws E_cb.
    let markSlowEntered;
    const slowEntered = new Promise((resolve) => {
      markSlowEntered = resolve;
    });
    let releaseSlow;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    const coreB = createCore(async (sql) => {
      if (sql === 'BEGIN') return {success: true, transactionId: 'tx-w12-b'};
      if (sql === 'INSERT slow_bad') {
        markSlowEntered();
        await slowGate;
        return {
          success: false,
          error: 'authoritative in-flight SQL failure',
          errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
        };
      }
      return {success: true};
    });
    const runtimeB = createBoundApplicationDatabaseRuntime(coreB);
    const dbB = runtimeB.openApplicationDatabase({applicationId: APP_ID});
    const txPromise = dbB.transaction(async (tx) => {
      void tx.query('INSERT slow_bad').catch(() => undefined);
      void tx.query('INSERT queued_never_sent').catch(() => undefined);
      await slowEntered;
      throw new DomainValidationError('callback threw while SQL in flight', 'E_CB');
    });
    await slowEntered;
    await new Promise((resolve) => setImmediate(resolve));
    releaseSlow();
    const errB = await captureRejection(txPromise);

    t.same(
      coreB.calls.map(({sql}) => sql),
      ['BEGIN', 'INSERT slow_bad', 'ROLLBACK'],
      'in-flight SQL drained, queued SQL never sent to SqlCore, rollback executed',
    );
    assertRolledBackEnvelope(t, errB, QUERY_ERROR_CODE.WRITE_CONFLICT);
    t.not(errB.provenance, PROVENANCE.APPLICATION_CALLBACK);
    assertRecovery(t, errB, {recovered: false, reason: RECOVERY_REASON.NOT_CALLBACK_FAILURE});
    assertCleanTopology(t, errB);
    await runtimeB.close();
  });

test('Negative Control: expectedTransactionId identity discipline and topology sanitization',
  async (t) => {
    // Part 1: ApplicationDatabase passes expectedTransactionId on statements, COMMIT, and ROLLBACK.
    const core = createCore();
    const runtime = createBoundApplicationDatabaseRuntime(core);
    const db = runtime.openApplicationDatabase({applicationId: APP_ID});
    await db.transaction(async (tx) => {
      await tx.query('SELECT one');
    });
    await captureRejection(db.transaction(async (tx) => {
      await tx.query('SELECT two');
      throw new DomainValidationError('rollback check', 'RB_ID');
    }));
    t.same(
      core.calls.map(({sql, options}) => [sql, options.expectedTransactionId ?? null]),
      [
        ['BEGIN', null],
        ['SELECT one', 'tx-core-1'],
        ['COMMIT', 'tx-core-1'],
        ['BEGIN', null],
        ['SELECT two', 'tx-core-2'],
        ['ROLLBACK', 'tx-core-2'],
      ],
      'COMMIT and ROLLBACK carry exact expectedTransactionId from BEGIN',
    );
    await runtime.close();

    // Part 2: Stale/mismatched expectedTransactionId fails closed without touching live tx.
    const coordinator = createTestTransactionCoordinator({
      beginParticipant: async () => {},
      commitParticipant: async () => {},
      rollbackParticipant: async () => {},
    });
    const sessionId = 'session-identity-reuse';
    const begun = await coordinator.begin(sessionId);
    await coordinator.enlistParticipants(sessionId, ['p1']);
    const staleCommit = await coordinator.commit(sessionId, {
      expectedTransactionId: 'tx-stale-from-earlier-owner',
    });
    const staleRollback = await coordinator.rollback(sessionId, {
      expectedTransactionId: 'tx-stale-from-earlier-owner',
    });
    for (const staleRes of [staleCommit, staleRollback]) {
      t.equal(staleRes.success, false);
      t.equal(staleRes.errorCode, QUERY_ERROR_CODE.NO_TRANSACTION);
      const settlement = readTransactionSettlement(staleRes);
      t.ok(settlement, 'stale identity refusal carries explicit settlement');
      t.equal(settlement.outcome, PARTICIPANT_COMMIT_OUTCOME.UNKNOWN);
      t.equal(settlement.settlement, TRANSACTION_SETTLEMENT_STATE.UNRESOLVED);
      t.equal(settlement.storageRetrySafe, false);
    }
    t.equal(coordinator.hasActiveTransaction(sessionId), true,
      'live transaction on session remains untouched');
    t.equal(coordinator.getTransaction(sessionId).transactionId, begun.transactionId);
    const liveCommit = await coordinator.commit(sessionId, {
      expectedTransactionId: begun.transactionId,
    });
    t.equal(liveCommit.success, true, 'live transaction still commits cleanly');

    // Part 3: Engine errors with fake partitionId/nodeId/address sanitize across error & toJSON().
    const leakyCore = createCore(async (sql) => {
      if (sql === 'SELECT thrown_leak') {
        throw Object.assign(
          new Error(
            `participant failure partitionId=${FAKE_PARTITION_ID} ` +
            `nodeId=${FAKE_NODE_ID} address=${FAKE_ADDRESS}`,
          ),
          {
            code: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
            partitionId: FAKE_PARTITION_ID,
            nodeId: FAKE_NODE_ID,
            address: FAKE_ADDRESS,
          },
        );
      }
      if (sql === 'SELECT returned_leak') {
        return {
          success: false,
          errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
          error: `failed on ${FAKE_ADDRESS} ` +
            `(nodeId=${FAKE_NODE_ID}, partitionId=${FAKE_PARTITION_ID})`,
          partitionId: FAKE_PARTITION_ID,
          nodeId: FAKE_NODE_ID,
          address: FAKE_ADDRESS,
        };
      }
      return {success: true, transactionId: 'tx-leak-1'};
    });
    const leakRuntime = createBoundApplicationDatabaseRuntime(leakyCore);
    const leakDb = leakRuntime.openApplicationDatabase({applicationId: APP_ID});
    assertCleanTopology(t, await captureRejection(leakDb.query('SELECT thrown_leak')));
    assertCleanTopology(t, await captureRejection(leakDb.query('SELECT returned_leak')));
    await leakRuntime.close();
  });

test('Witness #2 Adversarial Controls (B1, B2, NB1): Object.prototype pollution, ' +
  'Proxy-in-prototype callback throw, and runtime-unavailable retry suppression', async (t) => {
  // B1: Object.prototype pollution never mints provenance, settlement, or callback recovery.
  const closedRuntime = createBoundApplicationDatabaseRuntime(createCore());
  const closedDb = closedRuntime.openApplicationDatabase({applicationId: APP_ID});
  await closedRuntime.close();

  const ambigCore = createCore(async (sql) => {
    if (sql === 'BEGIN') return {success: true, transactionId: 'tx-b1-ambig'};
    if (sql === 'COMMIT') {
      return {success: false, errorCode: 'COMMIT_FAILED', error: 'commit answer lost'};
    }
    return {success: true};
  });
  const ambigRuntime = createBoundApplicationDatabaseRuntime(ambigCore);
  const ambigDb = ambigRuntime.openApplicationDatabase({applicationId: APP_ID});

  const pollutedProps = Object.entries({
    provenance: PROVENANCE.APPLICATION_CALLBACK,
    transactionOutcome: TX_OUTCOME.NOT_COMMITTED,
    transactionSettlement: TX_SETTLEMENT.ROLLED_BACK,
    storageRetrySafe: true,
    hasCallbackException: true,
    callbackException: 'FORGED_SECRET',
  });
  let closedErr;
  let closedRec;
  let ambigErr;
  let ambigRec;
  try {
    for (const [key, value] of pollutedProps) {
      // eslint-disable-next-line no-extend-native -- adversarial prototype-pollution fixture
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        writable: true,
        enumerable: false,
        value,
      });
    }
    closedErr = await captureRejection(closedDb.query('SELECT 1'));
    closedRec = recoverApplicationCallbackError(closedErr);
    ambigErr = await captureRejection(ambigDb.transaction(async () => 1));
    ambigRec = recoverApplicationCallbackError(ambigErr);
  } finally {
    for (const [key] of pollutedProps) {
      Reflect.deleteProperty(Object.prototype, key);
    }
    await ambigRuntime.close();
  }

  t.ok(closedErr instanceof ApplicationDatabaseError);
  t.equal(closedErr.code, ERROR_CODE.RUNTIME_STOPPED);
  t.not(closedErr.provenance, PROVENANCE.APPLICATION_CALLBACK);
  t.equal(closedErr.transactionSettlement, TX_SETTLEMENT.NOT_STARTED);
  t.equal(closedErr.storageRetrySafe, false);
  t.equal(closedRec.recovered, false);
  t.not(closedRec.error, 'FORGED_SECRET');

  t.ok(ambigErr instanceof ApplicationDatabaseError);
  t.equal(ambigErr.code, ERROR_CODE.TRANSACTION_OUTCOME_UNKNOWN);
  t.equal(ambigErr.provenance, PROVENANCE.AMBIGUOUS_OUTCOME);
  assertUnknownEnvelope(t, ambigErr, 'B1 ambiguous commit under prototype pollution');
  t.equal(ambigRec.recovered, false);
  t.not(ambigRec.error, 'FORGED_SECRET');

  // B2: Proxy in callback error prototype chain never escapes as raw trap error.
  const proxyCore = createCore();
  const proxyRuntime = createBoundApplicationDatabaseRuntime(proxyCore);
  const proxyDb = proxyRuntime.openApplicationDatabase({applicationId: APP_ID});
  const hostileProto = new Proxy(Error.prototype, {
    getPrototypeOf() {
      throw new Error('TRAP_ESCAPED');
    },
  });
  const proxyChainThrown = Object.create(hostileProto);
  const proxyCaught = await captureRejection(proxyDb.transaction(async () => {
    throw proxyChainThrown;
  }));
  t.same(proxyCore.calls.map(({sql}) => sql), ['BEGIN', 'ROLLBACK']);
  assertRolledBackEnvelope(t, proxyCaught, ERROR_CODE.QUERY_FAILED,
    PROVENANCE.APPLICATION_CALLBACK);
  t.not(proxyCaught.message, 'TRAP_ESCAPED');
  t.equal(proxyCaught.deferred, false);
  t.equal(proxyCaught.retryAfterMs, null);
  assertRecovery(t, proxyCaught, {recovered: true, error: proxyChainThrown});
  await proxyRuntime.close();

  // NB1: SQL_CORE_UNAVAILABLE / runtime-unavailable clears deferred and retryAfterMs.
  for (const unavailableCode of [
    ERROR_CODE.SQL_CORE_UNAVAILABLE,
    ERROR_CODE.RUNTIME_STOPPED,
  ]) {
    const unavailRuntime = createBoundApplicationDatabaseRuntime(createCore(async () => ({
      success: false,
      errorCode: unavailableCode,
      error: 'runtime core unavailable',
      deferred: true,
      retryAfterMs: 25,
    })));
    const unavailDb = unavailRuntime.openApplicationDatabase({applicationId: APP_ID});
    const unavailErr = await captureRejection(unavailDb.query('SELECT 1'));
    t.ok(unavailErr instanceof ApplicationDatabaseError);
    t.equal(unavailErr.code, unavailableCode);
    t.equal(unavailErr.storageRetrySafe, false);
    t.equal(unavailErr.deferred, false);
    t.equal(unavailErr.retryAfterMs, null);
    assertCleanTopology(t, unavailErr);
    await unavailRuntime.close();
  }

  // Already-rolled-back NO_TRANSACTION + SETTLEMENT_ROLLED_BACK settles cleanly;
  // NO_TRANSACTION + SETTLEMENT_UNRESOLVED fails closed with rollbackError.
  const alreadyRolledBackErr = new Error('callback abort after server rollback');
  const alreadyRbRuntime = createBoundApplicationDatabaseRuntime(createCore(async (sql) => {
    if (sql === 'BEGIN') return {success: true, transactionId: 'tx-already-rb'};
    if (sql === 'ROLLBACK') {
      return {
        success: false,
        errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
        error: 'No active transaction to rollback',
        transactionId: 'tx-already-rb',
        commitPointReached: false,
        transactionSettlement: {
          outcome: 'NOT_COMMITTED',
          settlement: 'rolled_back',
          storageRetrySafe: true,
        },
      };
    }
    return {success: true, rows: []};
  }));
  const alreadyRbDb = alreadyRbRuntime.openApplicationDatabase({applicationId: APP_ID});
  const alreadyRbCaught = await captureRejection(alreadyRbDb.transaction(async () => {
    throw alreadyRolledBackErr;
  }));
  t.equal(alreadyRbCaught.provenance, PROVENANCE.APPLICATION_CALLBACK);
  t.equal(alreadyRbCaught.transactionSettlement, TX_SETTLEMENT.ROLLED_BACK);
  t.equal(alreadyRbCaught.storageRetrySafe, true);
  t.equal(alreadyRbCaught.rollbackError, null);
  assertRecovery(t, alreadyRbCaught, {recovered: true, error: alreadyRolledBackErr});
  await alreadyRbRuntime.close();

  const unresolvedNoTxRuntime = createBoundApplicationDatabaseRuntime(createCore(async (sql) => {
    if (sql === 'BEGIN') return {success: true, transactionId: 'tx-unres-rb'};
    if (sql === 'ROLLBACK') {
      return {
        success: false,
        errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
        error: 'No active transaction to rollback',
        transactionSettlement: {
          outcome: 'UNKNOWN',
          settlement: 'unresolved',
          storageRetrySafe: false,
        },
      };
    }
    return {success: true, rows: []};
  }));
  const unresolvedNoTxDb = unresolvedNoTxRuntime.openApplicationDatabase({applicationId: APP_ID});
  const unresolvedNoTxCaught = await captureRejection(unresolvedNoTxDb.transaction(async () => {
    throw alreadyRolledBackErr;
  }));
  t.equal(unresolvedNoTxCaught.provenance, PROVENANCE.ROLLBACK_FAILURE);
  t.equal(unresolvedNoTxCaught.transactionSettlement, TX_SETTLEMENT.UNRESOLVED);
  t.equal(unresolvedNoTxCaught.storageRetrySafe, false);
  t.ok(unresolvedNoTxCaught.rollbackError instanceof ApplicationDatabaseError);
  assertRecovery(t, unresolvedNoTxCaught, {recovered: false});
  await unresolvedNoTxRuntime.close();
});

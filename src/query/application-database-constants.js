import {TRANSACTION_SETTLEMENT_STATE} from
  './distributed/distributed-transaction-settlement-outcome.js';

const APPLICATION_DATABASE_ERROR_CODE = Object.freeze({
  APPLICATION_ID_REQUIRED: 'APPLICATION_ID_REQUIRED',
  DIAGNOSTIC_STATEMENT_RESERVED: 'DIAGNOSTIC_STATEMENT_RESERVED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  QUERY_FAILED: 'QUERY_FAILED',
  RUNTIME_ACTIVE: 'RUNTIME_ACTIVE',
  RUNTIME_NOT_STARTED: 'RUNTIME_NOT_STARTED',
  RUNTIME_START_FAILED: 'RUNTIME_START_FAILED',
  RUNTIME_STOPPED: 'RUNTIME_STOPPED',
  RUNTIME_STOP_TIMEOUT: 'RUNTIME_STOP_TIMEOUT',
  SQL_CORE_UNAVAILABLE: 'SQL_CORE_UNAVAILABLE',
  TRANSACTION_CLOSED: 'TRANSACTION_CLOSED',
  TRANSACTION_CONTROL_RESERVED: 'TRANSACTION_CONTROL_RESERVED',
  TRANSACTION_NESTED: 'TRANSACTION_NESTED',
  TRANSACTION_OUTCOME_UNKNOWN: 'TRANSACTION_OUTCOME_UNKNOWN',
});

const APPLICATION_DATABASE_ERROR_MSG = Object.freeze({
  APPLICATION_ID_REQUIRED: 'applicationId must be a non-empty primitive string',
  CALLBACK_REQUIRED: 'transaction callback must be a function',
  DIAGNOSTIC_STATEMENT_RESERVED:
    'EXPLAIN DISTRIBUTED is an operator diagnostic, not an application statement',
  INVALID_CONFIGURATION:
    'configuration must contain only supported own data values',
  INVALID_PARAMS: 'params must be a dense array of supported SQL bind values',
  INVALID_QUERY: 'sql must be a non-empty primitive string',
  QUERY_FAILED: 'Application database query failed',
  RUNTIME_ACTIVE: 'An embedded Lagrange runtime already owns this process',
  RUNTIME_NOT_STARTED: 'Embedded Lagrange runtime has not started',
  RUNTIME_START_FAILED: 'Embedded Lagrange runtime failed to start',
  RUNTIME_STOPPED: 'Embedded Lagrange runtime is stopped',
  RUNTIME_STOP_TIMEOUT: 'Embedded Lagrange runtime stop timed out',
  SQL_CORE_UNAVAILABLE: 'Canonical SqlCore is unavailable',
  TRANSACTION_CLOSED: 'Application database transaction is closed',
  TRANSACTION_CONTROL_RESERVED:
    'Transaction-control SQL is reserved for transaction(callback)',
  TRANSACTION_NESTED: 'Nested application database transactions are not supported',
  TRANSACTION_OUTCOME_UNKNOWN: 'the transaction\'s outcome is unknown; ' +
    'some changes may have been committed',
});

const APPLICATION_DATABASE_LIMIT = Object.freeze({
  APPLICATION_ID_LENGTH: 128,
  PARAMETER_COUNT: 32766,
  SQL_LENGTH: 1024 * 1024,
  STRING_BIND_LENGTH: 16 * 1024 * 1024,
  BYTE_BIND_LENGTH: 64 * 1024 * 1024,
  // ends-on: the embedded runtime finishes shutting down
  STOP_TIMEOUT_MS: 30000,
});

const APPLICATION_DATABASE_TRANSACTION_STATE = Object.freeze({
  CLOSED: 'closed',
  COMMITTING: 'committing',
  DRAINING: 'draining',
  OPEN: 'open',
  ROLLING_BACK: 'rolling_back',
});

const APPLICATION_DATABASE_GENERATION_STATE = Object.freeze({
  ACTIVE: 'active',
  CLOSED: 'closed',
  DRAINING: 'draining',
});

const APPLICATION_DATABASE_FAILURE_PROVENANCE = Object.freeze({
  APPLICATION_CALLBACK: 'application_callback',
  SQL_STATEMENT: 'sql_statement',
  TRANSACTION_ADMISSION: 'transaction_admission',
  INFRASTRUCTURE_AUTHORITY: 'infrastructure_authority',
  ROLLBACK_FAILURE: 'rollback_failure',
  AMBIGUOUS_OUTCOME: 'ambiguous_outcome',
});

const APPLICATION_DATABASE_TRANSACTION_OUTCOME = Object.freeze({
  NOT_COMMITTED: 'not_committed',
  COMMITTED: 'committed',
  UNKNOWN: 'unknown',
});

const APPLICATION_DATABASE_TRANSACTION_SETTLEMENT = TRANSACTION_SETTLEMENT_STATE;

const APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON = Object.freeze({
  NOT_CORE_ERROR: 'not_core_error',
  NOT_CALLBACK_FAILURE: 'not_callback_failure',
  ROLLBACK_NOT_COMPLETED: 'rollback_not_completed',
  UNRESOLVED_ROLLBACK_FAILURE: 'unresolved_rollback_failure',
});

export {
  APPLICATION_DATABASE_CALLBACK_RECOVERY_REASON,
  APPLICATION_DATABASE_ERROR_CODE,
  APPLICATION_DATABASE_ERROR_MSG,
  APPLICATION_DATABASE_FAILURE_PROVENANCE,
  APPLICATION_DATABASE_GENERATION_STATE,
  APPLICATION_DATABASE_LIMIT,
  APPLICATION_DATABASE_TRANSACTION_OUTCOME,
  APPLICATION_DATABASE_TRANSACTION_SETTLEMENT,
  APPLICATION_DATABASE_TRANSACTION_STATE,
};

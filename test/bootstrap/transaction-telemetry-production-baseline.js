/**
 * What production did in the transaction-path telemetry probe's scenarios
 * (test/bootstrap/transaction-telemetry-production-scenarios.js), measured
 * at the base named below (quest transaction-path-telemetry-export,
 * sealed constraint production-unchanged). This file is the one copy of
 * these values: the production-defaults probe, the guard's witnesses and
 * every test that pins one of these transactions' mutation sequence or
 * per-purpose counts read them from here, so a later change that alters them
 * supersedes this one file.
 *
 * RECOVERED_COMMIT restores a transaction from rows and drives its recorded
 * COMMIT; its answer is the replay summary. Base: the integrated OLTP
 * performance candidate tree (T-D no ACTIVE participant row + Lever 1
 * coordinator-row propagation stop + PO-2 PREPARE evidence carried only in
 * the decision record) stacked on bench/control-20261128
 * (53c81321910aa69230f4de377776673dc63dd8e1). Measured with the scenarios
 * module across two identical runs and emitted by
 * lab/perf-stack/fixture/emit-production-baseline.mjs.
 * promiseCreations counts the promises the scenario causes (async resources
 * triggered from its root). The per-purpose counts are those of
 * COMMIT_ONE_WRITE; the other scenarios end in FAILED participant rows,
 * whose purposes the base inferred from status where the export takes the
 * purpose its stage hands (ruling D8, telemetry only), so they pin no
 * purposes.
 */

// {tableName, operation, status, participantSetState, decision, rowCount}
function mutations(rows) {
  return Object.freeze(rows.map(([tableName, operation, status, participantSetState, decision,
    rowCount]) => Object.freeze({tableName, operation, status, participantSetState, decision,
    rowCount})));
}

// The fields of each answer a client reads: {success, operation, stage, errorCode}.
function answers(rows) {
  return Object.freeze(rows.map(([success, operation, stage, errorCode]) =>
    Object.freeze({success, operation, stage, errorCode})));
}

function scenario(values) {
  return Object.freeze({...values, deliveries: Object.freeze(values.deliveries),
    armedHostPrimitives: Object.freeze(values.armedHostPrimitives),
    metricsTags: Object.freeze(values.metricsTags)});
}

const TRANSACTION_TELEMETRY_PRODUCTION_BASELINE = Object.freeze({
  baseCommit: '53c81321910aa69230f4de377776673dc63dd8e1',
  scenarios: Object.freeze({
    COMMIT_ONE_WRITE: scenario({
      gatewayMutations: mutations([
        ['sql_transactions', 'insert', 'ACTIVE', null, null, null],
        ['sql_transactions', 'update', null, 'OPEN', null, null],
        ['sql_write_operations', 'upsert', 'SUCCEEDED', null, null, null],
        ['sql_transactions', 'update', 'PREPARING', 'FROZEN', null, null],
        ['sql_transactions', 'update', 'PREPARED', null, null, null],
        ['sql_transactions', 'update', 'COMMITTING', null, 'COMMIT', null],
        ['sql_transaction_participants', 'upsert', 'COMMITTED', null, null, null],
        ['sql_transactions', 'update', 'COMMITTED', null, null, null],
      ]),
      // type|operation|statement verb|partition of each router delivery, in order.
      deliveries: [
        'TRANSACTION|BEGIN||p1',
        'QUERY||INSERT|p1',
        'TRANSACTION|PREPARE||p1',
        'TRANSACTION|COMMIT||p1',
      ],
      answers: answers([
        [true, 'BEGIN_TRANSACTION', null, null],
        [true, 'INSERT', null, null],
        [true, 'COMMIT', null, null],
      ]),
      // Host timers armed through the globals or node:timers, in order.
      armedHostPrimitives: [],
      promiseCreations: 355,
      asyncHookCreations: 0,
      metricsTags: [],
      // The decision trace of the last answer that carries one, without timestamps.
      decisionTrace: Object.freeze([
        Object.freeze({sequence: 1, event: 'PARTICIPANT_SET_FROZEN', participantCount: 1}),
        Object.freeze({sequence: 2, event: 'COMMIT_MODE_SELECTED', participantCount: 1,
          commitMode: 'TWO_PHASE_COMMIT'}),
      ]),
      submissionCountByPurpose: Object.freeze({
        registration: 1,
        participantAdmission: 1,
        statementOutcome: 1,
        manifestFreeze: 1,
        preparing: 1,
        decisionAndCommitting: 1,
        settlement: 2,
      }),
    }),
    ROLLBACK_ONE_WRITE: scenario({
      gatewayMutations: mutations([
        ['sql_transactions', 'insert', 'ACTIVE', null, null, null],
        ['sql_transactions', 'update', null, 'OPEN', null, null],
        ['sql_write_operations', 'upsert', 'SUCCEEDED', null, null, null],
        ['sql_transactions', 'update', null, 'FROZEN', null, null],
        ['sql_transactions', 'update', 'ROLLING_BACK', null, 'ROLLBACK', null],
        ['sql_transaction_participants', 'upsert', 'ROLLED_BACK', null, null, null],
        ['sql_transactions', 'update', 'ROLLED_BACK', null, null, null],
      ]),
      // type|operation|statement verb|partition of each router delivery, in order.
      deliveries: [
        'TRANSACTION|BEGIN||p1',
        'QUERY||INSERT|p1',
        'TRANSACTION|ROLLBACK||p1',
      ],
      answers: answers([
        [true, 'BEGIN_TRANSACTION', null, null],
        [true, 'INSERT', null, null],
        [true, 'ROLLBACK', null, null],
      ]),
      // Host timers armed through the globals or node:timers, in order.
      armedHostPrimitives: [],
      promiseCreations: 288,
      asyncHookCreations: 0,
      metricsTags: [],
      decisionTrace: null,
    }),
    REFUSED_PREPARE: scenario({
      gatewayMutations: mutations([
        ['sql_transactions', 'insert', 'ACTIVE', null, null, null],
        ['sql_transactions', 'update', null, 'OPEN', null, null],
        ['sql_write_operations', 'upsert', 'SUCCEEDED', null, null, null],
        ['sql_transactions', 'update', 'PREPARING', 'FROZEN', null, null],
        ['sql_transaction_participants', 'upsert', 'FAILED', null, null, null],
        ['sql_transactions', 'update', 'ROLLING_BACK', null, 'ROLLBACK', null],
        ['sql_transaction_participants', 'upsert', 'ROLLED_BACK', null, null, null],
        ['sql_transactions', 'update', 'ROLLED_BACK', null, null, null],
      ]),
      // type|operation|statement verb|partition of each router delivery, in order.
      deliveries: [
        'TRANSACTION|BEGIN||p1',
        'QUERY||INSERT|p1',
        'TRANSACTION|PREPARE||p1',
        'TRANSACTION|ROLLBACK||p1',
      ],
      answers: answers([
        [true, 'BEGIN_TRANSACTION', null, null],
        [true, 'INSERT', null, null],
        [false, 'COMMIT', 'PREPARING', 'TRANSACTION_CONFLICT'],
      ]),
      // Host timers armed through the globals or node:timers, in order.
      armedHostPrimitives: [],
      promiseCreations: 345,
      asyncHookCreations: 0,
      metricsTags: [],
      decisionTrace: null,
    }),
    ROLLBACK_FANOUT_FAILED_THEN_COMMIT: scenario({
      gatewayMutations: mutations([
        ['sql_transactions', 'insert', 'ACTIVE', null, null, null],
        ['sql_transactions', 'update', null, 'OPEN', null, null],
        ['sql_write_operations', 'upsert', 'SUCCEEDED', null, null, null],
        ['sql_transactions', 'update', null, 'FROZEN', null, null],
        ['sql_transactions', 'update', 'ROLLING_BACK', null, 'ROLLBACK', null],
        ['sql_transaction_participants', 'upsert', 'FAILED', null, null, null],
        ['sql_transaction_participants', 'upsert', 'ROLLED_BACK', null, null, null],
        ['sql_transactions', 'update', 'ROLLED_BACK', null, null, null],
      ]),
      // type|operation|statement verb|partition of each router delivery, in order.
      deliveries: [
        'TRANSACTION|BEGIN||p1',
        'QUERY||INSERT|p1',
        'TRANSACTION|ROLLBACK||p1',
        'TRANSACTION|ROLLBACK||p1',
      ],
      answers: answers([
        [true, 'BEGIN_TRANSACTION', null, null],
        [true, 'INSERT', null, null],
        [false, 'ROLLBACK', null, 'DISTRIBUTED_PARTICIPANT_FAILURE'],
        [false, 'COMMIT', 'ROLLED_BACK', 'DISTRIBUTED_PARTICIPANT_FAILURE'],
      ]),
      // Host timers armed through the globals or node:timers, in order.
      armedHostPrimitives: [],
      promiseCreations: 371,
      asyncHookCreations: 0,
      metricsTags: [],
      decisionTrace: null,
    }),
    RECOVERED_COMMIT: scenario({
      gatewayMutations: mutations([
        ['sql_transactions', 'update', 'COMMITTING', null, null, null],
        ['sql_transaction_participants', 'upsert', 'COMMITTED', null, null, null],
        ['sql_transactions', 'update', 'COMMITTED', null, null, null],
      ]),
      // type|operation|statement verb|partition of each router delivery, in order.
      deliveries: [
        'TRANSACTION|COMMIT||p1',
      ],
      answers: answers([
        [true, 'COMMIT', 'COMMITTED', null],
      ]),
      // Host timers armed through the globals or node:timers, in order.
      armedHostPrimitives: [],
      promiseCreations: 125,
      asyncHookCreations: 0,
      metricsTags: [],
      decisionTrace: null,
    }),
  }),
});

export {TRANSACTION_TELEMETRY_PRODUCTION_BASELINE};

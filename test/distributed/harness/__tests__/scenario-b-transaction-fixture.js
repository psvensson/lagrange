import {createTransactionTelemetryAnswerBuilder, parseTransactionTelemetryCursor} from
  '../../../../src/admin/admin-transaction-telemetry-answer.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  noteTransactionRestored,
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from '../../../../src/query/distributed/distributed-transaction-telemetry.js';
import {TRANSACTION_OPERATION_KIND} from
  '../../../../src/diagnostics/transaction-telemetry-collection.js';
import {createParticipantRequestTelemetryStore} from
  '../../../../src/query/query-executor-delivery-telemetry.js';
import {COMMITTED_SERVER_OUTCOME} from '../raw-observation-transaction-telemetry-join.js';
import {recordTelemetryHistogram} from '../../../../src/diagnostics/telemetry-histogram.js';

function increment(store, histogram, count) {
  for (let i = 0; i < count; i += 1) recordTelemetryHistogram(histogram, 1);
  store.observationCount += count;
}

// Persistent stores keep both section epochs and the completion ring stable across reads.
export function transactionFixture(nodeId) {
  const coordinator = {
    transactionTelemetry: createCoordinatorTelemetryStore(),
    transactionsBySession: new Map(),
    ...distributedTransactionTelemetryReadMethods,
  };
  const delivery = createParticipantRequestTelemetryStore();
  const build = createTransactionTelemetryAnswerBuilder({nodeId, bootIncarnation: 1});
  const sqlQueryEngine = {
    transactionCoordinator: coordinator,
    queryExecutor: {participantRequestTelemetry: delivery},
  };
  let sequence = 0;
  function complete(i) {
    const tx = {
      sessionId: `sess-${nodeId}`,
      transactionId: `tx-${nodeId}-${i}`,
      transactionEpoch: 1,
    };
    tx.telemetry = createTransactionTelemetry(
      coordinator, tx.transactionId, tx.sessionId, tx.transactionEpoch,
    );
    coordinator.transactionsBySession.set(tx.sessionId, tx);
    const op = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.READ);
    startTransactionOperation(coordinator, tx.sessionId, op);
    settleTransactionOperation(coordinator, tx.sessionId, op);
    finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
  }
  function advance(reads, writes, recoveries, through) {
    increment(delivery, delivery.byOperation.QUERY_READ, reads);
    increment(delivery, delivery.byOperation.QUERY_WRITE, writes);
    const store = coordinator.transactionTelemetry;
    increment(store, store.runByKind.RECOVERY, recoveries);
    while (sequence < through) complete(++sequence);
  }
  function answer(url) {
    const cursor = parseTransactionTelemetryCursor(Object.fromEntries(new URL(url).searchParams));
    const page = build({sqlQueryEngine, cursor}).answer;
    // Force a second page through the same protocol as a size-limited admin answer.
    const samples = page.sections.coordinator.samples;
    if (cursor.sinceSequence > 0 && samples.entries.length > 2) {
      samples.entries = samples.entries.slice(0, 2);
      samples.nextSinceSequence = samples.entries.at(-1).completionSequence;
      samples.moreFollows = true;
    }
    return page;
  }
  advance(2, 1, 0, 10);
  function restore(id) {
    const tx = {transactionId: id, sessionId: id, transactionEpoch: 1};
    noteTransactionRestored(tx);
    finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
  }
  return {advance, answer, restore};
}

export function observeSqlPhases(product, transactions, events, drift) {
  let phase = 'setup';
  return new Proxy(product.createPgClient, {
    apply(factory, receiver, args) {
      const client = Reflect.apply(factory, receiver, args);
      const query = client.query.bind(client);
      client.query = async (sql, params) => {
        const result = await query(sql, params);
        if (phase === 'setup' && /SELECT scenario_b_(?:v2_)?evaluate_risk_decision/i.test(sql)) {
          phase = 'load';
          transactions.advance(7, 4, 1, 13);
          events.push(phase);
        }
        if (phase === 'load' && /FROM account_events ORDER BY/i.test(sql)) {
          phase = 'verification';
          transactions.advance(100, 20, 5, 15);
          events.push(phase);
          if (drift) result.rows.pop();
        }
        return result;
      };
      return client;
    },
  });
}

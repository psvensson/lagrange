/**
 * The bound of GET /api/admin/diagnostics/transactions (quest
 * transaction-path-telemetry-export), like the sibling diagnostics routes'
 * bounds in admin-diagnostics-payload-bounds.test.js, enforced by the
 * builder: an answer never exceeds TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES
 * (8 MiB). Every ring is filled to its worst case with production-shaped
 * partition ids (tbl-<uuid>-p<n>): 512 samples of 64 operations (one COMMIT
 * with its six sub-phases), 16384 participant request records and 128
 * transactions completed without a sample. A full ring is then read in
 * several answers, each under the bound, following samples.nextSinceSequence
 * while samples.moreFollows, through the route and through
 * collectTransactionTelemetry, with no sample lost or duplicated; a ring
 * wrap between two pages is reported as dropped; one maximal sample (all
 * 16384 requests joined) fits one answer; and a without-sample ring that
 * holds every request is included in every page.
 */
import {test} from '../../src/test-helpers/tap.js';
import {AdminWebSocketAPI} from '../../src/admin/admin-websocket-api.js';
import {ADMIN_ROUTE} from '../../src/admin/admin-constants.js';
import {createTransactionTelemetryAnswerBuilder} from
  '../../src/admin/admin-transaction-telemetry-answer.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {readTelemetryClockMs} from '../../src/diagnostics/telemetry-histogram.js';
import {
  PARTICIPANT_REQUESTS_STATE,
  TRANSACTION_OPERATION_KIND,
  TRANSACTION_SUB_PHASE,
  TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES,
  TRANSACTION_TELEMETRY_IDENTIFIER_MAX_BYTES,
  TRANSACTION_TELEMETRY_NODE_STATE,
  collectTransactionTelemetry,
  validateTransactionTelemetryAnswer,
} from '../../src/diagnostics/transaction-telemetry-collection.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  noteTransactionRestored,
  noteTransactionSubPhase,
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from '../../src/query/distributed/distributed-transaction-telemetry.js';
import {
  begin,
  createParticipantRequestTelemetryStore,
  noteSubmission,
  settle,
} from '../../src/query/query-executor-delivery-telemetry.js';
import {QUERY_OPERATION} from '../../src/query/query-constants.js';

ConfigurationManager.getInstance().initialize();
LoggingService.getInstance().initialize({level: 'error'});

const NODE_ID = '00000000-0000-4000-8000-000000000001';
const BOOT_INCARNATION = 1;
const SAMPLE_RING_CAPACITY = 512;
const OPERATIONS_PER_SAMPLE = 64;
const REQUEST_RING_CAPACITY = 16384;
const REQUESTS_PER_SAMPLE = REQUEST_RING_CAPACITY / SAMPLE_RING_CAPACITY;
const WITHOUT_SAMPLE_CAPACITY = 128;
const WRAP_DROPPED = 10;
const COLLECTION_DEADLINE_MS = 60_000;
const DUPLICATE_RESTORE_COUNT = 2;
const EMBEDDED_CALLER_SESSION_ID_CHARS = 70_000;
const SHORT_SAMPLE_OPERATIONS = 2;
// Production partition ids: tbl-<table uuid>-p<n>.
const TABLE_PARTITION_PREFIX = 'tbl-6f1c2a9e-3b8d-4c7e-9a51-0d2e4f6b8c13-p';
const LONGEST_PRODUCTION_PARTITION_ID =
  'tbl-6f1c2a9e-3b8d-4c7e-9a51-0d2e4f6b8c13_p_1a2b3c4d_right';
const HTTP_OK = 200;
const KIND = TRANSACTION_OPERATION_KIND;
const COMMIT_PHASES = Object.freeze([TRANSACTION_SUB_PHASE.FREEZE,
  TRANSACTION_SUB_PHASE.PREPARE_FANOUT, TRANSACTION_SUB_PHASE.PREPARED_STATUS,
  TRANSACTION_SUB_PHASE.DECISION, TRANSACTION_SUB_PHASE.COMMIT_FANOUT,
  TRANSACTION_SUB_PHASE.SETTLEMENT]);

function sessionIdOf(index) {
  return `pgwire-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function transactionIdOf(index) {
  return index.toString(16).padStart(32, '0');
}

function createNode() {
  return {
    transactionCoordinator: {transactionTelemetry: createCoordinatorTelemetryStore(),
      transactionsBySession: new Map(), ...distributedTransactionTelemetryReadMethods},
    queryExecutor: {participantRequestTelemetry: createParticipantRequestTelemetryStore()},
    next: 1,
  };
}

// BEGIN, then writes and reads in turn, then COMMIT.
function kindOf(step, operations) {
  if (step === 0) return KIND.BEGIN;
  if (step === operations - 1) return KIND.COMMIT;
  return step % 2 === 1 ? KIND.WRITE : KIND.READ;
}

function runOperation(coordinator, tx, kind) {
  const operation = queueTransactionOperation(coordinator, kind);
  startTransactionOperation(coordinator, tx.sessionId, operation);
  if (kind === KIND.COMMIT) {
    for (const phase of COMMIT_PHASES) {
      noteTransactionSubPhase(coordinator, tx, phase, readTelemetryClockMs());
    }
    finalizeTransactionTelemetry(coordinator, tx, 'COMMITTED');
  }
  settleTransactionOperation(coordinator, tx.sessionId, operation);
}

function deliverRequests(node, transactionId, count, partitionId = null) {
  for (let index = 0; index < count; index += 1) {
    const target = partitionId ?? `${TABLE_PARTITION_PREFIX}${1 + (index % 4)}`;
    const record = begin(target, index % 2 === 0);
    noteSubmission(record, {type: QUERY_OPERATION.TRANSACTION,
      operation: QUERY_OPERATION.PREPARE, transactionId});
    settle(node.queryExecutor, record, {success: true});
  }
}

// Completed sampled transactions through the telemetry's own recording paths.
function completeSamples(node, {count, operations = OPERATIONS_PER_SAMPLE, requests = 0,
  transactionId = null, sessionId = null, partitionId = null}) {
  const coordinator = node.transactionCoordinator;
  for (let made = 0; made < count; made += 1) {
    const index = node.next++;
    const tx = {sessionId: sessionId ?? sessionIdOf(index),
      transactionId: transactionId ?? transactionIdOf(index),
      participants: new Map([['p1', {}]])};
    tx.telemetry = createTransactionTelemetry(coordinator, tx.transactionId, tx.sessionId, index);
    coordinator.transactionsBySession.set(tx.sessionId, tx);
    for (let step = 0; step < operations; step += 1) {
      runOperation(coordinator, tx, kindOf(step, operations));
      if (step === 1) deliverRequests(node, tx.transactionId, requests, partitionId);
    }
    coordinator.transactionsBySession.delete(tx.sessionId);
  }
}

// Restored transactions completed without a sample, as recovery restores them.
function completeRestored(node, {count, requests = 0, transactionId = null,
  sessionIdPrefix = null, partitionId = null}) {
  for (let made = 0; made < count; made += 1) {
    const index = node.next++;
    const sessionId = sessionIdPrefix === null ?
      sessionIdOf(index) : `${sessionIdPrefix}${made + 1}`;
    const tx = {sessionId, transactionId: transactionId ?? transactionIdOf(index),
      transactionEpoch: 1, recoveryDiscovered: true};
    noteTransactionRestored(tx);
    deliverRequests(node, tx.transactionId, requests, partitionId);
    finalizeTransactionTelemetry(node.transactionCoordinator, tx, 'COMMITTED');
  }
}

async function withRoute(t, node, run) {
  const api = new AdminWebSocketAPI({
    nodeId: NODE_ID,
    sqlQueryEngine: node,
    transactionTelemetryAnswerBuilder: createTransactionTelemetryAnswerBuilder({
      nodeId: NODE_ID, bootIncarnation: BOOT_INCARNATION}),
    enableAdminStream: false,
  });
  await api.initialize(0, {listen: false});
  t.teardown(async () => {
    await api.shutdown();
  });
  const read = async (url) => {
    const response = await api.getFastify().inject({method: 'GET', url});
    return {status: response.statusCode, bytes: Buffer.byteLength(response.body, 'utf8'),
      body: response.json()};
  };
  return run(read);
}

function cursorUrlOf(answer) {
  if (answer === null) return `${ADMIN_ROUTE.TRANSACTION_DIAGNOSTICS}?sinceSequence=0`;
  const coordinator = answer.sections.coordinator;
  return `${ADMIN_ROUTE.TRANSACTION_DIAGNOSTICS}?sinceSequence=` +
    `${coordinator.samples.nextSinceSequence}&bootIncarnation=${answer.bootIncarnation}` +
    `&telemetryEpoch=${coordinator.telemetryEpoch}`;
}

function assertPageWithinBound(t, page, label) {
  t.equal(page.status, HTTP_OK, `${label}: answered 200`);
  t.ok(page.bytes <= TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES,
    `${label}: ${page.bytes} bytes, within ${TRANSACTION_TELEMETRY_ANSWER_MAX_BYTES}`);
  t.ok(page.body.sections.coordinator.samples.entries.length >= 1,
    `${label}: at least one sample`);
}

// Every page from a cursor, following nextSinceSequence while moreFollows.
async function readAllPages(t, read, first = null) {
  const pages = [];
  for (let previous = first; previous === null || previous.sections.coordinator.samples
    .moreFollows; previous = pages.at(-1).body) {
    pages.push(await read(cursorUrlOf(previous)));
    assertPageWithinBound(t, pages.at(-1), `page ${pages.length}`);
  }
  return pages;
}

function sequencesOf(pages) {
  return pages.flatMap((page) => page.body.sections.coordinator.samples.entries
    .map((entry) => entry.completionSequence));
}

function oneToN(count) {
  return Array.from({length: count}, (_, offset) => offset + 1);
}

test('every ring at its worst case is read completely in several answers, each within the ' +
  'bound, through the route and through collectTransactionTelemetry', async (t) => {
  const node = createNode();
  completeSamples(node, {count: SAMPLE_RING_CAPACITY, requests: REQUESTS_PER_SAMPLE});
  completeRestored(node, {count: WITHOUT_SAMPLE_CAPACITY});
  await withRoute(t, node, async (read) => {
    const pages = await readAllPages(t, read);
    t.ok(pages.length >= 2, `the full ring takes several answers (${pages.length})`);
    t.same(sequencesOf(pages), oneToN(SAMPLE_RING_CAPACITY),
      'every sample is read once, in completion order');
    t.ok(pages.every((page) => page.body.sections.coordinator.withoutSample.entries.length ===
      WITHOUT_SAMPLE_CAPACITY), 'every answer carries the whole without-sample ring');
    t.ok(pages.flatMap((page) => page.body.sections.coordinator.samples.entries).every(
      (sample) => sample.operations.length === OPERATIONS_PER_SAMPLE &&
        sample.participantRequests.entries.length === REQUESTS_PER_SAMPLE),
    'every sample keeps its operations and its joined participant requests');
    const [entry] = await collectTransactionTelemetry({deadlineMs: COLLECTION_DEADLINE_MS,
      nodes: [{nodeId: NODE_ID, adminUrl: 'http://node.invalid:8081', sinceSequence: 0}],
      fetchAnswer: ({url}) => {
        const {pathname, search} = new URL(url);
        return read(`${pathname}${search}`);
      }});
    t.equal(entry.state, TRANSACTION_TELEMETRY_NODE_STATE.ANSWERED);
    t.equal(entry.pageCount, pages.length, 'the collector reads every page');
    t.same(entry.answer.sections.coordinator.samples.entries.map((sample) =>
      sample.completionSequence), oneToN(SAMPLE_RING_CAPACITY),
    'the collector returns every sample once, in order');
    t.equal(entry.answer.sections.coordinator.samples.moreFollows, false);
  });
});

test('a ring wrap between two pages of one read is reported as dropped, never skipped',
  async (t) => {
    const node = createNode();
    completeSamples(node, {count: SAMPLE_RING_CAPACITY, requests: REQUESTS_PER_SAMPLE});
    await withRoute(t, node, async (read) => {
      const first = await read(cursorUrlOf(null));
      assertPageWithinBound(t, first, 'page 1');
      const firstSamples = first.body.sections.coordinator.samples;
      t.equal(firstSamples.moreFollows, true, 'precondition: the read continues');
      const after = firstSamples.nextSinceSequence;
      completeSamples(node, {count: after + WRAP_DROPPED, operations: 2});
      const rest = await readAllPages(t, read, first.body);
      const restSamples = rest[0].body.sections.coordinator.samples;
      t.equal(restSamples.droppedCount, WRAP_DROPPED,
        'the samples evicted between the pages are counted');
      t.equal(restSamples.entries[0].completionSequence, after + WRAP_DROPPED + 1,
        'the next page starts at the first retained sample');
      const returned = [...sequencesOf([first]), ...sequencesOf(rest)];
      t.equal(new Set(returned).size, returned.length, 'no sample is returned twice');
      const dropped = rest.reduce((total, page) =>
        total + page.body.sections.coordinator.samples.droppedCount, 0);
      t.equal(returned.length + dropped, node.next - 1,
        'every completed sample is either returned or counted dropped');
    });
  });

test('one maximal sample, every request of the ring joined, fits one answer with the whole ' +
  'without-sample ring', async (t) => {
  const node = createNode();
  completeRestored(node, {count: WITHOUT_SAMPLE_CAPACITY});
  completeSamples(node, {count: 1, requests: REQUEST_RING_CAPACITY});
  await withRoute(t, node, async (read) => {
    const page = await read(cursorUrlOf(null));
    assertPageWithinBound(t, page, 'the maximal sample');
    const [sample] = page.body.sections.coordinator.samples.entries;
    t.equal(sample.operations.length, OPERATIONS_PER_SAMPLE);
    t.equal(sample.participantRequests.entries.length, REQUEST_RING_CAPACITY,
      'nothing of the maximal sample is dropped');
    t.equal(page.body.sections.coordinator.samples.moreFollows, false);
  });
});

test('a without-sample ring that holds every request is included in every answer, and the ' +
  'samples page around it within the bound', async (t) => {
  const node = createNode();
  completeSamples(node, {count: SAMPLE_RING_CAPACITY});
  completeRestored(node, {count: WITHOUT_SAMPLE_CAPACITY,
    requests: REQUEST_RING_CAPACITY / WITHOUT_SAMPLE_CAPACITY});
  await withRoute(t, node, async (read) => {
    const pages = await readAllPages(t, read);
    t.same(sequencesOf(pages), oneToN(SAMPLE_RING_CAPACITY), 'every sample is read once');
    t.ok(pages.every((page) => page.body.sections.coordinator.withoutSample.entries.every(
      (entry) => entry.participantRequests.entries.length ===
        REQUEST_RING_CAPACITY / WITHOUT_SAMPLE_CAPACITY)) &&
      pages.every((page) => page.body.sections.coordinator.withoutSample.entries.length ===
        WITHOUT_SAMPLE_CAPACITY), 'every answer carries the whole without-sample ring');
  });
});

test('a transaction id that completes as a sample with 16384 requests and is restored twice ' +
  'more stays within 8 MiB and reports typed participantRequests truncation', async (t) => {
  const node = createNode();
  const sharedTxId = transactionIdOf(7);
  const sharedSessionId = sessionIdOf(7);
  completeSamples(node, {count: 1, requests: REQUEST_RING_CAPACITY,
    transactionId: sharedTxId, sessionId: sharedSessionId,
    partitionId: LONGEST_PRODUCTION_PARTITION_ID});
  completeRestored(node, {count: DUPLICATE_RESTORE_COUNT,
    transactionId: sharedTxId, partitionId: LONGEST_PRODUCTION_PARTITION_ID});
  await withRoute(t, node, async (read) => {
    const page = await read(cursorUrlOf(null));
    assertPageWithinBound(t, page, 'duplicate transactionId with two restores');
    t.same(validateTransactionTelemetryAnswer(page.body), {valid: true, reason: null});
    const coordinator = page.body.sections.coordinator;
    const allEntries = [...coordinator.withoutSample.entries, ...coordinator.samples.entries];
    const truncatedEntries = allEntries.filter((entry) =>
      entry.participantRequests.state === PARTICIPANT_REQUESTS_STATE.TRUNCATED);
    t.ok(truncatedEntries.length >= 1,
      'the answer reports typed truncation of joined requests that would cross 8 MiB');
    for (const entry of truncatedEntries) {
      t.ok(entry.participantRequests.droppedCount > 0, 'droppedCount is positive');
      t.equal(entry.participantRequests.entries.length + entry.participantRequests.droppedCount,
        REQUEST_RING_CAPACITY, 'kept entries plus droppedCount equal the 16384 joined requests');
    }
  });
});

test('128 restored transactions with 70000-character embedded-caller session ids stay within ' +
  '8 MiB and report typed identity truncation', async (t) => {
  const node = createNode();
  const longPrefix = 's'.repeat(EMBEDDED_CALLER_SESSION_ID_CHARS);
  completeRestored(node, {count: WITHOUT_SAMPLE_CAPACITY, sessionIdPrefix: longPrefix,
    partitionId: LONGEST_PRODUCTION_PARTITION_ID});
  completeSamples(node, {count: 1, operations: SHORT_SAMPLE_OPERATIONS,
    partitionId: LONGEST_PRODUCTION_PARTITION_ID});
  await withRoute(t, node, async (read) => {
    const page = await read(cursorUrlOf(null));
    assertPageWithinBound(t, page, '70000-character session ids');
    t.same(validateTransactionTelemetryAnswer(page.body), {valid: true, reason: null});
    const restoredEntries = page.body.sections.coordinator.withoutSample.entries;
    t.equal(restoredEntries.length, WITHOUT_SAMPLE_CAPACITY);
    t.ok(restoredEntries.every((entry) =>
      entry.identity.truncated === true &&
      entry.identity.truncatedBytes > 0 &&
      Buffer.byteLength(entry.identity.sessionId, 'utf8') ===
        TRANSACTION_TELEMETRY_IDENTIFIER_MAX_BYTES),
    'every oversized session id is bounded to 256 UTF-8 bytes and reports truncatedBytes');
  });
});

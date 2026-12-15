import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import {test} from '../../../../src/test-helpers/tap.js';
import {
  SCENARIO_B_RISK_CALL_BINDINGS,
} from '../../../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';
import {
  deriveRequestServiceDefinitionId,
} from '../../../../src/control-plane/owners/request-binding-service-definition-contract.js';
import {
  createHttpServiceClient,
  retireHttpClientsIdleSockets,
} from '../benchmark-http-service-client.js';
import {
  HTTP_CLIENT_LIFECYCLE_ERROR_CODE,
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createTrackedHttpServiceClientFactory,
} from '../benchmark-oltp-attempt-capture.js';
import {
  FAILURE_CLASS,
  OPERATION_OUTCOME,
} from '../benchmark-operation-outcome.js';
import {runOpenLoopOltpStep} from '../oltp-open-loop-step-owner.js';
import {
  arrayFilter,
  arrayFindIndex,
  arrayIncludes,
  arrayMap,
  arrayPush,
  stringIncludes,
  stringSplit,
  stringTrim,
} from '../real-product-captured-intrinsics.js';
import {SCENARIO_B_TARGET_ID} from '../scenario-b-configuration-registry.js';
import {generateScenarioBRiskDataset} from '../scenario-b-risk-dataset.js';
import {evaluateScenarioBRequestOracle} from '../scenario-b-risk-oracle.js';
import {
  SCENARIO_B_SETUP_PHASE_STATUS,
  executeScenarioBRun,
} from '../scenario-b-run.js';
import {createScenarioBTargetAdapter} from '../scenario-b-workload-adapters.js';
import {handleSqlitePublishArtifact} from './scenario-b-campaign-test-helpers.js';

const arrayLastIndexOf = Function.call.bind(Array.prototype.lastIndexOf);
const LOCALHOST = '127.0.0.1';
const RISK_DECISION_PATH = '/risk/decision';
const RISK_HEALTH_PATH = '/risk/health';
const SHORT_KEEPALIVE_MS = 120;
const SHORT_KEEPALIVE_IDLE_GAP_MS = 180;
const LONG_KEEPALIVE_MS = 5000;
const SHORT_IDLE_TTL_MS = 60;
const SHORT_IDLE_TTL_WAIT_MS = 120;
const SMALL_PAUSE_MS = 30;
const OPEN_LOOP_RATE = 1000;
const OPEN_LOOP_WATCHDOG_MS = 5000;
const FOUR_REQUESTS = [0, 1, 2, 3];

function sleepMs(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readJsonRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => arrayPush(chunks, chunk));
    req.on('error', reject);
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? JSON.parse(text) : null);
    });
  });
}

async function startTrackedHttpServer({keepAliveTimeoutMs = SHORT_KEEPALIVE_MS, onRequest}) {
  let connectionCount = 0;
  const server = http.createServer((req, res) => {
    Promise.resolve(onRequest(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, {'content-type': 'application/json'});
      res.end(JSON.stringify({error: String(err?.message || err)}));
    });
  });
  server.keepAliveTimeout = keepAliveTimeoutMs;
  server.keepAliveTimeoutBuffer = 0;
  server.on('connection', () => {
    connectionCount += 1;
  });
  await new Promise((resolve) => server.listen(0, LOCALHOST, resolve));
  const {port} = server.address();
  return {
    port,
    getConnectionCount: () => connectionCount,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

function createOpenLoopOps(phase, count) {
  return arrayMap(Array.from({length: count}, (_v, i) => i), (index) => ({
    opId: `${phase}:1:${index + 1}`,
    phase,
    workerId: 1,
    sequence: index + 1,
    kind: 'risk-decision',
    invocationId: `inv-${phase}-${index + 1}`,
    idempotencyKey: `idem-${phase}-${index + 1}`,
  }));
}

function createOutcomeRunner(client) {
  return {
    async executeTransaction(op) {
      const res = await client.postJson(
        RISK_DECISION_PATH,
        {requestId: op.opId, invocationId: op.invocationId},
        {'idempotency-key': op.idempotencyKey},
      );
      return res.json;
    },
  };
}

function isRetireInFlightFault(error) {
  return Boolean(
    error &&
    error.code === HTTP_CLIENT_LIFECYCLE_ERROR_CODE.RETIRE_WITH_IN_FLIGHT_REQUESTS &&
    error.benchmarkHarnessFault === true,
  );
}

test('positive control: boundary idle HTTP socket retirement refreshes sockets, preserves keep-alive reuse, warmed state and invocation headers across short server keepAliveTimeout', async () => {
  const evidenceDir = makeTempDir('http-lifecycle-pos-');
  const seenRequests = [];
  let warmedServerCounter = 0;
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: SHORT_KEEPALIVE_MS,
    async onRequest(req, res) {
      const body = await readJsonRequestBody(req);
      warmedServerCounter += 1;
      arrayPush(seenRequests, {
        connectionHeader: req.headers.connection || null,
        idempotencyKey: req.headers['idempotency-key'] || null,
        invocationId: body?.invocationId || null,
        requestId: body?.requestId || null,
      });
      res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
      res.end(JSON.stringify({
        ok: true,
        warmedServerCounter,
        invocationId: body?.invocationId || null,
        idempotencyKey: req.headers['idempotency-key'] || null,
      }));
    },
  });
  const registry = createBenchmarkConnectionRegistry();
  const factory = createTrackedHttpServiceClientFactory(
    (opts) => createHttpServiceClient({...opts, idleSocketTimeoutMs: null}),
    registry,
  );
  const client = factory({host: LOCALHOST, port: server.port, logicalEndpoint: '10.0.0.1:5432'});
  try {
    await client.connect();
    const outcomeAdapter = createBenchmarkOutcomeAdapter(createOutcomeRunner(client), registry);
    const stepOpts = {
      offeredRatePerSec: OPEN_LOOP_RATE,
      watchdog: {boundMs: OPEN_LOOP_WATCHDOG_MS, derivation: {kind: 'http-lifecycle-positive'}},
      retrySleep: async () => {},
      evidence: {evidenceDir},
    };

    const warmupOps = createOpenLoopOps('warmup', FOUR_REQUESTS.length);
    const warmupStep = await runOpenLoopOltpStep(outcomeAdapter, warmupOps, stepOpts);
    assert.equal(warmupStep.accounting.committed, FOUR_REQUESTS.length);
    assert.equal(server.getConnectionCount(), 1, 'warmup reuses one keep-alive TCP connection');

    // Boundary 1: retire live idle socket before server expiry
    await sleepMs(SMALL_PAUSE_MS);
    const liveRetire = await outcomeAdapter.retireIdleHttpConnections();
    assert.equal(liveRetire.retiredClients, 1);
    assert.equal(liveRetire.retiredSockets, 1);
    assert.equal(liveRetire.timedOutSockets, 0);

    const measOpsA = createOpenLoopOps('measurement', FOUR_REQUESTS.length);
    const measStepA = await runOpenLoopOltpStep(outcomeAdapter, measOpsA, stepOpts);
    assert.equal(measStepA.accounting.committed, FOUR_REQUESTS.length);
    assert.equal(
      server.getConnectionCount(), 2,
      'measurement opens one fresh TCP socket and reuses keep-alive across the entire burst',
    );

    // Boundary 2: idle gap longer than server keepAliveTimeout -> retire -> measurement burst
    await sleepMs(SHORT_KEEPALIVE_IDLE_GAP_MS);
    const expiredRetire = await outcomeAdapter.retireIdleHttpConnections();
    assert.equal(expiredRetire.retiredClients, 1);
    assert.equal(expiredRetire.timedOutSockets, 0);

    const measOpsB = createOpenLoopOps('measurement-after-expiry', FOUR_REQUESTS.length);
    const measStepB = await runOpenLoopOltpStep(outcomeAdapter, measOpsB, stepOpts);
    assert.equal(measStepB.accounting.committed, FOUR_REQUESTS.length);
    assert.equal(
      server.getConnectionCount(), 3,
      'post-expiry measurement opens one fresh socket and reuses keep-alive across the burst',
    );

    // Verify keep-alive headers, warmed server state, and invocation/idempotency preservation
    assert.equal(warmedServerCounter, 12, 'warmed server state is preserved across retirement');
    assert.equal(seenRequests.length, 12);
    for (const observed of seenRequests) {
      assert.notEqual(observed.connectionHeader, 'close', 'ordinary keep-alive stays active');
    }
    const measAObserved = seenRequests.slice(4, 8);
    assert.deepEqual(
      arrayMap(measAObserved, (r) => r.idempotencyKey),
      arrayMap(measOpsA, (op) => op.idempotencyKey),
      'idempotency-key header is preserved across measurement requests',
    );
    assert.deepEqual(
      arrayMap(measAObserved, (r) => r.invocationId),
      arrayMap(measOpsA, (op) => op.invocationId),
      'invocationId payload identity is preserved across measurement requests',
    );
  } finally {
    await client.end();
    await server.close();
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

test('positive control: bounded idle-socket TTL inside createHttpServiceClient retires idle sockets without breaking keep-alive bursts', async () => {
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: LONG_KEEPALIVE_MS,
    async onRequest(req, res) {
      await readJsonRequestBody(req);
      res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
      res.end(JSON.stringify({ok: true}));
    },
  });
  const client = createHttpServiceClient({
    host: LOCALHOST, port: server.port, idleSocketTimeoutMs: SHORT_IDLE_TTL_MS,
  });
  try {
    await client.postJson(RISK_DECISION_PATH, {seq: 1});
    await client.postJson(RISK_DECISION_PATH, {seq: 2});
    assert.equal(server.getConnectionCount(), 1, 'back-to-back requests reuse keep-alive socket');

    await sleepMs(SHORT_IDLE_TTL_WAIT_MS);
    await client.postJson(RISK_DECISION_PATH, {seq: 3});
    await client.postJson(RISK_DECISION_PATH, {seq: 4});
    assert.equal(
      server.getConnectionCount(), 2,
      'idle socket exceeding idleSocketTimeoutMs self-retires and next burst reuses fresh socket',
    );
  } finally {
    await client.end();
    await server.close();
  }
});

test('negative control: idle-socket retirement fails closed when any HTTP request is unsettled and never destroys active sockets', async () => {
  let releaseGate = null;
  let requestArrived = null;
  const arrivedPromise = new Promise((resolve) => {
    requestArrived = resolve;
  });
  const gatePromise = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: LONG_KEEPALIVE_MS,
    async onRequest(req, res) {
      const body = await readJsonRequestBody(req);
      if (body?.hold === true) {
        requestArrived();
        await gatePromise;
      }
      res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
      res.end(JSON.stringify({ok: true, requestId: body?.requestId || null}));
    },
  });
  const registry = createBenchmarkConnectionRegistry();
  const factory = createTrackedHttpServiceClientFactory(
    (opts) => createHttpServiceClient({...opts, idleSocketTimeoutMs: null}),
    registry,
  );
  const idleClient = factory({host: LOCALHOST, port: server.port, logicalEndpoint: '10.0.0.1:5432'});
  const busyClient = factory({host: LOCALHOST, port: server.port, logicalEndpoint: '10.0.0.2:5432'});
  try {
    await idleClient.connect();
    await busyClient.connect();
    // Establish 1 live idle keep-alive socket on idleClient
    await idleClient.postJson(RISK_DECISION_PATH, {requestId: 'warm-idle', hold: false});
    const connectionsBeforeBusy = server.getConnectionCount();
    assert.equal(connectionsBeforeBusy, 1);

    const outcomeAdapter = createBenchmarkOutcomeAdapter({
      async executeTransaction(op) {
        const res = await busyClient.postJson(
          RISK_DECISION_PATH,
          {requestId: op.opId, hold: true},
          {'idempotency-key': op.idempotencyKey},
        );
        return res.json;
      },
    }, registry);

    const inFlightPromise = outcomeAdapter.executeTransaction({
      opId: 'measurement:1:1', idempotencyKey: 'idem-in-flight',
    });
    await arrivedPromise;

    await assert.rejects(
      () => busyClient.retireIdleSockets(),
      isRetireInFlightFault,
      'direct client retireIdleSockets fails closed with typed harness fault',
    );
    await assert.rejects(
      () => registry.retireIdleHttpConnections(),
      isRetireInFlightFault,
      'registry retireIdleHttpConnections fails closed while request is unsettled',
    );
    await assert.rejects(
      () => outcomeAdapter.retireIdleHttpConnections(),
      isRetireInFlightFault,
      'outcomeAdapter retireIdleHttpConnections fails closed while request is unsettled',
    );
    await assert.rejects(
      () => retireHttpClientsIdleSockets([idleClient, busyClient]),
      isRetireInFlightFault,
      'multi-client retirement fails closed atomically before touching idleClient',
    );

    // idleClient's idle socket was NOT retired because multi-client check failed closed first
    await idleClient.postJson(RISK_DECISION_PATH, {requestId: 'still-reused', hold: false});
    assert.equal(
      server.getConnectionCount(), 2,
      'idleClient reused its existing keep-alive socket (only busyClient opened a second socket)',
    );

    // Release gate and confirm the active in-flight request completes cleanly
    releaseGate();
    const settled = await inFlightPromise;
    assert.equal(settled.outcome, OPERATION_OUTCOME.COMMITTED);
    assert.equal(settled.result.requestId, 'measurement:1:1');

    // Now that zero requests are unsettled, retirement succeeds and retires both idle sockets
    const afterSettle = await outcomeAdapter.retireIdleHttpConnections();
    assert.equal(afterSettle.retiredClients, 2);
    assert.equal(afterSettle.retiredSockets, 2);
    assert.equal(afterSettle.timedOutSockets, 0);
  } finally {
    await idleClient.end();
    await busyClient.end();
    await server.close();
  }
});

test('negative control: genuine mid-flight transport reset surfaces TERMINAL_FAILURE/TRANSPORT_FAILURE with zero auto-replay and isolates healthy sibling requests on shared http.Agent', async () => {
  const evidenceDir = makeTempDir('http-lifecycle-reset-');
  const receivedCounts = new Map();
  let releaseSibling = null;
  let siblingArrived = null;
  const siblingArrivedPromise = new Promise((resolve) => {
    siblingArrived = resolve;
  });
  const siblingGatePromise = new Promise((resolve) => {
    releaseSibling = resolve;
  });
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: LONG_KEEPALIVE_MS,
    async onRequest(req, res) {
      const body = await readJsonRequestBody(req);
      const idemKey = String(req.headers['idempotency-key'] || '');
      receivedCounts.set(idemKey, (receivedCounts.get(idemKey) || 0) + 1);
      if (body?.mode === 'sibling-slow') {
        siblingArrived();
        await siblingGatePromise;
      }
      if (body?.mode === 'drop-after-receive') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
      res.end(JSON.stringify({ok: true, requestId: body?.requestId || null}));
    },
  });
  const registry = createBenchmarkConnectionRegistry();
  const factory = createTrackedHttpServiceClientFactory(
    (opts) => createHttpServiceClient({...opts, idleSocketTimeoutMs: null}),
    registry,
  );
  const sharedClient = factory({
    host: LOCALHOST, port: server.port, logicalEndpoint: '10.0.0.2:5432',
  });
  try {
    await sharedClient.connect();
    const outcomeAdapter = createBenchmarkOutcomeAdapter({
      async executeTransaction(op) {
        const res = await sharedClient.postJson(
          RISK_DECISION_PATH,
          {requestId: op.opId, mode: op.mode || 'ok'},
          {'idempotency-key': op.idempotencyKey},
        );
        return res.json;
      },
    }, registry);

    // Part A: concurrent healthy sibling + mid-flight socket destroy on the SAME shared http.Agent
    const siblingPromise = outcomeAdapter.executeTransaction({
      opId: 'measurement:2:1', idempotencyKey: 'idem-sibling', mode: 'sibling-slow',
    });
    await siblingArrivedPromise;

    let failedErr = null;
    try {
      await outcomeAdapter.executeTransaction({
        opId: 'measurement:9:1', idempotencyKey: 'idem-reset-concurrent', mode: 'drop-after-receive',
      });
    } catch (err) {
      failedErr = err;
    }
    assert.ok(failedErr, 'mid-flight reset must surface as an error, never hidden');
    assert.equal(failedErr.benchmarkAttemptEvidence.commitSent, true);
    assert.equal(receivedCounts.get('idem-reset-concurrent'), 1, 'no automatic replay');
    assert.equal(registry.destroyed, 1, 'destroying failing request socket increments destroyed once');

    releaseSibling();
    const siblingSettled = await siblingPromise;
    assert.equal(
      siblingSettled.outcome, OPERATION_OUTCOME.COMMITTED,
      'healthy sibling on shared http.Agent completes cleanly without collateral socket hang up',
    );
    assert.equal(siblingSettled.result.requestId, 'measurement:2:1');

    // Part B: through runOpenLoopOltpStep — TERMINAL_FAILURE / TRANSPORT_FAILURE, zero auto-replay
    const step = await runOpenLoopOltpStep(
      outcomeAdapter,
      [
        {
          opId: 'measurement:3:1', phase: 'measurement', workerId: 1, sequence: 1,
          kind: 'risk-decision', idempotencyKey: 'idem-reset-step', mode: 'drop-after-receive',
        },
        {
          opId: 'measurement:3:2', phase: 'measurement', workerId: 1, sequence: 2,
          kind: 'risk-decision', idempotencyKey: 'idem-after-reset', mode: 'ok',
        },
      ],
      {
        offeredRatePerSec: OPEN_LOOP_RATE,
        watchdog: {boundMs: OPEN_LOOP_WATCHDOG_MS, derivation: {kind: 'http-reset-neg'}},
        retrySleep: async () => {},
        evidence: {evidenceDir},
      },
    );
    assert.equal(step.records[0].outcome, OPERATION_OUTCOME.TERMINAL_FAILURE);
    assert.equal(step.records[0].failureClass, FAILURE_CLASS.TRANSPORT_FAILURE);
    assert.equal(step.records[0].attempts.length, 1, 'TRANSPORT_FAILURE is never auto-replayed');
    assert.equal(step.records[0].attempts[0].commitSent, true);
    assert.equal(receivedCounts.get('idem-reset-step'), 1, 'server saw dropped POST strictly once');
    assert.equal(step.records[1].outcome, OPERATION_OUTCOME.COMMITTED, 'shared agent remains healthy');
    assert.equal(registry.destroyed, 2);
  } finally {
    await sharedClient.end();
    await server.close();
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

test('regression: repeated keep-alive reuse with default idleSocketTimeoutMs does not leak close listeners or emit MaxListenersExceededWarning', async () => {
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: LONG_KEEPALIVE_MS,
    async onRequest(req, res) {
      await readJsonRequestBody(req);
      res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
      res.end(JSON.stringify({ok: true}));
    },
  });
  const warnings = [];
  const onWarning = (warning) => arrayPush(warnings, warning);
  let observedSocket = null;
  const onClientReq = ({request}) => {
    request.once('socket', (sock) => {
      if (!observedSocket) observedSocket = sock;
    });
  };
  process.on('warning', onWarning);
  diagnosticsChannel.subscribe('http.client.request.created', onClientReq);
  const client = createHttpServiceClient({host: LOCALHOST, port: server.port});
  try {
    let closeListenersAfterFirst = null;
    for (let i = 1; i <= 15; i += 1) {
      const res = await client.postJson(RISK_DECISION_PATH, {seq: i});
      assert.equal(res.statusCode, 200);
      if (i === 1) {
        assert.ok(observedSocket, 'captured underlying keep-alive client socket');
        closeListenersAfterFirst = observedSocket.listenerCount('close');
      }
    }
    assert.equal(server.getConnectionCount(), 1, 'all 15 requests reused one keep-alive socket');
    const maxListenerWarnings = arrayFilter(
      warnings, (w) => w?.name === 'MaxListenersExceededWarning',
    );
    assert.equal(maxListenerWarnings.length, 0, 'zero MaxListenersExceededWarning emitted');
    const closeListenersAfterFifteen = observedSocket.listenerCount('close');
    assert.equal(
      closeListenersAfterFifteen, closeListenersAfterFirst,
      'close listener count on reused keep-alive socket remains constant and bounded',
    );
    const retired = await client.retireIdleSockets();
    assert.equal(retired.retiredSockets, 1);
  } finally {
    process.removeListener('warning', onWarning);
    diagnosticsChannel.unsubscribe('http.client.request.created', onClientReq);
    await client.end();
    await server.close();
  }
});

test('regression: multi-request trace failing on request #2 does not destroy reused keep-alive socket S1 owned by a healthy concurrent sibling, and mid-connect retirement fails closed', async () => {
  let siblingOnS1Arrived = null;
  let releaseSiblingOnS1 = null;
  const siblingArrivedPromise = new Promise((resolve) => {
    siblingOnS1Arrived = resolve;
  });
  const siblingGatePromise = new Promise((resolve) => {
    releaseSiblingOnS1 = resolve;
  });
  const serverSockets = [];
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: LONG_KEEPALIVE_MS,
    async onRequest(req, res) {
      const body = await readJsonRequestBody(req);
      if (body?.tag === 'trace-a-req1') {
        arrayPush(serverSockets, req.socket);
        res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
        res.end(JSON.stringify({ok: true, step: 1}));
        return;
      }
      if (body?.tag === 'sibling-reusing-s1') {
        assert.equal(
          req.socket, serverSockets[0],
          'healthy sibling must reuse the exact keep-alive socket S1 from trace A request #1',
        );
        siblingOnS1Arrived();
        await siblingGatePromise;
        res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
        res.end(JSON.stringify({ok: true, step: 'sibling'}));
        return;
      }
      if (body?.tag === 'trace-a-req2-drop') {
        req.socket.destroy();
        return;
      }
      res.writeHead(404).end();
    },
  });
  const registry = createBenchmarkConnectionRegistry();
  const factory = createTrackedHttpServiceClientFactory(
    (opts) => createHttpServiceClient({...opts, idleSocketTimeoutMs: null}),
    registry,
  );
  const sharedClient = factory({
    host: LOCALHOST, port: server.port, logicalEndpoint: '10.0.0.2:5432',
  });
  try {
    await sharedClient.connect();
    let releaseReq2Start = null;
    const req2StartPromise = new Promise((resolve) => {
      releaseReq2Start = resolve;
    });
    const outcomeAdapter = createBenchmarkOutcomeAdapter({
      async executeTransaction(op) {
        if (op.kind === 'two-step-trace') {
          await sharedClient.postJson(RISK_DECISION_PATH, {tag: 'trace-a-req1'});
          await req2StartPromise;
          await sharedClient.postJson(RISK_DECISION_PATH, {tag: 'trace-a-req2-drop'});
          return {done: true};
        }
        const res = await sharedClient.postJson(RISK_DECISION_PATH, {tag: op.tag});
        return res.json;
      },
    }, registry);

    // Start trace A: request #1 succeeds on S1, returning S1 to freeSockets, then pauses before req #2
    const traceAPromise = outcomeAdapter.executeTransaction({
      opId: 'measurement:10:1', kind: 'two-step-trace',
    });
    // Wait briefly for req #1 to complete and return S1 to freeSockets
    await sleepMs(SMALL_PAUSE_MS);
    assert.equal(server.getConnectionCount(), 1);

    // Start healthy sibling B: reuses S1 and waits on server gate
    const siblingBPromise = outcomeAdapter.executeTransaction({
      opId: 'measurement:11:1', kind: 'sibling', tag: 'sibling-reusing-s1',
    });
    await siblingArrivedPromise;
    assert.equal(server.getConnectionCount(), 1, 'sibling B reused S1 without opening a new socket');

    // Now let trace A send request #2 (opens S2 and hits mid-flight socket reset)
    releaseReq2Start();
    let traceAError = null;
    try {
      await traceAPromise;
    } catch (err) {
      traceAError = err;
    }
    assert.ok(traceAError, 'trace A request #2 must fail with transport reset');
    assert.equal(
      registry.destroyed, 1,
      'only failed request #2 is counted as destroyed (completed request #1 is skipped)',
    );

    // Release sibling B on S1: must complete cleanly without collateral socket hang up
    releaseSiblingOnS1();
    const siblingResult = await siblingBPromise;
    assert.equal(siblingResult.outcome, OPERATION_OUTCOME.COMMITTED);
    assert.equal(siblingResult.result.step, 'sibling');

    // Also verify mid-connect unsettled HTTP client fails closed and mock without retireIdleSockets reports 0
    let releaseConnect = null;
    const connectGate = new Promise((resolve) => {
      releaseConnect = resolve;
    });
    const connectRegistry = createBenchmarkConnectionRegistry();
    const pendingConnectFactory = createTrackedHttpServiceClientFactory(() => ({
      connect: () => connectGate,
      requestJson: async () => ({statusCode: 200, json: {}}),
      end: async () => {},
      destroy: () => {},
    }), connectRegistry);
    const pendingClient = pendingConnectFactory({host: LOCALHOST, port: 19999});
    const connectPromise = pendingClient.connect();
    await assert.rejects(
      () => connectRegistry.retireIdleHttpConnections(),
      isRetireInFlightFault,
      'retireIdleHttpConnections fails closed while HTTP client connect() is still unsettled',
    );
    releaseConnect();
    await connectPromise;
    const mockRetire = await connectRegistry.retireIdleHttpConnections();
    assert.deepEqual(
      mockRetire, {retiredClients: 0, retiredSockets: 0, timedOutSockets: 0},
      'mock HTTP client without retireIdleSockets does not increment retiredClients',
    );
    await pendingClient.end();
  } finally {
    await sharedClient.end();
    await server.close();
  }
});

function buildLightweightCompiledServicesFixture() {
  const artifactDigest = `sha256:${createHash('sha256').update('http-lifecycle-test-wasm').digest('hex')}`;
  const makePkg = (serviceName, callBindingName, includeRequest) => ({
    records: {
      manifest: {
        schema_version: 2,
        service: {name: serviceName, version: '1.0.0'},
        artifact: {digest: artifactDigest, media_type: 'application/wasm'},
      },
      bindings: [
        ...(includeRequest ? [{
          name: 'risk-decision-http',
          source: {kind: 'request', path: RISK_DECISION_PATH},
          handler: 'handle-request',
          budgets: {},
        }] : []),
        {
          name: callBindingName,
          source: {kind: 'call'},
          handler: 'handle-call',
          budgets: {},
        },
      ],
      accessPolicies: [],
    },
  });
  return {
    artifactDigest,
    componentBytes: Buffer.from([0, 97, 115, 109]),
    packages: {
      'account-risk': makePkg('account-risk', SCENARIO_B_RISK_CALL_BINDINGS.account, true),
      'merchant-risk': makePkg('merchant-risk', SCENARIO_B_RISK_CALL_BINDINGS.merchant, false),
      'device-risk': makePkg('device-risk', SCENARIO_B_RISK_CALL_BINDINGS.device, false),
      'related-account-risk': makePkg(
        'related-account-risk', SCENARIO_B_RISK_CALL_BINDINGS['related-account'], false,
      ),
    },
  };
}

function buildScenarioBHttpExecutionMetadata(decision) {
  const baseMs = 1000;
  const stageSpans = arrayMap(decision.stages, (stage, idx) => ({
    stageName: stage.stageName,
    entityId: stage.entityId,
    slotIndex: idx,
    startedAtMs: baseMs + idx,
    endedAtMs: baseMs + 20 + idx,
    completedAtMs: baseMs + 20 + idx,
    pagesReadTotal: 1,
  }));
  return {
    executedProductStatementsCount: 1,
    fanOutMaxInFlight: decision.actualGraphShape === 'fan-out' ? 3 : 1,
    overlappingExecutionProven: decision.actualGraphShape === 'fan-out',
    stageSpans,
  };
}

function createScenarioBStubPgClient(eventsLog) {
  const insertedBindings = [];
  const callStageByBinding = {
    [SCENARIO_B_RISK_CALL_BINDINGS.account]: 'account',
    [SCENARIO_B_RISK_CALL_BINDINGS.merchant]: 'merchant',
    [SCENARIO_B_RISK_CALL_BINDINGS.device]: 'device',
    [SCENARIO_B_RISK_CALL_BINDINGS['related-account']]: 'related-account',
  };
  const tableRows = new Map();
  const handleInsert = (sql, params) => {
    const match = /^\s*INSERT\s+INTO\s+([a-z_]+)\s*\(([^)]+)\)/iu.exec(sql);
    if (!match) return {rows: [], rowCount: 0};
    const tableName = match[1];
    const cols = arrayMap(stringSplit(match[2], ','), (c) => stringTrim(c));
    if (!tableRows.has(tableName)) tableRows.set(tableName, []);
    const bucket = tableRows.get(tableName);
    for (let offset = 0; offset + cols.length <= params.length; offset += cols.length) {
      const row = {};
      for (let c = 0; c < cols.length; c += 1) row[cols[c]] = params[offset + c];
      arrayPush(bucket, row);
    }
    return {rows: [], rowCount: Math.floor(params.length / cols.length)};
  };
  const handleSelect = (sql) => {
    if (stringIncludes(sql, 'FROM nodes')) {
      return {rows: [{node_id: 'node-1', status: 'active', connection_state: 'ready'}]};
    }
    if (stringIncludes(sql, 'FROM service_bindings')) {
      return {
        rows: arrayMap(insertedBindings, (b) => ({
          binding_version_id: b.binding_version_id, binding_id: b.binding_id,
          binding_name: b.binding_name, source_kind: b.source_kind,
        })),
      };
    }
    if (stringIncludes(sql, 'FROM service_definitions')) {
      return {
        rows: arrayMap(insertedBindings, (b) => ({
          service_id: b.service_id, binding_version_id: b.binding_version_id, status: 'active',
        })),
      };
    }
    if (stringIncludes(sql, 'FROM services')) {
      return {
        rows: arrayMap(insertedBindings, (b) => ({
          service_id: `${b.service_id}-r1`, node_id: 'node-1', status: 'active',
        })),
      };
    }
    const tableMatch = /FROM\s+([a-z_]+)/iu.exec(sql);
    if (tableMatch && tableRows.has(tableMatch[1])) {
      const rows = tableRows.get(tableMatch[1]);
      if (tableMatch[1] === 'accounts' && !stringIncludes(sql, 'LIMIT 1')) {
        arrayPush(eventsLog, 'observe_dataset_snapshot');
      }
      return {rows: stringIncludes(sql, 'LIMIT 1') ? rows.slice(0, 1) : rows};
    }
    return {rows: []};
  };
  return () => ({
    connect: async () => {},
    end: async () => {},
    async query(sql, params = []) {
      const text = String(sql);
      if (/^\s*INSERT\s+INTO\b/iu.test(text)) return handleInsert(text, params);
      if (stringIncludes(text, 'PUBLISH SERVICE ARTIFACT')) {
        return handleSqlitePublishArtifact(params);
      }
      if (stringIncludes(text, 'INSTALL SERVICE')) {
        const spec = JSON.parse(params[0]);
        return {rows: [{package_id: `pkg-${spec.manifest.service.name}`}]};
      }
      if (stringIncludes(text, 'CREATE BINDING')) {
        const spec = JSON.parse(params[0]);
        const bindingVersionId = `bv-${insertedBindings.length + 1}`;
        const entry = {
          binding_id: `bind-${insertedBindings.length + 1}`,
          binding_name: spec.name,
          binding_version_id: bindingVersionId,
          service_id: deriveRequestServiceDefinitionId(bindingVersionId),
          source_kind: spec.source.kind,
        };
        arrayPush(insertedBindings, entry);
        return {rows: [entry]};
      }
      if (stringIncludes(text, 'CALL BINDING')) {
        const spec = JSON.parse(params[0]);
        const stageName = callStageByBinding[spec.name] || 'account';
        const entityId = Object.values(spec.arguments || {})[0] || '__probe__';
        return {
          rows: [{
            name: spec.name,
            result: JSON.stringify({
              stageName, entityId, scoreBps: 100, rowsScanned: 0,
              stageDigest: '0'.repeat(64),
            }),
          }],
        };
      }
      if (stringIncludes(text, 'SHOW SERVICES')) {
        return {
          rows: arrayMap(['account-risk', 'merchant-risk', 'device-risk', 'related-account-risk'],
            (name) => ({
              service_name: name, desired_state: 'active', rollout_state: 'converged',
              readiness_state: 'ready', latest_failure_id: null,
            })),
        };
      }
      if (/^\s*SELECT\b/iu.test(text)) return handleSelect(text);
      return {rows: [], rowCount: 0};
    },
  });
}

test('Scenario B boundary wiring: executeScenarioBRun retires idle HTTP sockets after snapshot and pre-window telemetry before measurement with zero unsettled requests', async () => {
  const evidenceDir = makeTempDir('http-lifecycle-scen-b-');
  const eventsLog = [];
  const retirementCalls = [];
  const dataset = generateScenarioBRiskDataset({profileId: 'smoke', seed: 20261030});
  const compiled = buildLightweightCompiledServicesFixture();
  const server = await startTrackedHttpServer({
    keepAliveTimeoutMs: 250,
    async onRequest(req, res) {
      if (req.method === 'GET' && req.url === RISK_HEALTH_PATH) {
        arrayPush(eventsLog, 'ingress_health');
        res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
        res.end(JSON.stringify({ok: true, service: 'scenario-b-risk-decision'}));
        return;
      }
      if (req.method === 'POST' && req.url === RISK_DECISION_PATH) {
        const body = await readJsonRequestBody(req);
        const idemKey = String(req.headers['idempotency-key'] || '');
        if (stringIncludes(idemKey, 'ingress-http-')) arrayPush(eventsLog, 'ingress_decision');
        else if (stringIncludes(body.requestId, 'warmup')) arrayPush(eventsLog, 'warmup_http');
        else arrayPush(eventsLog, 'measurement_http');
        const decision = evaluateScenarioBRequestOracle(dataset, body);
        res.writeHead(200, {'content-type': 'application/json', 'keep-alive': 'timeout=5'});
        res.end(JSON.stringify({
          ...decision,
          execution: buildScenarioBHttpExecutionMetadata(decision),
        }));
        return;
      }
      res.writeHead(404).end();
    },
  });
  try {
    const createSpiedHttpClient = (opts) => {
      const real = createHttpServiceClient({...opts, idleSocketTimeoutMs: null});
      return {
        ...real,
        async retireIdleSockets(retireOpts) {
          const inFlightAtCall = real.getInFlightCount();
          const receipt = await real.retireIdleSockets(retireOpts);
          arrayPush(eventsLog, 'retire_idle_http');
          arrayPush(retirementCalls, {inFlightAtCall, receipt});
          return receipt;
        },
      };
    };

    const result = await executeScenarioBRun({
      dispatch: {
        targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
        system: 'lagrange',
        scenario: 'scenarioB',
        subkind: 'aggregate-mix',
        profile: {
          id: 'scenario-b-http-lifecycle-test',
          publication: 'research',
          profileClass: 'research',
          ownsWorkload: false,
        },
      },
      connection: {
        endpoint: {host: LOCALHOST, port: 5432},
        httpEndpoint: {host: LOCALHOST, port: server.port},
        credentials: {user: 'bench', password: 'bench', database: 'bench'},
      },
      drivers: {
        createPgClient: createScenarioBStubPgClient(eventsLog),
        createHttpServiceClient: createSpiedHttpClient,
      },
      runtime: {
        compiled,
        placementMaxAttempts: 2,
        placementPollDelayMs: 1,
        healthMaxAttempts: 2,
        healthPollDelayMs: 1,
        ingressMaxAttempts: 2,
        ingressPollDelayMs: 1,
        fetchTelemetryHttpJson: async () => {
          arrayPush(eventsLog, 'capture_pre_window');
          return {status: 200, json: {ok: true}};
        },
      },
      telemetryNodes: [{nodeId: 'node-1', address: LOCALHOST}],
      plan: {
        offeredRatePerSec: OPEN_LOOP_RATE,
        repetition: 1,
        orderIndex: 0,
        sweepPlanSha256: null,
        workload: {
          profileId: 'smoke',
          seed: 20261030,
          workers: 1,
          warmupOperationsPerWorker: 2,
          measurementOperationsPerWorker: 4,
          targetGraphShape: 'aggregate-mix',
        },
      },
      evidenceDir,
    });

    assert.equal(
      result.observations.runStatus, 'completed', JSON.stringify(result.observations.setup),
    );
    assert.equal(result.observations.accounting.committed, 4);
    assert.equal(result.observations.setupPhases.byName.measurement_started.status,
      SCENARIO_B_SETUP_PHASE_STATUS.COMPLETED);

    // Two retirements happened: ingress->warmup and warmup/verification->measurement
    assert.equal(retirementCalls.length, 2);
    for (const call of retirementCalls) {
      assert.equal(call.inFlightAtCall, 0, 'retirement always runs with zero unsettled requests');
      assert.equal(call.receipt.retiredSockets, 1, 'each boundary retires the idle keep-alive socket');
      assert.equal(call.receipt.timedOutSockets, 0);
    }

    const measDetail = result.observations.setupPhases.byName.measurement_started.detail;
    assert.deepEqual(measDetail.idleHttpRetirement, {
      retiredClients: 1, retiredSockets: 1, timedOutSockets: 0,
    });

    // Verify exact ordering: warmup -> snapshot -> pre-window -> retire -> measurement
    const lastWarmupIdx = arrayLastIndexOf(eventsLog, 'warmup_http');
    const firstMeasurementIdx = arrayFindIndex(eventsLog, (e) => e === 'measurement_http');
    const preMeasRetireIdx = arrayLastIndexOf(eventsLog, 'retire_idle_http');
    const preWindowBeforeMeas = arrayFilter(
      eventsLog.slice(lastWarmupIdx + 1, preMeasRetireIdx),
      (e) => e === 'observe_dataset_snapshot' || e === 'capture_pre_window',
    );
    assert.ok(lastWarmupIdx >= 0 && firstMeasurementIdx > lastWarmupIdx);
    assert.ok(
      preMeasRetireIdx > lastWarmupIdx && preMeasRetireIdx < firstMeasurementIdx,
      'idle HTTP retirement runs strictly between warmup/pre-window capture and measurement start',
    );
    assert.ok(
      arrayIncludes(preWindowBeforeMeas, 'observe_dataset_snapshot') &&
        arrayIncludes(preWindowBeforeMeas, 'capture_pre_window'),
      'both observeDatasetSnapshot and captureScenarioBPreWindow finish before idle retirement',
    );
    assert.equal(
      server.getConnectionCount(), 3,
      'ingress (1), warmup (2), and measurement (3) each open one fresh socket and reuse keep-alive',
    );

    // Also verify direct adapter.retireIdleHttpConnections() surface on createScenarioBTargetAdapter
    const directAdapter = await createScenarioBTargetAdapter({
      targetId: SCENARIO_B_TARGET_ID.LAGRANGE_3NODE,
      dataset,
      createPgClient: createScenarioBStubPgClient([]),
      createHttpServiceClient: (opts) =>
        createHttpServiceClient({...opts, idleSocketTimeoutMs: null}),
      endpoint: {host: LOCALHOST, port: 5432},
      httpEndpoint: {host: LOCALHOST, port: server.port},
      credentials: {user: 'bench', password: 'bench', database: 'bench'},
    });
    try {
      const directEmpty = await directAdapter.retireIdleHttpConnections();
      assert.deepEqual(directEmpty, {retiredClients: 0, retiredSockets: 0, timedOutSockets: 0});
    } finally {
      await directAdapter.close();
    }
  } finally {
    await server.close();
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
});

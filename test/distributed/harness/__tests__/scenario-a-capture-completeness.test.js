// Positive and negative controls for Scenario A/B telemetry capture boundaries:
// post-header body timeout vs invalid JSON vs disconnect (local and remote
// httpFromHost), fenced pre-window cursor advancement/refusal/drift, paging,
// withoutSample, mid-window restarts, and campaign-level retained cursor hygiene.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  COMPARATIVE_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  createTransactionTelemetryCollectors,
  runComparativeCampaign,
} from '../comparative-benchmark-campaign-runner.js';
import {
  captureWindowAlignedPreMeasurementCursor,
} from '../raw-observation-transaction-telemetry.js';
import {COMMITTED_SERVER_OUTCOME} from '../raw-observation-transaction-telemetry-join.js';
import {httpFromHost} from '../real-product-remote-shell.js';
import {
  arrayFilter,
  arrayMap,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';

const TELEMETRY_PORT = 8081;
const NODE_1_ADDRESS = '10.0.0.1';
const NODE_2_ADDRESS = '10.0.0.2';

const MANIFEST = buildComparativeCampaignManifest({
  campaignId: 'bench-cap-1',
  profile: COMPARATIVE_SMOKE_PROFILE,
  targets: ['lagrange', 'pg-single-primary'],
});
const HEADER = Object.freeze({
  executionTarget: 'lab',
  physicalHosts: [],
  harness: {gitCommit: 'f'.repeat(40), driverSourceSha256: null, adapterIds: []},
});
const CONTENT = `sha256:${'c'.repeat(64)}`;

function buildHealthyResourceResponse() {
  return {
    status: 200,
    json: {
      diagnostics: {
        resources: {
          latest: {
            sampleId: 9,
            process: {
              sampleIntervalMs: 1000,
              eventLoopDelayMs: 2.0,
              eventLoopUtilizationPercent: 25.0,
              mainThreadCpuPercent: 20.0,
              processCpuCores: 1.0,
              hostCpuUtilizationPercent: 20.0,
            },
            io: {writeBytesDelta: 1024, writeBytesPerSec: 1024},
          },
        },
      },
    },
  };
}

function buildCursorTelemetryEnvelope({
  nodeId,
  bootIncarnation = 1,
  telemetryEpoch = 1,
  sinceSequence = 0,
  lastCompletionSequence = 0,
  sampleSequences = [],
} = {}) {
  return {
    schemaVersion: 1,
    nodeId,
    bootIncarnation,
    capturedAtEpochMs: 1000,
    capturedAtMonotonicMs: 1000,
    timeOriginEpochMs: 0,
    answerBuildMs: 1.5,
    sinceSequence,
    sections: {
      coordinator: {
        availability: 'measured',
        telemetryEpoch,
        observationCount: lastCompletionSequence,
        observations: {},
        samples: {
          lastCompletionSequence,
          droppedCount: 0,
          moreFollows: false,
          nextSinceSequence: lastCompletionSequence,
          entries: arrayMap(sampleSequences, (seq) => ({
            completionSequence: seq,
            identity: {sessionId: 'sess-1', transactionId: `tx-${seq}`, transactionEpoch: 1},
            startedAtMonotonicMs: seq * 10,
            outcome: COMMITTED_SERVER_OUTCOME,
            operations: [],
          })),
        },
        withoutSample: {droppedCount: 0, entries: []},
      },
      delivery: {
        availability: 'measured',
        telemetryEpoch,
        observationCount: lastCompletionSequence,
        observations: {},
        requests: {entries: []},
      },
    },
  };
}

function campaignProduct(containerId) {
  return {
    role: 'node', host: NODE_1_ADDRESS, containerId, imageRef: 'img:1',
    imageId: `sha256:${'a'.repeat(64)}`, repoDigest: 'img@sha256:1', entrypoint: ['x'],
    cmd: [], startedAt: '2026-11-01T10:00:00Z', reportedVersion: '1', contentIdentity: CONTENT,
    imageStore: 'containerd', provenance: 'registry:img@sha256:1',
  };
}

function campaignDeployment(runId) {
  return {
    targetId: runId,
    runClass: 'research',
    roles: [{
      role: 'lagrange-node', host: NODE_1_ADDRESS, address: NODE_1_ADDRESS,
      containerId: 'c1', nodeId: 'n1',
    }],
    endpoint: {host: NODE_1_ADDRESS, port: 5432, containerId: 'c1'},
    access: {connection: {user: 'postgres', database: 'postgres'}},
    storage: [],
    hosts: [],
    readiness: {state: 'ready'},
    placement: null,
    identity: {products: [campaignProduct('c1')]},
  };
}

function campaignHarness(overrides = {}) {
  const records = [];
  let clock = 0;
  const deps = {
    now: () => clock,
    recordOwner: {
      validateCampaignHeader: (header) => header,
      validateRunRecord: (record) => record,
      computeRunObservationsDigest: (record) => `sha256:${'d'.repeat(63)}` +
        String(record.plan.orderIndex % 10),
    },
    deadlineAt: null,
    deployRun: async (run) => campaignDeployment(run.runId),
    runSemanticGate: async ({deployment: deployed}) => ({
      gate: {status: 'passed'}, deployment: deployed, events: [],
    }),
    inspectProducts: async () => [campaignProduct('c1')],
    teardownRun: async () => ({complete: true, removed: [], unclosed: []}),
    appendRecords: async (lines) => records.push(...lines),
    ...overrides,
  };
  return {deps, records, advanceClock: (ms) => {
    clock += ms;
  }};
}

test('defaultLocalFetchHttpJson preserves timedOut, error, and stage on post-header body abort',
  async (t) => {
    const telemetryTimeoutMs = 25;
    t.mock.timers.enable({apis: ['setTimeout']});
    let abortedDuringBody = false;
    t.mock.method(globalThis, 'fetch', async (_url, {signal}) => ({
      status: 200,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          abortedDuringBody = true;
          reject(signal.reason);
        }, {once: true});
        t.mock.timers.tick(telemetryTimeoutMs);
      }),
    }));
    const pre = await captureWindowAlignedPreMeasurementCursor(
      [NODE_1_ADDRESS], {telemetryTimeoutMs},
    );
    const [node] = pre.preMeasurementNodes;
    assert.equal(abortedDuringBody, true);
    assert.equal(node.stage, 'aligned-pre');
    assert.equal(node.httpStatus, 200);
    assert.equal(node.state, 'TIMED_OUT');
    assert.equal(node.reason, 'response body timed out');
    assert.ok(typeof node.error === 'string' && node.error.length > 0);

    let postCalls = 0;
    const collectors = createTransactionTelemetryCollectors({
      fetchHttpJson: async () => {
        postCalls += 1;
        return {status: 200, json: buildCursorTelemetryEnvelope({nodeId: 'node-1'})};
      },
      port: TELEMETRY_PORT,
    });
    const collected = await collectors.collectTransactionTelemetryWindow({
      deployment: {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}]},
      windowAlignedTelemetry: pre,
    });
    assert.equal(postCalls, 0);
    assert.equal(collected.status, 'unavailable');
    assert.equal(collected.nodes[0].state, 'TIMED_OUT');
    assert.equal(collected.nodes[0].stage, 'aligned-pre');
    assert.equal(collected.nodes[0].httpStatus, 200);
    assert.equal(collected.nodes[0].reason, 'response body timed out');
    assert.ok(typeof collected.nodes[0].error === 'string' && collected.nodes[0].error.length > 0);
  });

test('defaultLocalFetchHttpJson separates invalid JSON, post-header disconnect, ' +
  'and pre-header disconnect', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new globalThis.Response('{', {status: 200}));
  const malformedPre = await captureWindowAlignedPreMeasurementCursor([NODE_1_ADDRESS]);
  assert.equal(malformedPre.preMeasurementNodes[0].state, 'MALFORMED');
  assert.equal(malformedPre.preMeasurementNodes[0].stage, 'aligned-pre');
  assert.equal(malformedPre.preMeasurementNodes[0].httpStatus, 200);
  assert.ok(typeof malformedPre.preMeasurementNodes[0].error === 'string' &&
    malformedPre.preMeasurementNodes[0].error.length > 0);

  t.mock.method(globalThis, 'fetch', async () => ({
    status: 200,
    json: async () => {
      throw new TypeError('terminated');
    },
  }));
  const bodyDiscPre = await captureWindowAlignedPreMeasurementCursor([NODE_1_ADDRESS]);
  assert.equal(bodyDiscPre.preMeasurementNodes[0].state, 'UNREACHABLE');
  assert.equal(bodyDiscPre.preMeasurementNodes[0].stage, 'aligned-pre');
  assert.equal(bodyDiscPre.preMeasurementNodes[0].httpStatus, 200);
  assert.equal(bodyDiscPre.preMeasurementNodes[0].reason, 'response body disconnected');
  assert.match(bodyDiscPre.preMeasurementNodes[0].error, /terminated/u);

  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('ECONNRESET');
  });
  const preDisc = await captureWindowAlignedPreMeasurementCursor([NODE_1_ADDRESS]);
  assert.equal(preDisc.preMeasurementNodes[0].state, 'UNREACHABLE');
  assert.equal(preDisc.preMeasurementNodes[0].stage, 'aligned-pre');
  assert.match(preDisc.preMeasurementNodes[0].error, /ECONNRESET/u);
});

test('real remote httpFromHost path separates invalid JSON, curl-28 timeout, ' +
  'pre-spawn deadlineExpired, and curl disconnects', async () => {
  const deployment = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'}]};
  const makeRemoteCollector = (sshRun, timeoutMs = 5000) =>
    createTransactionTelemetryCollectors({
      fetchHttpJson: ({url, signal}) =>
        httpFromHost({sshRun, opts: {}, from: '10.0.0.9', url, signal, timeoutMs}),
      port: TELEMETRY_PORT,
    });

  const badJson = await makeRemoteCollector(
    async () => '{\nhttp_status=200',
  ).captureTransactionTelemetryCursor({deployment});
  assert.equal(badJson.nodes[0].state, 'MALFORMED');
  assert.equal(badJson.nodes[0].stage, 'outer-pre');
  assert.equal(badJson.nodes[0].httpStatus, 200);
  assert.match(badJson.nodes[0].error, /invalid_json_response/u);

  const curl28 = await makeRemoteCollector(async () => {
    throw Object.assign(new Error('curl: (28) Operation timed out'), {code: 28});
  }).captureTransactionTelemetryCursor({deployment});
  assert.equal(curl28.nodes[0].state, 'TIMED_OUT');
  assert.equal(curl28.nodes[0].stage, 'outer-pre');

  let spawned = 0;
  const expired = await makeRemoteCollector(async () => {
    spawned += 1;
    return '';
  }, 0).captureTransactionTelemetryCursor({deployment});
  assert.equal(spawned, 0);
  assert.equal(expired.nodes[0].state, 'TIMED_OUT');
  assert.equal(expired.nodes[0].stage, 'outer-pre');

  const status000 = await makeRemoteCollector(
    async () => '\nhttp_status=000',
  ).captureTransactionTelemetryCursor({deployment});
  assert.equal(status000.nodes[0].state, 'UNREACHABLE');
  assert.equal(status000.nodes[0].stage, 'outer-pre');

  const curl56 = await makeRemoteCollector(async () => {
    throw Object.assign(new Error('curl: (56) Recv failure: Connection reset by peer'), {code: 56});
  }).captureTransactionTelemetryCursor({deployment});
  assert.equal(curl56.nodes[0].state, 'UNREACHABLE');
  assert.equal(curl56.nodes[0].stage, 'outer-pre');
});

test('pre-window cursors advance via fenced sinceSequence/bootIncarnation/telemetryEpoch across ' +
  'aligned and retained trials', async () => {
  const seenUrls = [];
  let currentLastSeq = 10;
  let currentSamples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const fetchHttpJson = async ({url}) => {
    if (stringIncludes(url, '/services')) return buildHealthyResourceResponse();
    seenUrls.push(url);
    const parsed = new URL(url);
    const reqSince = Number(parsed.searchParams.get('sinceSequence') ?? 0);
    const reqBoot = parsed.searchParams.get('bootIncarnation');
    const reqEpoch = parsed.searchParams.get('telemetryEpoch');
    if (reqSince > 0) {
      assert.equal(reqBoot, '3');
      assert.equal(reqEpoch, '7');
    }
    return {
      status: 200,
      json: buildCursorTelemetryEnvelope({
        nodeId: 'node-1',
        bootIncarnation: 3,
        telemetryEpoch: 7,
        sinceSequence: reqSince,
        lastCompletionSequence: currentLastSeq,
        sampleSequences: arrayFilter(currentSamples, (s) => s > reqSince),
      }),
    };
  };
  const deployment = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}]};
  const collectors = createTransactionTelemetryCollectors({fetchHttpJson, port: TELEMETRY_PORT});

  const outer1 = await collectors.captureTransactionTelemetryCursor({deployment});
  assert.equal(outer1.nodes[0].sinceSequence, 10);
  currentLastSeq = 12;
  currentSamples = [...currentSamples, 11, 12];
  const alignedPre1 = await captureWindowAlignedPreMeasurementCursor(
    [{
      nodeId: 'node-1',
      address: NODE_1_ADDRESS,
      startAfter: {
        nodeId: 'node-1', address: NODE_1_ADDRESS,
        sinceSequence: outer1.nodes[0].sinceSequence,
        bootIncarnation: outer1.nodes[0].bootIncarnation,
        telemetryEpoch: outer1.nodes[0].telemetryEpoch,
      },
    }],
    {fetchTelemetryHttpJson: fetchHttpJson, telemetryPort: TELEMETRY_PORT},
  );
  assert.equal(alignedPre1.preMeasurementNodes[0].sinceSequence, 12);
  currentLastSeq = 15;
  currentSamples = [...currentSamples, 13, 14, 15];
  const trial1 = await collectors.collectTransactionTelemetryWindow({
    deployment,
    preWindowCursor: outer1,
    windowAlignedTelemetry: alignedPre1,
  });
  assert.deepEqual(arrayMap(trial1.samples, (s) => s.completionSequence), [13, 14, 15]);
  assert.deepEqual(trial1.endCursor.nodes, [{
    nodeId: 'node-1', address: NODE_1_ADDRESS, state: 'ANSWERED',
    sinceSequence: 15, bootIncarnation: 3, telemetryEpoch: 7,
  }]);

  const outer2 = await collectors.captureTransactionTelemetryCursor({
    deployment,
    priorCursor: trial1.endCursor,
  });
  assert.equal(outer2.nodes[0].sinceSequence, 15);
  assert.deepEqual(arrayMap(seenUrls, (u) => new URL(u).search), [
    '?sinceSequence=0',
    '?sinceSequence=10&bootIncarnation=3&telemetryEpoch=7',
    '?sinceSequence=12&bootIncarnation=3&telemetryEpoch=7',
    '?sinceSequence=15&bootIncarnation=3&telemetryEpoch=7',
  ]);
});

test('fenced pre-window cursor fails closed on malformed startAfter, boundary drift, ' +
  'bad priorCursor, and 409 refusal', async () => {
  let calls = 0;
  const validStart = {
    nodeId: 'node-1', address: NODE_1_ADDRESS,
    sinceSequence: 10, bootIncarnation: 2, telemetryEpoch: 5,
  };
  for (const bad of [
    null,
    {...validStart, address: NODE_2_ADDRESS},
    {...validStart, nodeId: 'node-2'},
    {...validStart, sinceSequence: -1},
    {...validStart, sinceSequence: 1.5},
    {...validStart, bootIncarnation: 0},
    {...validStart, telemetryEpoch: null},
  ]) {
    const pre = await captureWindowAlignedPreMeasurementCursor(
      [{nodeId: 'node-1', address: NODE_1_ADDRESS, startAfter: bad}],
      {
        fetchTelemetryHttpJson: async () => {
          calls += 1;
          return {status: 200, json: {}};
        },
        telemetryPort: TELEMETRY_PORT,
      },
    );
    assert.equal(pre.preMeasurementNodes[0].state, 'MALFORMED');
    assert.equal(pre.preMeasurementNodes[0].stage, 'aligned-pre');
  }
  assert.equal(calls, 0);

  const drifts = [
    {nodeId: 'node-other', bootIncarnation: 2, telemetryEpoch: 5,
      sinceSequence: 10, lastCompletionSequence: 12},
    {nodeId: 'node-1', bootIncarnation: 3, telemetryEpoch: 5,
      sinceSequence: 10, lastCompletionSequence: 12},
    {nodeId: 'node-1', bootIncarnation: 2, telemetryEpoch: 6,
      sinceSequence: 10, lastCompletionSequence: 12},
    {nodeId: 'node-1', bootIncarnation: 2, telemetryEpoch: 5,
      sinceSequence: 10, lastCompletionSequence: 9},
    {nodeId: 'node-1', bootIncarnation: 2, telemetryEpoch: 5,
      sinceSequence: 0, lastCompletionSequence: 12},
  ];
  for (const drift of drifts) {
    const pre = await captureWindowAlignedPreMeasurementCursor(
      [{nodeId: 'node-1', address: NODE_1_ADDRESS, startAfter: validStart}],
      {
        fetchTelemetryHttpJson: async () => ({
          status: 200,
          json: buildCursorTelemetryEnvelope(drift),
        }),
        telemetryPort: TELEMETRY_PORT,
      },
    );
    assert.equal(pre.preMeasurementNodes[0].state, 'MALFORMED');
    assert.equal(pre.preMeasurementNodes[0].stage, 'aligned-pre');
  }

  const unlabelledDep = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS}]};
  const okPrior = {
    nodes: [{
      nodeId: 'server-n1', address: NODE_1_ADDRESS, state: 'ANSWERED',
      sinceSequence: 10, bootIncarnation: 2, telemetryEpoch: 5,
    }],
  };
  const okOuter = await createTransactionTelemetryCollectors({
    fetchHttpJson: async () => ({
      status: 200,
      json: buildCursorTelemetryEnvelope({
        nodeId: 'server-n1', bootIncarnation: 2, telemetryEpoch: 5,
        sinceSequence: 10, lastCompletionSequence: 12,
      }),
    }),
    port: TELEMETRY_PORT,
  }).captureTransactionTelemetryCursor({deployment: unlabelledDep, priorCursor: okPrior});
  assert.equal(okOuter.nodes[0].state, 'ANSWERED');
  assert.equal(okOuter.nodes[0].nodeId, 'server-n1');

  let badPriorCalls = 0;
  const badPriorCollector = createTransactionTelemetryCollectors({
    fetchHttpJson: async () => {
      badPriorCalls += 1;
      return {status: 200, json: {}};
    },
    port: TELEMETRY_PORT,
  });
  for (const badPrior of [{nodes: null}, {nodes: []}, {nodes: [{address: NODE_2_ADDRESS}]}]) {
    const res = await badPriorCollector.captureTransactionTelemetryCursor({
      deployment: unlabelledDep, priorCursor: badPrior,
    });
    assert.equal(res.nodes[0].state, 'MALFORMED');
    assert.equal(res.nodes[0].stage, 'outer-pre');
  }
  assert.equal(badPriorCalls, 0);

  const refused = await captureWindowAlignedPreMeasurementCursor(
    [{nodeId: 'node-1', address: NODE_1_ADDRESS, startAfter: validStart}],
    {
      fetchTelemetryHttpJson: async () => ({
        status: 409,
        json: {reason: 'OTHER_BOOT_INCARNATION'},
      }),
      telemetryPort: TELEMETRY_PORT,
    },
  );
  assert.equal(refused.preMeasurementNodes[0].state, 'HTTP_REFUSED');
  assert.equal(refused.preMeasurementNodes[0].httpStatus, 409);
  assert.equal(refused.preMeasurementNodes[0].reason, 'OTHER_BOOT_INCARNATION');
  assert.equal(refused.preMeasurementNodes[0].stage, 'aligned-pre');
});

test('fenced cursors preserve paging, withoutSample, droppedCount, restarts, ' +
  'and truncated page-cap omission of endCursor', async () => {
  const makePage = ({
    bootIncarnation = 3,
    sinceSequence,
    lastCompletionSequence,
    sampleSequences,
    moreFollows = false,
    nextSinceSequence = lastCompletionSequence,
    droppedCount = 0,
    withoutSampleEntries = [],
  }) => {
    const env = buildCursorTelemetryEnvelope({
      nodeId: 'node-1',
      bootIncarnation,
      telemetryEpoch: 7,
      sinceSequence,
      lastCompletionSequence,
      sampleSequences,
    });
    env.sections.coordinator.samples.moreFollows = moreFollows;
    env.sections.coordinator.samples.nextSinceSequence = nextSinceSequence;
    env.sections.coordinator.samples.droppedCount = droppedCount;
    env.sections.coordinator.withoutSample.entries = withoutSampleEntries;
    return {status: 200, json: env};
  };
  const preWithout = [{completionSequence: 2, identity: {transactionId: 'pre-ws'}}];
  const postWithout = [
    ...preWithout,
    {completionSequence: 5, identity: {transactionId: 'in-window-ws'}},
  ];
  const deployment = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'node-1'}]};

  let callIndex = 0;
  const pagedResponses = [
    makePage({sinceSequence: 10, lastCompletionSequence: 12, sampleSequences: [11, 12],
      withoutSampleEntries: preWithout}),
    makePage({sinceSequence: 12, lastCompletionSequence: 16, sampleSequences: [13, 14],
      moreFollows: true, nextSinceSequence: 14, droppedCount: 0,
      withoutSampleEntries: postWithout}),
    makePage({sinceSequence: 14, lastCompletionSequence: 16, sampleSequences: [15, 16],
      moreFollows: false, nextSinceSequence: 16, droppedCount: 0,
      withoutSampleEntries: postWithout}),
  ];
  const pagedFetch = async ({url}) => {
    if (stringIncludes(url, '/services')) return buildHealthyResourceResponse();
    const next = pagedResponses[callIndex];
    callIndex += 1;
    return next;
  };
  const pre = await captureWindowAlignedPreMeasurementCursor(
    [{
      nodeId: 'node-1',
      address: NODE_1_ADDRESS,
      startAfter: {
        nodeId: 'node-1', address: NODE_1_ADDRESS,
        sinceSequence: 10, bootIncarnation: 3, telemetryEpoch: 7,
      },
    }],
    {fetchTelemetryHttpJson: pagedFetch, telemetryPort: TELEMETRY_PORT},
  );
  const collectors = createTransactionTelemetryCollectors({
    fetchHttpJson: pagedFetch, port: TELEMETRY_PORT,
  });
  const collected = await collectors.collectTransactionTelemetryWindow({
    deployment, windowAlignedTelemetry: pre,
  });
  assert.equal(collected.status, 'measured');
  assert.equal(collected.pageCount, 2);
  assert.equal(collected.nodes[0].windowComparable, true);
  assert.equal(collected.nodes[0].samplesDroppedCount, 0);
  assert.deepEqual(arrayMap(collected.samples, (s) => s.completionSequence), [13, 14, 15, 16]);
  assert.deepEqual(
    arrayMap(collected.withoutSample, (w) => w.identity.transactionId),
    ['in-window-ws'],
  );
  assert.equal(collected.endCursor.nodes[0].sinceSequence, 16);

  const restartedRefused = await createTransactionTelemetryCollectors({
    fetchHttpJson: async () => ({status: 409, json: {reason: 'OTHER_BOOT_INCARNATION'}}),
    port: TELEMETRY_PORT,
  }).collectTransactionTelemetryWindow({deployment, windowAlignedTelemetry: pre});
  assert.equal(restartedRefused.nodes[0].state, 'HTTP_REFUSED');
  assert.equal(restartedRefused.nodes[0].stage, 'post');
  assert.equal(restartedRefused.nodes[0].reason, 'OTHER_BOOT_INCARNATION');
  assert.equal(Object.hasOwn(restartedRefused, 'endCursor'), false);

  const preZero = await captureWindowAlignedPreMeasurementCursor(
    [{nodeId: 'node-1', address: NODE_1_ADDRESS}],
    {
      fetchTelemetryHttpJson: async ({url}) => stringIncludes(url, '/services') ?
        buildHealthyResourceResponse() :
        makePage({sinceSequence: 0, lastCompletionSequence: 0, sampleSequences: []}),
      telemetryPort: TELEMETRY_PORT,
    },
  );
  const restartedZero = await createTransactionTelemetryCollectors({
    fetchHttpJson: async () => makePage({
      bootIncarnation: 4, sinceSequence: 0, lastCompletionSequence: 2, sampleSequences: [1, 2],
    }),
    port: TELEMETRY_PORT,
  }).collectTransactionTelemetryWindow({deployment, windowAlignedTelemetry: preZero});
  assert.equal(restartedZero.status, 'unavailable');
  assert.equal(restartedZero.nodes[0].state, 'UNAVAILABLE');
  assert.equal(restartedZero.nodes[0].windowComparable, false);
  assert.equal(Object.hasOwn(restartedZero, 'endCursor'), false);

  let truncSeq = 12;
  const truncated = await createTransactionTelemetryCollectors({
    fetchHttpJson: async () => {
      const since = truncSeq;
      truncSeq += 1;
      return makePage({
        sinceSequence: since,
        lastCompletionSequence: 999,
        sampleSequences: [truncSeq],
        moreFollows: true,
        nextSinceSequence: truncSeq,
        withoutSampleEntries: postWithout,
      });
    },
    port: TELEMETRY_PORT,
  }).collectTransactionTelemetryWindow({deployment, windowAlignedTelemetry: pre});
  assert.equal(truncated.status, 'unavailable');
  assert.equal(truncated.pageCount, 128);
  assert.equal(truncated.nodes[0].state, 'UNAVAILABLE');
  assert.equal(truncated.nodes[0].windowComparable, false);
  assert.equal(truncated.nodes[0].reason, 'Telemetry page limit exceeded');
  assert.equal(Object.hasOwn(truncated, 'endCursor'), false);
});

test('campaign: retained session advances fenced telemetry cursor, strips endCursor, ' +
  'clears on failure, fresh runs stay at 0, and restart returns 409', async () => {
  const seenPriorCursors = [];
  const seenWorkloadPreCursors = [];
  let seq = 10;
  let collectCall = 0;
  const makeRun = (runId, trialIndex, deploymentGroup, freshDeployment) => ({
    ...MANIFEST.runs[0], runId, trialIndex, deploymentGroup, freshDeployment,
  });
  const okWorkload = (run) => ({
    observations: {
      runStatus: 'completed',
      accounting: {offered: 1, issued: 1, committed: 1, unissued: 0},
    },
    correctness: {semanticGate: {status: 'passed'}},
    plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
    dataset: {resetMethod: 'created-and-loaded'},
    loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
    failure: null,
    runId: run.runId,
  });

  // 1. Fresh non-session runs never carry priorCursor across runs:
  const fresh = campaignHarness({
    captureTransactionTelemetryCursor: async ({priorCursor = null}) => {
      seenPriorCursors.push(priorCursor);
      return {
        capturedAt: '2026-12-19T00:00:00Z',
        preWindowCaptureElapsedMs: 5,
        nodes: [{
          nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED',
          sinceSequence: seq, bootIncarnation: 2, telemetryEpoch: 5,
        }],
      };
    },
    executeWorkloadRun: async ({run, preWindowCursor = null}) => {
      seenWorkloadPreCursors.push(preWindowCursor);
      seq += 20;
      return okWorkload(run);
    },
    collectTransactionTelemetryWindow: async () => ({
      status: 'measured',
      collectionElapsedMs: 4,
      nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
      samples: [],
      withoutSample: [],
      endCursor: {
        nodes: [{
          nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED',
          sinceSequence: seq, bootIncarnation: 2, telemetryEpoch: 5,
        }],
      },
    }),
  });
  await runComparativeCampaign({
    manifest: {
      ...MANIFEST,
      plan: {...MANIFEST.plan, profileClass: 'research'},
      runs: [makeRun('fresh-1', 1, null, true), makeRun('fresh-2', 1, null, true)],
    },
    header: HEADER,
    deps: fresh.deps,
  });
  assert.deepEqual(seenPriorCursors, [null, null]);
  assert.equal(seenWorkloadPreCursors[0].nodes[0].sinceSequence, 10);
  assert.equal(seenWorkloadPreCursors[1].nodes[0].sinceSequence, 30);
  assert.equal(
    Object.hasOwn(fresh.records[1].observations.transactionTelemetry, 'endCursor'),
    false,
  );

  // 2. Retained session advances Trial 1->2, clears on Trial 2 unavailable telemetry -> Trial 3=null:
  seenPriorCursors.length = 0;
  seq = 10;
  const sess = campaignHarness({
    captureTransactionTelemetryCursor: async ({priorCursor = null}) => {
      seenPriorCursors.push(priorCursor);
      return {
        capturedAt: '2026-12-19T00:00:00Z',
        preWindowCaptureElapsedMs: 5,
        nodes: [{
          nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED',
          sinceSequence: seq, bootIncarnation: 2, telemetryEpoch: 5,
        }],
      };
    },
    executeWorkloadRun: async ({run}) => {
      seq += 20;
      return okWorkload(run);
    },
    collectTransactionTelemetryWindow: async () => {
      collectCall += 1;
      if (collectCall === 2) {
        return {
          status: 'unavailable',
          collectionElapsedMs: 4,
          nodes: [{nodeId: 'n1', state: 'TIMED_OUT', stage: 'aligned-pre'}],
          samples: [],
          withoutSample: [],
        };
      }
      return {
        status: 'measured',
        collectionElapsedMs: 4,
        nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
        samples: [],
        withoutSample: [],
        endCursor: {
          nodes: [{
            nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED',
            sinceSequence: seq, bootIncarnation: 2, telemetryEpoch: 5,
          }],
        },
      };
    },
  });
  await runComparativeCampaign({
    manifest: {
      ...MANIFEST,
      plan: {...MANIFEST.plan, profileClass: 'research'},
      runs: [
        makeRun('sess-1', 1, 'grp-1', true),
        makeRun('sess-2', 2, 'grp-1', false),
        makeRun('sess-3', 3, 'grp-1', false),
      ],
    },
    header: HEADER,
    deps: sess.deps,
  });
  assert.equal(seenPriorCursors.length, 3);
  assert.equal(seenPriorCursors[0], null);
  assert.equal(seenPriorCursors[1].nodes[0].sinceSequence, 30);
  assert.equal(seenPriorCursors[2], null);
  assert.equal(
    Object.hasOwn(sess.records[1].observations.transactionTelemetry, 'endCursor'),
    false,
  );

  // 3. Between-trial restart with real collector triggers HTTP 409 OTHER_BOOT_INCARNATION:
  let boot = 2;
  let outerReads = 0;
  const realCollectors = createTransactionTelemetryCollectors({
    fetchHttpJson: async ({url}) => {
      const parsed = new URL(url);
      const reqSince = Number(parsed.searchParams.get('sinceSequence') ?? 0);
      const reqBoot = Number(parsed.searchParams.get('bootIncarnation') ?? 0);
      if (reqSince > 0 && reqBoot !== boot) {
        return {status: 409, json: {reason: 'OTHER_BOOT_INCARNATION'}};
      }
      return {
        status: 200,
        json: buildCursorTelemetryEnvelope({
          nodeId: 'n1', bootIncarnation: boot, telemetryEpoch: 5,
          sinceSequence: reqSince, lastCompletionSequence: 15,
        }),
      };
    },
  });
  const restart = campaignHarness({
    captureTransactionTelemetryCursor: async (ctx) => {
      outerReads += 1;
      if (outerReads === 2) boot = 3;
      return realCollectors.captureTransactionTelemetryCursor(ctx);
    },
    collectTransactionTelemetryWindow: (ctx) =>
      realCollectors.collectTransactionTelemetryWindow(ctx),
    executeWorkloadRun: async ({run}) => okWorkload(run),
  });
  await runComparativeCampaign({
    manifest: {
      ...MANIFEST,
      plan: {...MANIFEST.plan, profileClass: 'research'},
      runs: [makeRun('rst-1', 1, 'grp-rst', true), makeRun('rst-2', 2, 'grp-rst', false)],
    },
    header: HEADER,
    deps: restart.deps,
  });
  const trial2Node = restart.records[2].observations.transactionTelemetry.nodes[0];
  assert.equal(trial2Node.state, 'HTTP_REFUSED');
  assert.equal(trial2Node.stage, 'outer-pre');
  assert.equal(trial2Node.reason, 'OTHER_BOOT_INCARNATION');
  assert.equal(trial2Node.windowComparable, false);
});

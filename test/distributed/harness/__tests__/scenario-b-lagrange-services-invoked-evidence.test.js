// Services-invoked evidence (Quest scenario-b-lagrange-services-invoked-evidence): the
// adapter derives servicesInvoked from the completed runtime-trace stage spans of a recorded
// real response, and the unchanged admission rule judges it against the planned oracle.
import zlib from 'node:zlib';
import tap from '../../../../src/test-helpers/tap.js';
import {LIFECYCLE_STATE} from '../../../../src/service/request-cell-fanout-contract.js';
import {ADMISSION_REASON} from '../benchmark-claim-admission.js';
import {OPERATION_OUTCOME} from '../benchmark-operation-outcome.js';
import {
  arrayFilter,
  arrayMap,
  arrayPush,
  objectKeys,
} from '../real-product-captured-intrinsics.js';
import {checkScenarioB} from '../scenario-b-claim-admission.js';
import {describeScenarioBWorkloadIdentity} from '../scenario-b-run.js';
import {
  buildLagrangeHttpServiceResponse,
  createScenarioBTargetAdapter,
} from '../scenario-b-workload-adapters.js';
import {
  RECORDED_O2_WITNESS,
  STAGE_NAME_TO_RUNTIME_BINDING,
  encodeRuntimeExecutionTraceHeader,
  recordedResponseHeaders,
} from './scenario-b-lagrange-recorded-responses-fixture.js';

const objectEntries = Object.entries;

const RECORDED_IDENTITY_CACHE = [];
function recordedIdentity() {
  if (RECORDED_IDENTITY_CACHE.length === 0) {
    arrayPush(RECORDED_IDENTITY_CACHE, describeScenarioBWorkloadIdentity(
      RECORDED_O2_WITNESS.plan.workload, RECORDED_O2_WITNESS.subkind,
    ));
  }
  return RECORDED_IDENTITY_CACHE[0];
}

function decodedRuntimeTrace(headers) {
  const raw = headers['x-lagrange-runtime-execution-trace'];
  const inflated = zlib.inflateRawSync(Buffer.from(raw.slice(3), 'base64'));
  return JSON.parse(inflated.toString('utf8'));
}

function outerWindowOf(spans) {
  const starts = arrayMap(spans, (s) => Number(s.issuedAtMs ?? s.startedAtMs));
  const ends = arrayMap(spans, (s) => Number(s.endedAtMs));
  return [Math.min(...starts) - 1, Math.max(...ends) + 1];
}

// The in-process compiled-service harness hands the adapter its bridge trace and stage
// executions directly; the per-stage service names here are claims the adapter must ignore.
function inProcessRecordedResponse(shape, headers, body) {
  const rec = RECORDED_O2_WITNESS.recorded[shape];
  const trace = headers ? decodedRuntimeTrace(headers) : null;
  const perStageServiceNames = arrayMap(rec.spans, (s) => `${s.stageName}-risk`);
  const meta = Object.freeze({
    artifactDigest: RECORDED_O2_WITNESS.registration.artifactDigest,
    manifestDigest: RECORDED_O2_WITNESS.registration.manifestDigest,
    packageId: RECORDED_O2_WITNESS.registration.packageId,
    ...(trace ? {bridgeTrace: trace} : {}),
    executedProductStatementsCount: rec.spans.length,
    executionMode: 'colocated-compute-service',
    fanOutMaxInFlight: rec.maxConcurrentObserved,
    overlappingExecutionProven: shape === 'fan-out',
    serviceNames: perStageServiceNames,
    servicesInvoked: perStageServiceNames,
    stageExecutions: rec.spans,
    stageSpans: rec.spans,
  });
  const out = {...body};
  Object.defineProperties(out, {
    executionMetadata: {enumerable: false, value: meta},
    executionProvenance: {enumerable: false, value: meta},
  });
  return Object.freeze(out);
}

async function executeRecordedDecision(shape, {
  headers = recordedResponseHeaders(shape), transport = 'http', bodyExecution = null,
} = {}) {
  const rec = RECORDED_O2_WITNESS.recorded[shape];
  const identity = recordedIdentity();
  const body = structuredClone(rec.body);
  if (bodyExecution) body.execution = {...body.execution, ...bodyExecution};
  const [outerStart, outerEnd] = outerWindowOf(rec.spans);
  const serviceInvoker = async (cleanReq) => (transport === 'http' ?
    buildLagrangeHttpServiceResponse(
      body, outerStart, outerEnd, RECORDED_O2_WITNESS.registration, cleanReq, headers,
    ) :
    inProcessRecordedResponse(shape, headers, body));
  const adapter = await createScenarioBTargetAdapter({
    targetId: RECORDED_O2_WITNESS.targetId,
    dataset: identity.dataset,
    createPgClient: () => ({
      async connect() {},
      async end() {},
      async query() {
        return {rows: [], rowCount: 0};
      },
    }),
    serviceInvoker,
    endpoint: {host: '127.0.0.1', port: 5433},
  });
  try {
    return await adapter.executeDecision(identity.measurementOperations[rec.requestIndex]);
  } finally {
    await adapter.close();
  }
}

// Count of compiled-service refusals the unchanged admission rule gives the one committed
// request; every other planned request is recorded as a terminal failure, which the
// committed-request checks skip.
function compiledServiceRefusals(shape, response) {
  const rec = RECORDED_O2_WITNESS.recorded[shape];
  const identity = recordedIdentity();
  const requests = arrayMap(identity.measurementOperations, (_op, index) => (
    index === rec.requestIndex ? {
      index, outcome: OPERATION_OUTCOME.COMMITTED, completedAtMs: 1,
      attempts: [{attemptNo: 1, outcome: OPERATION_OUTCOME.COMMITTED}],
      effectSummary: {...response, ...response.executionProvenance},
    } : {index, outcome: OPERATION_OUTCOME.TERMINAL_FAILURE, attempts: []}
  ));
  const run = {
    scenario: RECORDED_O2_WITNESS.scenario, subkind: RECORDED_O2_WITNESS.subkind,
    targetId: RECORDED_O2_WITNESS.targetId, plan: RECORDED_O2_WITNESS.plan,
    observations: {runStatus: 'completed', requests},
  };
  const reasons = checkScenarioB(run, {
    scenario: RECORDED_O2_WITNESS.scenario, subkind: RECORDED_O2_WITNESS.subkind,
    claimKind: 'decision-throughput',
  }, ADMISSION_REASON);
  return arrayFilter(reasons, (r) => r === ADMISSION_REASON.COMPILED_RISK_SERVICE_MISSING).length;
}

const RECORDED_EXECUTED_STAGES = Object.freeze({
  'local-only': ['account'],
  'one-remote-stage': ['account', 'merchant'],
  'sequential': ['account', 'merchant', 'device'],
  'fan-out': ['account', 'device', 'related-account', 'merchant'],
  'nested-cycle-bounded-dag': ['account', 'device', 'related-account', 'merchant'],
});

const MERCHANT_BRANCH = 3;
const rebindBranch = (index, change) => (branches) => arrayMap(
  branches, (b, i) => (i === index ? change(b) : b),
);
const settledAs = (state) => (b) => ({
  ...b,
  terminalState: state,
  lifecycleStates: [
    LIFECYCLE_STATE.ISSUED, LIFECYCLE_STATE.QUEUED, LIFECYCLE_STATE.RUNNING, state,
  ],
});
// Timing fields stay, so the span-count and overlap checks still pass and the list decides.
const unfinished = (b) => {
  const {terminalState: _terminal, ...rest} = b;
  return {
    ...rest,
    lifecycleStates: [LIFECYCLE_STATE.ISSUED, LIFECYCLE_STATE.QUEUED, LIFECYCLE_STATE.RUNNING],
  };
};

// The recorded fan-out with the merchant branch changed: four spans, three completed
// distinct stages.
const FEWER_STAGE_REBINDS = Object.freeze({
  'repeated stage': rebindBranch(MERCHANT_BRANCH,
    (b) => ({...b, targetBindingName: STAGE_NAME_TO_RUNTIME_BINDING.device})),
  'unmapped binding': rebindBranch(MERCHANT_BRANCH,
    (b) => ({...b, targetBindingName: 'unknown-risk--call--evaluate-unknown'})),
  'unmapped binding carrying a stageName': rebindBranch(MERCHANT_BRANCH,
    (b) => ({...b, targetBindingName: 'unknown-risk--call--evaluate-unknown',
      stageName: 'merchant'})),
  'merchant failed': rebindBranch(MERCHANT_BRANCH, settledAs(LIFECYCLE_STATE.FAILED)),
  'merchant cancelled': rebindBranch(MERCHANT_BRANCH, settledAs(LIFECYCLE_STATE.CANCELLED)),
  'merchant unfinished': rebindBranch(MERCHANT_BRANCH, unfinished),
});

tap.test('services-invoked: recorded responses give the executed stages and pass the compiled-service rule', async (t) => {
  for (const [shape, expected] of objectEntries(RECORDED_EXECUTED_STAGES)) {
    const response = await executeRecordedDecision(shape);
    t.same(
      response.executionProvenance.servicesInvoked, expected,
      `${shape}: ordered distinct stages of the completed runtime-trace spans`,
    );
    t.equal(compiledServiceRefusals(shape, response), 0, `${shape}: admission accepts`);
  }
});

tap.test('services-invoked: a recorded fan-out that completed fewer distinct stages is refused', async (t) => {
  for (const [variant, rebind] of objectEntries(FEWER_STAGE_REBINDS)) {
    const response = await executeRecordedDecision('fan-out', {
      headers: recordedResponseHeaders('fan-out', rebind),
    });
    t.equal(response.executionProvenance.stageSpans.length, 4, `${variant}: four spans kept`);
    t.same(
      response.executionProvenance.servicesInvoked, ['account', 'device', 'related-account'],
      `${variant}: only the completed distinct stages`,
    );
    t.equal(compiledServiceRefusals('fan-out', response), 1, `${variant}: admission refuses`);
  }
  const allFailed = await executeRecordedDecision('fan-out', {
    headers: recordedResponseHeaders('fan-out', (branches) => arrayMap(
      branches, settledAs(LIFECYCLE_STATE.FAILED),
    )),
  });
  t.same(allFailed.executionProvenance.servicesInvoked, [], 'all four failed: empty list');
  t.equal(compiledServiceRefusals('fan-out', allFailed), 1, 'all four failed: admission refuses');
});

tap.test('services-invoked: a binding named after an Object.prototype member names no service', async (t) => {
  for (const bindingName of ['constructor', '__proto__', 'toString']) {
    const headers = recordedResponseHeaders('fan-out', rebindBranch(MERCHANT_BRANCH,
      (b) => ({...b, targetBindingName: bindingName})));
    for (const transport of ['http', 'in-process']) {
      const response = await executeRecordedDecision('fan-out', {headers, transport});
      t.same(
        response.executionProvenance.servicesInvoked, ['account', 'device', 'related-account'],
        `${bindingName} via ${transport}: only the mapped completed stages`,
      );
      t.equal(
        compiledServiceRefusals('fan-out', response), 1,
        `${bindingName} via ${transport}: admission refuses`,
      );
    }
  }
});

tap.test('services-invoked: absent, empty or corrupt runtime trace stays an explicit empty list', async (t) => {
  const rec = RECORDED_O2_WITNESS.recorded['fan-out'];
  const bodyClaims = {
    servicesInvoked: ['account-risk', 'device-risk', 'related-account-risk', 'merchant-risk'],
    stageSpans: rec.spans,
  };
  const cases = {
    'absent': null,
    'empty': {
      'x-lagrange-runtime-execution-trace': encodeRuntimeExecutionTraceHeader([], 3),
    },
    'corrupt': {'x-lagrange-runtime-execution-trace': 'z1:!!!not-valid-zlib-base64!!!'},
  };
  for (const [name, headers] of objectEntries(cases)) {
    const response = await executeRecordedDecision('fan-out', {
      headers, bodyExecution: bodyClaims,
    });
    t.same(response.executionProvenance.servicesInvoked, [], `${name}: explicit empty list`);
    t.equal(compiledServiceRefusals('fan-out', response), 1, `${name}: admission refuses`);
  }
  await t.rejects(
    executeRecordedDecision('fan-out', {headers: null}),
    {code: 'COMPILED_RISK_SERVICE_MISSING'},
    'absent trace and no body spans: the stage-execution check refuses first',
  );
  const inProcess = await executeRecordedDecision('fan-out', {
    headers: null, transport: 'in-process',
  });
  t.same(inProcess.executionProvenance.servicesInvoked, [], 'in-process without a bridge trace');
});

tap.test('services-invoked: one derivation for the HTTP and in-process transports', async (t) => {
  for (const shape of objectKeys(RECORDED_EXECUTED_STAGES)) {
    const viaHttp = await executeRecordedDecision(shape);
    const inProcess = await executeRecordedDecision(shape, {transport: 'in-process'});
    t.same(
      inProcess.executionProvenance.servicesInvoked, viaHttp.executionProvenance.servicesInvoked,
      `${shape}: same list from both transports`,
    );
  }
  const headers = recordedResponseHeaders('fan-out', FEWER_STAGE_REBINDS['merchant failed']);
  const viaHttp = await executeRecordedDecision('fan-out', {headers});
  const inProcess = await executeRecordedDecision('fan-out', {headers, transport: 'in-process'});
  t.same(inProcess.executionProvenance.servicesInvoked, ['account', 'device', 'related-account']);
  t.same(
    inProcess.executionProvenance.servicesInvoked, viaHttp.executionProvenance.servicesInvoked,
  );
});

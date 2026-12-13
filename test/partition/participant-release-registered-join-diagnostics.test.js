// Registered RELEASE diagnostics at the lifecycle receiver: the slow-response
// record and the trace a joining caller shares with the run it joined, failed
// joins' trigger and clock projections, and a real cutover's per-action hops.
// Split by subject from participant-release-protocol.test.js.
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import {ReplicaHandler} from '../../src/node/replica-handler-class.js';
import {
  PARTICIPANT_CUTOVER_BOUND as RELEASE_BOUND,
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
  PARTICIPANT_RELEASE_ACTION as RELEASE_ACTION,
  PARTICIPANT_RELEASE_SLOW_RESPONSE_LOG,
  PARTICIPANT_RELEASE_TRIGGER,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {createInProcessMockTransport} from '../test-helpers/replica-handler-identity-fixture.js';
import {
  clearFixtureSingletons,
  resetFixtureSingletons,
  scriptedFixtureTimeSource as scriptedTimeSource,
} from '../test-helpers/participant-transaction-fixture.js';
import {pollutePrototypeProperty} from '../helpers/hostile-intrinsics.js';
import {NODE, PARTITION, cache, registeredReleaseRequest, retainFailure, sendRegisteredRelease,
  withParticipantReleaseProtocol as fixture} from
  '../test-helpers/participant-release-protocol-fixture.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

async function withEmptyRegisteredHandler(timeSource, measure) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tx1-release-observation-'));
  const transport = createInProcessMockTransport();
  const handler = new ReplicaHandler({nodeId: NODE, ownerIncarnation: 1,
    systemTableCache: cache, cdcIntegrationService: {},
    createPartitionService: () => null, messageRouter: transport,
    dataDir: directory, timeSource});
  handler.registerWithRouter(transport);
  let failure = null;
  try {
    await measure({handler, transport});
  } catch (error) {
    failure = error;
  }
  try {
    await handler.shutdown();
  } catch (error) {
    failure = retainFailure(failure, error,
      'release observation assertion and handler cleanup failed');
  }
  try {
    fs.rmSync(directory, {recursive: true, force: true});
  } catch (error) {
    failure = retainFailure(failure, error,
      'release observation assertion and artifact cleanup failed');
  }
  if (failure !== null) throw failure;
}

async function joinedHostedPartitionFailure(starterRequest, clockValues = [100, 100, 101, 102],
  expectedJoinMissingFact = MISSING_FACT.HOSTED_PARTITION) {
  let answers = null;
  await withEmptyRegisteredHandler(scriptedTimeSource(clockValues),
    async ({handler, transport}) => {
      const starter = sendRegisteredRelease(handler, transport, starterRequest);
      const joiner = sendRegisteredRelease(handler, transport,
        registeredReleaseRequest());
      answers = await Promise.all([starter, joiner]);
    });
  assert.equal(answers[0].outcome, OUTCOME.UNAVAILABLE);
  assert.equal(answers[0].missingFact, 'hosted_partition');
  assert.equal(answers[1].outcome, OUTCOME.UNAVAILABLE);
  assert.equal(answers[1].missingFact, expectedJoinMissingFact);
  assert.equal(Object.hasOwn(answers[0], 'joinedAttempt'), false,
    'the starter is not its own joining caller');
  assert.equal(typeof answers[1].joinedAttempt?.clockState, 'string');
  assert.notEqual(answers[1].joinedAttempt.clockState.length, 0);
  const {joinedAttempt, ...underlying} = answers[1];
  if (expectedJoinMissingFact === MISSING_FACT.HOSTED_PARTITION) {
    assert.deepEqual(underlying, answers[0],
      'a live caller projection preserves the exact settled owner answer');
  } else {
    assert.deepEqual(underlying, {outcome: OUTCOME.UNAVAILABLE, releaseId: null,
      partitionId: PARTITION, phase: RELEASE_ACTION.RELEASE,
      missingFact: MISSING_FACT.RELEASE_DEADLINE},
    'an unusable caller budget refuses independently without a retry grant');
  }
  return {starter: answers[0], joiner: answers[1], joinedAttempt};
}

test('slow registered RELEASE responses identify the shared transport request only for a real join',
  async () => {
    await withEmptyRegisteredHandler(scriptedTimeSource([100, 100, 101, 102]),
      async ({handler, transport}) => {
        const logs = [];
        const logger = handler.logger;
        handler.logger = Object.create(logger);
        handler.logger.info = (message, fields) => {
          if (message === PARTICIPANT_RELEASE_SLOW_RESPONSE_LOG) logs.push(fields);
        };
        // Advance only the diagnostic clock while the registered requests
        // are pending. Release policy still uses the scripted handler clock.
        const descriptor = Object.getOwnPropertyDescriptor(performance, 'now');
        let tick = 0;
        Object.defineProperty(performance, 'now', {configurable: true, value: () => tick});
        try {
          const request = registeredReleaseRequest();
          const starter = sendRegisteredRelease(handler, transport, request, 'starter-hop');
          const mixed = sendRegisteredRelease(handler, transport,
            {...request, targetBuildDigest: 'b'.repeat(64)}, 'mixed-hop');
          const joined = sendRegisteredRelease(handler, transport, request, 'joined-hop');
          tick = 6000;
          const answers = await Promise.all([starter, mixed, joined]);
          assert.equal(answers[1].outcome, OUTCOME.INVALID);
          assert.equal(logs.find((row) => row.messageId === 'joined-hop').joinedMessageId,
            'starter-hop');
          assert.equal(Object.hasOwn(logs.find((row) => row.messageId === 'mixed-hop'),
            'joinedMessageId'), false);
        } finally {
          if (descriptor) Object.defineProperty(performance, 'now', descriptor);
          else delete performance.now;
          handler.logger = logger;
        }
      });
  });

test('registered failed joins bound triggers without getters or coercion', async () => {
  const valid = await joinedHostedPartitionFailure(registeredReleaseRequest({
    trigger: PARTICIPANT_RELEASE_TRIGGER.OPERATOR,
  }));
  assert.equal(valid.joinedAttempt.originalTrigger, PARTICIPANT_RELEASE_TRIGGER.OPERATOR);

  let coercionReads = 0;
  const coercible = {toString() {
    coercionReads += 1;
    return PARTICIPANT_RELEASE_TRIGGER.OPERATOR;
  }, [Symbol.toPrimitive]() {
    coercionReads += 1;
    return PARTICIPANT_RELEASE_TRIGGER.OPERATOR;
  }};
  const invalidInputs = [
    Object(PARTICIPANT_RELEASE_TRIGGER.OPERATOR),
    Object(1),
    Object(true),
    coercible,
    'operator-with-untrusted-suffix',
  ];
  for (const trigger of invalidInputs) {
    const result = await joinedHostedPartitionFailure(registeredReleaseRequest({trigger}));
    assert.equal(result.joinedAttempt.originalTrigger, null);
  }
  assert.equal(coercionReads, 0);

  const nullPrototypeRequest = Object.assign(Object.create(null),
    registeredReleaseRequest({trigger: PARTICIPANT_RELEASE_TRIGGER.OPERATOR}));
  assert.equal((await joinedHostedPartitionFailure(nullPrototypeRequest))
    .joinedAttempt.originalTrigger, PARTICIPANT_RELEASE_TRIGGER.OPERATOR);

  const restores = [
    pollutePrototypeProperty(Object.prototype, 'participantReleaseDiagnosticPollution', 1),
    pollutePrototypeProperty(Array.prototype, 'participantReleaseDiagnosticPollution', 2),
    pollutePrototypeProperty(Map.prototype, 'participantReleaseDiagnosticPollution', 3),
    pollutePrototypeProperty(Set.prototype, 'participantReleaseDiagnosticPollution', 4),
  ];
  let pollutionFailure = null;
  try {
    const polluted = await joinedHostedPartitionFailure(registeredReleaseRequest({
      trigger: PARTICIPANT_RELEASE_TRIGGER.OPERATOR,
    }));
    assert.equal(polluted.joinedAttempt.originalTrigger,
      PARTICIPANT_RELEASE_TRIGGER.OPERATOR);
  } catch (error) {
    pollutionFailure = error;
  } finally {
    for (let index = restores.length - 1; index >= 0; index -= 1) {
      try {
        restores[index]();
      } catch (error) {
        pollutionFailure = retainFailure(pollutionFailure, error,
          'hostile prototype assertion and restoration failed');
      }
    }
  }
  if (pollutionFailure !== null) throw pollutionFailure;
});

test('registered joins retain typed clock diagnostics when caller budget refuses', async () => {
  const measured = await joinedHostedPartitionFailure(registeredReleaseRequest({
    trigger: PARTICIPANT_RELEASE_TRIGGER.OPERATOR,
  }), [100, 100, 101, 102]);
  assert.equal(measured.joinedAttempt.joinAgeMs, 1);
  assert.equal(measured.joinedAttempt.terminalAgeMs, 2);

  const unsafeSamples = [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
    -0,
    Number.MAX_SAFE_INTEGER + 1,
    '101',
  ];
  let unsafeState = null;
  for (const sample of unsafeSamples) {
    const observed = await joinedHostedPartitionFailure(registeredReleaseRequest(),
      [100, 100, sample, 102], MISSING_FACT.RELEASE_DEADLINE);
    unsafeState ??= observed.joinedAttempt.clockState;
    assert.equal(observed.joinedAttempt.clockState, unsafeState);
    assert.equal(observed.joinedAttempt.joinAgeMs, null);
    assert.equal(observed.joinedAttempt.terminalAgeMs, null);
  }
  assert.notEqual(unsafeState, measured.joinedAttempt.clockState);

  const overflow = await joinedHostedPartitionFailure(registeredReleaseRequest(),
    [-Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], MISSING_FACT.RELEASE_DEADLINE);
  assert.equal(overflow.joinedAttempt.clockState, unsafeState,
    'unsafe derived subtraction has the same typed state as unsafe samples');
  assert.equal(overflow.joinedAttempt.joinAgeMs, null);
  assert.equal(overflow.joinedAttempt.terminalAgeMs, null);

  const backward = await joinedHostedPartitionFailure(registeredReleaseRequest(),
    [100, 100, 99, 101]);
  assert.notEqual(backward.joinedAttempt.clockState, measured.joinedAttempt.clockState);
  assert.notEqual(backward.joinedAttempt.clockState, unsafeState);
  assert.equal(backward.joinedAttempt.joinAgeMs, null);
  assert.equal(backward.joinedAttempt.terminalAgeMs, null);

  const unsafeBeforeBackward = await joinedHostedPartitionFailure(
    registeredReleaseRequest({deadlineAtMs: Number.MAX_SAFE_INTEGER}),
    [Number.MAX_SAFE_INTEGER, 0, -Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER], MISSING_FACT.RELEASE_DEADLINE);
  assert.equal(unsafeBeforeBackward.joinedAttempt.clockState, unsafeState,
    'unsafe derived age takes precedence over the same backward observation');
  assert.equal(unsafeBeforeBackward.joinedAttempt.joinAgeMs, null);
  assert.equal(unsafeBeforeBackward.joinedAttempt.terminalAgeMs, null);

  const unavailable = await joinedHostedPartitionFailure(registeredReleaseRequest(),
    [100, 100, 101, new Error('terminal clock unavailable')], MISSING_FACT.RELEASE_DEADLINE);
  assert.notEqual(unavailable.joinedAttempt.clockState, measured.joinedAttempt.clockState);
  assert.notEqual(unavailable.joinedAttempt.clockState, unsafeState);
  assert.notEqual(unavailable.joinedAttempt.clockState, backward.joinedAttempt.clockState);
  assert.equal(unavailable.joinedAttempt.joinAgeMs, null);
  assert.equal(unavailable.joinedAttempt.terminalAgeMs, null);

  const unavailableJoin = await joinedHostedPartitionFailure(registeredReleaseRequest(),
    [100, 100, new Error('join clock unavailable'), 102], MISSING_FACT.RELEASE_DEADLINE);
  const {joinedAttempt: unavailableJoinProjection, ...unavailableJoinAnswer} =
    unavailableJoin.joiner;
  assert.equal(unavailableJoinAnswer.missingFact, MISSING_FACT.RELEASE_DEADLINE,
    'a throwing join clock cannot authorize a wait for the shared owner');
  assert.equal(unavailableJoin.starter.missingFact, MISSING_FACT.HOSTED_PARTITION,
    'caller refusal cannot alter the shared owner answer');
  assert.deepEqual(unavailableJoinProjection, unavailableJoin.joinedAttempt);
  assert.equal(unavailableJoin.joinedAttempt.clockState,
    unavailable.joinedAttempt.clockState);
  assert.equal(unavailableJoin.joinedAttempt.joinAgeMs, null);
  assert.equal(unavailableJoin.joinedAttempt.terminalAgeMs, null);
});

const TRACED_ACTIONS = Object.freeze([RELEASE_ACTION.ENABLE, RELEASE_ACTION.INSPECT,
  RELEASE_ACTION.OBSERVE_APPLIED_POSITION, RELEASE_ACTION.PAUSE, RELEASE_ACTION.RELEASE,
  RELEASE_ACTION.RESUME]);

function hopSummary(hops) {
  return Object.fromEntries(Object.entries(hops).sort(([left], [right]) =>
    left.localeCompare(right)).map(([action, group]) => [action, {count: group.count,
    slowestIsFirst: group.slowest !== null, last: {nodeId: group.last.nodeId,
      elapsedMs: group.last.elapsedMs, outcome: group.last.outcome,
      missingFact: group.last.missingFact, deliveryState: group.last.deliveryState,
      messageId: group.last.messageId}}]));
}

test('a slow registered RELEASE logs its trace grouped by cohort action and a joining caller ' +
  'logs the very trace of the run it joined', () =>
  fixture(async ({handler, transport, build}) => {
    const rows = [];
    const logger = handler.logger;
    handler.logger = Object.create(logger);
    handler.logger.info = (message, fields) => {
      if (fields !== null && typeof fields === 'object' && Object.hasOwn(fields, 'hops')) {
        rows.push({message, fields});
      }
    };
    const descriptor = Object.getOwnPropertyDescriptor(performance, 'now');
    let tick = 0;
    Object.defineProperty(performance, 'now', {configurable: true, value: () => tick});
    try {
      const authorization = handler.participantReleaseAuthorizationOwner.authorizeOperator({
        partitionId: PARTITION, targetBuildDigest: build.digest});
      const request = registeredReleaseRequest({targetBuildDigest: build.digest,
        authorization, trigger: PARTICIPANT_RELEASE_TRIGGER.OPERATOR,
        deadlineAtMs: handler.timeSource.now() + 30000});
      const starter = sendRegisteredRelease(handler, transport, request, 'trace-starter');
      const joiner = sendRegisteredRelease(handler, transport, {...request}, 'trace-joiner');
      tick = RELEASE_BOUND.REQUEST_TIMEOUT_MS + 1000;
      const answers = await Promise.all([starter, joiner]);
      assert.equal(answers[0].outcome, OUTCOME.CUT_OVER, JSON.stringify(answers[0]));
      assert.equal(answers[1].outcome, OUTCOME.CUT_OVER, JSON.stringify(answers[1]));
    } finally {
      if (descriptor) Object.defineProperty(performance, 'now', descriptor);
      else delete performance.now;
      handler.logger = logger;
    }
    assert.deepEqual(rows.map(({fields}) => fields.messageId).sort(),
      ['trace-joiner', 'trace-starter'], 'only the two callers outlived the request timeout');
    const starterRow = rows.find(({fields}) => fields.messageId === 'trace-starter');
    const joinerRow = rows.find(({fields}) => fields.messageId === 'trace-joiner');
    for (const {message, fields} of rows) {
      assert.equal(message, 'Slow participant release response');
      assert.equal(fields.partitionId, PARTITION);
      assert.equal(fields.action, RELEASE_ACTION.RELEASE);
      assert.equal(fields.elapsedMs, RELEASE_BOUND.REQUEST_TIMEOUT_MS + 1000);
      assert.equal(fields.outcome, OUTCOME.CUT_OVER);
    }
    assert.deepEqual(Object.keys(starterRow.fields.hops).sort(), [...TRACED_ACTIONS]);
    assert.deepEqual(hopSummary(starterRow.fields.hops), {
      enable: {count: 1, slowestIsFirst: true, last: {nodeId: NODE, elapsedMs: 0,
        outcome: OUTCOME.OBSERVED, missingFact: null, deliveryState: 'delivered',
        messageId: null}},
      inspect: {count: 2, slowestIsFirst: true, last: {nodeId: NODE, elapsedMs: 0,
        outcome: OUTCOME.OBSERVED, missingFact: null, deliveryState: 'delivered',
        messageId: null}},
      observe_applied_position: {count: 1, slowestIsFirst: true, last: {nodeId: NODE,
        elapsedMs: 0, outcome: OUTCOME.OBSERVED, missingFact: null,
        deliveryState: 'delivered', messageId: null}},
      pause: {count: 1, slowestIsFirst: true, last: {nodeId: NODE, elapsedMs: 0,
        outcome: OUTCOME.OBSERVED, missingFact: null, deliveryState: 'delivered',
        messageId: null}},
      release: {count: 2, slowestIsFirst: true, last: {nodeId: NODE, elapsedMs: 0,
        outcome: OUTCOME.CUT_OVER, missingFact: null, deliveryState: 'delivered',
        messageId: null}},
      resume: {count: 1, slowestIsFirst: true, last: {nodeId: NODE, elapsedMs: 0,
        outcome: OUTCOME.RESUMED, missingFact: null, deliveryState: 'delivered',
        messageId: null}},
    });
    assert.equal(Object.hasOwn(starterRow.fields, 'joinedMessageId'), false);
    assert.equal(joinerRow.fields.joinedMessageId, 'trace-starter');
    assert.equal(joinerRow.fields.joinedHops, starterRow.fields.hops,
      'the joiner records the starter trace itself, not a copy');
    assert.deepEqual(joinerRow.fields.hops, {}, 'a joiner sends no cohort request of its own');
  }));

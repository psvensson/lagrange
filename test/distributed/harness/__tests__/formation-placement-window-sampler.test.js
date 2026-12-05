import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  FORMATION_PLACEMENT_WINDOW_SCHEMA,
  HEAD_SAMPLE_CAP,
  MAX_FAILURE_TEXT_CHARS,
  SAMPLE_GRACE_MS,
  SAMPLE_TIMEOUT_MS,
  TAIL_SAMPLE_CAP,
  createFormationPlacementWindowSampler,
} from '../formation-placement-window-sampler.js';
import {
  MAX_COUNTER_KEYS,
  MAX_TEXT_CHARS,
  MAX_WINDOW_NODES,
} from '../raw-observation-placement-window.js';
import {
  arrayEvery,
  arrayFilter,
  arrayFind,
  arrayJoin,
  arrayMap,
  arrayPush,
  jsonStringify,
  objectHasOwn,
  objectKeys,
  stringPadStart,
  toStringValue,
} from '../real-product-captured-intrinsics.js';
import {pollReadiness} from '../real-product-readiness.js';

const ROLES = [
  {role: 'lagrange-node', address: '10.0.0.1', nodeId: 'seed'},
  {role: 'lagrange-node', address: '10.0.0.2', nodeId: 'joiner'},
];

function decisionAnswer(limit) {
  return {status: 200, json: {diagnostics: {lastPlacementDecision: {
    passSequence: limit, nodes: {seed: {source: {limit, admissionLimit: limit}, target: null}},
  }}}};
}

// A scheduler the test drives: no real timer, no real time.
function manualScheduler() {
  const timers = [];
  return {
    setTimer: (fn, ms) => {
      const timer = {fn, ms, cleared: false};
      arrayPush(timers, timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    fireMs: async (ms) => {
      const timer = arrayFind(timers, (one) => !one.cleared && !one.fired && one.ms === ms);
      timer.fired = true;
      timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    fireNext: async () => {
      const live = arrayFilter(timers, (timer) => !timer.cleared && !timer.fired);
      const timer = live[0];
      timer.fired = true;
      timer.fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
    live: () => arrayFilter(timers, (timer) => !timer.cleared && !timer.fired),
  };
}

function repeated(char, count) {
  let text = '';
  for (let index = 0; index < count; index += 1) text += char;
  return text;
}

const settle = async (rounds = 10) => {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const NO_DECISION_ANSWER = {status: 200, json: {diagnostics: {lastPlacementDecision: null}}};

function threeNodeRoles() {
  return arrayMap(['10.0.0.1', '10.0.0.2', '10.0.0.3'], (address, index) => ({role: 'lagrange-node',
    address, nodeId: `n${index + 1}`}));
}

function build(overrides = {}) {
  const scheduler = manualScheduler();
  let nowMs = 1000;
  const calls = [];
  const sampler = createFormationPlacementWindowSampler({
    rolesOf: () => ROLES,
    fetchHttpJson: overrides.fetchHttpJson ?? (async ({address}) => {
      arrayPush(calls, address);
      return address === '10.0.0.1' ? decisionAnswer(1) : {status: 200,
        json: {diagnostics: {lastPlacementDecision: null}}};
    }),
    now: () => nowMs,
    windowStartedAtMs: 400,
    pollIntervalMs: overrides.pollIntervalMs ?? 1000,
    setTimer: scheduler.setTimer,
    clearTimer: scheduler.clearTimer,
    ...overrides.options,
  });
  const advance = (ms) => {
    nowMs += ms;
  };
  return {sampler, scheduler, calls, advance};
}

test('samples every node once per interval with the offset from the window start', async () => {
  const {sampler, scheduler, advance} = build();
  sampler.start();
  assert.equal(scheduler.live()[0].ms, 5000,
    'a 1 s readiness poll is sampled no faster than every 5 s');
  advance(2000);
  await scheduler.fireNext();
  const record = sampler.record();
  assert.equal(record.schema, FORMATION_PLACEMENT_WINDOW_SCHEMA);
  assert.equal(record.samples.length, 2);
  assert.deepEqual(arrayMap(record.samples, (one) => [one.nodeId, one.state, one.tMs]),
    [['seed', 'DECIDED', 2600], ['joiner', 'NO_DECISION', 2600]]);
  assert.equal(scheduler.live().length, 1, 'the next tick is already scheduled');
  sampler.stop();
});

test('after a single decider only that node is asked, and every node again when it stops deciding',
  async () => {
    const asked = [];
    let mode = 'leader';
    const {sampler, scheduler} = build({fetchHttpJson: async ({address}) => {
      arrayPush(asked, address);
      const decides = address === '10.0.0.1' && mode === 'leader';
      return decides ? decisionAnswer(1) : {status: 200,
        json: {diagnostics: {lastPlacementDecision: null}}};
    }});
    sampler.start();
    await scheduler.fireNext();
    assert.deepEqual(asked, ['10.0.0.1', '10.0.0.2'], 'the first tick asks every node');
    asked.length = 0;
    await scheduler.fireNext();
    await scheduler.fireNext();
    assert.deepEqual(asked, ['10.0.0.1', '10.0.0.1'], 'then only the decider');
    mode = 'moved';
    asked.length = 0;
    await scheduler.fireNext();
    assert.deepEqual(asked, ['10.0.0.1'], 'the tick that finds it not deciding was still narrow');
    asked.length = 0;
    await scheduler.fireNext();
    assert.deepEqual(asked, ['10.0.0.1', '10.0.0.2'], 'a NO_DECISION answer widens the next tick');
    const record = sampler.record();
    assert.equal(record.allNodeTicks, 2);
    assert.equal(record.singleNodeTicks, 3);
    sampler.stop();
  });

test('a failed answer of the decider widens the next tick; two deciders never narrow', async () => {
  let fail = false;
  const asked = [];
  const {sampler, scheduler} = build({fetchHttpJson: async ({address}) => {
    arrayPush(asked, address);
    if (address === '10.0.0.1' && fail) throw new Error('down');
    return address === '10.0.0.1' ? decisionAnswer(1) : {status: 200,
      json: {diagnostics: {lastPlacementDecision: null}}};
  }});
  sampler.start();
  await scheduler.fireNext();
  fail = true;
  await scheduler.fireNext();
  asked.length = 0;
  await scheduler.fireNext();
  assert.equal(asked.length, 2, 'a failure of the decider is never the end of the observation');
  sampler.stop();
  const answers = [];
  const twice = build({fetchHttpJson: async ({address}) => {
    arrayPush(answers, address);
    return decisionAnswer(1);
  }});
  twice.sampler.start();
  await twice.scheduler.fireNext();
  await twice.scheduler.fireNext();
  assert.equal(answers.length, 4, 'two answering deciders keep every node asked');
  assert.equal(twice.sampler.record().singleNodeTicks, 0);
  twice.sampler.stop();
});

test('the interval follows a poll interval above the floor', () => {
  const {sampler, scheduler} = build({pollIntervalMs: 7000});
  sampler.start();
  assert.equal(scheduler.live()[0].ms, 7000);
  sampler.stop();
});

test('a failed request is a typed sample with its reason, never a value', async () => {
  const answers = {
    '10.0.0.1': {status: 503, json: {reason: 'overloaded'}},
    '10.0.0.2': null,
  };
  const {sampler, scheduler} = build({fetchHttpJson: async ({address}) => {
    if (answers[address] === null) throw new Error('ssh broke');
    return answers[address];
  }});
  sampler.start();
  await scheduler.fireNext();
  const [refused, thrown] = sampler.record().samples;
  assert.deepEqual([refused.state, refused.httpStatus, refused.reason],
    ['HTTP_REFUSED', 503, 'overloaded']);
  assert.deepEqual([thrown.state, thrown.error], ['UNREACHABLE', 'ssh broke']);
  for (const sample of [refused, thrown]) {
    assert.equal(objectHasOwn(sample, 'windows'), false);
  }
  sampler.stop();
});

test('a request that ignores its timeout still ends as a typed sample', async () => {
  const {sampler, scheduler} = build({fetchHttpJson: () => new Promise(() => {})});
  sampler.start();
  await scheduler.fireNext();
  assert.equal(SAMPLE_TIMEOUT_MS + SAMPLE_GRACE_MS, 4000);
  assert.equal(arrayFilter(scheduler.live(), (timer) => timer.ms === 4000).length, 1,
    'the node asked has a deadline beyond the request timeout');
  await scheduler.fireMs(4000);
  await scheduler.fireMs(4000);
  const samples = sampler.record().samples;
  assert.deepEqual(arrayMap(samples, (one) => [one.state, one.reason]),
    [['TIMED_OUT', 'sampler_deadline'], ['TIMED_OUT', 'sampler_deadline']]);
  sampler.stop();
});

test('a tick that finds the previous one still running is counted, not queued', async () => {
  const {sampler, scheduler} = build({fetchHttpJson: () => new Promise(() => {})});
  sampler.start();
  await scheduler.fireNext();
  await scheduler.fireNext();
  const record = sampler.record();
  assert.equal(record.skippedTicks, 1);
  assert.equal(record.allNodeTicks, 1, 'a skipped tick is not an all-node tick');
  assert.equal(record.singleNodeTicks, 0);
  sampler.stop();
});

test('the cap keeps the first and the last samples and counts the rest', async () => {
  const noDecision = async () => ({status: 200,
    json: {diagnostics: {lastPlacementDecision: null}}});
  const {sampler, scheduler} = build({fetchHttpJson: noDecision,
    options: {headCap: 3, tailCap: 4}});
  sampler.start();
  for (let tick = 0; tick < 10; tick += 1) await scheduler.fireNext();
  const record = sampler.record();
  assert.equal(record.taken, 20);
  assert.equal(record.samples.length, 7);
  assert.equal(record.dropped, 13);
  assert.equal(record.headCap, 3);
  assert.equal(record.tailCap, 4);
  sampler.stop();
});

// The largest answer the reduction can retain: every string, node id and counter name at the
// clip length, every number at its longest text, every list at its cap; `scale` multiplies what
// the node answered beyond the caps, which must not change what is retained.
const LONGEST_NUMBER = -1.7976931348623157e+308;

function maximalWindow(scale) {
  const text = repeated('w', MAX_TEXT_CHARS * scale);
  const sample = {eventLoopDelayMs: LONGEST_NUMBER, eventLoopUtilizationPercent: LONGEST_NUMBER};
  const demand = {occupancy: LONGEST_NUMBER, waitingDemandCount: LONGEST_NUMBER};
  return {limit: LONGEST_NUMBER, previousLimit: LONGEST_NUMBER, admissionLimit: LONGEST_NUMBER,
    action: text, reason: text, observationState: text, hardAdmissionAllowed: false, sample,
    demand};
}

function maximalDecision(scale, nodeCount = MAX_WINDOW_NODES) {
  const name = (index) => stringPadStart(toStringValue(index), 3, '0') +
    repeated('k', MAX_TEXT_CHARS * scale);
  const nodes = {};
  const counters = {};
  for (let index = 0; index < nodeCount * scale; index += 1) {
    nodes[name(index)] = {source: maximalWindow(scale), target: maximalWindow(scale)};
  }
  for (let index = 0; index < MAX_COUNTER_KEYS * scale; index += 1) {
    counters[name(index)] = LONGEST_NUMBER;
  }
  return {status: 200, json: {diagnostics: {lastPlacementDecision: {
    passSequence: LONGEST_NUMBER, evaluatedAtMs: LONGEST_NUMBER, stopReason: repeated('s', 1000),
    orderedCount: LONGEST_NUMBER, admissionExamined: LONGEST_NUMBER, activeCopies: [],
    passesByTrigger: counters, serviceWakes: counters, nodes}}}};
}

async function recordOf(answer, {ticks = 1, options = {}} = {}) {
  const {sampler, scheduler} = build({fetchHttpJson: async () => answer,
    options: {now: () => LONGEST_NUMBER, windowStartedAtMs: 0, rolesOf: () => [ROLES[0]],
      ...options}});
  sampler.start();
  for (let tick = 0; tick < ticks; tick += 1) await scheduler.fireNext();
  sampler.stop();
  return sampler.record();
}

test('the retained bytes follow from the declared constants, not from the answer', async () => {
  const worst = await recordOf(maximalDecision(1));
  const oversized = await recordOf(maximalDecision(3));
  assert.deepEqual([{...oversized.samples[0], windowNodeCount: MAX_WINDOW_NODES}], worst.samples,
    'three times the nodes, counters and text retain exactly the same sample');
  const [decided] = worst.samples;
  assert.equal(decided.windowNodeCount, MAX_WINDOW_NODES);
  assert.equal(objectKeys(decided.windows).length, MAX_WINDOW_NODES);
  assert.equal(objectKeys(decided.passesByTrigger).length, MAX_COUNTER_KEYS);
  assert.equal(oversized.samples[0].windowNodeCount, MAX_WINDOW_NODES * 3, 'the truncation is stated');
  const failed = await recordOf({status: 503, json: {reason: {deep: repeated('r', 10000)}}});
  const failedBytes = jsonStringify(failed.samples[0]).length;
  const decidedBytes = jsonStringify(decided).length;
  assert.ok(failedBytes < decidedBytes, 'a failed sample is smaller than a decided one');
  const full = await recordOf(maximalDecision(1), {ticks: HEAD_SAMPLE_CAP + TAIL_SAMPLE_CAP + 50,
    options: {rolesOf: () => [ROLES[0]]}});
  assert.equal(full.samples.length, HEAD_SAMPLE_CAP + TAIL_SAMPLE_CAP);
  const bytes = jsonStringify(full).length;
  const bound = (HEAD_SAMPLE_CAP + TAIL_SAMPLE_CAP) * (decidedBytes + 1) + 1024;
  assert.ok(bytes <= bound, `record ${bytes} bytes against the bound ${bound} from the constants`);
  process.stdout.write(`# worst-case sample ${decidedBytes} B; record at the cap ${bytes} B\n`);
});

test('the worst-case sample for 3, 7 and 8 nodes, every field at its longest', async () => {
  const sizes = [];
  for (const nodeCount of [3, 7, 8]) {
    const record = await recordOf(maximalDecision(1, nodeCount));
    arrayPush(sizes, jsonStringify(record.samples[0]).length);
  }
  assert.ok(sizes[0] < sizes[1] && sizes[1] < sizes[2], `sizes grow with the nodes: ${sizes}`);
  process.stdout.write(`# worst-case DECIDED sample at 3, 7, 8 nodes: ${arrayJoin(sizes, ', ')} B\n`);
});

test('the text of a failed sample is clipped, a non-string reason becomes a bounded string',
  async () => {
    const answers = {
      '10.0.0.1': {status: 503, json: {reason: repeated('r', 5000)}},
      '10.0.0.2': {status: 503, json: {reason: {deep: repeated('d', 5000)}}},
      '10.0.0.3': null,
    };
    const {sampler, scheduler} = build({options: {rolesOf: threeNodeRoles},
      fetchHttpJson: async ({address}) => {
        if (answers[address] === null) throw new Error(repeated('e', 5000));
        return answers[address];
      }});
    sampler.start();
    await scheduler.fireNext();
    await settle();
    const [longReason, objectReason, longError] = sampler.record().samples;
    assert.equal(longReason.reason.length, MAX_FAILURE_TEXT_CHARS);
    assert.equal(typeof objectReason.reason, 'string');
    assert.equal(objectReason.reason.length, MAX_FAILURE_TEXT_CHARS);
    assert.equal(longError.error.length, MAX_FAILURE_TEXT_CHARS);
    assert.equal(MAX_FAILURE_TEXT_CHARS, 200);
    sampler.stop();
  });

test('stop is synchronous, aborts the request in flight and ignores a late answer', async () => {
  let release = null;
  let seenSignal = null;
  const {sampler, scheduler} = build({fetchHttpJson: ({signal}) => {
    seenSignal = signal;
    return new Promise((resolve) => {
      release = resolve;
    });
  }});
  sampler.start();
  await scheduler.fireNext();
  sampler.stop();
  assert.equal(seenSignal.aborted, true);
  assert.equal(scheduler.live().length, 0, 'no timer is left');
  release(decisionAnswer(9));
  await new Promise((resolve) => setImmediate(resolve));
  const record = sampler.record();
  assert.equal(record.samples.length, 0);
  assert.equal(record.discardedAfterStop > 0, true);
});

test('a roles reader that throws is a typed sample and the timer keeps running', async () => {
  const scheduler = manualScheduler();
  const sampler = createFormationPlacementWindowSampler({
    rolesOf: () => {
      throw new Error('roles unreadable');
    },
    fetchHttpJson: async () => decisionAnswer(1), now: () => 5, windowStartedAtMs: 0,
    pollIntervalMs: 1000, setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer,
  });
  sampler.start();
  await scheduler.fireNext();
  const [sample] = sampler.record().samples;
  assert.deepEqual([sample.state, sample.error], ['SAMPLER_ERROR', 'roles unreadable']);
  assert.equal(scheduler.live().length, 1);
  sampler.stop();
});

test('an all-node tick asks the nodes one after another, never two requests at once',
  async () => {
    let active = 0;
    let most = 0;
    const order = [];
    const {sampler, scheduler} = build({options: {rolesOf: threeNodeRoles},
      fetchHttpJson: async ({address}) => {
        active += 1;
        most = active > most ? active : most;
        arrayPush(order, address);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        return NO_DECISION_ANSWER;
      }});
    sampler.start();
    await scheduler.fireNext();
    await settle();
    assert.equal(most, 1, 'one connection at a time');
    assert.deepEqual(order, ['10.0.0.1', '10.0.0.2', '10.0.0.3']);
    assert.equal(sampler.record().samples.length, 3);
    sampler.stop();
  });

test('three hanging nodes: one deadline at a time, the ticks that fall inside are counted',
  async () => {
    const asked = [];
    const {sampler, scheduler} = build({options: {rolesOf: threeNodeRoles},
      fetchHttpJson: ({address}) => {
        arrayPush(asked, address);
        return new Promise(() => {});
      }});
    sampler.start();
    await scheduler.fireMs(5000);
    assert.deepEqual(asked, ['10.0.0.1']);
    await scheduler.fireMs(5000);
    await scheduler.fireMs(4000);
    assert.deepEqual(asked, ['10.0.0.1', '10.0.0.2'], 'the next node waits for the previous deadline');
    await scheduler.fireMs(5000);
    await scheduler.fireMs(4000);
    await scheduler.fireMs(4000);
    const record = sampler.record();
    assert.equal(record.samples.length, 3);
    assert.equal(arrayEvery(record.samples, (sample) => sample.state === 'TIMED_OUT'), true);
    assert.equal(record.skippedTicks, 2, 'the 12 s all-node tick covers two 5 s timer fires');
    assert.equal(record.allNodeTicks, 1, 'and counts as one all-node tick');
    sampler.stop();
  });

test('stop between two nodes of a tick asks no further node', async () => {
  const asked = [];
  let release = null;
  const {sampler, scheduler} = build({options: {rolesOf: threeNodeRoles},
    fetchHttpJson: ({address}) => {
      arrayPush(asked, address);
      return new Promise((resolve) => {
        release = resolve;
      });
    }});
  sampler.start();
  await scheduler.fireNext();
  sampler.stop();
  release(NO_DECISION_ANSWER);
  await settle();
  assert.deepEqual(asked, ['10.0.0.1']);
  assert.equal(sampler.record().samples.length, 0);
});

test('a clock that throws neither makes a tick reject nor keeps stop from stopping', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => arrayPush(unhandled, reason);
  process.on('unhandledRejection', onUnhandled);
  let broken = false;
  const {sampler, scheduler} = build({options: {now: () => {
    if (broken) throw new Error('clock gone');
    return 1000;
  }}});
  sampler.start();
  broken = true;
  await scheduler.fireNext();
  await settle();
  assert.deepEqual(arrayMap(sampler.record().samples, (sample) => [sample.nodeId, sample.tMs]),
    [['seed', null], ['joiner', null]], 'the answers are kept without an offset');
  assert.doesNotThrow(() => sampler.stop());
  assert.equal(scheduler.live().length, 0, 'stop cleared the timer although the clock throws');
  assert.equal(sampler.record().stoppedAtMs, null);
  await settle();
  process.off('unhandledRejection', onUnhandled);
  assert.deepEqual(unhandled, []);
});

test('a failing sampler does not change the result of the formation wait', async () => {
  const waitOnce = async (withSampler) => {
    const scheduler = manualScheduler();
    const sampler = withSampler ? createFormationPlacementWindowSampler({
      rolesOf: () => ROLES,
      fetchHttpJson: async () => {
        throw new Error('sampler transport down');
      },
      now: () => 0, windowStartedAtMs: 0, pollIntervalMs: 1000,
      setTimer: scheduler.setTimer, clearTimer: scheduler.clearTimer,
    }) : null;
    sampler?.start();
    let attempts = 0;
    const result = await pollReadiness({
      component: 'formation-wait',
      probe: async () => {
        attempts += 1;
        if (sampler) await scheduler.fireNext();
        return {ready: attempts >= 3, diagnostic: {attempts}};
      },
      attempts: 10, intervalMs: 0, sleep: async () => {}, stablePolls: 1, now: () => 0,
    });
    sampler?.stop();
    return {result, attempts, record: sampler?.record() ?? null};
  };
  const without = await waitOnce(false);
  const failing = await waitOnce(true);
  assert.deepEqual(failing.result, without.result);
  assert.equal(failing.attempts, without.attempts);
  assert.equal(failing.record.samples.length, 6);
  assert.equal(arrayEvery(failing.record.samples, (sample) => sample.state === 'UNREACHABLE'), true);
});

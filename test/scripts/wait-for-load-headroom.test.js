import tap from 'tap';

import {
  LOAD_HEADROOM_OUTCOME,
  defaultLoadThreshold,
  waitForLoadHeadroomSync,
} from '../../scripts/checks/wait-for-load-headroom.js';
import {HEADROOM} from '../../scripts/checks/wait-for-thermal-headroom.js';

// The load gate stages controller work behind fail-closed controller-reservation
// admission, fail-closed thermal headroom, and bounded 1-minute CPU load wait.
// Every collaborator is injected, so no real sleep, sensor read, or load sample runs.

function samples(values) {
  const queue = [...values];
  return () => (queue.length > 1 ? queue.shift() : queue[0]);
}

const NO_RESERVATION = () => null;
const OK_THERMAL = () => ({
  outcome: HEADROOM.OK,
  reading: {state: 'ok', cpuCelsius: 45, cpuSource: 'coretemp/Package id 0',
    nvmeCompositeCelsius: 35, nvmeCompositeSource: 'nvme/Composite',
    nvmeCelsius: 50, nvmeSource: 'nvme/Sensor 2', reason: 'under the hold thresholds'},
  attempts: 0,
  poll: 30000,
});
const HOT_THERMAL = () => ({
  outcome: HEADROOM.EXHAUSTED,
  reading: {state: 'hold', cpuCelsius: 81, cpuSource: 'coretemp/Package id 0',
    nvmeCompositeCelsius: 35, nvmeCompositeSource: 'nvme/Composite',
    nvmeCelsius: 50, nvmeSource: 'nvme/Sensor 2', reason: 'CPU package 81C >= 75C'},
  attempts: 0,
  poll: 30000,
});
const ACTIVE_RESERVATION = Object.freeze({
  token: 'tok-active',
  kind: 'publication',
  purpose: 'publish abc123456',
  pid: process.pid,
});

tap.test('waits while load is over the threshold, then proceeds', (t) => {
  const slept = [];
  const logged = [];
  const result = waitForLoadHeadroomSync({
    threshold: 6,
    maxWaitMs: 60000,
    pollMs: 5000,
    sample: samples([10, 8, 2]),
    sleep: (ms) => slept.push(ms),
    log: (line) => logged.push(line),
    env: {},
    checkReservation: NO_RESERVATION,
    checkThermal: OK_THERMAL,
  });
  t.same(slept, [5000, 5000], 'two polls while load was 10 and 8');
  t.equal(result.outcome, LOAD_HEADROOM_OUTCOME.CLEAR);
  t.equal(result.reserved, false);
  t.equal(result.reservation, null);
  t.equal(result.waitedMs, 10000);
  t.equal(result.load, 2);
  t.equal(result.skipped, false);
  t.match(logged[0], /waiting for load < 6\.00 \(now 10\.00\)/u);
  t.end();
});

tap.test('gives up after the bounded CPU load wait and says so', (t) => {
  const logged = [];
  const result = waitForLoadHeadroomSync({
    threshold: 4,
    maxWaitMs: 12000,
    pollMs: 5000,
    sample: samples([9]),
    sleep: () => {},
    log: (line) => logged.push(line),
    env: {},
    checkReservation: NO_RESERVATION,
    checkThermal: OK_THERMAL,
  });
  t.equal(result.outcome, LOAD_HEADROOM_OUTCOME.LOAD_TIMEOUT);
  t.equal(result.reserved, false);
  t.equal(result.waitedMs, 12000, 'the last poll is clipped to the budget');
  t.equal(result.load, 9);
  t.match(logged.at(-1), /load still 9\.00 after 12000 ms - running/u);
  t.end();
});

tap.test('proceeds at once under threshold and honours LAGRANGE_SKIP_LOAD_GATE when clear', (t) => {
  const slept = [];
  const clear = waitForLoadHeadroomSync({
    threshold: 6, sample: samples([1]),
    sleep: (ms) => slept.push(ms), log: () => {}, env: {},
    checkReservation: NO_RESERVATION, checkThermal: OK_THERMAL,
  });
  t.equal(clear.outcome, LOAD_HEADROOM_OUTCOME.CLEAR);
  t.equal(clear.reserved, false);
  t.equal(clear.waitedMs, 0);
  t.equal(clear.load, 1);
  t.equal(clear.skipped, false);
  t.same(slept, []);

  let sampled = false;
  const skipped = waitForLoadHeadroomSync({
    threshold: 0,
    sample: () => {
      sampled = true;
      return 99;
    },
    sleep: (ms) => slept.push(ms), log: () => {},
    env: {LAGRANGE_SKIP_LOAD_GATE: '1'},
    checkReservation: NO_RESERVATION, checkThermal: OK_THERMAL,
  });
  t.equal(skipped.outcome, LOAD_HEADROOM_OUTCOME.SKIPPED);
  t.equal(skipped.reserved, false);
  t.equal(skipped.waitedMs, 0);
  t.equal(skipped.load, null);
  t.equal(skipped.skipped, true);
  t.equal(sampled, false, 'skip never samples CPU load or sleeps');
  t.equal(defaultLoadThreshold(8), 6, '75% of the cores');
  t.equal(defaultLoadThreshold(1), 1, 'never below one');
  t.end();
});

tap.test('fails closed on active foreign reservation even with LAGRANGE_SKIP_LOAD_GATE=1', (t) => {
  for (const env of [{}, {LAGRANGE_SKIP_LOAD_GATE: '1'}]) {
    const slept = [];
    const logged = [];
    const result = waitForLoadHeadroomSync({
      threshold: 6,
      maxWaitMs: 12000,
      pollMs: 5000,
      sample: samples([0.5]),
      sleep: (ms) => slept.push(ms),
      log: (line) => logged.push(line),
      env,
      checkReservation: () => ACTIVE_RESERVATION,
      checkThermal: OK_THERMAL,
    });
    t.same(slept, [5000, 5000, 2000]);
    t.equal(result.outcome, LOAD_HEADROOM_OUTCOME.RESERVATION_REFUSED);
    t.equal(result.reserved, true);
    t.same(result.reservation, ACTIVE_RESERVATION);
    t.equal(result.thermal, null);
    t.equal(result.waitedMs, 12000);
    t.equal(result.skipped, false);
    t.match(logged.at(-1),
      /^controller-reservation: controller-reservation-active - still reserved by publication: publish abc123456 after 12000 ms\n$/u);
    t.notMatch(logged.join(''), /running the verify anyway/u,
      'never falls back to running anyway when controller is reserved');
  }
  t.end();
});

tap.test('fails closed on exhausted thermal headroom even with LAGRANGE_SKIP_LOAD_GATE=1', (t) => {
  for (const env of [{}, {LAGRANGE_SKIP_LOAD_GATE: '1'}]) {
    const logged = [];
    const result = waitForLoadHeadroomSync({
      threshold: 6,
      maxWaitMs: 10000,
      pollMs: 5000,
      sample: samples([0.5]),
      sleep: () => {},
      log: (line) => logged.push(line),
      env,
      checkReservation: NO_RESERVATION,
      checkThermal: HOT_THERMAL,
    });
    t.equal(result.outcome, LOAD_HEADROOM_OUTCOME.THERMAL_REFUSED);
    t.equal(result.reserved, false);
    t.equal(result.reservation, null);
    t.equal(result.thermal?.outcome, HEADROOM.EXHAUSTED);
    t.equal(result.skipped, false);
    t.match(logged.at(-1), /^thermal: thermal-headroom-exhausted /u);
  }
  t.end();
});

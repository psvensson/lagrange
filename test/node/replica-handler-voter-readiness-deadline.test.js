/**
 * Regression witness for awaitBoundedReplicaAdmission deadline preservation:
 * an early-firing timer (e.g. libuv monotonic vs Date.now 1 ms jitter) must
 * re-arm for the remaining time until the exact absolute deadline rather than
 * settling early or adding an arbitrary slack delay.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  awaitBoundedReplicaAdmission,
} from '../../src/node/replica-handler-voter-readiness-methods.js';

test('awaitBoundedReplicaAdmission re-arms when timer fires early and settles at exact deadlineAtMs', async () => {
  let nowMs = 10_000;
  const scheduled = [];
  let nextId = 1;
  const handler = {
    timeSource: {
      now: () => nowMs,
      setTimeout: (cb, delayMs) => {
        const id = nextId++;
        scheduled.push({id, cb, delayMs, cleared: false});
        return id;
      },
      clearTimeout: (id) => {
        const item = scheduled.find((entry) => entry.id === id);
        if (item) item.cleared = true;
      },
    },
  };

  const deadlineAtMs = 10_500;
  let settled = false;
  let settledAtMs = null;
  let result = null;
  const pending = awaitBoundedReplicaAdmission(
    handler,
    () => new Promise(() => {}),
    deadlineAtMs,
  ).then((value) => {
    settled = true;
    settledAtMs = nowMs;
    result = value;
  });

  await Promise.resolve();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delayMs, 500);

  // Simulate Node/libuv timer firing 1 ms before Date.now() reaches deadlineAtMs.
  nowMs = 10_499;
  scheduled[0].cb();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(settled, false, 'must not settle before deadlineAtMs');
  assert.equal(scheduled.length, 2, 'must re-arm timer for exact remaining ms');
  assert.equal(scheduled[1].delayMs, 1, 're-armed delay must be exact remaining ms (no arbitrary slack)');

  // Now clock reaches exact deadlineAtMs and the re-armed timer fires.
  nowMs = 10_500;
  scheduled[1].cb();
  await pending;

  assert.equal(settled, true);
  assert.equal(result, false);
  assert.equal(settledAtMs, deadlineAtMs);
});

test('awaitBoundedReplicaAdmission resolves true when work completes during the final millisecond before deadlineAtMs', async () => {
  let nowMs = 20_000;
  const scheduled = [];
  let nextId = 1;
  const handler = {
    timeSource: {
      now: () => nowMs,
      setTimeout: (cb, delayMs) => {
        const id = nextId++;
        scheduled.push({id, cb, delayMs, cleared: false});
        return id;
      },
      clearTimeout: (id) => {
        const item = scheduled.find((entry) => entry.id === id);
        if (item) item.cleared = true;
      },
    },
  };

  let finishWork;
  const work = () => new Promise((resolve) => {
    finishWork = resolve;
  });
  const deadlineAtMs = 20_500;
  const pending = awaitBoundedReplicaAdmission(handler, work, deadlineAtMs);

  await Promise.resolve();
  nowMs = 20_499;
  scheduled[0].cb(); // early fire by 1 ms -> re-arms for 1 ms
  await Promise.resolve();
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].delayMs, 1);

  // Work completes before deadlineAtMs -> returns true and clears the re-armed timer.
  finishWork();
  const result = await pending;
  assert.equal(result, true);
  assert.equal(scheduled[1].cleared, true);
});

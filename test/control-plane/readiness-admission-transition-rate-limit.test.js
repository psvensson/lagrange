import test from 'node:test';
import assert from 'node:assert/strict';

import {
  READINESS_ADMISSION_LOG_MSG,
  READINESS_ADMISSION_STATE,
  READINESS_ADMISSION_TERM,
  READINESS_ADMISSION_TRANSITION_RATE_LIMIT,
} from '../../src/control-plane/readiness-admission-transition-record.js';
import {
  VICTIM_NODE_ID,
  createAdmissionDrive,
  isDeferredSnapshot,
} from './readiness-admission-transitions-rig.js';

const TRANSITION = READINESS_ADMISSION_LOG_MSG.ADMISSION_TRANSITION;
const MAX_EMITS = READINESS_ADMISSION_TRANSITION_RATE_LIMIT.MAX_EMITS_PER_WINDOW;
const WINDOW_MS = READINESS_ADMISSION_TRANSITION_RATE_LIMIT.WINDOW_MS;

function transitionLines(drive) {
  return drive.sink.messages(TRANSITION).map((line) => line.payload);
}

async function createAdmittedDrive() {
  const drive = createAdmissionDrive();
  drive.read();
  await drive.drain();
  assert.equal(isDeferredSnapshot(drive.read()), false);
  drive.sink.clear();
  return drive;
}

async function runFreshnessFlipFlopCycle(drive) {
  // Rotate liveness identity to trigger freshness_not_current deferral, read (deferred),
  // then drain async build and read (admitted).
  drive.rotateLivenessIdentity();
  assert.equal(isDeferredSnapshot(drive.read()), true);
  await drive.drain();
  assert.equal(isDeferredSnapshot(drive.read()), false);
}

test('repeated identical freshness_not_current flip-flops are rate-limited within the window and report suppressedTransitions on expiry',
  async () => {
    const drive = await createAdmittedDrive();
    try {
      const totalCycles = 50; // 100 transitions (50 deferred + 50 admitted)
      for (let cycle = 0; cycle < totalCycles; cycle += 1) {
        await runFreshnessFlipFlopCycle(drive);
      }

      const firstWindowLines = transitionLines(drive);
      assert.equal(
        firstWindowLines.length,
        MAX_EMITS,
        'only the initial burst of identical flip-flops may be emitted inside one window',
      );
      assert.deepEqual(
        firstWindowLines[0].failedTerms,
        [READINESS_ADMISSION_TERM.FRESHNESS_NOT_CURRENT],
      );
      assert.equal(firstWindowLines[MAX_EMITS - 1].suppressedTransitions, 0);

      // Advance past the 60s rate-limit window and trigger one more identical cycle:
      // first transition after window expiry MUST emit with exact suppressedTransitions count!
      const expectedSuppressed = totalCycles * 2 - MAX_EMITS;
      drive.sink.clear();
      drive.advance(WINDOW_MS + 1);
      await runFreshnessFlipFlopCycle(drive);

      const secondWindowLines = transitionLines(drive);
      assert.equal(
        secondWindowLines.length,
        1,
        'an ongoing storm emits one summary line per expired window rather than another full burst',
      );
      assert.equal(secondWindowLines[0].state, READINESS_ADMISSION_STATE.DEFERRED);
      assert.deepEqual(
        secondWindowLines[0].failedTerms,
        [READINESS_ADMISSION_TERM.FRESHNESS_NOT_CURRENT],
      );
      assert.equal(
        secondWindowLines[0].suppressedTransitions,
        expectedSuppressed,
        'summary line must report exact number of suppressed transitions',
      );

      // Trigger a genuinely NEW failure reason (transport_topology_invalid) mid-window:
      // it MUST emit IMMEDIATELY and report the transitions suppressed since the last summary!
      drive.sink.clear();
      drive.setTransportValid(false);
      assert.equal(isDeferredSnapshot(drive.read(VICTIM_NODE_ID)), true);

      const newReasonLines = transitionLines(drive);
      assert.equal(
        newReasonLines.length,
        1,
        'genuinely new failure terms must ALWAYS log immediately despite prior rate-limiting',
      );
      assert.deepEqual(
        newReasonLines[0].failedTerms,
        [READINESS_ADMISSION_TERM.TRANSPORT_TOPOLOGY_INVALID],
      );
      assert.equal(
        newReasonLines[0].suppressedTransitions,
        1,
        'new-reason line carries the prior admitted return suppressed in the previous window',
      );
    } finally {
      drive.shutdown();
    }
  });

test('after >= 2 quiet rate-limit windows, post-calm recovery transitions are not suppressed for 60s',
  async () => {
    const drive = await createAdmittedDrive();
    try {
      for (let cycle = 0; cycle < 15; cycle += 1) {
        await runFreshnessFlipFlopCycle(drive);
      }
      assert.equal(transitionLines(drive).length, MAX_EMITS);

      // Advance past 2 full windows (calm period >= 1 quiet window):
      // burst budget resets so both deferred AND its recovery admitted transition emit immediately.
      drive.sink.clear();
      drive.advance(WINDOW_MS * 2 + 1);
      await runFreshnessFlipFlopCycle(drive);

      const postCalmLines = transitionLines(drive);
      assert.equal(
        postCalmLines.length,
        2,
        'after a calm window, both the deferred transition and its admitted recovery must emit',
      );
      assert.equal(postCalmLines[0].state, READINESS_ADMISSION_STATE.DEFERRED);
      assert.equal(postCalmLines[0].suppressedTransitions, 15 * 2 - MAX_EMITS);
      assert.equal(postCalmLines[1].state, READINESS_ADMISSION_STATE.ADMITTED);
      assert.equal(postCalmLines[1].suppressedTransitions, 0);
    } finally {
      drive.shutdown();
    }
  });

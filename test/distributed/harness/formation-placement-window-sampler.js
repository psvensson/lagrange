/**
 * Records the product's placement window (`lastPlacementDecision`) while a cluster forms.
 *
 * The request and its classification are the existing service-diagnostics collector
 * (`fetchNodeServiceDiagnostics`); this module only schedules it and bounds what it keeps.
 * The sampler runs beside the readiness wait, never inside it:
 * - its own timer; no readiness poll awaits it, and `stop()` is synchronous (it aborts what is
 *   in flight and ignores any answer that arrives later);
 * - its requests go through the caller's raw (untracked) ssh runner, so the formation's
 *   in-flight settlement never waits for a sample;
 * - every failure is caught and kept as a typed sample, a tick that finds the previous tick still
 *   running is counted (`skippedTicks`), and the timer is unref'd;
 * - one sample per asked node per interval (interval = max(5 s, the readiness poll interval)):
 *   only the ledger leader holds a decision, so after an all-node tick in which exactly one node
 *   answered DECIDED, later ticks ask only that node, and ask every node again as soon as it
 *   answers anything but DECIDED (leadership can move; nothing ends silently). The ticks of each
 *   kind are counted (`allNodeTicks`, `singleNodeTicks`). At most
 *   `HEAD_SAMPLE_CAP` first and `TAIL_SAMPLE_CAP` last samples are kept, the rest are counted in
 *   `dropped`.
 * A sample is data about the placement window or a typed reason it is absent; nothing is inferred
 * from a missing value.
 */
import {fetchNodeServiceDiagnostics} from './raw-observation-transaction-telemetry.js';
import {arrayFilter, numberIsFinite} from './real-product-captured-intrinsics.js';
import {clipText} from './raw-observation-placement-window.js';

const FORMATION_PLACEMENT_WINDOW_SCHEMA = 'formation-placement-window/v1';
const MIN_SAMPLE_INTERVAL_MS = 5000;
const SAMPLE_TIMEOUT_MS = 3000;
const SAMPLE_GRACE_MS = 1000;
const HEAD_SAMPLE_CAP = 100;
const TAIL_SAMPLE_CAP = 400;
const SAMPLER_ERROR_STATE = 'SAMPLER_ERROR';
const SAMPLER_DEADLINE_STATE = 'TIMED_OUT';
const ADMIN_PORT = 8081;
// The longest retained text of a failed sample (`reason`, `error`, `address`, `nodeId`).
const MAX_FAILURE_TEXT_CHARS = 200;
const FAILURE_TEXT_KEYS = ['reason', 'error', 'address', 'nodeId'];

// A clock that throws gives no offset; it never reaches the tick or `stop()`.
function offsetOf(now, startedAtMs) {
  try {
    const at = now();
    return numberIsFinite(at) && numberIsFinite(startedAtMs) ? at - startedAtMs : null;
  } catch {
    return null;
  }
}

// The text of a retained sample is bounded: a failed sample carries what a node or the ssh
// transport said (`reason`, `error`), which is otherwise unbounded.
function clippedFailureText(sample) {
  const clipped = {...sample};
  for (const key of FAILURE_TEXT_KEYS) {
    if (Object.hasOwn(clipped, key)) clipped[key] = clipText(clipped[key], MAX_FAILURE_TEXT_CHARS);
  }
  return clipped;
}

function errorState(error) {
  return {state: SAMPLER_ERROR_STATE, error: String(error?.message || error)};
}

// The collector's own request with a deadline of its own: a runner that ignores the timeout
// still cannot keep the sample open beyond the grace.
function boundedFetch(fetchOne, timeoutMs, timers) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = timers.setTimer(() => resolve({
      placementWindow: {state: SAMPLER_DEADLINE_STATE, reason: 'sampler_deadline'},
    }), timeoutMs + SAMPLE_GRACE_MS);
    timer?.unref?.();
    timers.open.add(timer);
  });
  return Promise.race([fetchOne(), deadline]).finally(() => {
    timers.clearTimer(timer);
    timers.open.delete(timer);
  });
}

function createRetainedSamples(headCap, tailCap) {
  const head = [];
  const tail = [];
  let taken = 0;
  return {
    add(sample) {
      taken += 1;
      if (head.length < headCap) {
        head.push(sample);
        return;
      }
      tail.push(sample);
      if (tail.length > tailCap) tail.shift();
    },
    taken: () => taken,
    list: () => [...head, ...tail],
  };
}

/**
 * @param {Object} options
 * @param {Function} options.rolesOf the node roles known now (`{nodeId, address}`)
 * @param {Function} options.fetchHttpJson the collector's request function
 * @param {Function} options.now the harness clock
 * @param {number|null} options.windowStartedAtMs the formation window start on that clock
 * @param {number} options.pollIntervalMs the readiness poll interval
 * @return {{start: Function, stop: Function, record: Function}}
 */
function createFormationPlacementWindowSampler({
  rolesOf, fetchHttpJson, now, windowStartedAtMs, pollIntervalMs, port = ADMIN_PORT,
  timeoutMs = SAMPLE_TIMEOUT_MS, headCap = HEAD_SAMPLE_CAP, tailCap = TAIL_SAMPLE_CAP,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const intervalMs = Math.max(MIN_SAMPLE_INTERVAL_MS,
    numberIsFinite(pollIntervalMs) ? pollIntervalMs : 0);
  const retained = createRetainedSamples(headCap, tailCap);
  const timers = {setTimer, clearTimer, open: new Set()};
  const abortController = new AbortController();
  let timer = null;
  let stopped = false;
  let running = false;
  let skippedTicks = 0;
  let discardedAfterStop = 0;
  let stoppedAtMs = null;
  let decider = null;
  let allNodeTicks = 0;
  let singleNodeTicks = 0;

  const keep = (sample) => {
    if (stopped) discardedAfterStop += 1;
    else retained.add(clippedFailureText(sample));
  };

  async function sampleNode(role) {
    const nodeId = role.nodeId ?? null;
    let answer;
    try {
      answer = await boundedFetch(() => fetchNodeServiceDiagnostics(role.address, nodeId, {
        fetchHttpJson, port, signal: abortController.signal, timeoutMs,
      }), timeoutMs, timers);
    } catch (error) {
      answer = {placementWindow: errorState(error)};
    }
    const sample = {tMs: offsetOf(now, windowStartedAtMs), nodeId, ...answer.placementWindow};
    keep(sample);
    return sample;
  }

  // The roles to ask: the one decider while it keeps deciding, else every node.
  function rolesToAsk(roles) {
    const only = decider === null ? [] : arrayFilter(roles, (role) => role.nodeId === decider);
    if (only.length === 1) {
      singleNodeTicks += 1;
      return only;
    }
    allNodeTicks += 1;
    return roles;
  }

  function followDecider(asked, samples) {
    const decided = arrayFilter(samples, (sample) => sample?.state === 'DECIDED');
    const keepsDeciding = decider !== null && asked.length === 1 && decided.length === 1;
    if (keepsDeciding) return;
    decider = decided.length === 1 && asked.length > 1 ? decided[0].nodeId : null;
  }

  // One node after another: the sampler never holds more than one connection to the client host,
  // and a tick of N nodes lasts at most N x (timeout + grace); the ticks that fall inside it are
  // counted in `skippedTicks`.
  async function askInTurn(roles) {
    const samples = [];
    for (const role of roles) {
      if (stopped) break;
      samples.push(await sampleNode(role));
    }
    return samples;
  }

  async function tick() {
    if (stopped) return;
    if (running) {
      skippedTicks += 1;
      return;
    }
    running = true;
    try {
      const roles = rolesToAsk(arrayFilter(rolesOf(), (role) => Boolean(role?.address)));
      followDecider(roles, await askInTurn(roles));
    } catch (error) {
      decider = null;
      keep({tMs: offsetOf(now, windowStartedAtMs), nodeId: null, ...errorState(error)});
    } finally {
      running = false;
    }
  }

  function schedule() {
    if (stopped) return;
    timer = setTimer(() => {
      schedule();
      tick();
    }, intervalMs);
    timer?.unref?.();
  }

  return {
    start() {
      if (timer === null && !stopped) schedule();
    },
    stop() {
      if (stopped) return;
      stoppedAtMs = offsetOf(now, windowStartedAtMs);
      stopped = true;
      clearTimer(timer);
      for (const open of timers.open) clearTimer(open);
      timers.open.clear();
      abortController.abort();
    },
    record() {
      const samples = retained.list();
      return {
        schema: FORMATION_PLACEMENT_WINDOW_SCHEMA,
        intervalMs, timeoutMs, headCap, tailCap,
        taken: retained.taken(),
        dropped: retained.taken() - samples.length,
        skippedTicks, allNodeTicks, singleNodeTicks, discardedAfterStop, stoppedAtMs, samples,
      };
    },
  };
}

export {
  FORMATION_PLACEMENT_WINDOW_SCHEMA,
  HEAD_SAMPLE_CAP,
  MAX_FAILURE_TEXT_CHARS,
  SAMPLE_GRACE_MS,
  SAMPLE_TIMEOUT_MS,
  TAIL_SAMPLE_CAP,
  createFormationPlacementWindowSampler,
};

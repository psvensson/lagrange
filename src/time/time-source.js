/**
 * TimeSource — the DT4 virtual-clock seam (deterministic-directed-testing-plan.md
 * DT4, step 1). A single abstraction for "what time is it" + timer scheduling, so
 * the convergence harness can drive the freeze→leadership-loss→stall chain by
 * advancing a virtual clock in-process instead of sampling docker runs.
 *
 * Two implementations share one interface:
 *   - RealTimeSource: delegates to the platform globals. It is the DEFAULT and is
 *     byte-for-byte the current behavior (Date.now / setTimeout / setInterval), so
 *     threading it through a subsystem changes nothing in production.
 *   - VirtualTimeSource: a deterministic fake clock the harness advances with
 *     advance(ms); timers fire in (dueAt, scheduling-order) order, intervals
 *     reschedule, and nothing fires until time is advanced.
 *
 * Interface (both implementations):
 *   now(): number
 *   setTimeout(fn, ms, ...args): handle
 *   clearTimeout(handle): void
 *   setInterval(fn, ms, ...args): handle
 *   clearInterval(handle): void
 */


// A repeating timer with a 0ms (or negative) interval would reschedule onto the
// same instant and spin forever inside a single advance(); clamp the reschedule
// step to this minimum, matching the platform's own sub-millisecond clamping.
const LOCAL_MIN_INTERVAL_MS = 1;

// advance() re-derives the due set after every firing so timers scheduled by a
// callback are honored within the same window. A callback that re-arms a 0-delay
// timer every time would loop unboundedly; cap iterations and fail loud (a
// deterministic test must not hang) rather than spin.
const LOCAL_MAX_ADVANCE_ITERATIONS = 1000000;

/**
 * Real-time TimeSource — the default. Delegates directly to platform globals so
 * behavior is identical to calling them inline.
 */
class RealTimeSource {
  now() {
    return Date.now();
  }

  setTimeout(fn, ms, ...args) {
    return setTimeout(fn, ms, ...args);
  }

  clearTimeout(handle) {
    clearTimeout(handle);
  }

  setInterval(fn, ms, ...args) {
    return setInterval(fn, ms, ...args);
  }

  clearInterval(handle) {
    clearInterval(handle);
  }

  // Cost-model seam (DT cost-model increment). A NO-OP in production and single-node
  // DT: there is no per-node single-core contention model to charge against, so any
  // caller may always call clock.charge(opKey, inputSize) with zero effect. The only
  // real implementation lives on a VirtualNetwork's networkTimeSource, which advances
  // just the owning node's virtual clock. Inert here keeps production byte-identical.
  charge(_opKey, _inputSize) {
    // no-op
  }
}

/**
 * Deterministic virtual TimeSource. Time only moves when advance() is called;
 * timers fire in (dueAt, scheduling-order) order. Handles are opaque numeric ids.
 */
class VirtualTimeSource {
  /**
   * @param {Object} [options]
   * @param {number} [options.startMs=0] - initial value of now().
   * @param {Object} [options.scheduler] - optional DT5 schedule-search strategy with a
   *   pick(coDueTimers) method. When present it chooses the firing order among timers
   *   that come due at the SAME instant (the genuine race); cross-instant ordering is
   *   always honored. Absent (the default), firing order is (dueAt, seq) — byte-identical
   *   to the platform-faithful behavior.
   */
  constructor(options = {}) {
    const startMs = Number(options.startMs);
    this._now = Number.isFinite(startMs) ? startMs : 0;
    // id -> {id, fn, args, intervalMs, dueAt, repeating, seq}
    this._timers = new Map();
    this._seq = 0;
    const scheduler = options && options.scheduler;
    this._scheduler =
      scheduler && typeof scheduler.pick === 'function' ? scheduler : null;
  }

  now() {
    return this._now;
  }

  setTimeout(fn, ms, ...args) {
    return this._schedule(fn, ms, args, false);
  }

  setInterval(fn, ms, ...args) {
    return this._schedule(fn, ms, args, true);
  }

  clearTimeout(handle) {
    this._timers.delete(handle);
  }

  clearInterval(handle) {
    this._timers.delete(handle);
  }

  // Cost-model seam (DT cost-model increment). A NO-OP on the single-node virtual clock:
  // there is no per-node single-core contention model here. The real implementation lives
  // only on a VirtualNetwork's networkTimeSource, which advances just the owning node's
  // clock. Inert so DT4/single-node behavior is byte-identical.
  charge(_opKey, _inputSize) {
    // no-op
  }

  _schedule(fn, ms, args, repeating) {
    if (typeof fn !== 'function') {
      throw new TypeError('VirtualTimeSource timer callback must be a function');
    }
    const rawMs = Number(ms);
    const delayMs = Number.isFinite(rawMs) && rawMs > 0 ?
      rawMs :
      0;
    const id = ++this._seq;
    this._timers.set(id, {
      id,
      fn,
      args,
      delayMs,
      dueAt: this._now + delayMs,
      repeating,
      seq: id,
    });
    return id;
  }

  /**
   * Advance the virtual clock by ms, firing every timer that comes due in
   * deterministic (dueAt, scheduling-order) order. Callbacks may schedule or
   * clear further timers; those scheduled within the window fire too.
   * @param {number} ms - non-negative milliseconds to advance.
   */
  advance(ms) {
    const rawMs = Number(ms);
    const stepMs = Number.isFinite(rawMs) && rawMs > 0 ? rawMs : 0;
    const target = this._now + stepMs;
    let iterations = 0;
    for (;;) {
      const next = this._pickDueTimer(target);
      if (!next) {
        break;
      }
      if (++iterations > LOCAL_MAX_ADVANCE_ITERATIONS) {
        throw new Error(
          'VirtualTimeSource.advance exceeded ' +
          `${LOCAL_MAX_ADVANCE_ITERATIONS} firings — a callback is re-arming a ` +
          'zero-delay timer without progress',
        );
      }
      this._now = next.dueAt;
      if (next.repeating) {
        const step = next.delayMs > 0 ?
          next.delayMs :
          LOCAL_MIN_INTERVAL_MS;
        next.dueAt += step;
      } else {
        this._timers.delete(next.id);
      }
      next.fn(...next.args);
    }
    this._now = target;
  }

  /**
   * The next timer to fire among those due at or before target. The earliest due-instant
   * always wins (cross-instant order is real causality, not a race). Among the timers at
   * that earliest instant — the co-due set, taken in (seq) order — an injected scheduler
   * picks the firing order; with no scheduler the lowest seq fires, so the result is the
   * smallest (dueAt, seq), byte-identical to the platform-faithful default.
   * @param {number} target
   * @return {Object|null}
   */
  _pickDueTimer(target) {
    let earliestDue = null;
    for (const timer of this._timers.values()) {
      if (timer.dueAt > target) {
        continue;
      }
      if (earliestDue === null || timer.dueAt < earliestDue) {
        earliestDue = timer.dueAt;
      }
    }
    if (earliestDue === null) {
      return null;
    }
    const coDue = [];
    for (const timer of this._timers.values()) {
      if (timer.dueAt === earliestDue) {
        coDue.push(timer);
      }
    }
    coDue.sort((left, right) => left.seq - right.seq);
    if (this._scheduler !== null) {
      // The scheduler counts a step for every firing (even a lone co-due timer, so a
      // change point can land on it); a null/empty pick falls back to seq order.
      const picked = this._scheduler.pick(coDue);
      if (picked) {
        return picked;
      }
    }
    return coDue[0];
  }

  /**
   * Number of timers still scheduled (test/diagnostic helper).
   * @return {number}
   */
  pendingTimerCount() {
    return this._timers.size;
  }
}

/**
 * Resolve a TimeSource from a caller's options: an explicit, valid
 * options.timeSource if present, otherwise a RealTimeSource. This is the collapse
 * helper subsystems use so their default stays byte-for-byte the platform clock.
 * @param {Object} [options]
 * @return {RealTimeSource|VirtualTimeSource|Object}
 */
function resolveTimeSource(options = {}) {
  const candidate = options && options.timeSource;
  if (candidate && typeof candidate.now === 'function') {
    return candidate;
  }
  return new RealTimeSource();
}

/**
 * Resolve an owner's clock while remembering whether one was actually given.
 *
 * Two different questions hide behind "what time is it here". Everything an
 * owner STAMPS can read a resolved source, because a real one answers exactly
 * as the host clock did. But whether an owner may hand its clock to a
 * collaborator that would otherwise run its own timers - the consensus port's
 * tick scheduling is the case that matters - depends on whether the owner was
 * GIVEN a clock, because substituting a real TimeSource there would change
 * which mechanism schedules, not just which clock it reads.
 *
 * @param {Object} [options] - Owner options.
 * @param {Object} [hostTimeSource] - Shared native clock for this owner.
 * @return {{providedTimeSource: Object|null, timeSource: Object}}
 */
function resolveOwnedTimeSource(options = {}, hostTimeSource = null) {
  const provided =
    options.timeSource && typeof options.timeSource.now === 'function' ?
      options.timeSource :
      null;
  return {
    providedTimeSource: provided,
    timeSource: provided ?? hostTimeSource ?? new RealTimeSource(),
  };
}

// Keep production's check-phase ordering. A supplied virtual clock owns the
// corresponding cooperative turn in its scheduler.
function yieldTimeSourceTurn(timeSource) {
  if (timeSource != null) {
    return new Promise((resolve) => timeSource.setTimeout(resolve, 0));
  }
  return new Promise((resolve) => setImmediate(resolve));
}

// Hand cooperative turns and bounded delays to owners that do not own a clock.
function bindTimeSourceScheduling(timeSource) {
  const timers = timeSource ?? new RealTimeSource();
  const scheduleTimeout = timers.setTimeout.bind(timers);
  return {
    yieldTurn: () => yieldTimeSourceTurn(timeSource),
    wait: (delayMs) => new Promise((resolve) => scheduleTimeout(resolve, delayMs)),
  };
}

export {
  RealTimeSource,
  VirtualTimeSource,
  bindTimeSourceScheduling,
  resolveOwnedTimeSource,
  resolveTimeSource,
  yieldTimeSourceTurn,
};

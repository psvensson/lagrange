/**
 * Per-invocation CPU budget monitor for WasiComponentCellRuntime workers.
 *
 * Schedules worker.cpuUsage() checks adaptively from remaining CPU budget
 * clamped to [2, 250] ms and pauses polling while a slot is blocked in
 * Atomics.wait on a host call, resuming cleanly when the host call returns.
 *
 * @module runtime/wasi-component-cell-cpu-monitor
 */
import {performance} from 'node:perf_hooks';

const CPU_BUDGET_FIELD = 'cpu_time_ms';
const MICROSECONDS_PER_MILLISECOND = 1_000;
const MIN_CPU_SAMPLE_INTERVAL_MS = 2;
const MAX_CPU_SAMPLE_INTERVAL_MS = 250;

// Null-object idle CPU monitor: slots outside an active invocation hold an
// explicit inert monitor variant rather than raw null.
const CPU_MONITOR_IDLE = Object.freeze({
  cancel() {},
  pause() {},
  resume() {},
});

function computeAdaptiveCpuSampleDelayMs(
  limitMs,
  lastMeasuredCpuMs,
  activeWallSinceSampleMs,
) {
  const remainingMs = limitMs - (lastMeasuredCpuMs + activeWallSinceSampleMs);
  return Math.max(
    MIN_CPU_SAMPLE_INTERVAL_MS,
    Math.min(MAX_CPU_SAMPLE_INTERVAL_MS, Math.floor(remainingMs)),
  );
}

async function assertCellCpuBudget(
  state,
  initialCpu,
  limitMs,
  createBudgetFailure,
) {
  const usage = await state.worker.cpuUsage(initialCpu);
  const actualMs = Math.ceil(
    (usage.system + usage.user) / MICROSECONDS_PER_MILLISECOND,
  );
  if (actualMs > limitMs) {
    throw createBudgetFailure(CPU_BUDGET_FIELD, actualMs, limitMs);
  }
}

async function enforceCellCpuResult(
  state,
  initialCpu,
  result,
  options,
  createBudgetFailure,
) {
  const cpuBudget = state.cell.budgets.cpu_time_ms;
  if (Number.isFinite(result?.cpuDeltaUs)) {
    options.onWorkerCpuDeltaUs?.(result.cpuDeltaUs);
    const actualMs = Math.ceil(result.cpuDeltaUs / MICROSECONDS_PER_MILLISECOND);
    if (actualMs > cpuBudget) {
      throw createBudgetFailure(CPU_BUDGET_FIELD, actualMs, cpuBudget);
    }
    return;
  }
  await assertCellCpuBudget(state, initialCpu, cpuBudget, createBudgetFailure);
}

function clearActiveCpuMonitor(state, monitor) {
  if (state.activeCpuMonitor === monitor) {
    state.activeCpuMonitor = CPU_MONITOR_IDLE;
  }
}

function resetActiveCpuMonitor(state) {
  state.activeCpuMonitor?.cancel();
  state.activeCpuMonitor = CPU_MONITOR_IDLE;
}

function monitorCellCpuBudget(
  state,
  initialCpu,
  limitMs,
  createBudgetFailure,
) {
  let active = true;
  let paused = false;
  let sampling = false;
  let timer = null;
  let lastMeasuredCpuMs = 0;
  let activeWallSinceSampleMs = 0;
  let spanStartedAtMs = performance.now();
  let rejectMonitor = null;

  const promise = new Promise((_resolve, reject) => {
    rejectMonitor = reject;
  });

  const currentActiveWallSinceSampleMs = () => (
    spanStartedAtMs === null ?
      activeWallSinceSampleMs :
      activeWallSinceSampleMs + Math.max(0, performance.now() - spanStartedAtMs)
  );

  const clearScheduledTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const sample = async () => {
    timer = null;
    if (!active || paused) return;
    sampling = true;
    const sampleStartedAtMs = performance.now();
    activeWallSinceSampleMs = 0;
    spanStartedAtMs = sampleStartedAtMs;
    try {
      const usage = await state.worker.cpuUsage(initialCpu);
      sampling = false;
      if (!active) return;
      const cpuMs =
        (usage.system + usage.user) / MICROSECONDS_PER_MILLISECOND;
      const actualMs = Math.ceil(cpuMs);
      if (actualMs > limitMs) {
        active = false;
        rejectMonitor(createBudgetFailure(CPU_BUDGET_FIELD, actualMs, limitMs));
        return;
      }
      lastMeasuredCpuMs = cpuMs;
      scheduleNext();
    } catch (error) {
      sampling = false;
      if (!active) return;
      active = false;
      rejectMonitor(error);
    }
  };

  function scheduleNext() {
    if (!active || paused || sampling || timer !== null) return;
    const delayMs = computeAdaptiveCpuSampleDelayMs(
      limitMs,
      lastMeasuredCpuMs,
      currentActiveWallSinceSampleMs(),
    );
    timer = setTimeout(sample, delayMs);
    timer.unref();
  }

  scheduleNext();

  return {
    cancel() {
      active = false;
      paused = false;
      spanStartedAtMs = null;
      clearScheduledTimer();
    },
    pause() {
      if (!active || paused) return;
      if (spanStartedAtMs !== null) {
        activeWallSinceSampleMs += Math.max(0, performance.now() - spanStartedAtMs);
        spanStartedAtMs = null;
      }
      paused = true;
      clearScheduledTimer();
    },
    promise,
    resume() {
      if (!active || !paused) return;
      paused = false;
      spanStartedAtMs = performance.now();
      scheduleNext();
    },
  };
}

export {
  CPU_MONITOR_IDLE,
  assertCellCpuBudget,
  clearActiveCpuMonitor,
  enforceCellCpuResult,
  monitorCellCpuBudget,
  resetActiveCpuMonitor,
};

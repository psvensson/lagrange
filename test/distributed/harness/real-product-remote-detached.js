/**
 * Canonical detached remote-process supervisor for comparative-benchmark
 * load-generator runs. Launches under POSIX `setsid` bound to a fresh 128-bit
 * hex `runToken` guarded by an atomic symlink launch fence, reads atomic `pid`,
 * `status.json`, `records.ndjson`, and `exit-code` files under the run
 * directory, and survives controller SSH disconnects via bounded backoff
 * reattachment without spawning duplicates.
 *
 * Single execution path, fail-closed on token mismatch, vanished process,
 * unfenced launch ambiguity, and reconnect-window exhaustion; clean PGID
 * termination on timeout, abort, vanished wrapper, or exit-token mismatch.
 */
import {randomBytes} from 'node:crypto';

import {
  dateNow, numberIsFinite, numberIsInteger, objectFreeze,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE, attachRemoteCommandAttribution, deploymentFailure,
  isDeploymentFailure, withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {
  LAUNCH_WAIT_POLLS, PROBE_FENCE_STATE, RUN_TOKEN_PATTERN,
  buildDetachedCancelCommand, buildDetachedLaunchCommand,
  buildDetachedProbeCommand, buildDetachedStderrTailCommand,
  buildDetachedStatusCommand, parseCancelOutput, parseLaunchOutput,
  parseProbeOutput, parseStatusOutput,
} from './real-product-remote-detached-commands.js';
import {
  classifyRemoteCommandError, errorText,
} from './real-product-remote-shell.js';

const DETACHED_CONTROL_SSH_TIMEOUT_MS = 30_000;
const DETACHED_CANCEL_SSH_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_DISCONNECT_WINDOW_MS = 10 * 60 * 1000;
const MAX_LAUNCH_ATTEMPTS = 2;
const RECONNECT_BACKOFF_MS = objectFreeze([2_000, 4_000, 8_000, 15_000]);
const RUN_TOKEN_BYTES = 16;
const DETACHED_FAILURE = objectFreeze({
  EXIT_TOKEN_MISMATCH: 'remote_exit_token_mismatch',
  PROCESS_VANISHED: 'remote_process_vanished',
  SSH_RECONNECT_EXHAUSTED: 'remote_ssh_reconnect_exhausted',
  LAUNCH_FAILED: 'remote_detached_launch_failed',
});
const PROBE_ACTION = objectFreeze({
  REATTACH: 'reattach',
  RETRY_FENCED: 'retry_fenced',
  FAIL_CLOSED: 'fail_closed',
});
const BASE_ATTRIBUTION = objectFreeze({
  exitCode: null, signal: null, killed: false, aborted: false, deadlineExpired: false,
  timedOut: false, httpTimedOut: false, transportError: false, observerInfrastructure: false,
});

function generateRunToken() {
  const runToken = randomBytes(RUN_TOKEN_BYTES).toString('hex');
  if (!RUN_TOKEN_PATTERN.test(runToken)) {
    throw new Error('generated runToken failed format check');
  }
  return runToken;
}

function defaultSleep(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    if (signal) signal.addEventListener('abort', finish, {once: true});
  });
}

function abortableSleep(ms, signal, sleepImpl) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  if (sleepImpl === defaultSleep) return defaultSleep(ms, signal);
  if (!signal) return Promise.resolve(sleepImpl(ms, signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const settleWith = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    signal.addEventListener('abort', onAbort, {once: true});
    Promise.resolve(sleepImpl(ms, signal)).then(
      () => settleWith(resolve, undefined),
      (error) => settleWith(reject, error),
    );
  });
}

function createReconnectState(maxDisconnectWindowMs) {
  return {
    disconnectCount: 0, reconnectCount: 0, consecutiveDisconnects: 0,
    disconnectStartedAtMs: null, accumulatedWaitMs: 0, totalDisconnectMs: 0,
    maxDisconnectWindowMs, lastDisconnectError: null,
  };
}

function snapshotReconnectStats(state) {
  return {
    disconnectCount: state.disconnectCount, reconnectCount: state.reconnectCount,
    maxDisconnectWindowMs: state.maxDisconnectWindowMs,
    totalDisconnectMs: state.totalDisconnectMs, lastDisconnectError: state.lastDisconnectError,
  };
}

function resetReconnectWindow(state, clock) {
  if (state.disconnectStartedAtMs === null) return;
  const elapsed = Math.max(0, clock() - state.disconnectStartedAtMs);
  state.totalDisconnectMs += Math.max(elapsed, state.accumulatedWaitMs);
  state.reconnectCount += 1;
  state.disconnectStartedAtMs = null;
  state.consecutiveDisconnects = 0;
  state.accumulatedWaitMs = 0;
}

function isRetryableSshTransportError(classified) {
  if (!classified.transportError || classified.aborted || classified.deadlineExpired) return false;
  return classified.osErrorCode !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
    classified.osErrorCode !== 'ENOENT';
}

function computeControlBudget(runDeadlineAtMs, clock) {
  if (!numberIsFinite(runDeadlineAtMs)) {
    return {remainingMs: DETACHED_CONTROL_SSH_TIMEOUT_MS,
      controlTimeoutMs: DETACHED_CONTROL_SSH_TIMEOUT_MS, cappedByRunDeadline: false};
  }
  const remainingMs = runDeadlineAtMs - clock();
  if (remainingMs <= 0) return {remainingMs: 0, controlTimeoutMs: 0, cappedByRunDeadline: true};
  const cappedByRunDeadline = remainingMs <= DETACHED_CONTROL_SSH_TIMEOUT_MS;
  const controlTimeoutMs = cappedByRunDeadline ?
    Math.max(1, Math.floor(remainingMs)) : DETACHED_CONTROL_SSH_TIMEOUT_MS;
  return {remainingMs, controlTimeoutMs, cappedByRunDeadline};
}

function runControlSsh(ctx, command, timeoutMs) {
  return ctx.sshRun(ctx.host.ip, {...ctx.effectiveOpts, timeoutMs}, command, timeoutMs);
}

async function cancelDetachedRemoteProcess({
  sshRun, host, effectiveOpts, dir, pgid, token, launchWaitPolls,
}) {
  const cancelOpts = withExplicitSignalOption(effectiveOpts, null);
  const command = buildDetachedCancelCommand({
    repoPath: host.repoPath, dir, pgid, token, launchWaitPolls,
  });
  try {
    const raw = await sshRun(
      host.ip, {...cancelOpts, timeoutMs: DETACHED_CANCEL_SSH_TIMEOUT_MS},
      command, DETACHED_CANCEL_SSH_TIMEOUT_MS,
    );
    const marker = parseCancelOutput(raw);
    if (!marker) {
      return {cleanupStatus: 'missing_cancel_marker',
        cleanupError: 'cancel command returned no marker'};
    }
    return {cleanupStatus: marker, cleanupError: null};
  } catch (error) {
    return {cleanupStatus: 'cancel_ssh_failed', cleanupError: errorText(error)};
  }
}

async function readDetachedStderrTail(ctx) {
  const {controlTimeoutMs} = computeControlBudget(ctx.runDeadlineAtMs, ctx.clock);
  const timeoutMs = Math.max(1, controlTimeoutMs || DETACHED_CONTROL_SSH_TIMEOUT_MS);
  const command = buildDetachedStderrTailCommand({repoPath: ctx.host.repoPath, dir: ctx.dir});
  try {
    const raw = await runControlSsh(ctx, command, timeoutMs);
    return {stderr: String(raw ?? ''), stderrReadError: null};
  } catch (error) {
    return {stderr: '', stderrReadError: errorText(error)};
  }
}

function buildAttributedFailure({code, message, diagnostic, attribution, cause}) {
  const failure = deploymentFailure(code, message, diagnostic);
  return attachRemoteCommandAttribution(failure, {...BASE_ATTRIBUTION, ...attribution}, cause);
}

function buildInfraFailure(code, message, diagnostic, cause) {
  const failure = deploymentFailure(code, message, diagnostic);
  failure.observerInfrastructure = true;
  if (cause instanceof Error) failure.cause = cause;
  return failure;
}

function buildWatchdogAbortedError({host, pgid, runToken, lastStatus, cleanup, reconnectState,
  cause}) {
  return buildAttributedFailure({
    code: DEPLOYMENT_FAILURE.WATCHDOG_STOPPED,
    message: `detached workload on ${host.ip} aborted by caller signal`,
    diagnostic: {host: host.ip, pgid, runToken, lastStatus, ...cleanup,
      reconnectStats: snapshotReconnectStats(reconnectState)},
    attribution: {aborted: true},
    cause,
  });
}

function buildDeadlineTimeoutError({host, pgid, runToken, lastStatus, cleanup, reconnectState,
  classified, cause}) {
  return buildAttributedFailure({
    code: DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
    message: `detached workload on ${host.ip} timed out`,
    diagnostic: {host: host.ip, pgid, runToken, lastStatus, ...cleanup,
      reconnectStats: snapshotReconnectStats(reconnectState)},
    attribution: {exitCode: classified?.exitCode ?? null, signal: classified?.signal ?? 'SIGTERM',
      killed: true, stdout: classified?.stdout ?? '', stderr: classified?.stderr ?? '',
      timedOut: true, transportError: true, observerInfrastructure: true},
    cause,
  });
}

function buildReconnectExhaustedError({host, pgid, runToken, lastStatus, reconnectState,
  disconnectedForMs, classified, cause}) {
  return buildAttributedFailure({
    code: DETACHED_FAILURE.SSH_RECONNECT_EXHAUSTED,
    message: `SSH reconnect window (${reconnectState.maxDisconnectWindowMs}ms) exhausted ` +
      `for ${host?.ip ?? 'remote host'}: ${classified.message}`,
    diagnostic: {host: host?.ip ?? null, pgid, runToken, lastStatus,
      disconnectCount: reconnectState.disconnectCount,
      reconnectCount: reconnectState.reconnectCount,
      disconnectDurationMs: disconnectedForMs, lastError: classified.message,
      reconnectStats: snapshotReconnectStats(reconnectState)},
    attribution: {exitCode: classified.exitCode, signal: classified.signal,
      killed: classified.killed, stdout: classified.stdout, stderr: classified.stderr,
      osErrorCode: classified.osErrorCode, transportError: true, observerInfrastructure: true},
    cause,
  });
}

function advanceReconnectBackoff({reconnectState, classified, clock, runDeadlineAtMs}) {
  const nowMs = clock();
  reconnectState.disconnectCount += 1;
  reconnectState.consecutiveDisconnects += 1;
  reconnectState.lastDisconnectError = classified.message;
  if (reconnectState.disconnectStartedAtMs === null) {
    reconnectState.disconnectStartedAtMs = nowMs;
    reconnectState.accumulatedWaitMs = 0;
  }
  const disconnectedForMs = Math.max(
    Math.max(0, nowMs - reconnectState.disconnectStartedAtMs), reconnectState.accumulatedWaitMs,
  );
  const windowRemainingMs = reconnectState.maxDisconnectWindowMs - disconnectedForMs;
  const deadlineRemainingMs = numberIsFinite(runDeadlineAtMs) ? runDeadlineAtMs - nowMs : Infinity;
  if (deadlineRemainingMs <= 0) return {action: 'deadline', waitMs: 0, disconnectedForMs};
  if (windowRemainingMs <= 0) {
    reconnectState.totalDisconnectMs += disconnectedForMs;
    return {action: 'exhausted', waitMs: 0, disconnectedForMs};
  }
  const idx = Math.min(reconnectState.consecutiveDisconnects - 1, RECONNECT_BACKOFF_MS.length - 1);
  const waitMs = Math.min(RECONNECT_BACKOFF_MS[idx], windowRemainingMs, deadlineRemainingMs);
  return {action: 'wait', waitMs, disconnectedForMs};
}

async function waitAfterTransportDisconnect(params) {
  const decision = advanceReconnectBackoff(params);
  if (decision.action === 'deadline') return {deadlineExpired: true};
  if (decision.action === 'exhausted') {
    throw buildReconnectExhaustedError({...params, disconnectedForMs: decision.disconnectedForMs});
  }
  await abortableSleep(decision.waitMs, params.signal, params.sleep);
  params.reconnectState.accumulatedWaitMs += decision.waitMs;
  return {deadlineExpired: false};
}

async function checkAbortOrDeadline(ctx, {pgid, lastStatus, shouldCancel}) {
  const noCleanup = {cleanupStatus: 'not_launched', cleanupError: null};
  if (ctx.signal?.aborted) {
    const cleanup = shouldCancel ?
      await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken}) : noCleanup;
    throw buildWatchdogAbortedError({...ctx, pgid, lastStatus, cleanup, cause: null});
  }
  const budget = computeControlBudget(ctx.runDeadlineAtMs, ctx.clock);
  if (budget.remainingMs <= 0) {
    const cleanup = shouldCancel ?
      await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken}) : noCleanup;
    throw buildDeadlineTimeoutError({
      ...ctx, pgid, lastStatus, cleanup, classified: null, cause: null,
    });
  }
  return budget;
}

async function handleDetachedSshError(ctx, {pgid, lastStatus, error, cappedByRunDeadline}) {
  const classified = classifyRemoteCommandError(error);
  if (classified.aborted || ctx.signal?.aborted) {
    const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
    throw buildWatchdogAbortedError({...ctx, pgid, lastStatus, cleanup, cause: error});
  }
  if (ctx.clock() >= ctx.runDeadlineAtMs || (cappedByRunDeadline && classified.timedOut)) {
    const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
    throw buildDeadlineTimeoutError({...ctx, pgid, lastStatus, cleanup, classified, cause: error});
  }
  if (!isRetryableSshTransportError(classified)) return {retryable: false, classified};
  const waitResult = await waitAfterTransportDisconnect({
    ...ctx, classified, cause: error, pgid, lastStatus,
  });
  if (waitResult.deadlineExpired) {
    const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
    throw buildDeadlineTimeoutError({...ctx, pgid, lastStatus, cleanup, classified, cause: error});
  }
  return {retryable: true, classified};
}

function cancelUnlaunched(ctx, overrides = {}) {
  return cancelDetachedRemoteProcess({
    ...ctx, pgid: null, token: ctx.runToken, ...overrides,
  });
}

async function probeAfterLaunchDisconnect(ctx) {
  const command = buildDetachedProbeCommand({
    repoPath: ctx.host.repoPath, dir: ctx.dir, token: ctx.runToken,
    launchWaitPolls: ctx.launchWaitPolls,
  });
  for (;;) {
    const {controlTimeoutMs, cappedByRunDeadline} = await checkAbortOrDeadline(ctx, {
      pgid: null, lastStatus: null, shouldCancel: true,
    });
    try {
      const raw = await runControlSsh(ctx, command, controlTimeoutMs);
      resetReconnectWindow(ctx.reconnectState, ctx.clock);
      const parsed = parseProbeOutput(raw);
      if (parsed.parseError) {
        const cleanup = await cancelUnlaunched(ctx);
        throw buildInfraFailure(
          DETACHED_FAILURE.LAUNCH_FAILED,
          `detached launch probe on ${ctx.host.ip} returned invalid probe payload`,
          {host: ctx.host.ip, runToken: ctx.runToken, parseError: parsed.parseError,
            raw: String(raw ?? ''), ...cleanup}, null,
        );
      }
      return parsed;
    } catch (error) {
      if (isDeploymentFailure(error)) throw error;
      const handled = await handleDetachedSshError(ctx, {
        pgid: null, lastStatus: null, error, cappedByRunDeadline,
      });
      if (!handled.retryable) {
        const cleanup = await cancelUnlaunched(ctx);
        throw buildInfraFailure(
          DETACHED_FAILURE.LAUNCH_FAILED,
          `detached launch probe on ${ctx.host.ip} failed: ${handled.classified.message}`,
          {host: ctx.host.ip, runToken: ctx.runToken, error: handled.classified.message,
            ...cleanup}, error,
        );
      }
    }
  }
}

function resolveProbeLaunchOutcome(probe, runToken) {
  if (probe.fenceState === PROBE_FENCE_STATE.FENCED) {
    return {action: PROBE_ACTION.RETRY_FENCED, pgid: null, immediateExitCode: null, reason: null};
  }
  if (probe.fenceState === PROBE_FENCE_STATE.STARTED) {
    if (probe.ptok === runToken && probe.pgid !== null) {
      return {action: PROBE_ACTION.REATTACH, pgid: probe.pgid,
        immediateExitCode: null, reason: null};
    }
    if (probe.etok === runToken && probe.exitCode !== null) {
      return {action: PROBE_ACTION.REATTACH, pgid: null,
        immediateExitCode: probe.exitCode, reason: null};
    }
    return {action: PROBE_ACTION.FAIL_CLOSED, pgid: null,
      immediateExitCode: null, reason: 'started_token_mismatch'};
  }
  return {action: PROBE_ACTION.FAIL_CLOSED, pgid: null,
    immediateExitCode: null, reason: probe.fenceState};
}

async function recoverFromLaunchDisconnect(ctx, attempt, error) {
  const probe = await probeAfterLaunchDisconnect(ctx);
  const resolution = resolveProbeLaunchOutcome(probe, ctx.runToken);
  if (resolution.action === PROBE_ACTION.REATTACH) {
    return {reattached: true, pgid: resolution.pgid,
      immediateExitCode: resolution.immediateExitCode};
  }
  if (resolution.action === PROBE_ACTION.FAIL_CLOSED) {
    const cancelOverrides = probe.fenceState === PROBE_FENCE_STATE.STARTED_NO_PID ?
      {launchWaitPolls: 1} : {};
    const cleanup = await cancelUnlaunched(ctx, cancelOverrides);
    throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
      `detached workload launch on ${ctx.host.ip} fence state ${resolution.reason} without pid`,
      {host: ctx.host.ip, runToken: ctx.runToken, fenceState: probe.fenceState,
        failReason: resolution.reason, ...cleanup,
        reconnectStats: snapshotReconnectStats(ctx.reconnectState)}, error);
  }
  if (attempt >= MAX_LAUNCH_ATTEMPTS) {
    throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
      `detached workload launch on ${ctx.host.ip} did not start after ${MAX_LAUNCH_ATTEMPTS} attempts`,
      {host: ctx.host.ip, runToken: ctx.runToken, fenceState: probe.fenceState,
        reconnectStats: snapshotReconnectStats(ctx.reconnectState)}, error);
  }
  ctx.runToken = generateRunToken();
  return {reattached: false, pgid: null, immediateExitCode: null};
}

async function launchDetachedRemoteProcess(ctx) {
  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
    const launchCommand = buildDetachedLaunchCommand({
      repoPath: ctx.host.repoPath, dir: ctx.dir, token: ctx.runToken,
      nodePath: ctx.host.nodePath, cliPath: ctx.cliPath, args: ctx.args,
      launchWaitPolls: ctx.launchWaitPolls,
    });
    const {controlTimeoutMs, cappedByRunDeadline} = await checkAbortOrDeadline(ctx, {
      pgid: null, lastStatus: null, shouldCancel: false,
    });
    try {
      const raw = await runControlSsh(ctx, launchCommand, controlTimeoutMs);
      resetReconnectWindow(ctx.reconnectState, ctx.clock);
      const parsed = parseLaunchOutput(raw, ctx.runToken);
      if (!parsed) {
        const cleanup = await cancelUnlaunched(ctx);
        throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
          `detached workload launch on ${ctx.host.ip} returned invalid launch marker`,
          {host: ctx.host.ip, runToken: ctx.runToken, raw: String(raw ?? ''), ...cleanup}, null);
      }
      return {pgid: parsed.pgid, immediateExitCode: parsed.exitCode};
    } catch (error) {
      if (isDeploymentFailure(error)) throw error;
      const handled = await handleDetachedSshError(ctx, {
        pgid: null, lastStatus: null, error, cappedByRunDeadline,
      });
      if (!handled.retryable) {
        const cleanup = await cancelUnlaunched(ctx);
        throw buildAttributedFailure({
          code: DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
          message: `detached workload launch on ${ctx.host.ip} failed: ${handled.classified.message}`,
          diagnostic: {host: ctx.host.ip, runToken: ctx.runToken,
            error: handled.classified.message, ...cleanup},
          attribution: {...handled.classified, observerInfrastructure: true}, cause: error,
        });
      }
      const recovered = await recoverFromLaunchDisconnect(ctx, attempt, error);
      if (recovered.reattached) {
        return {pgid: recovered.pgid, immediateExitCode: recovered.immediateExitCode};
      }
    }
  }
  throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
    `detached workload launch on ${ctx.host.ip} exhausted launch attempts`,
    {host: ctx.host.ip, runToken: ctx.runToken}, null);
}

async function throwExitTokenMismatchError(ctx, pgid, poll, lastStatus) {
  const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
  throw buildInfraFailure(DETACHED_FAILURE.EXIT_TOKEN_MISMATCH,
    `detached remote process ${pgid} on ${ctx.host.ip} exit-code token mismatch`,
    {host: ctx.host.ip, pgid, expectedToken: ctx.runToken, observedToken: poll.exitToken,
      observedExitCode: poll.exitCode, lastStatus, ...cleanup,
      reconnectStats: snapshotReconnectStats(ctx.reconnectState)}, null);
}

async function evaluatePollOutcome(ctx, pgid, poll, lastStatus) {
  if (!poll || poll.parseError) {
    const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
    throw buildInfraFailure(DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
      `detached status poll on ${ctx.host.ip} returned invalid payload`,
      {host: ctx.host.ip, pgid, runToken: ctx.runToken,
        parseError: poll?.parseError ?? 'missing_marker', lastStatus, ...cleanup}, null);
  }
  if (poll.exitFilePresent) {
    if (poll.exitToken !== ctx.runToken || poll.exitCode === null) {
      await throwExitTokenMismatchError(ctx, pgid, poll, lastStatus);
    }
    return {done: true, exitCode: poll.exitCode};
  }
  if (poll.alive === 1) return {done: false, exitCode: null};
  const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
  const {stderr, stderrReadError} = await readDetachedStderrTail(ctx);
  throw buildInfraFailure(DETACHED_FAILURE.PROCESS_VANISHED,
    `detached remote process ${pgid} on ${ctx.host.ip} vanished without writing exit-code`,
    {host: ctx.host.ip, pgid, runToken: ctx.runToken, lastStatus, stderr,
      ...(stderrReadError ? {stderrReadError} : {}), ...cleanup,
      reconnectStats: snapshotReconnectStats(ctx.reconnectState)}, null);
}

async function pollDetachedUntilExit(ctx, pgid) {
  const statusCommand = buildDetachedStatusCommand({
    repoPath: ctx.host.repoPath, dir: ctx.dir, pgid, token: ctx.runToken,
  });
  let lastStatus = null;
  for (;;) {
    const {controlTimeoutMs, cappedByRunDeadline} = await checkAbortOrDeadline(ctx, {
      pgid, lastStatus, shouldCancel: true,
    });
    try {
      const raw = await runControlSsh(ctx, statusCommand, controlTimeoutMs);
      resetReconnectWindow(ctx.reconnectState, ctx.clock);
      const poll = parseStatusOutput(raw);
      if (poll?.status !== undefined && poll.status !== null) lastStatus = poll.status;
      const evaluated = await evaluatePollOutcome(ctx, pgid, poll, lastStatus);
      if (evaluated.done) return {exitCode: evaluated.exitCode, lastStatus};
    } catch (error) {
      if (isDeploymentFailure(error)) throw error;
      const handled = await handleDetachedSshError(ctx, {
        pgid, lastStatus, error, cappedByRunDeadline,
      });
      if (!handled.retryable) {
        const cleanup = await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken});
        throw buildAttributedFailure({
          code: DEPLOYMENT_FAILURE.WORKLOAD_FAILED,
          message: `detached status poll on ${ctx.host.ip} failed: ${handled.classified.message}`,
          diagnostic: {host: ctx.host.ip, pgid, runToken: ctx.runToken, lastStatus, ...cleanup},
          attribution: {...handled.classified, observerInfrastructure: true}, cause: error,
        });
      }
      continue;
    }
    const {remainingMs} = await checkAbortOrDeadline(ctx, {pgid, lastStatus, shouldCancel: true});
    await abortableSleep(Math.min(ctx.pollIntervalMs, remainingMs), ctx.signal, ctx.sleep);
  }
}

function resolveNonNegativeMs(candidate, defaultMs) {
  return numberIsFinite(candidate) && candidate >= 0 ? candidate : defaultMs;
}

function resolvePositiveInt(candidate, defaultValue) {
  return numberIsInteger(candidate) && candidate > 0 ? candidate : defaultValue;
}

function resolveDeadlineAtMs(clock, timeoutMs, deadlineAtMs, defaultWindowMs) {
  const startedAtMs = clock();
  const timeoutDeadline = numberIsFinite(timeoutMs) ? startedAtMs + Math.max(0, timeoutMs) : null;
  if (numberIsFinite(deadlineAtMs) && timeoutDeadline !== null) {
    return Math.min(deadlineAtMs, timeoutDeadline);
  }
  if (numberIsFinite(deadlineAtMs)) return deadlineAtMs;
  if (timeoutDeadline !== null) return timeoutDeadline;
  return defaultWindowMs !== null ? startedAtMs + defaultWindowMs : null;
}

function resolveRuntimeDeps(opts) {
  return {
    clock: typeof opts.now === 'function' ? opts.now : dateNow,
    sleep: typeof opts.sleep === 'function' ? opts.sleep : defaultSleep,
    maxWindowMs: resolveNonNegativeMs(opts.maxDisconnectWindowMs, DEFAULT_MAX_DISCONNECT_WINDOW_MS),
  };
}

async function runDetachedRemoteProcess(options) {
  const {clock, sleep, maxWindowMs} = resolveRuntimeDeps(options);
  const ctx = {
    sshRun: options.sshRun, host: options.host, effectiveOpts: options.effectiveOpts || {},
    dir: options.dir, cliPath: options.cliPath, args: options.args || [],
    runToken: generateRunToken(),
    runDeadlineAtMs: resolveDeadlineAtMs(
      clock, options.timeoutMs, options.deadlineAtMs, DEFAULT_MAX_DISCONNECT_WINDOW_MS,
    ),
    signal: options.signal ?? null, clock, sleep,
    pollIntervalMs: resolveNonNegativeMs(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
    launchWaitPolls: resolvePositiveInt(options.launchWaitPolls, LAUNCH_WAIT_POLLS),
    reconnectState: createReconnectState(maxWindowMs),
  };
  const launched = await launchDetachedRemoteProcess(ctx);
  const result = launched.immediateExitCode !== null && launched.pgid === null ?
    {exitCode: launched.immediateExitCode, lastStatus: null} :
    await pollDetachedUntilExit(ctx, launched.pgid);
  return {
    exitCode: result.exitCode, lastStatus: result.lastStatus, pgid: launched.pgid,
    runToken: ctx.runToken, deadlineAtMs: ctx.runDeadlineAtMs,
    reconnectStats: snapshotReconnectStats(ctx.reconnectState),
  };
}

function mergeReconnectStatsIntoTarget(target, localState) {
  if (!target || localState.disconnectCount === 0) return;
  target.disconnectCount = (target.disconnectCount || 0) + localState.disconnectCount;
  target.reconnectCount = (target.reconnectCount || 0) + localState.reconnectCount;
  target.totalDisconnectMs = (target.totalDisconnectMs || 0) + localState.totalDisconnectMs;
  if (localState.lastDisconnectError) target.lastDisconnectError = localState.lastDisconnectError;
}

function checkRetryPreconditions(ctx) {
  const budget = computeControlBudget(ctx.deadlineAtMs, ctx.clock);
  const base = {host: ctx.host || {ip: 'remote'}, pgid: null, runToken: null, lastStatus: null,
    cleanup: {cleanupStatus: 'not_applicable', cleanupError: null},
    reconnectState: ctx.localState, cause: null};
  if (ctx.signal?.aborted) throw buildWatchdogAbortedError(base);
  if (ctx.deadlineAtMs !== null && budget.remainingMs <= 0) {
    throw buildDeadlineTimeoutError({...base, classified: null});
  }
  return budget;
}

function shouldRethrowRetryError(ctx, classified, cappedByRunDeadline) {
  if (classified.aborted || ctx.signal?.aborted) return true;
  if (ctx.deadlineAtMs !== null &&
      (ctx.clock() >= ctx.deadlineAtMs || (cappedByRunDeadline && classified.timedOut))) {
    return true;
  }
  return !isRetryableSshTransportError(classified);
}

async function retryOnSshTransportError(operation, options) {
  const opts = options || {};
  const {clock, sleep, maxWindowMs} = resolveRuntimeDeps(opts);
  const ctx = {
    clock, sleep, signal: opts.signal ?? null,
    deadlineAtMs: resolveDeadlineAtMs(clock, opts.timeoutMs, opts.deadlineAtMs, null),
    reconnectStats: opts.reconnectStats ?? null, host: opts.host ?? null,
    localState: createReconnectState(maxWindowMs),
  };
  for (;;) {
    const {controlTimeoutMs, cappedByRunDeadline} = checkRetryPreconditions(ctx);
    try {
      const value = await operation({controlTimeoutMs, cappedByRunDeadline});
      resetReconnectWindow(ctx.localState, ctx.clock);
      mergeReconnectStatsIntoTarget(ctx.reconnectStats, ctx.localState);
      return value;
    } catch (error) {
      if (isDeploymentFailure(error)) throw error;
      const classified = classifyRemoteCommandError(error);
      if (shouldRethrowRetryError(ctx, classified, cappedByRunDeadline)) throw error;
      const waitResult = await waitAfterTransportDisconnect({
        reconnectState: ctx.localState, classified, cause: error, clock: ctx.clock,
        runDeadlineAtMs: ctx.deadlineAtMs, signal: ctx.signal, sleep: ctx.sleep,
        host: ctx.host, pgid: null, runToken: null, lastStatus: null,
      });
      if (waitResult.deadlineExpired) throw error;
    }
  }
}

export {
  retryOnSshTransportError,
  runDetachedRemoteProcess,
};

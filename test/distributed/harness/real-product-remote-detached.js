/**
 * Canonical detached remote-process supervisor for comparative-benchmark
 * load-generator runs. Launches under POSIX `setsid` bound to a fresh 128-bit
 * hex `runToken`, reads atomic `pid`, `status.json`, `records.ndjson`, and
 * `exit-code` files under the run directory, and survives controller SSH
 * disconnects via bounded backoff reattachment without spawning duplicates.
 *
 * Single execution path, fail-closed on token mismatch, vanished process, and
 * reconnect-window exhaustion; clean PGID termination on timeout or abort.
 */
import {randomBytes} from 'node:crypto';

import {
  arrayIncludes, arrayMap, dateNow, jsonParse, numberIsFinite, numberIsInteger, objectFreeze,
  stringLastIndexOf, stringSlice, stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE, attachRemoteCommandAttribution, deploymentFailure,
  isDeploymentFailure, withExplicitSignalOption,
} from './real-product-deployment-contract.js';
import {
  classifyRemoteCommandError, errorText, shellQuote,
} from './real-product-remote-shell.js';

const DETACHED_CONTROL_SSH_TIMEOUT_MS = 30_000;
const DETACHED_CANCEL_SSH_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_MAX_DISCONNECT_WINDOW_MS = 10 * 60 * 1000;
const MAX_LAUNCH_ATTEMPTS = 2;
const RECONNECT_BACKOFF_MS = objectFreeze([2_000, 4_000, 8_000, 15_000]);
const RUN_TOKEN_BYTES = 16;
const RUN_TOKEN_PATTERN = /^[0-9a-f]{32}$/u;
const SAFE_CLI_FLAG_PATTERN = /^--[A-Za-z0-9-]+$/u;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/u;
const NON_NEGATIVE_INT_PATTERN = /^[0-9]+$/u;
const LAUNCH_WAIT_POLLS = 100;
const CANCEL_TERM_WAIT_POLLS = 20;
const CANCEL_KILL_WAIT_POLLS = 8;
const STDERR_TAIL_LINES = 80;
const LAUNCH_MARKER = '__detached_launch=';
const PROBE_MARKER = '__detached_probe=';
const STATUS_MARKER = '__detached_status=';
const CANCEL_MARKER = '__detached_cancel=';
const DETACHED_FAILURE = objectFreeze({
  EXIT_TOKEN_MISMATCH: 'remote_exit_token_mismatch',
  PROCESS_VANISHED: 'remote_process_vanished',
  SSH_RECONNECT_EXHAUSTED: 'remote_ssh_reconnect_exhausted',
  LAUNCH_FAILED: 'remote_detached_launch_failed',
});
const BASE_ATTRIBUTION = objectFreeze({
  exitCode: null, signal: null, killed: false, aborted: false, deadlineExpired: false,
  timedOut: false, httpTimedOut: false, transportError: false, observerInfrastructure: false,
});
const BINARY_FLAGS = objectFreeze([0, 1]);
const STALE_CONTROL_FILES = objectFreeze([
  'pid', 'pid.tmp', 'exit-code', 'exit-code.tmp', 'status.json',
  'status.json.tmp', 'records.ndjson', 'records.ndjson.tmp', 'stdout.log', 'stderr.log',
]);
const DETACHED_WRAPPER_SCRIPT = [
  'cd "$1" || exit 1; dir="$2"; token="$3"; node_bin="$4"; cli="$5"; shift 5',
  'trap \':\' TERM',
  'printf \'%s %s\\n\' "$$" "$token" > "$dir/pid.tmp" && mv -f "$dir/pid.tmp" "$dir/pid" || exit 1',
  '"$node_bin" "$cli" "$@" </dev/null > "$dir/stdout.log" 2> "$dir/stderr.log"',
  'rc=$?',
  'printf \'%s %s\\n\' "$rc" "$token" > "$dir/exit-code.tmp" && mv -f "$dir/exit-code.tmp" "$dir/exit-code"',
  'exit "$rc"',
].join('; ');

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

function extractMarkerValue(raw, marker) {
  const text = String(raw ?? '');
  const at = stringLastIndexOf(text, marker);
  if (at < 0) return null;
  const tail = stringSlice(text, at + marker.length);
  const firstLine = tail.match(/^[^\r\n]*/u);
  return firstLine ? stringTrim(firstLine[0]) : stringTrim(tail);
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

function quoteCliArg(value) {
  const text = String(value);
  return SAFE_CLI_FLAG_PATTERN.test(text) ? text : shellQuote(text);
}

function buildDetachedLaunchCommand({repoPath, dir, token, nodePath, cliPath, args}) {
  const qRepo = shellQuote(repoPath);
  const qDir = shellQuote(dir);
  const qToken = shellQuote(token);
  const rmTargets = arrayMap(STALE_CONTROL_FILES, (name) => shellQuote(`${dir}/${name}`)).join(' ');
  const fullArgs = [...args, '--status-file', `${dir}/status.json`, '--run-token', token];
  const quotedArgs = arrayMap(fullArgs, quoteCliArg).join(' ');
  const launchBg = `setsid sh -c ${shellQuote(DETACHED_WRAPPER_SCRIPT)} sh ` +
    `${qRepo} ${qDir} ${qToken} ${shellQuote(nodePath)} ${shellQuote(cliPath)} ` +
    `${quotedArgs} </dev/null >/dev/null 2>&1 &`;
  return [
    `cd ${qRepo} && mkdir -p ${qDir} && rm -f ${rmTargets} && (`,
    'command -v setsid >/dev/null 2>&1 || { printf \'setsid not available\\n\' >&2; exit 127; }',
    launchBg,
    `dir=${qDir}; token=${qToken}; i=0`,
    `while [ "$i" -lt ${LAUNCH_WAIT_POLLS} ]; do`,
    '  if [ -f "$dir/pid" ]; then pgid=\'\'; ptok=\'\'; IFS=\' \' read -r pgid ptok < "$dir/pid" || true',
    `    if [ "$ptok" = "$token" ] && [ -n "$pgid" ]; then printf '\\n${LAUNCH_MARKER}pgid:%s token:%s\\n' "$pgid" "$token"; exit 0; fi; fi`,
    '  if [ -f "$dir/exit-code" ]; then rc=\'\'; etok=\'\'; IFS=\' \' read -r rc etok < "$dir/exit-code" || true',
    `    if [ "$etok" = "$token" ]; then printf '\\n${LAUNCH_MARKER}pgid:0 token:%s exit_code:%s\\n' "$token" "$rc"; exit 0; fi; fi`,
    '  sleep 0.05; i=$((i + 1))',
    'done; exit 1)',
  ].join('\n');
}

function buildDetachedProbeCommand({repoPath, dir}) {
  return [
    `cd ${shellQuote(repoPath)} && (dir=${shellQuote(dir)}; pgid=''; ptok=''; rc=''; etok=''`,
    'if [ -f "$dir/pid" ]; then IFS=\' \' read -r pgid ptok _r < "$dir/pid" || true; fi',
    'if [ -f "$dir/exit-code" ]; then IFS=\' \' read -r rc etok _r < "$dir/exit-code" || true; fi',
    'case "$pgid" in \'\'|0|0*|*[!0-9]*) pgid=\'\' ;; esac',
    'case "$ptok" in \'\'|*[!0-9a-f]*) ptok=\'\' ;; esac',
    'case "$rc" in \'\'|*[!0-9]*|0[0-9]*) rc=\'\' ;; esac',
    'case "$etok" in \'\'|*[!0-9a-f]*) etok=\'\' ;; esac',
    `printf '\\n${PROBE_MARKER}pgid:%s ptok:%s rc:%s etok:%s\\n' "$pgid" "$ptok" "$rc" "$etok")`,
  ].join('\n');
}

function buildDetachedStatusCommand({repoPath, dir, pgid, token}) {
  const qToken = shellQuote(token);
  return [
    `cd ${shellQuote(repoPath)} && (dir=${shellQuote(dir)}; alive=0`,
    `if kill -0 ${pgid} 2>/dev/null && ps -ww -o args= -p ${pgid} 2>/dev/null | grep -Fq -- ${qToken}; then alive=1; fi`,
    'ef=0; ec=null; et=null',
    'if [ -f "$dir/exit-code" ]; then ef=1; rc=\'\'; etok=\'\'; IFS=\' \' read -r rc etok _r < "$dir/exit-code" || true',
    '  case "$rc" in \'\'|*[!0-9]*|0[0-9]*) ec=null ;; *) ec="$rc" ;; esac',
    '  case "$etok" in \'\') et=null ;; *[!0-9a-f]*) et=\'"invalid"\' ;; *) et="\\"$etok\\"" ;; esac; fi',
    'sb=\'\'; if [ -f "$dir/status.json" ]; then sb=$(base64 < "$dir/status.json" 2>/dev/null | tr -d \'\\r\\n\' || true); fi',
    `printf '\\n${STATUS_MARKER}{"alive":%s,"exitFilePresent":%s,"exitCode":%s,"exitToken":%s,"statusB64":"%s"}\\n' "$alive" "$ef" "$ec" "$et" "$sb")`,
  ].join('\n');
}

function buildDetachedCancelCommand({repoPath, dir, pgid, token}) {
  const qToken = shellQuote(token);
  const groupDead = '! kill -0 -"$pgid" 2>/dev/null && ! kill -0 "$pgid" 2>/dev/null';
  const body = [
    `if ! kill -0 "$pgid" 2>/dev/null; then printf '\\n${CANCEL_MARKER}already_exited\\n'; exit 0; fi`,
    `if ! ps -ww -o args= -p "$pgid" 2>/dev/null | grep -Fq -- ${qToken}; then printf '\\n${CANCEL_MARKER}token_mismatch_before_term\\n'; exit 0; fi`,
    `kill -TERM -"$pgid" 2>/dev/null || true; i=0; while [ "$i" -lt ${CANCEL_TERM_WAIT_POLLS} ]; do`,
    `  if ${groupDead}; then printf '\\n${CANCEL_MARKER}terminated\\n'; exit 0; fi; sleep 0.25; i=$((i + 1)); done`,
    `if ${groupDead}; then printf '\\n${CANCEL_MARKER}terminated\\n'; exit 0; fi`,
    `if kill -0 "$pgid" 2>/dev/null && ! ps -ww -o args= -p "$pgid" 2>/dev/null | grep -Fq -- ${qToken}; then printf '\\n${CANCEL_MARKER}token_mismatch_before_kill\\n'; exit 0; fi`,
    `kill -KILL -"$pgid" 2>/dev/null || true; j=0; while [ "$j" -lt ${CANCEL_KILL_WAIT_POLLS} ]; do`,
    `  if ${groupDead}; then printf '\\n${CANCEL_MARKER}killed\\n'; exit 0; fi; sleep 0.1; j=$((j + 1)); done`,
    `if ${groupDead}; then printf '\\n${CANCEL_MARKER}killed\\n'; exit 0; fi`,
    `printf '\\n${CANCEL_MARKER}kill_sent_still_alive\\n'`,
  ];
  if (numberIsInteger(pgid) && pgid > 0) return ['(', `pgid=${pgid}`, ...body, ')'].join('\n');
  const qPidFile = shellQuote(`${dir}/pid`);
  return [
    `cd ${shellQuote(repoPath)} && (pgid=''; ptok=''`,
    `if [ -f ${qPidFile} ]; then IFS=' ' read -r pgid ptok _r < ${qPidFile} || true; fi`,
    `if [ "$ptok" != ${qToken} ]; then printf '\\n${CANCEL_MARKER}not_launched\\n'; exit 0; fi`,
    `case "$pgid" in ''|0|0*|*[!0-9]*) printf '\\n${CANCEL_MARKER}not_launched\\n'; exit 0 ;; esac`,
    ...body, ')',
  ].join('\n');
}

function parseLaunchOutput(raw, expectedToken) {
  const value = extractMarkerValue(raw, LAUNCH_MARKER);
  if (!value) return null;
  const match = value.match(/^pgid:([0-9]+) token:([0-9a-f]+)(?: exit_code:([0-9]+))?$/u);
  if (!match || match[2] !== expectedToken) return null;
  const pgid = Number(match[1]);
  const exitCode = match[3] !== undefined ? Number(match[3]) : null;
  if (pgid <= 0 && exitCode === null) return null;
  return {pgid: pgid > 0 ? pgid : null, token: match[2], exitCode};
}

function parseProbeOutput(raw) {
  const value = extractMarkerValue(raw, PROBE_MARKER);
  if (value === null) return {parseError: 'missing_probe_marker'};
  const match = value.match(/^pgid:([0-9]*) ptok:([0-9a-f]*) rc:([0-9]*) etok:([0-9a-f]*)$/u);
  if (!match) return {parseError: 'malformed_probe_marker'};
  return {
    pgid: POSITIVE_INT_PATTERN.test(match[1]) ? Number(match[1]) : null,
    ptok: match[2] || null,
    exitCode: NON_NEGATIVE_INT_PATTERN.test(match[3]) ? Number(match[3]) : null,
    etok: match[4] || null,
    parseError: null,
  };
}

function decodeStatusPayload(statusB64) {
  if (statusB64 === '') return null;
  try {
    return jsonParse(Buffer.from(statusB64, 'base64').toString('utf8'));
  } catch (error) {
    return {statusParseError: errorText(error)};
  }
}

function isValidStatusPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (!arrayIncludes(BINARY_FLAGS, parsed.alive)) return false;
  if (!arrayIncludes(BINARY_FLAGS, parsed.exitFilePresent)) return false;
  if (parsed.exitCode !== null && !numberIsInteger(parsed.exitCode)) return false;
  if (parsed.exitToken !== null && typeof parsed.exitToken !== 'string') return false;
  return typeof parsed.statusB64 === 'string';
}

function parseStatusOutput(raw) {
  const value = extractMarkerValue(raw, STATUS_MARKER);
  if (!value) return null;
  try {
    const parsed = jsonParse(value);
    if (!isValidStatusPayload(parsed)) return {parseError: 'invalid_status_schema'};
    return {
      alive: parsed.alive,
      exitFilePresent: parsed.exitFilePresent === 1,
      exitCode: parsed.exitCode,
      exitToken: parsed.exitToken,
      status: decodeStatusPayload(parsed.statusB64),
    };
  } catch (error) {
    return {parseError: errorText(error)};
  }
}

function runControlSsh(ctx, command, timeoutMs) {
  return ctx.sshRun(ctx.host.ip, {...ctx.effectiveOpts, timeoutMs}, command, timeoutMs);
}

async function cancelDetachedRemoteProcess({sshRun, host, effectiveOpts, dir, pgid, token}) {
  const cancelOpts = withExplicitSignalOption(effectiveOpts, null);
  const command = buildDetachedCancelCommand({repoPath: host.repoPath, dir, pgid, token});
  try {
    const raw = await sshRun(
      host.ip, {...cancelOpts, timeoutMs: DETACHED_CANCEL_SSH_TIMEOUT_MS},
      command, DETACHED_CANCEL_SSH_TIMEOUT_MS,
    );
    const marker = extractMarkerValue(raw, CANCEL_MARKER);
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
  const command = `cd ${shellQuote(ctx.host.repoPath)} && ` +
    `tail -n ${STDERR_TAIL_LINES} ${shellQuote(`${ctx.dir}/stderr.log`)} 2>/dev/null || true`;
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

function cancelUnlaunched(ctx) {
  return cancelDetachedRemoteProcess({...ctx, pgid: null, token: ctx.runToken});
}

async function probeAfterLaunchDisconnect(ctx) {
  const command = buildDetachedProbeCommand({repoPath: ctx.host.repoPath, dir: ctx.dir});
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
  if (probe.ptok === runToken && probe.pgid !== null) {
    return {pgid: probe.pgid, immediateExitCode: null};
  }
  if (probe.etok === runToken && probe.exitCode !== null) {
    return {pgid: null, immediateExitCode: probe.exitCode};
  }
  return null;
}

async function launchDetachedRemoteProcess(ctx) {
  const launchCommand = buildDetachedLaunchCommand({
    repoPath: ctx.host.repoPath, dir: ctx.dir, token: ctx.runToken,
    nodePath: ctx.host.nodePath, cliPath: ctx.cliPath, args: ctx.args,
  });
  for (let attempt = 1; attempt <= MAX_LAUNCH_ATTEMPTS; attempt += 1) {
    const {controlTimeoutMs, cappedByRunDeadline} = await checkAbortOrDeadline(ctx, {
      pgid: null, lastStatus: null, shouldCancel: attempt > 1,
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
      const recovered = resolveProbeLaunchOutcome(
        await probeAfterLaunchDisconnect(ctx), ctx.runToken,
      );
      if (recovered) return recovered;
      if (attempt >= MAX_LAUNCH_ATTEMPTS) {
        throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
          `detached workload launch on ${ctx.host.ip} did not start after ${MAX_LAUNCH_ATTEMPTS} attempts`,
          {host: ctx.host.ip, runToken: ctx.runToken,
            reconnectStats: snapshotReconnectStats(ctx.reconnectState)}, error);
      }
    }
  }
  throw buildInfraFailure(DETACHED_FAILURE.LAUNCH_FAILED,
    `detached workload launch on ${ctx.host.ip} exhausted launch attempts`,
    {host: ctx.host.ip, runToken: ctx.runToken}, null);
}

async function throwExitTokenMismatchError(ctx, pgid, poll, lastStatus) {
  const cleanup = poll.alive === 1 ?
    await cancelDetachedRemoteProcess({...ctx, pgid, token: ctx.runToken}) : null;
  throw buildInfraFailure(DETACHED_FAILURE.EXIT_TOKEN_MISMATCH,
    `detached remote process ${pgid} on ${ctx.host.ip} exit-code token mismatch`,
    {host: ctx.host.ip, pgid, expectedToken: ctx.runToken, observedToken: poll.exitToken,
      observedExitCode: poll.exitCode, lastStatus, ...(cleanup || {}),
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
  const {stderr, stderrReadError} = await readDetachedStderrTail(ctx);
  throw buildInfraFailure(DETACHED_FAILURE.PROCESS_VANISHED,
    `detached remote process ${pgid} on ${ctx.host.ip} vanished without writing exit-code`,
    {host: ctx.host.ip, pgid, runToken: ctx.runToken, lastStatus, stderr,
      ...(stderrReadError ? {stderrReadError} : {}),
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

function resolveNonNegativeMs(candidate, fallback) {
  return numberIsFinite(candidate) && candidate >= 0 ? candidate : fallback;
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
  const runToken = randomBytes(RUN_TOKEN_BYTES).toString('hex');
  if (!RUN_TOKEN_PATTERN.test(runToken)) throw new Error('generated runToken failed format check');
  const ctx = {
    sshRun: options.sshRun, host: options.host, effectiveOpts: options.effectiveOpts || {},
    dir: options.dir, cliPath: options.cliPath, args: options.args || [], runToken,
    runDeadlineAtMs: resolveDeadlineAtMs(
      clock, options.timeoutMs, options.deadlineAtMs, DEFAULT_MAX_DISCONNECT_WINDOW_MS,
    ),
    signal: options.signal ?? null, clock, sleep,
    pollIntervalMs: resolveNonNegativeMs(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS),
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

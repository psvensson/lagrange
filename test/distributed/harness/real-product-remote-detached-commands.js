/**
 * POSIX remote-shell command builders and strict marker parsers for the
 * canonical detached load-generator supervisor (`real-product-remote-detached.js`).
 *
 * Uses a single-syscall atomic symlink launch fence (`$dir/launch.fence.$token`)
 * so launch-disconnect probes and cancellations either fence a delayed wrapper
 * before it touches control files or observe ownership (`started:$token`) and
 * never spawn a duplicate workload.
 */
import {
  arrayIncludes, arrayMap, jsonParse, numberIsInteger, objectFreeze,
  stringLastIndexOf, stringSlice, stringTrim,
} from './real-product-captured-intrinsics.js';
import {errorText, shellQuote} from './real-product-remote-shell.js';

const RUN_TOKEN_PATTERN = /^[0-9a-f]{32}$/u;
const SAFE_CLI_FLAG_PATTERN = /^--[A-Za-z0-9-]+$/u;
const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/u;
const NON_NEGATIVE_INT_PATTERN = /^[0-9]+$/u;
const LAUNCH_WAIT_POLLS = 100;
const CANCEL_TERM_WAIT_POLLS = 20;
const CANCEL_KILL_WAIT_POLLS = 8;
const STDERR_TAIL_LINES = 80;
const DETACHED_RUN_TOKEN_ENV = 'LAGRANGE_DETACHED_RUN_TOKEN';
const LAUNCH_FENCE_PREFIX = 'launch.fence.';
const LAUNCH_MARKER = '__detached_launch=';
const PROBE_MARKER = '__detached_probe=';
const STATUS_MARKER = '__detached_status=';
const CANCEL_MARKER = '__detached_cancel=';
const PROBE_FENCE_STATE = objectFreeze({
  FENCED: 'fenced',
  STARTED: 'started',
  STARTED_NO_PID: 'started_no_pid',
  CORRUPT: 'corrupt',
});
const BINARY_FLAGS = objectFreeze([0, 1]);
// Prior launch.fence.* symlinks are intentionally excluded so a delayed
// earlier attempt remains permanently fenced even after a fenced retry starts.
const STALE_CONTROL_FILES = objectFreeze([
  'pid', 'pid.tmp', 'exit-code', 'exit-code.tmp', 'status.json',
  'status.json.tmp', 'records.ndjson', 'records.ndjson.tmp', 'stdout.log', 'stderr.log',
]);
const WRAPPER_RM_STALE = arrayMap(STALE_CONTROL_FILES, (name) => `"$dir/${name}"`).join(' ');
const DETACHED_WRAPPER_SCRIPT = [
  'cd "$1" || exit 1; dir="$2"; token="$3"; node_bin="$4"; cli="$5"; shift 5',
  `ln -s "started:$token" "$dir/${LAUNCH_FENCE_PREFIX}$token" 2>/dev/null || exit 0`,
  `rm -f ${WRAPPER_RM_STALE}`,
  `export ${DETACHED_RUN_TOKEN_ENV}="$token"`,
  'trap \':\' TERM',
  'printf \'%s %s\\n\' "$$" "$token" > "$dir/pid.tmp" && mv -f "$dir/pid.tmp" "$dir/pid" || exit 1',
  '"$node_bin" "$cli" "$@" </dev/null > "$dir/stdout.log" 2> "$dir/stderr.log"',
  'rc=$?',
  'printf \'%s %s\\n\' "$rc" "$token" > "$dir/exit-code.tmp" && mv -f "$dir/exit-code.tmp" "$dir/exit-code"',
  'exit "$rc"',
].join('; ');

function assertValidRunToken(token) {
  if (typeof token !== 'string' || !RUN_TOKEN_PATTERN.test(token)) {
    throw new Error('detached remote command requires a valid 32-char lowercase hex runToken');
  }
}

function assertPositiveInteger(value, fieldName) {
  if (!numberIsInteger(value) || value <= 0) {
    throw new Error(`detached remote command requires a positive integer ${fieldName}`);
  }
}

function resolveWaitPolls(candidate, defaultPolls) {
  return numberIsInteger(candidate) && candidate > 0 ? candidate : defaultPolls;
}

function quoteCliArg(value) {
  const text = String(value);
  return SAFE_CLI_FLAG_PATTERN.test(text) ? text : shellQuote(text);
}

function extractMarkerValue(raw, marker) {
  const text = String(raw ?? '');
  const at = stringLastIndexOf(text, marker);
  if (at < 0) return null;
  const tail = stringSlice(text, at + marker.length);
  const firstLine = tail.match(/^[^\r\n]*/u);
  return firstLine ? stringTrim(firstLine[0]) : stringTrim(tail);
}

function buildDetachedLaunchCommand({
  repoPath, dir, token, nodePath, cliPath, args, launchWaitPolls = LAUNCH_WAIT_POLLS,
}) {
  assertValidRunToken(token);
  const waitPolls = resolveWaitPolls(launchWaitPolls, LAUNCH_WAIT_POLLS);
  const qRepo = shellQuote(repoPath);
  const qDir = shellQuote(dir);
  const qToken = shellQuote(token);
  const fullArgs = [...args, '--status-file', `${dir}/status.json`, '--run-token', token];
  const quotedArgs = arrayMap(fullArgs, quoteCliArg).join(' ');
  const launchBg = `setsid sh -c ${shellQuote(DETACHED_WRAPPER_SCRIPT)} sh ` +
    `${qRepo} ${qDir} ${qToken} ${shellQuote(nodePath)} ${shellQuote(cliPath)} ` +
    `${quotedArgs} </dev/null >/dev/null 2>&1 &`;
  return [
    `cd ${qRepo} && mkdir -p ${qDir} && (`,
    'command -v setsid >/dev/null 2>&1 || { printf \'setsid not available\\n\' >&2; exit 127; }',
    `dir=${qDir}; token=${qToken}; fence="$dir/${LAUNCH_FENCE_PREFIX}$token"`,
    'if [ -L "$fence" ] || [ -e "$fence" ]; then exit 1; fi',
    launchBg,
    'i=0',
    `while [ "$i" -lt ${waitPolls} ]; do`,
    '  if [ -f "$dir/pid" ]; then pgid=\'\'; ptok=\'\'; IFS=\' \' read -r pgid ptok _r < "$dir/pid" || true',
    `    if [ "$ptok" = "$token" ] && [ -n "$pgid" ]; then printf '\\n${LAUNCH_MARKER}pgid:%s token:%s\\n' "$pgid" "$token"; exit 0; fi; fi`,
    '  if [ -f "$dir/exit-code" ]; then rc=\'\'; etok=\'\'; IFS=\' \' read -r rc etok _r < "$dir/exit-code" || true',
    `    if [ "$etok" = "$token" ]; then printf '\\n${LAUNCH_MARKER}pgid:0 token:%s exit_code:%s\\n' "$token" "$rc"; exit 0; fi; fi`,
    '  fval=$(readlink "$fence" 2>/dev/null || true)',
    '  if [ "$fval" = "cancelled:$token" ]; then exit 1; fi',
    '  sleep 0.05; i=$((i + 1))',
    'done; exit 1)',
  ].join('\n');
}

function buildDetachedProbeCommand({
  repoPath, dir, token, launchWaitPolls = LAUNCH_WAIT_POLLS,
}) {
  assertValidRunToken(token);
  const waitPolls = resolveWaitPolls(launchWaitPolls, LAUNCH_WAIT_POLLS);
  const qDir = shellQuote(dir);
  const qToken = shellQuote(token);
  return [
    `cd ${shellQuote(repoPath)} && mkdir -p ${qDir} && (dir=${qDir}; token=${qToken}; ` +
      `fence="$dir/${LAUNCH_FENCE_PREFIX}$token"`,
    'if ln -s "cancelled:$token" "$fence" 2>/dev/null; then',
    `  printf '\\n${PROBE_MARKER}fence:${PROBE_FENCE_STATE.FENCED} pgid: ptok: rc: etok:\\n'; exit 0; fi`,
    'fval=$(readlink "$fence" 2>/dev/null || true)',
    'if [ "$fval" = "cancelled:$token" ]; then',
    `  printf '\\n${PROBE_MARKER}fence:${PROBE_FENCE_STATE.FENCED} pgid: ptok: rc: etok:\\n'; exit 0; fi`,
    'if [ "$fval" != "started:$token" ]; then',
    `  printf '\\n${PROBE_MARKER}fence:${PROBE_FENCE_STATE.CORRUPT} pgid: ptok: rc: etok:\\n'; exit 0; fi`,
    `i=0; while [ "$i" -lt ${waitPolls} ]; do`,
    '  pgid=\'\'; ptok=\'\'; rc=\'\'; etok=\'\'',
    '  if [ -f "$dir/pid" ]; then IFS=\' \' read -r pgid ptok _r < "$dir/pid" || true; fi',
    '  if [ -f "$dir/exit-code" ]; then IFS=\' \' read -r rc etok _r < "$dir/exit-code" || true; fi',
    '  case "$pgid" in \'\'|0|0*|*[!0-9]*) pgid=\'\' ;; esac',
    '  case "$ptok" in \'\'|*[!0-9a-f]*) ptok=\'\' ;; esac',
    '  case "$rc" in \'\'|*[!0-9]*|0[0-9]*) rc=\'\' ;; esac',
    '  case "$etok" in \'\'|*[!0-9a-f]*) etok=\'\' ;; esac',
    '  if { [ "$ptok" = "$token" ] && [ -n "$pgid" ]; } || { [ "$etok" = "$token" ] && [ -n "$rc" ]; }; then',
    `    printf '\\n${PROBE_MARKER}fence:${PROBE_FENCE_STATE.STARTED} pgid:%s ptok:%s rc:%s etok:%s\\n' "$pgid" "$ptok" "$rc" "$etok"; exit 0; fi`,
    '  sleep 0.05; i=$((i + 1)); done',
    `printf '\\n${PROBE_MARKER}fence:${PROBE_FENCE_STATE.STARTED_NO_PID} pgid: ptok: rc: etok:\\n')`,
  ].join('\n');
}

function buildDetachedStatusCommand({repoPath, dir, pgid, token}) {
  assertValidRunToken(token);
  assertPositiveInteger(pgid, 'pgid');
  const qToken = shellQuote(token);
  return [
    `cd ${shellQuote(repoPath)} && (dir=${shellQuote(dir)}; token=${qToken}; tok_flag='--run-token'; alive=0`,
    'my_pgid=$(ps -o pgid= -p $$ 2>/dev/null | tr -d \' \')',
    `if [ "${pgid}" != "$$" ] && [ "${pgid}" != "$PPID" ] && [ "${pgid}" != "$my_pgid" ] && kill -0 ${pgid} 2>/dev/null; then`,
    `  pargs=$(ps -ww -o args= -p ${pgid} 2>/dev/null || true)`,
    `  if printf '%s\\n' "$pargs" | grep -Fq -- ${qToken} && printf '%s\\n' "$pargs" | grep -Fq -- "$tok_flag $token"; then alive=1; fi; fi`,
    'ef=0; ec=null; et=null',
    'if [ -f "$dir/exit-code" ]; then ef=1; rc=\'\'; etok=\'\'; IFS=\' \' read -r rc etok _r < "$dir/exit-code" || true',
    '  case "$rc" in \'\'|*[!0-9]*|0[0-9]*) ec=null ;; *) ec="$rc" ;; esac',
    '  case "$etok" in \'\') et=null ;; *[!0-9a-f]*) et=\'"invalid"\' ;; *) et="\\"$etok\\"" ;; esac; fi',
    'sb=\'\'; if [ -f "$dir/status.json" ]; then sb=$(base64 < "$dir/status.json" 2>/dev/null | tr -d \'\\r\\n\' || true); fi',
    `printf '\\n${STATUS_MARKER}{"alive":%s,"exitFilePresent":%s,"exitCode":%s,"exitToken":%s,"statusB64":"%s"}\\n' "$alive" "$ef" "$ec" "$et" "$sb")`,
  ].join('\n');
}

function buildPgidTerminationLines() {
  return [
    'my_pgid=$(ps -o pgid= -p $$ 2>/dev/null | tr -d \' \')',
    'tok_flag=\'--run-token\'',
    `if [ -n "$my_pgid" ] && [ "$pgid" = "$my_pgid" ]; then printf '\\n${CANCEL_MARKER}token_mismatch_before_term\\n'; exit 0; fi`,
    'group_dead() { ! kill -0 -"$pgid" 2>/dev/null && ! kill -0 "$pgid" 2>/dev/null; }',
    'pgid_has_token() {',
    '  ps -ww -eo pid=,pgid=,args= 2>/dev/null | {',
    '    while read -r p g rest; do',
    '      [ "$g" = "$pgid" ] || continue',
    '      if [ "$p" = "$$" ] || [ "$p" = "$PPID" ]; then continue; fi',
    '      if [ -n "$my_pgid" ] && [ "$g" = "$my_pgid" ]; then continue; fi',
    '      case "$rest" in *"$tok_flag $token"*) exit 0 ;; esac',
    `      if [ -r "/proc/$p/environ" ] && tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -Fqx -- "${DETACHED_RUN_TOKEN_ENV}=$token"; then exit 0; fi`,
    '    done; exit 1; }',
    '}',
    `if group_dead; then printf '\\n${CANCEL_MARKER}already_exited\\n'; exit 0; fi`,
    'if ! pgid_has_token; then',
    `  if group_dead; then printf '\\n${CANCEL_MARKER}already_exited\\n'; else printf '\\n${CANCEL_MARKER}token_mismatch_before_term\\n'; fi; exit 0; fi`,
    `kill -TERM -"$pgid" 2>/dev/null || true; i=0; while [ "$i" -lt ${CANCEL_TERM_WAIT_POLLS} ]; do`,
    `  if group_dead; then printf '\\n${CANCEL_MARKER}terminated\\n'; exit 0; fi; sleep 0.25; i=$((i + 1)); done`,
    `if group_dead; then printf '\\n${CANCEL_MARKER}terminated\\n'; exit 0; fi`,
    'if ! pgid_has_token; then',
    `  if group_dead; then printf '\\n${CANCEL_MARKER}terminated\\n'; else printf '\\n${CANCEL_MARKER}token_mismatch_before_kill\\n'; fi; exit 0; fi`,
    `kill -KILL -"$pgid" 2>/dev/null || true; j=0; while [ "$j" -lt ${CANCEL_KILL_WAIT_POLLS} ]; do`,
    `  if group_dead; then printf '\\n${CANCEL_MARKER}killed\\n'; exit 0; fi; sleep 0.1; j=$((j + 1)); done`,
    `if group_dead; then printf '\\n${CANCEL_MARKER}killed\\n'; exit 0; fi`,
    `printf '\\n${CANCEL_MARKER}kill_sent_still_alive\\n'`,
  ];
}

function buildTokenSweepLines() {
  return [
    'my_pgid=$(ps -o pgid= -p $$ 2>/dev/null | tr -d \' \')',
    'tok_flag=\'--run-token\'',
    'find_token_pids() {',
    '  ps -ww -eo pid=,pgid=,args= 2>/dev/null | while read -r p g rest; do',
    '    [ -n "$p" ] || continue',
    '    if [ "$p" = "$$" ] || [ "$p" = "$PPID" ]; then continue; fi',
    '    if [ -n "$my_pgid" ] && [ "$g" = "$my_pgid" ]; then continue; fi',
    '    case "$rest" in *"$tok_flag $token"*) printf \'%s\\n\' "$p"; continue ;; esac',
    `    if [ -r "/proc/$p/environ" ] && tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -Fqx -- "${DETACHED_RUN_TOKEN_ENV}=$token"; then printf '%s\\n' "$p"; fi`,
    '  done',
    '}',
    'any_pid_alive() { for p in $1; do if kill -0 "$p" 2>/dev/null; then return 0; fi; done; return 1; }',
    'matched=$(find_token_pids)',
    'if [ -z "$matched" ]; then',
    `  if [ "$fval" = "started:$token" ]; then printf '\\n${CANCEL_MARKER}started_no_pid_already_exited\\n'; else printf '\\n${CANCEL_MARKER}fence_corrupt_no_process\\n'; fi; exit 0; fi`,
    'for p in $matched; do kill -TERM "$p" 2>/dev/null || true; done',
    `s=0; while [ "$s" -lt ${CANCEL_TERM_WAIT_POLLS} ]; do`,
    '  if ! any_pid_alive "$matched"; then break; fi; sleep 0.25; s=$((s + 1)); done',
    `matched=$(find_token_pids); if [ -z "$matched" ]; then printf '\\n${CANCEL_MARKER}swept_terminated\\n'; exit 0; fi`,
    'for p in $matched; do kill -KILL "$p" 2>/dev/null || true; done',
    `s=0; while [ "$s" -lt ${CANCEL_KILL_WAIT_POLLS} ]; do`,
    '  if ! any_pid_alive "$matched"; then break; fi; sleep 0.1; s=$((s + 1)); done',
    `matched=$(find_token_pids); if [ -z "$matched" ]; then printf '\\n${CANCEL_MARKER}swept_killed\\n'; exit 0; fi`,
    `printf '\\n${CANCEL_MARKER}swept_still_alive\\n'`,
  ];
}

function buildDetachedCancelCommand({
  repoPath, dir, pgid, token, launchWaitPolls = LAUNCH_WAIT_POLLS,
}) {
  assertValidRunToken(token);
  const qToken = shellQuote(token);
  const pgidLines = buildPgidTerminationLines();
  if (pgid !== null && pgid !== undefined) {
    assertPositiveInteger(pgid, 'pgid');
    return ['(', `unset ${DETACHED_RUN_TOKEN_ENV}`, `pgid=${pgid}; token=${qToken}`,
      ...pgidLines, ')'].join('\n');
  }
  const waitPolls = resolveWaitPolls(launchWaitPolls, LAUNCH_WAIT_POLLS);
  const qDir = shellQuote(dir);
  return [
    `cd ${shellQuote(repoPath)} && mkdir -p ${qDir} && (`,
    `unset ${DETACHED_RUN_TOKEN_ENV}`,
    `dir=${qDir}; token=${qToken}; fence="$dir/${LAUNCH_FENCE_PREFIX}$token"`,
    `if ln -s "cancelled:$token" "$fence" 2>/dev/null; then printf '\\n${CANCEL_MARKER}not_launched\\n'; exit 0; fi`,
    'fval=$(readlink "$fence" 2>/dev/null || true)',
    `if [ "$fval" = "cancelled:$token" ]; then printf '\\n${CANCEL_MARKER}not_launched\\n'; exit 0; fi`,
    `pgid=''; ptok=''; wait_limit=${waitPolls}; if [ "$fval" != "started:$token" ]; then wait_limit=1; fi`,
    'k=0; while [ "$k" -lt "$wait_limit" ]; do',
    '  pgid=\'\'; ptok=\'\'',
    '  if [ -f "$dir/pid" ]; then IFS=\' \' read -r pgid ptok _r < "$dir/pid" || true; fi',
    '  case "$pgid" in \'\'|0|0*|*[!0-9]*) pgid=\'\' ;; esac',
    '  if [ "$ptok" = "$token" ] && [ -n "$pgid" ]; then break; fi',
    '  pgid=\'\'',
    '  if [ "$fval" = "started:$token" ] && [ -f "$dir/exit-code" ]; then',
    '    etok=\'\'; IFS=\' \' read -r _rc etok _r < "$dir/exit-code" || true',
    '    if [ "$etok" = "$token" ]; then break; fi; fi',
    '  k=$((k + 1)); if [ "$k" -lt "$wait_limit" ]; then sleep 0.05; fi; done',
    'if [ -n "$pgid" ]; then',
    ...pgidLines,
    '  exit 0; fi',
    ...buildTokenSweepLines(),
    ')',
  ].join('\n');
}

function buildDetachedStderrTailCommand({repoPath, dir}) {
  return `cd ${shellQuote(repoPath)} && ` +
    `tail -n ${STDERR_TAIL_LINES} ${shellQuote(`${dir}/stderr.log`)} 2>/dev/null || true`;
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
  const match = value.match(
    /^fence:(fenced|started|started_no_pid|corrupt) pgid:([0-9]*) ptok:([0-9a-f]*) rc:([0-9]*) etok:([0-9a-f]*)$/u,
  );
  if (!match) return {parseError: 'malformed_probe_marker'};
  return {
    fenceState: match[1],
    pgid: POSITIVE_INT_PATTERN.test(match[2]) ? Number(match[2]) : null,
    ptok: match[3] || null,
    exitCode: NON_NEGATIVE_INT_PATTERN.test(match[4]) ? Number(match[4]) : null,
    etok: match[5] || null,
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

function parseCancelOutput(raw) {
  return extractMarkerValue(raw, CANCEL_MARKER);
}

export {
  LAUNCH_WAIT_POLLS,
  PROBE_FENCE_STATE,
  RUN_TOKEN_PATTERN,
  buildDetachedCancelCommand,
  buildDetachedLaunchCommand,
  buildDetachedProbeCommand,
  buildDetachedStderrTailCommand,
  buildDetachedStatusCommand,
  parseCancelOutput,
  parseLaunchOutput,
  parseProbeOutput,
  parseStatusOutput,
};

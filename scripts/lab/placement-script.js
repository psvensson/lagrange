/**
 * Remote placement shell script builder extracted from scripts/lab/probe.js.
 *
 * Generates the POSIX shell script executed on a lab worker for one bounded
 * batch, preserving machine locks, exact SHA checkout verification, optional
 * same-session checkout reuse, per-host lane/CPU/thermal pacing, continuous
 * execution-report streaming, and guaranteed pre-cleanup report flush.
 */

import {PROOF_CHECKOUT_GENERATORS} from '../checks/proof-checkout-preparation.js';
import {
  PLACEMENT_EXECUTION_REPORT_RELAY_LINE,
  PLACEMENT_EXECUTION_REPORT_SETUP_LINE,
  PLACEMENT_RESULTS_PREFIX,
} from './placement-execution-report-relay.js';
import {
  classifiedWorkerLaunchLines,
  placementLaneCapScriptLines,
  placementPreparationLines,
} from './process.js';
import {hostThermalPolicyEnvLines} from './fleet-host-policy.js';

const PLACEMENT_SHELL_WORD = ' ';
const PLACEMENT_NEWLINE = '\n';
const SAFE_SESSION_ID_PATTERN = /^[\w.-]+$/u;
const PATH_TRAVERSAL_SEGMENT = '..';
const CLEANUP_SCRIPT_HEAD = Object.freeze([
  'repo="$1"; sid="$2"',
  'cd "$repo" || exit 0',
  'common="$(git rev-parse --git-common-dir 2>/dev/null)" || exit 0',
  'case "$common" in /*) ;; *) common="$repo/$common";; esac',
  'exec 8>"$common/lagrange-placement.lock"',
  'flock -n 8 || exit 0',
]);
const CLEANUP_SCRIPT_TAIL = Object.freeze([
  'git worktree remove --force "$wt" >/dev/null 2>&1 || true',
  'rm -rf "$wt"',
  'git worktree prune >/dev/null 2>&1 || true',
  'git update-ref -d "refs/lagrange-placement/$sid" >/dev/null 2>&1 || true',
]);

export function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && SAFE_SESSION_ID_PATTERN.test(sessionId) &&
    !sessionId.includes(PATH_TRAVERSAL_SEGMENT);
}

export function buildRemoteSessionCleanupScript(placementParent) {
  return [
    ...CLEANUP_SCRIPT_HEAD,
    `wt="$repo/${placementParent}/$sid"`,
    ...CLEANUP_SCRIPT_TAIL,
  ].join(PLACEMENT_NEWLINE);
}

export const [PLACEMENT_IMPORT_GRAPH] = PROOF_CHECKOUT_GENERATORS.map((generator) =>
  Object.freeze({
    NAME: generator.name,
    PRODUCER: generator.producer,
    FLAG: generator.args.join(PLACEMENT_SHELL_WORD),
  }));

const STATIC_HEAD_ARGS = Object.freeze([
  'set -u',
  'repo="$1"; sha="$2"; node_major="$3"; factor="$4"; run="$5"; bundle="$6"',
  'retry="$7"; tap_timeout="$8"; check_base="$9"; results="${10}"; lock_wait="${11}"',
  'holder_head="${12}"; expected_minutes="${13}"; exec_report="${14:-}"',
  'keep_session="${15:-}"; session_id="${16:-}"',
  'set --',
  'pid=""; holding=""; contained=""; final_status=1; relayed_report=""; reused_checkout=""',
  'setup_start_ms="$(date +%s%3N 2>/dev/null || echo 0)"',
]);

const STATIC_TRAPS_TOP = Object.freeze([
  'wt_name="${session_id:-$run}"',
  'wt="$parent/$wt_name"; list="$parent/$run.files"; ref="refs/lagrange-placement/$wt_name"',
  'flush_exec_report() { if [ -z "$relayed_report" ]; then relayed_report=1; ' +
    `${PLACEMENT_EXECUTION_REPORT_RELAY_LINE}; fi; }`,
  'cleanup() { if [ -n "$holding" ]; then flush_exec_report; if cd "$repo"; then ' +
    'if [ -n "$keep_session" ] && [ "$final_status" = 0 ] && [ -d "$wt" ]; then ' +
    'if [ -n "$exec_report" ]; then rm -f "$wt/$exec_report"; fi; ' +
    'if [ -n "$results" ]; then rm -f "$wt/$results"; fi; ' +
    'else git worktree remove --force "$wt" >/dev/null 2>&1; ' +
    'rm -rf "$wt"; git worktree prune >/dev/null 2>&1; ' +
    'git update-ref -d "$ref" >/dev/null 2>&1; fi; ' +
    'rm -f "$list"; if [ -n "$bundle" ]; then rm -f "$bundle"; fi; fi; ' +
    'rm -f "$lab_holder"; ' +
    'else rm -f "$list"; if [ -n "$bundle" ]; then rm -f "$bundle"; fi; fi; }',
  'trap cleanup EXIT',
  'stop() {',
  '  trap "" HUP INT TERM',
  '  if [ -n "$pid" ]; then',
  '    if [ -n "$contained" ]; then',
  '      kill -s KILL -- "-$pid" 2>/dev/null || kill -s KILL -- "$pid" 2>/dev/null',
  '    else kill -s TERM -- "-$pid" 2>/dev/null || kill -s TERM -- "$pid" 2>/dev/null; fi',
  '    wait "$pid"',
  '  fi',
]);

const STATIC_TOOLS_AND_NVM = Object.freeze([
  '}',
  'trap stop HUP INT TERM',
  'if ! command -v flock >/dev/null 2>&1 || ! command -v setsid >/dev/null 2>&1; then',
  '  echo "placement needs flock and setsid on this machine" >&2',
]);

const STATIC_NVM_AND_COMMON = Object.freeze([
  'fi',
  'NVM_DIR="${NVM_DIR:-$HOME/.nvm}"',
  '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && ' +
    '[ -n "$node_major" ] && nvm use "$node_major" >/dev/null 2>&1',
]);

const STATIC_STALE_AND_REUSE_HEAD = Object.freeze([
  'for stale in "$parent"/* "$parent"/.[!.]*; do',
  '  [ -e "$stale" ] || continue',
  '  [ "$stale" = "$bundle" ] || [ "$stale" = "$wt" ] || rm -rf "$stale"',
  'done',
  'git worktree prune >/dev/null 2>&1',
  'for stale in $(git for-each-ref --format="%(refname)" refs/lagrange-placement/); do',
  '  [ "$stale" = "$ref" ] || git update-ref -d "$stale" >/dev/null 2>&1',
  'done',
  'if [ -n "$session_id" ] && [ -d "$wt" ] && ' +
    '[ "$(git -C "$wt" rev-parse HEAD 2>/dev/null)" = "$sha" ] && ' +
    '[ -z "$(git -C "$wt" status --porcelain --untracked-files=no 2>/dev/null)" ]; then',
  '  reused_checkout=1',
  '  echo "placement-checkout=reused"',
  'else',
  '  if [ -d "$wt" ]; then git worktree remove --force "$wt" >/dev/null 2>&1; rm -rf "$wt"; fi',
]);

const STATIC_LINKS_PRE = Object.freeze([
  'fi',
  'echo "placement-head=$(git -C "$wt" rev-parse HEAD)"',
  'injected=""',
  'for dir in node_modules data tools; do',
  '  [ -e "$repo/$dir" ] || continue',
]);

const STATIC_LINKS_MID_A = Object.freeze([
  '  if [ ! -e "$wt/$dir" ] && git -C "$repo" check-ignore -q "$dir"; then',
]);

const STATIC_LINKS_MID_B = Object.freeze([
  '    continue',
  '  fi',
  '  mkdir -p "$wt/$dir"',
  '  for entry in "$repo/$dir"/* "$repo/$dir"/.[!.]*; do',
  '    [ -e "$entry" ] || continue',
  '    name="$dir/${entry##*/}"',
]);

const STATIC_LINKS_MID_C = Object.freeze([
  '    [ -e "$wt/$name" ] && continue',
  '    git -C "$repo" check-ignore -q "$name" || continue',
]);

const STATIC_LINKS_POST = Object.freeze([
  '  done',
  'done',
]);

const STATIC_STALE_CHECK_HEAD = Object.freeze([
  '  stale="$(git status --porcelain --untracked-files=no | cut -c4- | tr \'\\n\' \' \')"',
  '  if [ -n "$stale" ]; then',
]);

const STATIC_STALE_CHECK_TAIL = Object.freeze([
  '  fi',
  `  echo "placement-prepared=${PLACEMENT_IMPORT_GRAPH.NAME}"`,
  'fi',
]);

const STATIC_SETUP_END = Object.freeze([
  PLACEMENT_EXECUTION_REPORT_SETUP_LINE,
  'setup_end_ms="$(date +%s%3N 2>/dev/null || echo 0)"',
  'if [ "$setup_start_ms" -gt 0 ] 2>/dev/null && ' +
    '[ "$setup_end_ms" -ge "$setup_start_ms" ] 2>/dev/null; ' +
    'then echo "placement-setup-ms=$((setup_end_ms - setup_start_ms))"; fi',
]);

const STATIC_TAIL = Object.freeze([
  'echo "placement-pid=$pid"',
  'wait "$pid"; status=$?; pid=""; final_status="$status"',
  'if [ -n "$results" ] && [ -f "$wt/$results" ]; then ' +
    `sed 's/^/${PLACEMENT_RESULTS_PREFIX}/' "$wt/$results"; fi`,
  'flush_exec_report',
  'exit "$status"',
]);

const STATIC_ECHO_SHELL = 'echo "placement-shell=$$"';
const STATIC_CASE_COMMON = 'case "$common" in /*) ;; *) common="$repo/$common";; esac';
const STATIC_EXEC_LOCK = 'exec 8>"$common/lagrange-placement.lock"';
const STATIC_BUNDLE_FETCH =
  '  if [ -n "$bundle" ]; then ' +
  'bundle_ref=$(git bundle list-heads "$bundle" 2>/dev/null | awk \'NR==1 {print $2}\'); ' +
  '[ -n "$bundle_ref" ] && git fetch --quiet "$bundle" "$bundle_ref:$ref" >/dev/null 2>&1 || exit ';
const STATIC_WORKTREE_ADD =
  '  git worktree add --detach --quiet "$wt" "$sha" >/dev/null 2>&1 || exit ';
const STATIC_VERIFY_HEAD =
  '  [ "$(git -C "$wt" rev-parse HEAD)" = "$sha" ] || exit ';
const STATIC_STALE_ERR =
  '    echo "placement: the commit\'s generated metadata is stale; ' +
  'regenerate and commit $stale" >&2; exit ';
const STATIC_DIR_LINK_CHECK = '  if [ -L "$wt/$dir" ]; then ';
const STATIC_DIR_LINK_MAKE =
  '    ln -s "$repo/$dir" "$wt/$dir" && echo "placement-link=$dir" && ';
const STATIC_ENTRY_LINK_CHECK = '    if [ -L "$wt/$name" ]; then ';
const STATIC_ENTRY_LINK_MAKE =
  '    ln -s "$entry" "$wt/$name" && echo "placement-link=$name" && ';

export function buildPlacementScript({
  files,
  remote = true,
  hostPolicy = null,
  config,
}) {
  const {
    LAB_LOCK_LINE,
    LAB_LOCK_PATHS,
    LAB_LOCK_RECORD,
    LAB_LOCK_TAKE,
    LANE_JOBS_CAP_ENV,
    PLACEMENT_ENV,
    PLACEMENT_EXIT,
    PLACEMENT_FILES_MARK,
    PLACEMENT_FORWARDED_ENV,
    PLACEMENT_INJECTION_SEPARATOR,
    PLACEMENT_LOCAL,
    PLACEMENT_MACHINE_FACTOR_ENV,
    PLACEMENT_PARENT,
    WORKSPACE_INJECTION_ENV,
  } = config;

  const head = [
    ...STATIC_HEAD_ARGS,
    ...LAB_LOCK_PATHS,
    STATIC_ECHO_SHELL,
    `cd "$repo" || exit ${PLACEMENT_EXIT.SETUP}`,
    `parent="$repo/${PLACEMENT_PARENT}"`,
    ...STATIC_TRAPS_TOP,
    `  exit ${PLACEMENT_EXIT.TERMINATED}`,
    ...STATIC_TOOLS_AND_NVM,
    `  exit ${PLACEMENT_EXIT.SETUP}`,
    ...STATIC_NVM_AND_COMMON,
    `common="$(git rev-parse --git-common-dir 2>/dev/null)" || exit ${PLACEMENT_EXIT.SETUP}`,
    STATIC_CASE_COMMON,
    ...LAB_LOCK_TAKE,
    STATIC_EXEC_LOCK,
    `flock -n 8 || { echo "${LAB_LOCK_LINE.BUSY}"; exit ${PLACEMENT_EXIT.BUSY}; }`,
    ...LAB_LOCK_RECORD,
    `mkdir -p "$parent" || exit ${PLACEMENT_EXIT.SETUP}`,
    ...STATIC_STALE_AND_REUSE_HEAD,
    `${STATIC_BUNDLE_FETCH}${PLACEMENT_EXIT.SETUP}; fi`,
    `${STATIC_WORKTREE_ADD}${PLACEMENT_EXIT.SETUP}`,
    `${STATIC_VERIFY_HEAD}${PLACEMENT_EXIT.SETUP}`,
    ...STATIC_LINKS_PRE,
    `${STATIC_DIR_LINK_CHECK}` +
      `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$dir"; continue; fi`,
    ...STATIC_LINKS_MID_A,
    `${STATIC_DIR_LINK_MAKE}` +
      `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$dir"`,
    ...STATIC_LINKS_MID_B,
    `${STATIC_ENTRY_LINK_CHECK}` +
      `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$name"; continue; fi`,
    ...STATIC_LINKS_MID_C,
    `${STATIC_ENTRY_LINK_MAKE}` +
      `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$name"`,
    ...STATIC_LINKS_POST,
    `cat > "$list" <<'${PLACEMENT_FILES_MARK}'`,
  ];

  const input = [
    PLACEMENT_FILES_MARK,
    `cd "$wt" || exit ${PLACEMENT_EXIT.SETUP}`,
  ];

  const envHead = [
    ...STATIC_STALE_CHECK_HEAD,
    `${STATIC_STALE_ERR}${PLACEMENT_EXIT.SETUP}`,
    ...STATIC_STALE_CHECK_TAIL,
    `export ${PLACEMENT_MACHINE_FACTOR_ENV}="$factor" ${PLACEMENT_ENV}=${PLACEMENT_LOCAL} ` +
      `${WORKSPACE_INJECTION_ENV}="$injected"`,
    `if [ -n "$retry" ]; then export ${PLACEMENT_FORWARDED_ENV.RETRY}="$retry"; fi`,
    `if [ -n "$tap_timeout" ]; then export ${PLACEMENT_FORWARDED_ENV.TAP_TIMEOUT}="$tap_timeout"; fi`,
    `if [ -n "$check_base" ]; then export ${PLACEMENT_FORWARDED_ENV.CHECK_BASE}="$check_base"; ` +
      `else unset ${PLACEMENT_FORWARDED_ENV.CHECK_BASE}; fi`,
  ];

  const envTail = [
    `echo "placement-env=factor:$${PLACEMENT_MACHINE_FACTOR_ENV} mode:$${PLACEMENT_ENV} ` +
      `retry:\${${PLACEMENT_FORWARDED_ENV.RETRY}:-} ` +
      `timeout:\${${PLACEMENT_FORWARDED_ENV.TAP_TIMEOUT}:-} ` +
      `lanecap:\${${LANE_JOBS_CAP_ENV}:-} base:\${${PLACEMENT_FORWARDED_ENV.CHECK_BASE}:-}"`,
    ...STATIC_SETUP_END,
  ];

  return [
    ...head,
    ...files,
    ...input,
    ...hostThermalPolicyEnvLines(hostPolicy),
    ...placementPreparationLines(remote, PLACEMENT_IMPORT_GRAPH, PLACEMENT_EXIT.SETUP),
    ...envHead,
    ...placementLaneCapScriptLines(LANE_JOBS_CAP_ENV, hostPolicy),
    ...envTail,
    ...classifiedWorkerLaunchLines(remote, hostPolicy),
    ...STATIC_TAIL,
  ].join(PLACEMENT_NEWLINE) + PLACEMENT_NEWLINE;
}

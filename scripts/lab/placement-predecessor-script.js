// Remote-shell helpers for staging trusted `base` proof machinery alongside a
// candidate worktree on lab hosts when the execution closure changed between
// `base` and `HEAD`. Every staged artifact (`$pred`, `$pred_driver`, `$pred_tar`,
// extra placement refs) is removed by the shard's EXIT cleanup trap.

import {THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT} from '../checks/wait-for-thermal-headroom.js';
import {WORKER_THERMAL_MODE, WORKER_THERMAL_MODE_ENV} from '../test-dispatch-gate.js';
import {placementRunnerLaunchLines} from './process.js';

const SHELL_SINGLE_QUOTE = '\'';
const SHELL_ESCAPED_SINGLE_QUOTE = '\'\\\'\'';
const PREDECESSOR_DRIVER_MARK = 'LAGRANGE_PREDECESSOR_DRIVER';
const FULL_HEX_SHA = /^[0-9a-f]{40}$/u;
const PID_NAMESPACE = '/usr/bin/unshare --user --map-current-user --pid --fork ' +
  '--mount-proc --kill-child=KILL';
const SUPERVISOR_REL = 'scripts/lab/placement-worker.js';
const SERIAL_LANE_CAP_LINE = 'export LAGRANGE_LANE_JOBS_CAP=1';
const WAIT_FOR_PREPARATION = '  wait "$pid"; status=$?; pid=""';
const CHECK_PREPARATION = '  if [ "$status" != 0 ]; then ' +
  'echo "placement: the import graph could not be generated" >&2; ';
const WORD_SEPARATOR = ' ';
const SHELL = Object.freeze({
  PRED_VARS: 'pred="$parent/$run.pred"; pred_driver="$parent/$run.pred-run.mjs"; ' +
    'pred_tar="$parent/$run.pred.tar"',
  FI: 'fi',
  CONTAINED: 'contained=1',
  NODE: 'node',
  QUIET: ' >/dev/null',
  EMPTY: '',
  REMOVE_TAR: 'rm -f "$pred_tar"',
  INVALID_BASE_SHA: 'predecessor staging requires an exact 40-hex commit SHA, got: ',
  DRIVER_MARK_COLLISION: 'predecessor shard driver must not contain heredoc delimiter',
});

function shellQuote(value) {
  return `${SHELL_SINGLE_QUOTE}${String(value).split(SHELL_SINGLE_QUOTE)
    .join(SHELL_ESCAPED_SINGLE_QUOTE)}${SHELL_SINGLE_QUOTE}`;
}

export function assertExactPredecessorBaseSha(base) {
  if (typeof base !== 'string' || !FULL_HEX_SHA.test(base)) {
    throw new Error(`${SHELL.INVALID_BASE_SHA}${String(base)}`);
  }
}

/**
 * Shell lines that extract `predecessor.base`'s trusted archive paths into
 * `$pred` (via archive file, never an unchecked pipe), link `$repo/node_modules`,
 * and write `$pred_driver`.
 * @param {{base: string, archivePaths: string[], driverSource: string}} predecessor
 * @param {number} setupExit
 * @return {string[]}
 */
export function predecessorStagingLines(predecessor, setupExit) {
  assertExactPredecessorBaseSha(predecessor?.base);
  const driverText = String(predecessor?.driverSource ?? SHELL.EMPTY).trimEnd();
  if (driverText.includes(PREDECESSOR_DRIVER_MARK)) {
    throw new Error(SHELL.DRIVER_MARK_COLLISION);
  }
  const quotedPaths = predecessor.archivePaths.map(shellQuote).join(WORD_SEPARATOR);
  return [
    SHELL.PRED_VARS,
    `mkdir -p "$pred" || exit ${setupExit}`,
    `git -C "$repo" archive --format=tar -o "$pred_tar" ${shellQuote(predecessor.base)} -- ` +
      `${quotedPaths} || exit ${setupExit}`,
    `tar -xf "$pred_tar" -C "$pred" || exit ${setupExit}`,
    SHELL.REMOVE_TAR,
    `ln -s "$repo/node_modules" "$pred/node_modules" || exit ${setupExit}`,
    `cat > "$pred_driver" <<'${PREDECESSOR_DRIVER_MARK}'`,
    driverText,
    PREDECESSOR_DRIVER_MARK,
  ];
}

/**
 * Shell lines for running import-graph preparation using `$pred`'s trusted
 * generator and `$pred`'s trusted worker supervisor inside candidate `$wt`.
 * @param {boolean} remote
 * @param {{PRODUCER: string, FLAG: string}} graph
 * @param {number} setupExit
 * @return {string[]}
 */
export function predecessorPreparationLines(remote, graph, setupExit, paced = false) {
  const supervisor = `"$pred/${SUPERVISOR_REL}"`;
  const remoteNode = `${PID_NAMESPACE} node ${supervisor}`;
  const preflight = remote ? [
    `if [ ! -r ${supervisor} ] || ! ${PID_NAMESPACE} /usr/bin/true; then`,
    `  echo "thermal: ${THERMAL_REFUSAL} - worker containment unavailable"`,
    `  exit ${THERMAL_REFUSAL_EXIT}`,
    SHELL.FI,
    SHELL.CONTAINED,
  ] : [];
  const node = remote ? `${remoteNode} --metadata` : SHELL.NODE;
  const quiet = remote ? SHELL.EMPTY : SHELL.QUIET;
  const producer = `"$pred/${graph.PRODUCER}"`;
  return [
    `if [ "$thermal_mode" = "${WORKER_THERMAL_MODE.PACED_UNMEASURABLE}" ]; then ` +
      `export ${WORKER_THERMAL_MODE_ENV}="$thermal_mode"; ` +
      `else unset ${WORKER_THERMAL_MODE_ENV}; fi`,
    ...preflight,
    `if [ -f ${producer} ]; then`,
    ...placementRunnerLaunchLines(`${node} ${producer} ${graph.FLAG}${quiet} 8>&- 9>&- &`, paced),
    WAIT_FOR_PREPARATION,
    `  if [ "$status" = ${THERMAL_REFUSAL_EXIT} ]; then exit "$status"; fi`,
    `${CHECK_PREPARATION}exit ${setupExit}; fi`,
  ];
}

/**
 * Shell lines for launching `$pred_driver` under `$pred`'s trusted worker
 * supervisor inside candidate `$wt`.
 * @param {boolean} remote
 * @param {boolean} [serialCap]
 * @param {boolean} [paced]
 * @return {string[]}
 */
export function predecessorWorkerLaunchLines(remote, serialCap = false, paced = false) {
  const supervisor = `"$pred/${SUPERVISOR_REL}"`;
  const launcher = remote ? `${PID_NAMESPACE} node ${supervisor}` : SHELL.NODE;
  const launch = placementRunnerLaunchLines(
    `${launcher} "$pred_driver" "$pred" "$wt" "$list" 8>&- 9>&- &`,
    paced,
  );
  return serialCap ? [SERIAL_LANE_CAP_LINE, ...launch] : launch;
}

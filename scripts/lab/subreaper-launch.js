// Linux PR_SET_CHILD_SUBREAPER shim for private PID-namespace placement workers.
//
// Inside `unshare --user --map-current-user --pid --fork --mount-proc`, Node
// (`placement-worker.js`) runs as PID 1 so its exit closes the entire namespace,
// but Node never calls waitpid(-1) on reparented orphans. Running the leaf test
// runner under this tiny subreaper directly beneath PID 1 reaps every adopted
// grandchild immediately (preventing State: Z zombies from satisfying kill(0))
// while keeping PID 1's process tree unchanged and preserving FD 3
// (`LAGRANGE_WORKER_REFUSAL_PIPE`).

import process from 'node:process';
import {WORKER_STOP_PIPE_ENV} from '../test-dispatch-gate.js';

const LINUX_PLATFORM = 'linux';
const INIT_PID = 1;
const PYTHON_EXECUTABLE = 'python3';
const PYTHON_CODE_FLAG = '-c';
const NEWLINE = '\n';
const STOP_PIPE_ENV_LITERAL = JSON.stringify(WORKER_STOP_PIPE_ENV);

const SUBREAPER_PYTHON_LINES = Object.freeze([
  'import ctypes, os, signal, subprocess, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'rc = libc.prctl(36, 1, 0, 0, 0)',
  'if rc != 0:',
  '    raise OSError(ctypes.get_errno(), "prctl(PR_SET_CHILD_SUBREAPER) failed")',
  'pass_fds = ()',
  `raw_fd = os.environ.get(${STOP_PIPE_ENV_LITERAL}, "")`,
  'if raw_fd.isdigit():',
  '    fd = int(raw_fd)',
  '    try:',
  '        os.fstat(fd)',
  '        pass_fds = (fd,)',
  '    except OSError:',
  '        pass',
  'child = subprocess.Popen(sys.argv[1:], pass_fds=pass_fds)',
  'def forward(sig, _frame):',
  '    try:',
  '        child.send_signal(sig)',
  '    except ProcessLookupError:',
  '        pass',
  'for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):',
  '    signal.signal(sig, forward)',
  'exit_code = 1',
  'while True:',
  '    try:',
  '        pid, status = os.waitpid(-1, 0)',
  '    except ChildProcessError:',
  '        break',
  '    except InterruptedError:',
  '        continue',
  '    if pid == child.pid:',
  '        if os.WIFSIGNALED(status):',
  '            exit_code = 128 + os.WTERMSIG(status)',
  '        else:',
  '            exit_code = os.WEXITSTATUS(status)',
  '        break',
  'while True:',
  '    try:',
  '        pid, _ = os.waitpid(-1, os.WNOHANG)',
  '        if pid == 0:',
  '            break',
  '    except ChildProcessError:',
  '        break',
  'sys.exit(exit_code)',
]);

const SUBREAPER_PYTHON_TEXT = SUBREAPER_PYTHON_LINES.join(NEWLINE);

/**
 * Return the Python 3 PR_SET_CHILD_SUBREAPER shim source wired to the
 * canonical worker stop-pipe environment variable (`LAGRANGE_WORKER_REFUSAL_PIPE`).
 * @return {string}
 */
export function subreaperPythonScript() {
  return SUBREAPER_PYTHON_TEXT;
}

/**
 * Wrap a leaf runner command under the Linux child-subreaper shim when running
 * inside a placement worker's private PID namespace; pass through otherwise.
 * @param {string} command
 * @param {string[]} args
 * @param {{platform?: string, pid?: number, ppid?: number, env?: Object,
 *   python?: string}} [options]
 * @return {{command: string, args: string[], subreaped: boolean}}
 */
export function subreaperSpawnSpec(command, args, {
  platform = process.platform,
  pid = process.pid,
  ppid = process.ppid,
  env = process.env,
  python = PYTHON_EXECUTABLE,
} = {}) {
  const inWorkerNamespace = pid === INIT_PID ||
    (ppid === INIT_PID && Boolean(env?.[WORKER_STOP_PIPE_ENV]));
  if (platform !== LINUX_PLATFORM || !inWorkerNamespace) {
    return {command, args, subreaped: false};
  }
  return {
    command: python,
    args: [PYTHON_CODE_FLAG, SUBREAPER_PYTHON_TEXT, command, ...args],
    subreaped: true,
  };
}

#!/usr/bin/env python3
"""PID-2 Linux child subreaper for private-namespace placement workers.

`scripts/lab/placement-worker.js` runs as PID 1 inside `unshare --pid --fork`
so its exit atomically terminates the private PID namespace. Node.js/libuv does
not reap adopted orphaned grandchildren, so orphaned descendants otherwise
linger as immortal zombies (`Z`) until PID 1 exits, breaking process-group
liveness checks (`kill(-pgid, 0)` never observes `ESRCH`).

This subreaper runs as PID 2, enables `PR_SET_CHILD_SUBREAPER` (fail-closed
with exit 75 if unavailable), execs the target worker child while preserving
its inherited file descriptors (including `WORKER_STOP_PIPE`), forwards
termination signals, reaps every adopted orphan immediately, and exits with
the primary child's exact status/signal once the primary child finishes.
"""

import ctypes
import errno
import os
import signal
import sys

PR_SET_CHILD_SUBREAPER = 36
REFUSAL_EXIT = 75
STOP_PIPE_ENV = "LAGRANGE_WORKER_STOP_PIPE"
FORWARDED_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)


def enable_subreaper() -> None:
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [
        ctypes.c_int,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_ulong,
        ctypes.c_ulong,
    ]
    libc.prctl.restype = ctypes.c_int
    rc = libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    if rc != 0:
        err = ctypes.get_errno()
        sys.stderr.write(
            f"placement-subreaper: prctl(PR_SET_CHILD_SUBREAPER) failed: "
            f"{os.strerror(err)} ({err})\n"
        )
        sys.exit(REFUSAL_EXIT)


def parse_command(argv: list[str]) -> list[str]:
    if len(argv) >= 2 and argv[1] == "--":
        cmd = argv[2:]
    else:
        cmd = argv[1:]
    if not cmd:
        sys.stderr.write("placement-subreaper: missing child command\n")
        sys.exit(1)
    return cmd


def close_parent_stop_pipe() -> None:
    raw = os.environ.get(STOP_PIPE_ENV)
    if not raw:
        return
    try:
        fd = int(raw, 10)
    except ValueError:
        return
    if fd > 2:
        try:
            os.close(fd)
        except OSError as exc:
            if exc.errno != errno.EBADF:
                raise


def drain_ready_zombies() -> None:
    while True:
        try:
            waited_pid, _ = os.waitpid(-1, os.WNOHANG)
            if waited_pid <= 0:
                return
        except ChildProcessError:
            return
        except InterruptedError:
            continue


def main() -> None:
    cmd = parse_command(sys.argv)
    enable_subreaper()

    child_pid = os.fork()
    if child_pid == 0:
        try:
            os.execv(cmd[0], cmd)
        except OSError as exc:
            sys.stderr.write(f"placement-subreaper: execv({cmd[0]!r}) failed: {exc}\n")
            os._exit(127)

    close_parent_stop_pipe()

    def forward_signal(signum: int, _frame: object) -> None:
        try:
            os.kill(child_pid, signum)
        except ProcessLookupError:
            pass

    for sig in FORWARDED_SIGNALS:
        signal.signal(sig, forward_signal)

    child_status = None
    while child_status is None:
        try:
            waited_pid, status = os.waitpid(-1, 0)
        except InterruptedError:
            continue
        except ChildProcessError:
            break
        if waited_pid == child_pid:
            child_status = status

    drain_ready_zombies()

    if child_status is None:
        sys.exit(1)
    if os.WIFSIGNALED(child_status):
        sig = os.WTERMSIG(child_status)
        try:
            signal.signal(sig, signal.SIG_DFL)
        except (OSError, ValueError):
            pass
        os.kill(os.getpid(), sig)
        sys.exit(128 + sig)
    if os.WIFEXITED(child_status):
        sys.exit(os.WEXITSTATUS(child_status))
    sys.exit(1)


if __name__ == "__main__":
    main()

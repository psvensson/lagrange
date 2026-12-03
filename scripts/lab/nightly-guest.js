// The one foreground VM for a commissioned host shares the kernel machine
// lock with its parent. Disconnects fence that guest without a hypervisor
// credential that could address any other domain.
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {assertNightlyDirectory, readNightlyFile} from '../nightly-lab-admission.js';

const CONFIG = '/etc/lagrange-nightly';
const LAUNCHER = 'physical-guest';
const LAUNCHER_BYTES = 4096;
const EXECUTABLES = ['/usr/bin/qemu-system-x86_64', '/usr/bin/qemu-system-aarch64'];
const REAL_PROCESS = '/proc';
const FD = 'fd';
const FD_INFO = 'fdinfo';
const EXE = 'exe';
const KERNEL_FLOCK = /^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+/mu;
const TEXT = 'utf8';
const MUTEX_FD = 9;
const DISK_LEASE = 'guest-disk-';
const OVERLAY = 'guest.qcow2';
const OPEN_FLAGS = /^flags:\s+([0-7]+)$/mu;
const ACCESS_MODE = 3;
const OCTAL = 8;
const SIGNAL = 'SIGKILL';
const REFUSED = 'physical VM fence unavailable';
const NOT_FOUND = 'ENOENT';
const GONE = 'ESRCH';
const POLL = 25;
const STARTUP = 5000;
const SETPRIV = '/usr/bin/setpriv';
const BIND_PARENT = ['--no-new-privs', '--pdeathsig', SIGNAL, '--', '/bin/sh', '-c',
  '[ "$PPID" = "$1" ] && exec "$2"', 'nightly-guest'];
const IGNORE = 'ignore';
const END = 'close';
const ERROR = 'error';
const ENV = {PATH: '/usr/bin:/bin', HOME: '/nonexistent'};

export function spawnParentBoundGuest(launcher, mutexFd, stateDirectory) {
  assertNightlyDirectory(stateDirectory, process.getuid());
  if (!ownsNightlyGuestLock(process.pid, fs.fstatSync(mutexFd, {bigint: true}))) {
    throw new Error(REFUSED);
  }
  // Only this lease's no-argument launcher can create a guest disk here.
  // A killed supervisor leaves its directory for inspection. No later lease
  // opens it, even when it runs on the same host for the same source.
  const cwd = fs.mkdtempSync(path.join(stateDirectory, DISK_LEASE));
  const stdio = Array(MUTEX_FD + 1).fill(IGNORE);
  stdio[MUTEX_FD] = mutexFd;
  const child = spawn(SETPRIV, [...BIND_PARENT, String(process.pid), launcher],
    {cwd, env: ENV, stdio});
  const releaseDisk = () => {
    if (child.pid && !stopped(child.pid)) throw new Error(REFUSED);
    fs.rmSync(cwd, {recursive: true, force: true});
  };
  const holdsDisk = () => {
    const disk = fs.lstatSync(path.join(cwd, OVERLAY), {bigint: true, throwIfNoEntry: false});
    if (!disk?.isFile() || disk.nlink !== 1n || disk.uid !== BigInt(process.getuid())) return false;
    return holdsDescriptor(child.pid, disk, writableDescriptor);
  };
  return {child, holdsDisk, releaseDisk};
}

// QEMU duplicates its supplied -add-fd; the actual held lock, not the
// descriptor number, must survive exec. A second open of the same inode
// without the exclusive kernel flock cannot satisfy this check.
export function ownsNightlyGuestLock(pid, expected) {
  return holdsDescriptor(pid, expected, (info) => KERNEL_FLOCK.test(info));
}

function writableDescriptor(info) {
  const match = OPEN_FLAGS.exec(info);
  return match && (Number.parseInt(match[1], OCTAL) & ACCESS_MODE) === fs.constants.O_RDWR;
}

function holdsDescriptor(pid, expected, matchesInfo) {
  const proc = path.join(REAL_PROCESS, String(pid));
  for (const entry of fs.readdirSync(path.join(proc, FD))) {
    try {
      const file = fs.statSync(path.join(proc, FD, entry), {bigint: true});
      if (file.dev === expected.dev && file.ino === expected.ino &&
          matchesInfo(fs.readFileSync(path.join(proc, FD_INFO, entry), TEXT))) return true;
    } catch (error) {
      // The process may close another descriptor during the listing.
      if (error.code !== NOT_FOUND) throw error;
    }
  }
  return false;
}

function stopped(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === GONE;
  }
}

export async function startNightlyGuest(deadline, stateDirectory) {
  // Root owns this fixed executable and its parent. The unprivileged worker
  // has no domain selector, libvirt administration key or arbitrary argv.
  readNightlyFile(CONFIG, LAUNCHER, 0, LAUNCHER_BYTES);
  const allowed = EXECUTABLES.filter((bin) => fs.existsSync(bin))
    .map((bin) => fs.realpathSync(bin));
  if (!allowed.length || Date.now() >= deadline) throw new Error(REFUSED);
  const lock = fs.fstatSync(MUTEX_FD, {bigint: true});
  const {child, holdsDisk, releaseDisk} = spawnParentBoundGuest(path.join(CONFIG, LAUNCHER),
    MUTEX_FD, stateDirectory);
  const exit = new Promise((resolve) => {
    child.once(ERROR, resolve);
    child.once(END, resolve);
  });
  const held = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
    try {
      const exe = fs.readlinkSync(path.join(REAL_PROCESS, String(child.pid), EXE));
      return allowed.includes(exe) && ownsNightlyGuestLock(child.pid, lock) && holdsDisk();
    } catch (error) {
      if (error.code === NOT_FOUND) return false;
      throw error;
    }
  };
  const stop = async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill(SIGNAL);
    await exit;
    releaseDisk();
  };
  try {
    const until = Math.min(deadline, Date.now() + STARTUP);
    while (Date.now() < until && child.exitCode === null && child.signalCode === null) {
      if (held()) return {held, stop};
      await delay(POLL);
    }
    throw new Error(REFUSED);
  } catch (error) {
    await stop();
    throw error;
  }
}

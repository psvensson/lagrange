// The landing lock: one worktree's index, hook and commit work, serialized by
// a lock file in that worktree's own git directory. A holder is identified by
// pid, start time and pid namespace, so a dead or recycled holder never blocks.

import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from '../checks/git-invocation.js';

const TEXT_ENCODING = 'utf8';
const QUEST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,120}$/u;
const LINE_SEPARATOR = '\n';
const GIT_WORKTREE_DIR_ARGS = Object.freeze(['rev-parse', '--git-dir']);
const GIT_FALLBACK_DIR = '.git';
const LAND_LOCK_FILENAME = 'lagrange-solve-land.lock';
const QUEST_LOG_LOCK_PREFIX = 'lagrange-solve-log-';
const QUEST_LOG_LOCK_SUFFIX = '.lock';
const LAND_LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const LAND_LOCK_POLL_MS = 200;
const QUEST_LOG_LOCK_TIMEOUT_MS = 5 * 1000;
const QUEST_LOG_LOCK_POLL_MS = 15;
const INT32_BYTES = 4;
const LOCK_OPEN_MODE = 'wx';
const LOCK_ERROR_EXIST = 'EEXIST';
const LOCK_ERROR_PERM = 'EPERM';
const PROC_DIR = '/proc';
const PROC_STAT_FILENAME = 'stat';
const PROC_CMDLINE_FILENAME = 'cmdline';
const PROC_NS_PID_PATH = 'ns/pid';
const STAT_COMM_CLOSE = ')';
const STAT_STARTTIME_OFFSET = 19;
const STAT_FIELD_DELIMITER = /\s+/u;

function gitWorktreeDir(root) {
  try {
    const result = spawnGit([...GIT_WORKTREE_DIR_ARGS], {cwd: root, encoding: TEXT_ENCODING});
    const worktree = String(result.stdout || '').trim();
    if (worktree) return path.resolve(root, worktree);
  } catch (_error) {
    return path.join(root, GIT_FALLBACK_DIR);
  }
  return path.join(root, GIT_FALLBACK_DIR);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === LOCK_ERROR_PERM;
  }
}

function readPidStartTime(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return null;
  try {
    const statPath = path.join(PROC_DIR, String(pid), PROC_STAT_FILENAME);
    const content = fs.readFileSync(statPath, TEXT_ENCODING);
    const lastParen = content.lastIndexOf(STAT_COMM_CLOSE);
    if (lastParen < 0) return null;
    const remainder = content.slice(lastParen + 1).trim();
    const fields = remainder.split(STAT_FIELD_DELIMITER);
    const value = fields[STAT_STARTTIME_OFFSET];
    return (typeof value === 'string' && value.length > 0) ? value : null;
  } catch (_error) {
    return null;
  }
}

function readPidNamespace(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return null;
  try {
    const nsPath = path.join(PROC_DIR, String(pid), PROC_NS_PID_PATH);
    return fs.readlinkSync(nsPath);
  } catch (_error) {
    return null;
  }
}

function isKernelThreadPid(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    const cmdlinePath = path.join(PROC_DIR, String(pid), PROC_CMDLINE_FILENAME);
    const content = fs.readFileSync(cmdlinePath);
    return content.length === 0;
  } catch (_error) {
    return false;
  }
}

function inspectPidIdentity(pid) {
  return {
    alive: isPidAlive(pid),
    pidStartTime: readPidStartTime(pid),
    pidNamespace: readPidNamespace(pid),
    isKernelThread: isKernelThreadPid(pid),
  };
}

function readLockRecord(lockPath) {
  try {
    const content = fs.readFileSync(lockPath, TEXT_ENCODING);
    return JSON.parse(content);
  } catch (_error) {
    return null;
  }
}

function isPidIdentityStale(record, live) {
  if (!live || !live.alive) return true;
  if (live.isKernelThread === true) return true;
  if (record.pidStartTime && live.pidStartTime && record.pidStartTime !== live.pidStartTime) {
    return true;
  }
  if (record.pidNamespace && live.pidNamespace && record.pidNamespace !== live.pidNamespace) {
    return true;
  }
  return false;
}

function hasOptionalIdentityField(value) {
  return value !== undefined && value !== null;
}

function isPidIdentityVerified(record, live) {
  if (!record || !live) return false;
  if (typeof record.pidStartTime !== 'string' || record.pidStartTime.length === 0) return false;
  if (record.pidStartTime !== live.pidStartTime) return false;
  if (hasOptionalIdentityField(record.pidNamespace) ||
      hasOptionalIdentityField(live.pidNamespace)) {
    if (typeof record.pidNamespace !== 'string' || record.pidNamespace.length === 0) return false;
    if (record.pidNamespace !== live.pidNamespace) return false;
  }
  return true;
}

function isLockStale(record, now = Date.now(), inspectFn = inspectPidIdentity) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return true;
  const live = inspectFn(record.pid);
  if (isPidIdentityStale(record, live)) return true;
  if (isPidIdentityVerified(record, live)) return false;
  if (record.createdAt && (now - record.createdAt > LAND_LOCK_STALE_MS)) return true;
  return false;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(INT32_BYTES)), 0, 0, ms);
}

function tryCreateLandingLock(lockPath, questId, nowFn, inspectFn = inspectPidIdentity) {
  try {
    const fd = fs.openSync(lockPath, LOCK_OPEN_MODE);
    const identity = inspectFn(process.pid) || {};
    const payload = JSON.stringify({
      pid: process.pid,
      pidStartTime: identity.pidStartTime ?? null,
      pidNamespace: identity.pidNamespace ?? null,
      createdAt: nowFn(),
      questId: questId || null,
    }) + LINE_SEPARATOR;
    fs.writeFileSync(fd, payload, {encoding: TEXT_ENCODING});
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if (error.code !== LOCK_ERROR_EXIST) {
      throw error;
    }
    return false;
  }
}

function isOwnedLockRecord(current, selfPid, inspectFn) {
  if (current.pid !== selfPid) return false;
  const selfIdentity = inspectFn(selfPid) || {};
  if (!hasOptionalIdentityField(current.pidStartTime) &&
      !hasOptionalIdentityField(selfIdentity.pidStartTime) &&
      !hasOptionalIdentityField(current.pidNamespace) &&
      !hasOptionalIdentityField(selfIdentity.pidNamespace)) {
    return true;
  }
  return isPidIdentityVerified(current, selfIdentity);
}

function removeOwnedLock(lockPath, inspectFn = inspectPidIdentity) {
  try {
    if (fs.existsSync(lockPath)) {
      const current = readLockRecord(lockPath);
      if (!current || isOwnedLockRecord(current, process.pid, inspectFn)) {
        fs.unlinkSync(lockPath);
      }
    }
  } catch (_error) {
    return false;
  }
  return true;
}

function clearStaleLock(lockPath, now, inspectFn = inspectPidIdentity) {
  const record = readLockRecord(lockPath);
  if (isLockStale(record, now, inspectFn)) {
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (_err) {
      return false;
    }
  }
  return false;
}

function tryAcquireNamedLock(root, lockFilename, options) {
  const worktreeDir = gitWorktreeDir(root);
  if (!fs.existsSync(worktreeDir)) {
    fs.mkdirSync(worktreeDir, {recursive: true});
  }
  const lockPath = path.join(worktreeDir, lockFilename);
  const pollMs = options.lockPollMs ?? LAND_LOCK_POLL_MS;
  const nowFn = options.now ?? Date.now;
  const sleepFn = options.sleep ?? sleepSync;
  const inspectFn = options.inspectPid ?? inspectPidIdentity;
  const start = nowFn();

  while (true) {
    if (tryCreateLandingLock(lockPath, options.id, nowFn, inspectFn)) {
      return {
        lockPath,
        release: () => removeOwnedLock(lockPath, inspectFn),
      };
    }
    if (clearStaleLock(lockPath, nowFn(), inspectFn)) {
      continue;
    }
    if (nowFn() - start >= options.lockTimeoutMs) {
      return null;
    }
    sleepFn(pollMs);
  }
}

/**
 * The landing lock of THIS worktree: one landing's index, hook and commit
 * work, never held across a long verification, never shared between
 * worktrees. Answers the held lock, or null when `lockTimeoutMs` elapsed.
 * @param {string} root
 * @param {{id?: string, lockTimeoutMs: number, lockPollMs?: number,
 *   now?: Function, sleep?: Function, inspectPid?: Function}} options
 * @return {{lockPath: string, release: Function}|null}
 */
function tryAcquireLandingLock(root, options) {
  return tryAcquireNamedLock(root, LAND_LOCK_FILENAME, options);
}

/**
 * Short per-quest log lock in THIS worktree's git directory to serialize
 * read-check-append critical sections for one quest's log without holding
 * locks across hooks, probes or remote uploads.
 * @param {string} root
 * @param {string} questId
 * @param {Function} work
 * @param {{lockTimeoutMs?: number, lockPollMs?: number, now?: Function,
 *   sleep?: Function, inspectPid?: Function, onTimeout?: Function}} [options]
 * @return {*}
 */
function withQuestLogLock(root, questId, work, options = {}) {
  if (typeof questId !== 'string' || !QUEST_ID_PATTERN.test(questId)) {
    throw new Error(`invalid quest id ${JSON.stringify(questId)} for log lock`);
  }
  const lockFilename = `${QUEST_LOG_LOCK_PREFIX}${questId}${QUEST_LOG_LOCK_SUFFIX}`;
  const lock = tryAcquireNamedLock(root, lockFilename, {
    ...options,
    id: questId,
    lockTimeoutMs: options.lockTimeoutMs ?? QUEST_LOG_LOCK_TIMEOUT_MS,
    lockPollMs: options.lockPollMs ?? QUEST_LOG_LOCK_POLL_MS,
  });
  if (!lock) {
    const message = `quest log lock for ${questId} is busy; another Solver write is in progress`;
    if (options.onTimeout) return options.onTimeout(message);
    throw new Error(message);
  }
  try {
    return work();
  } finally {
    lock.release();
  }
}

export {
  LAND_LOCK_FILENAME, LAND_LOCK_STALE_MS, gitWorktreeDir, inspectPidIdentity, isKernelThreadPid,
  isLockStale, isPidAlive, readPidNamespace, readPidStartTime, tryAcquireLandingLock,
  tryCreateLandingLock, withQuestLogLock,
};

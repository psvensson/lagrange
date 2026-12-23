// One structured local Harnessd request per probe, occupancy check, or shard.
// No host shell transport here. The native Lab controller binds host and lease.
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {
  nodeAtLeast, nodeSatisfiesEngineRange, parseNodeEngineRange, parseVersion, unmetRequirements,
} from '../checks/test-resource-classification-requirements.js';
import {THERMAL_SOURCE} from '../checks/wait-for-thermal-headroom.js';
import {
  DEFAULT_MAX_TELEMETRY_AGE_MS, NATIVE_MAX_BUNDLE_BYTES, preflightNativeShard,
} from './placement-scheduler.js';
import {
  FLEET_REFUSAL_CODE,
  validateNativeRequestBounds,
} from './fleet-policy.js';
import {
  NATIVE_FAILURE_CLASS,
  OBSERVE_SCOPE,
  normalizeNativeStatusRecord,
  observeNativeFleetContract,
  reconcileAndClassifyNativeFailure,
  withPhysicalHostSlot,
} from './fleet-native-contract.js';
import {
  FLEET_ATTEMPT_ENV,
  FLEET_PLAN_DIGEST_ENV,
  recordToEnvLedger,
} from './fleet-accounting.js';

const CLIENT = '.local/share/harnessd/native-work-v1/scripts/native-lab-work.mjs';
const OCC_BUSY = 'BUSY';
const RUN = 'run';
const STATUS = 'status';
const CANCEL = 'cancel';
const RECONCILE_STATE = Object.freeze({
  INVALID_ID: 'INVALID_ID',
  ERROR: 'RECONCILE_ERROR',
});
const SIGNAL = 'SIGTERM';
const HARD_KILL = 'SIGKILL';
const ABORT_KILL_GRACE_MS = 5000;
const ESRCH = 'ESRCH';
const SECONDS = 1000;
const PROBE_SECONDS = 60;
const BUNDLE_CHUNK = 64 * 1024;
const MAX_BUNDLE = NATIVE_MAX_BUNDLE_BYTES;
const OUTPUT_BOUND = 256 * 1024 * 1024;
const LAB = 'Harnessd';
const LOCAL_HOST = 'local-workstation';
const BAD_RESPONSE = 'Harnessd response unavailable';
const EMPTY = '';
const ENCODING = 'base64';
const CODE = 'utf8';
const SHELL = '/bin/sh';
const COMMAND = '-c';
const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

const CLIENT_STDIO = ['pipe', 'pipe', 'pipe'];
const CLIENT_PATH = '/usr/bin:/bin';
const STDERR_BOUND = 64 * 1024;
const HARNESSD_ERROR_PREFIX = 'HARNESSD_ERROR_JSON ';
const MAX_ERROR_JSON_LINES = 16;
const HARNESSD_REQ_PATTERN = /Harnessd\s+\S+\s+([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})/u;
const SHARD_STAGE = 'classified-test-shard';
const SHARD_STATE_COMPLETE = 'COMPLETE';
const SHARD_STATE_FAILED = 'FAILED';
const EVENT = Object.freeze({ABORT: 'abort', ERROR: 'error', CLOSE: 'close', DATA: 'data'});
const PLACEMENT_LOG_PARENT = 'test-output/placement';
const PREFLIGHT_SETUP_EXIT = 97;
const NATIVE_BUSY_EXIT = 98;
const PREFLIGHT_REFUSED = 'Harnessd native preflight refused';
const BUSY_REFUSED_FALLBACK = 'NATIVE_HOST_BUSY';
const REASON_SEP = ', ';
const BUNDLE_HASH = 'sha256';
const DIGEST_FORMAT = 'hex';
const NEWLINE = '\n';
const CARRIAGE_RETURN = '\r';
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PACKAGE_MANIFEST = 'package.json';
const GIT_ANCESTOR_ARGS = Object.freeze(['merge-base', '--is-ancestor']);
const VALID_THERMAL_SOURCES = new Set([THERMAL_SOURCE.MEASURED, THERMAL_SOURCE.UNMEASURABLE]);

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildRequestError(stderrText, requestId, errorJsonLines = []) {
  const trimmed = String(stderrText || EMPTY).trim();
  const lines = trimmed ? trimmed.split(NEWLINE).filter(Boolean) : [];
  const summary = lines.length > 0 ? lines[lines.length - 1] : BAD_RESPONSE;
  const err = new Error(summary);
  if (requestId) err.requestId = requestId;
  if (trimmed) err.stderr = trimmed;
  err.errorJsonLines = [...errorJsonLines];
  return err;
}

function createProcessSignaller(child) {
  let killTimer = null;
  const signalGroup = (sig) => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, sig);
    } catch (error) {
      if (error?.code !== ESRCH && child.exitCode === null && child.signalCode === null) {
        child.kill(sig);
      }
    }
  };
  const abort = () => {
    signalGroup(SIGNAL);
    if (killTimer === null) {
      killTimer = setTimeout(() => signalGroup(HARD_KILL), ABORT_KILL_GRACE_MS);
      killTimer.unref?.();
    }
  };
  const clear = () => {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };
  return {abort, clear};
}

function createStderrCollector(onRequest) {
  const stderrChunks = [];
  const errorJsonLines = [];
  let stderrBytes = 0;
  let lineTail = EMPTY;
  let seenRequestId = null;
  const inspectLine = (rawLine) => {
    const line = rawLine.endsWith(CARRIAGE_RETURN) ? rawLine.slice(0, -1) : rawLine;
    if (!seenRequestId) {
      const match = line.match(HARNESSD_REQ_PATTERN);
      if (match) {
        seenRequestId = match[1];
        if (typeof onRequest === 'function') onRequest(seenRequestId);
      }
    }
    if (line.startsWith(HARNESSD_ERROR_PREFIX) && errorJsonLines.length < MAX_ERROR_JSON_LINES) {
      errorJsonLines.push(line);
    }
  };
  const push = (data) => {
    process.stderr.write(data);
    if (stderrBytes < STDERR_BOUND) {
      stderrChunks.push(data);
      stderrBytes += data.length;
    }
    const lines = `${lineTail}${data.toString(CODE)}`.split(NEWLINE);
    lineTail = lines.pop() || EMPTY;
    for (const line of lines) inspectLine(line);
  };
  const finish = () => {
    if (lineTail.length > 0) inspectLine(lineTail);
    lineTail = EMPTY;
    return {
      stderrText: Buffer.concat(stderrChunks).toString(CODE),
      requestId: seenRequestId,
      errorJsonLines,
    };
  };
  return {push, finish};
}

function request(body, signal, options = {}) {
  return new Promise((resolve, reject) => {
    const home = os.homedir();
    const child = spawn(process.execPath, [path.join(home, CLIENT)], {
      cwd: home, detached: true, stdio: CLIENT_STDIO,
      env: {HOME: home, PATH: CLIENT_PATH},
    });
    const signaller = createProcessSignaller(child);
    const stderr = createStderrCollector(options?.onRequest);
    const chunks = [];
    let bytes = 0;
    signal?.addEventListener(EVENT.ABORT, signaller.abort, {once: true});
    child.once(EVENT.ERROR, (error) => {
      signaller.clear();
      reject(error);
    });
    child.stdin.once(EVENT.ERROR, reject);
    child.stdout.on(EVENT.DATA, (data) => {
      bytes += data.length;
      if (bytes > OUTPUT_BOUND) signaller.abort();
      else chunks.push(data);
    });
    child.stderr.on(EVENT.DATA, stderr.push);
    child.once(EVENT.CLOSE, (status) => {
      signaller.clear();
      signal?.removeEventListener(EVENT.ABORT, signaller.abort);
      const collected = stderr.finish();
      if (status || status === null || bytes > OUTPUT_BOUND) {
        return reject(buildRequestError(
          collected.stderrText, collected.requestId, collected.errorJsonLines,
        ));
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString(CODE)));
      } catch (error) {
        if (collected.requestId) error.requestId = collected.requestId;
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(body));
  });
}

function observeNativeFleet({call = request, env = process.env, contract = null} = {}) {
  return observeNativeFleetContract({call, env, contract, failClosed: call === request});
}

async function nativeStatus(requestId, {call = request} = {}) {
  const raw = await call({op: STATUS, id: requestId});
  return normalizeNativeStatusRecord(raw, requestId);
}

async function reconcileNativeRequest(requestId, call = request) {
  if (!nonEmptyText(requestId)) {
    return {
      reconciled: false, executionScopeClosed: false,
      state: RECONCILE_STATE.INVALID_ID, requestId: null, terminal: null,
    };
  }
  try {
    const terminal = await nativeStatus(requestId, {call});
    return {
      reconciled: true, requestId, host: terminal.host, generation: terminal.generation,
      state: terminal.state, reason: terminal.reason,
      executionScopeClosed: terminal.execution_scope_closed === true, terminal, raw: terminal,
    };
  } catch (error) {
    return {
      reconciled: false, requestId, executionScopeClosed: false,
      state: RECONCILE_STATE.ERROR, reason: error?.message || BAD_RESPONSE, terminal: null,
    };
  }
}

async function cancelNativeRequest(requestId, call = request) {
  if (!nonEmptyText(requestId)) return null;
  try {
    return await call({op: CANCEL, id: requestId});
  } catch (error) {
    return {error: error?.message || BAD_RESPONSE, requestId};
  }
}

function selectObservedNativeTargets(observed, peers) {
  const targets = new Map();
  for (const entry of observed.hosts) {
    if (entry.scope !== OBSERVE_SCOPE.MEASURED || entry.eligible !== true) continue;
    if (entry.occupancy?.state === OCC_BUSY) continue;
    if (!peers.has(entry.host) || peers.get(entry.host).ssh !== entry.endpoint) continue;
    targets.set(entry.host, {
      target: {
        host: entry.host, worker: entry.worker,
        generation: entry.generation || observed.generation, endpoint: entry.endpoint,
      },
      executionPolicy: entry.executionPolicy ?? null, occupancy: entry.occupancy ?? null,
      capability: null,
    });
  }
  return targets;
}

async function resolveNativeTargets({peers, call, env, contract, prepareSession, signal}) {
  if (typeof prepareSession === 'function') {
    const session = await prepareSession({signal});
    const targets = new Map((session?.workers || []).map((worker) => [worker.host, {
      target: worker.target, executionPolicy: worker.executionPolicy ?? null,
      occupancy: worker.occupancy ?? null, capability: worker.capability ?? null,
    }]));
    for (const failed of session?.failed || []) {
      process.stderr.write(`${LAB} ${failed.host} unavailable: ${failed.reason || BAD_RESPONSE}\n`);
    }
    return targets;
  }
  if (peers.size === 0) return new Map();
  return selectObservedNativeTargets(await observeNativeFleet({call, env, contract}), peers);
}

async function probeFromSession(entry, input, {liveTargets, prepareSession, signal, refresh}) {
  if (!refresh && entry?.capability?.bootId) return entry.capability;
  const excludeHosts = [...liveTargets.keys()].filter((host) => host !== input.sshTarget);
  const refreshed = await prepareSession({signal, refresh: true, excludeHosts});
  const worker = (refreshed?.workers || []).find((w) => w.host === input.sshTarget);
  if (worker?.ok && worker.capability?.bootId) return worker.capability;
  const fail = (refreshed?.failed || []).find((f) => f.host === input.sshTarget);
  throw new Error(fail?.reason || BAD_RESPONSE);
}

function createNativeProbeRunner({
  liveTargets, localProbe, prepareSession, prepareWorker, call, script, parse,
}) {
  return async (input, signal, {refresh = false} = {}) => {
    if (!input.sshTarget) return localProbe(input);
    const entry = liveTargets.get(input.sshTarget);
    if (typeof prepareSession === 'function') {
      return probeFromSession(entry, input, {liveTargets, prepareSession, signal, refresh});
    }
    const target = entry?.target;
    if (typeof prepareWorker === 'function') {
      const prepared = await prepareWorker({target, legacyRepoPath: input.repoPath, signal});
      if (prepared?.ok && prepared.capability?.bootId) return prepared.capability;
      throw new Error(prepared?.reason || BAD_RESPONSE);
    }
    const argv = [SHELL, COMMAND, script, SHELL, input.repoPath, input.nodeMajor];
    const result = await call({op: RUN, target, argv, timeoutSeconds: PROBE_SECONDS}, signal);
    if (result.status !== 0) throw new Error(result.errors || BAD_RESPONSE);
    const cap = parse(result.log);
    if (!cap.bootId) throw new Error(BAD_RESPONSE);
    return cap;
  };
}

function buildNativePlacementMachines({eligible, fleet, liveTargets, requirement, runProbe}) {
  const fleetByName = new Map(fleet.map((entry) => [entry.name, entry]));
  const pinnedRequirement = requirement ? {
    nodeMinimum: requirement.nodeMinimum ?? null, nodeRange: requirement.nodeRange ?? null,
    lockGraphSha256: requirement.lockGraphSha256 ?? null,
  } : null;
  return eligible.map((machine) => ({
    ...machine, waitMs: 0, target: liveTargets.get(machine.name)?.target,
    executionPolicy: liveTargets.get(machine.name)?.executionPolicy ?? null,
    readiness: fleetByName.get(machine.name)?.readiness ?? null, requirement: pinnedRequirement,
    refreshTelemetry: liveTargets.has(machine.name) ? () => runProbe({
      sshTarget: machine.name, repoPath: machine.repoPath, nodeMajor: machine.nodeMajor,
    }, undefined, {refresh: true}) : null,
  }));
}

// The machine.lock observation inside this probe must be busy. Lab3 owns
// it during the command and confirms its release before returning the result.
async function discoverNative({state, root, requirement, discoverFleet, localProbe, script,
  parse, placementMachines, controllerFactor, env = process.env, call = request, contract = null,
  prepareWorker = null, prepareSession = null}) {
  const peers = new Map(Object.entries(state.nodes || {}).filter(([name, node]) =>
    name !== LOCAL_HOST && node?.ssh));
  const stop = new AbortController();
  const abort = () => stop.abort();
  for (const name of SIGNALS) process.on(name, abort);
  let fleet = [];
  let liveTargets = new Map();
  let nodes = [];
  let runProbe;
  try {
    liveTargets = await resolveNativeTargets({
      peers, call, env, contract, prepareSession, signal: stop.signal,
    });
    if (stop.signal.aborted) return {fleet, interrupted: true};
    nodes = [...liveTargets.keys()].map((name) => ({
      ...(state.nodes?.[name] || {}), name, ssh: name,
    }));
    runProbe = createNativeProbeRunner({
      liveTargets, localProbe, prepareSession, prepareWorker, call, script, parse,
    });
    fleet = await discoverFleet({
      nodes, controllerRepoPath: root, probe: (input) => runProbe(input, stop.signal),
      ...requirement,
    });
  } finally {
    for (const name of SIGNALS) process.removeListener(name, abort);
  }
  if (stop.signal.aborted) return {fleet, interrupted: true};
  if (!fleet.find((entry) => entry.controller)?.capability?.bootId) return {fleet, machines: []};
  for (const entry of fleet) {
    if (entry.error) process.stderr.write(`${LAB} ${entry.name} unavailable: ${entry.error}\n`);
  }
  const eligible = placementMachines(fleet, {nodes: Object.fromEntries(
    nodes.map((node) => [node.name, node]))}, {controllerFactor, held: true});
  return {
    fleet,
    machines: buildNativePlacementMachines({eligible, fleet, liveTargets, requirement, runProbe}),
  };
}

// Only this command's private mount contains the checkout and Git objects.
// Even SIGKILL cannot leave a registered worktree or ref in a shared clone.
const PREPARE = [
  'set -u',
  'repo="$1"; sha="$2"; node_major="$3"; factor="$4"; retry="$5"; tap_timeout="$6"',
  'check_base="$7"; exec_report="$8"; thermal_mode="$9"; shift 9',
  'digest="$1"; expected_boot="$2"; shift 2',
  'test "$(cat /proc/sys/kernel/random/boot_id)" = "$expected_boot" || exit 1',
  'test "$(stat -f -c %T /tmp)" = tmpfs || exit 1',
  'test "$(stat -c %u /tmp)" = "$(id -u)" || exit 1',
  'test "$(stat -c %a /tmp)" = 700 || exit 1',
  'test "$(stat -f -c %T /var/tmp)" = tmpfs || exit 1',
  'export TMPDIR=/tmp',
  'wt=/var/tmp/checkout; list=/var/tmp/files; bundle=/var/tmp/input.bundle',
  'results=""; pid=""; contained=""',
  'stop() { exit 143; }',
  'printf "%s" "$@" | base64 -d > "$bundle" || exit 1',
  'test "$(sha256sum < "$bundle" | cut -d" " -f1)" = "$digest" || exit 1',
  'set --',
  'export GIT_ALLOW_PROTOCOL=file GIT_NO_REPLACE_OBJECTS=1',
  'git clone -q --no-checkout --shared -- "$repo" "$wt" || exit 1',
  'if [ -s "$bundle" ]; then',
  '  git -C "$wt" bundle verify "$bundle" >/dev/null || exit 1',
  '  git -C "$wt" bundle unbundle "$bundle" >/dev/null || exit 1',
  'fi',
  'git -C "$wt" checkout --quiet --detach "$sha" || exit 1',
  'verify() { test "$(git -C "$wt" rev-parse HEAD)" = "$sha" && ' +
    'git -C "$wt" diff-index --quiet HEAD --; }',
  'verify || exit 1',
  'if [ -n "$check_base" ]; then git -C "$wt" cat-file -e "$check_base^{commit}" || exit 1; fi',
  'unset GIT_ALLOW_PROTOCOL GIT_NO_REPLACE_OBJECTS',
  'NVM_DIR="$HOME/.nvm"',
  '[ ! -s "$NVM_DIR/nvm.sh" ] || { . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 && ' +
    'nvm use "$node_major" >/dev/null 2>&1 || exit 1; }',
  'echo "placement-head=$sha"',
];

const TMPFS_MOUNTS =
  'mount -t tmpfs -o mode=700,size=1G tmpfs /tmp && ' +
  'mount -t tmpfs -o mode=700,size=1G tmpfs /var/tmp';
const INNER_USERNS_EXEC =
  'TMPDIR=/tmp exec /usr/bin/unshare --user --map-user="$uid" --map-group="$gid" -- "$@"';

// Mount inside an unprivileged user namespace with private current-UID 0700
// /tmp and /var/tmp tmpfs. Optionally bind-mounts read-only node_modules for
// HEAD (/var/tmp/deps-ro/node_modules) and predecessor base (/var/tmp/pred-deps-ro/node_modules).
function isolatedCommand({readOnlyDepsPath = null, readOnlyPredecessorDepsPath = null} = {}) {
  const hasDeps = nonEmptyText(readOnlyDepsPath);
  const hasPredDeps = hasDeps && nonEmptyText(readOnlyPredecessorDepsPath);
  if (hasPredDeps) {
    const mount = `uid="$1"; gid="$2"; deps="$3"; pdeps="$4"; shift 4; ${TMPFS_MOUNTS} && ` +
      'mkdir -p /var/tmp/deps-ro/node_modules /var/tmp/pred-deps-ro/node_modules && ' +
      'mount --bind "$deps" /var/tmp/deps-ro/node_modules && ' +
      'mount -o remount,bind,ro /var/tmp/deps-ro/node_modules && ' +
      'mount --bind "$pdeps" /var/tmp/pred-deps-ro/node_modules && ' +
      `mount -o remount,bind,ro /var/tmp/pred-deps-ro/node_modules && ${INNER_USERNS_EXEC}`;
    const enter = 'mount_cmd="$1"; deps="$2"; pdeps="$3"; shift 3; ' +
      'exec /usr/bin/unshare --user --map-root-user --mount --propagation private ' +
      '/bin/sh -c "$mount_cmd" sh "$(id -u)" "$(id -g)" "$deps" "$pdeps" "$@"';
    return [SHELL, COMMAND, enter, SHELL, mount, readOnlyDepsPath, readOnlyPredecessorDepsPath];
  }
  if (hasDeps) {
    const mount = `uid="$1"; gid="$2"; deps="$3"; shift 3; ${TMPFS_MOUNTS} && ` +
      'mkdir -p /var/tmp/deps-ro/node_modules && ' +
      'mount --bind "$deps" /var/tmp/deps-ro/node_modules && ' +
      `mount -o remount,bind,ro /var/tmp/deps-ro/node_modules && ${INNER_USERNS_EXEC}`;
    const enter = 'mount_cmd="$1"; deps="$2"; shift 2; ' +
      'exec /usr/bin/unshare --user --map-root-user --mount --propagation private ' +
      '/bin/sh -c "$mount_cmd" sh "$(id -u)" "$(id -g)" "$deps" "$@"';
    return [SHELL, COMMAND, enter, SHELL, mount, readOnlyDepsPath];
  }
  const mount = `uid="$1"; gid="$2"; shift 2; ${TMPFS_MOUNTS} && ${INNER_USERNS_EXEC}`;
  const enter = 'mount_cmd="$1"; shift; exec /usr/bin/unshare --user --map-root-user ' +
    '--mount --propagation private /bin/sh -c "$mount_cmd" sh "$(id -u)" "$(id -g)" "$@"';
  return [SHELL, COMMAND, enter, SHELL, mount];
}

function readRepoNodeRequirement(root) {
  if (!nonEmptyText(root)) return null;
  const manifestPath = path.join(root, PACKAGE_MANIFEST);
  if (!fs.existsSync(manifestPath)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, CODE));
    const parsed = parseNodeEngineRange(String(manifest?.engines?.node || EMPTY));
    return parsed.valid ? {nodeMinimum: parsed.floor, nodeRange: parsed.range} : null;
  } catch {
    return null;
  }
}

function resolveNodeRequirement(machine, options, root) {
  const nodeRange = options.nodeRange ?? machine?.requirement?.nodeRange ?? null;
  const nodeMinimum = options.nodeMinimum ?? machine?.requirement?.nodeMinimum ?? null;
  if (nonEmptyText(nodeRange) || nonEmptyText(nodeMinimum)) return {nodeRange, nodeMinimum};
  return readRepoNodeRequirement(root) ?? {nodeRange: null, nodeMinimum: null};
}

function satisfiesNodeRequirement(capVersion, requirement) {
  if (nonEmptyText(requirement.nodeRange)) {
    return parseNodeEngineRange(requirement.nodeRange).valid &&
      nodeSatisfiesEngineRange(capVersion, requirement.nodeRange);
  }
  return Boolean(parseVersion(requirement.nodeMinimum)) &&
    nodeAtLeast(capVersion, requirement.nodeMinimum);
}

function isNodeCompatible(machine, options, root) {
  const capVersion = machine?.capability?.nodeVersion;
  const parsedCap = parseVersion(capVersion);
  if (!parsedCap) return false;
  if (!satisfiesNodeRequirement(capVersion, resolveNodeRequirement(machine, options, root))) {
    return false;
  }
  return !nonEmptyText(machine?.nodeMajor) ||
    String(parsedCap[0]) === String(machine.nodeMajor).trim();
}

function areObjectsReachable(machine, options, {root, sha, bundleBytes}) {
  if (options.objectsAvailable === false) return false;
  const repo = machine?.capability?.repo;
  if (repo?.present !== true || !FULL_SHA_PATTERN.test(String(repo.head || EMPTY))) return false;
  if (!nonEmptyText(machine?.repoPath)) return false;
  if (bundleBytes > 0 || repo.head === sha || options.objectsAvailable === true) return true;
  const ancestor = spawnGit([...GIT_ANCESTOR_ARGS, sha, repo.head],
    {cwd: root, env: gitProcessEnvironment(), encoding: CODE});
  return ancestor.status === 0;
}

function areToolsReady(machine, shard, options) {
  if (options.toolchainReady === false) return false;
  const cap = machine?.capability;
  if (cap?.tools?.git !== true || cap?.usernsAvailable !== true) return false;
  if (machine?.readiness && typeof machine.readiness === 'object') {
    if (machine.readiness.ready !== true) return false;
  } else if (cap?.repo?.nodeModules !== true || cap?.repo?.dependenciesCurrent !== true) {
    return false;
  }
  const required = Array.isArray(options.requiredTools) ?
    options.requiredTools : (Array.isArray(shard?.requires) ? shard.requires : []);
  return required.length === 0 || unmetRequirements(cap, required).length === 0;
}

function isTelemetryFresh(machine, options) {
  const cap = machine?.capability;
  if (!nonEmptyText(cap?.bootId) || !VALID_THERMAL_SOURCES.has(cap?.thermal)) return false;
  const probedAt = cap?.probedAt;
  const maxAgeMs = options.maxTelemetryAgeMs ?? DEFAULT_MAX_TELEMETRY_AGE_MS;
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  if (!Number.isFinite(probedAt) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0 ||
      !Number.isFinite(nowMs)) {
    return false;
  }
  const ageMs = nowMs - probedAt;
  return ageMs >= 0 && ageMs <= maxAgeMs;
}

function isHostIdentityValid(machine) {
  if (!nonEmptyText(machine?.name) || !nonEmptyText(machine?.target?.host)) return false;
  if (machine.target.host !== machine.name) return false;
  if (!nonEmptyText(machine?.capability?.bootId) || !nonEmptyText(machine?.repoPath)) return false;
  if (nonEmptyText(machine.capability.repoPath) &&
      machine.capability.repoPath !== machine.repoPath) {
    return false;
  }
  return true;
}

function deriveNativePreflightInput(shard, options, {root, bundleBytes}) {
  const {machine} = shard;
  return {
    bundleBytes, maxBundleBytes: MAX_BUNDLE,
    shaReachable: areObjectsReachable(machine, options, {root, sha: options.sha, bundleBytes}),
    nodeMajorCompatible: isNodeCompatible(machine, options, root),
    hasRequiredTools: areToolsReady(machine, shard, options),
    telemetryFresh: isTelemetryFresh(machine, options),
    identityValid: isHostIdentityValid(machine),
  };
}

function isValidRefreshedCapability(refreshed, machine, options) {
  if (!refreshed || typeof refreshed !== 'object') return false;
  if (!nonEmptyText(refreshed.bootId) || refreshed.bootId !== machine?.capability?.bootId) {
    return false;
  }
  return isTelemetryFresh({...machine, capability: {...machine.capability, ...refreshed}}, options);
}

async function probeTelemetrySafely(refresh, machine) {
  try {
    return {ok: true, capability: await refresh(machine)};
  } catch (error) {
    return {ok: false, error: error?.message || BAD_RESPONSE};
  }
}

async function refreshNativeMachine(machine, context) {
  if (!machine?.target) return {...machine, repoHead: context.sha};
  const cached = context.refreshed?.get(machine.name);
  const current = cached ? {...machine, capability: cached} : machine;
  const timeOptions = {now: context.now, maxTelemetryAgeMs: context.maxTelemetryAgeMs};
  if (isTelemetryFresh(current, timeOptions)) return current;
  const refresh = context.deps?.refreshTelemetry ?? current.refreshTelemetry;
  if (typeof refresh !== 'function') return current;
  const probed = await probeTelemetrySafely(refresh, current);
  if (!probed.ok || !isValidRefreshedCapability(probed.capability, current, timeOptions)) {
    const bootChanged = probed.ok && nonEmptyText(probed.capability?.bootId) &&
      probed.capability.bootId !== current.capability?.bootId;
    const bootId = bootChanged ? EMPTY : current.capability?.bootId;
    return {...current, capability: {...current.capability, bootId, probedAt: Number.NaN}};
  }
  const merged = {...current.capability, ...probed.capability};
  context.refreshed?.set(machine.name, merged);
  return {...current, capability: merged};
}

function preflightRefusalOutcome(reasons) {
  return {
    status: PREFLIGHT_SETUP_EXIT,
    reason: `${PREFLIGHT_REFUSED}: ${reasons.join(REASON_SEP)}`,
    log: EMPTY, preDispatchRefusal: true, confirmedClosed: true, preflightReasons: reasons,
  };
}

function prepareShardBundleAndArgv(shard, options, {root, script, bundleFor, args}) {
  const {machine, files} = shard;
  const local = path.join(root, PLACEMENT_LOG_PARENT, randomUUID());
  fs.mkdirSync(path.dirname(local), {recursive: true});
  const file = bundleFor(machine, {root, sha: options.sha, local});
  let bundle;
  try {
    const bundleBytes = file ? fs.statSync(file).size : 0;
    const preflight = preflightNativeShard(
      deriveNativePreflightInput(shard, options, {root, bundleBytes}),
    );
    if (!preflight.ok) return {refusal: preflightRefusalOutcome(preflight.reasons)};
    bundle = file ? fs.readFileSync(file) : Buffer.alloc(0);
  } finally {
    if (file) fs.unlinkSync(file);
  }
  const parts = [];
  const data = bundle.toString(ENCODING);
  for (let i = 0; i < data.length; i += BUNDLE_CHUNK) parts.push(data.slice(i, i + BUNDLE_CHUNK));
  const readOnlyDepsPath = nonEmptyText(machine?.capability?.depsPath) ?
    machine.capability.depsPath : null;
  const legacyRepo = nonEmptyText(machine?.capability?.legacyRepoPath) ?
    machine.capability.legacyRepoPath : EMPTY;
  const bodyScript = legacyRepo ?
    `export LAGRANGE_LEGACY_ASSETS_REPO=${JSON.stringify(legacyRepo)}; ${script(files, PREPARE)}` :
    script(files, PREPARE);
  const argv = [...isolatedCommand({readOnlyDepsPath}), SHELL, COMMAND, bodyScript,
    SHELL, machine.repoPath, options.sha, machine.nodeMajor || EMPTY, String(machine.factor),
    ...args, createHash(BUNDLE_HASH).update(bundle).digest(DIGEST_FORMAT),
    machine.capability.bootId, ...parts];
  const bounds = validateNativeRequestBounds({argv, bundleBytes: bundle.length});
  if (!bounds.ok) {
    return {
      refusal: preflightRefusalOutcome([
        FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED, ...bounds.reasons,
      ]),
    };
  }
  return {refusal: null, argv, bundleBytes: bundle.length};
}

function recordShardAccounting({machine, files, sha, bundleBytes, result, startedAtMs, env}) {
  const nativeMeta = result.result || {};
  recordToEnvLedger({
    attemptId: env?.[FLEET_ATTEMPT_ENV] || null,
    planDigest: env?.[FLEET_PLAN_DIGEST_ENV] || null,
    head: sha, stage: SHARD_STAGE,
    invocationId: `${SHARD_STAGE}:${machine.name}:${result.id || randomUUID()}`,
    files, argv: files, inputs: {fileCount: files.length, bundleBytes},
    toolchain: {
      nodeVersion: machine.capability?.nodeVersion || null,
      nodeAbi: machine.capability?.nodeAbi || null,
    },
    lockGraphSha256: machine.capability?.repo?.lockGraphSha256 || null,
    preparedBaseKey: machine.capability?.preparedBaseKey || null,
    host: machine.name,
    controllerGeneration: machine.target?.generation || null,
    workerGeneration: nativeMeta.generation || machine.target?.worker || null,
    bootId: machine.capability?.bootId || null,
    requestId: result.id || nativeMeta.job_id || null,
    intentDigest: nativeMeta.intentDigest || null,
    terminalState: nativeMeta.state || (result.status === 0 ?
      SHARD_STATE_COMPLETE : SHARD_STATE_FAILED),
    executionScopeClosed: nativeMeta.execution_scope_closed === true,
    leaseReleased: nativeMeta.lease_released !== false,
    workloadStarted: nativeMeta.workload_started === true,
    exitCode: result.status,
    timingMs: {wallMs: Date.now() - startedAtMs},
    cleanupVerified: nativeMeta.execution_scope_closed === true,
    trackedClean: true, trackedMutationDetected: false,
    failureReason: result.status === 0 ? null : (result.errors || `exit ${result.status}`),
  }, env);
}

async function mapShardTransportError({error, liveRequestId, call, signal, deadlineMs, contract}) {
  const {classified} = await reconcileAndClassifyNativeFailure({
    error, liveRequestId, call, failClosed: call === request, signal, deadlineMs, contract,
  });
  if (classified.kind === NATIVE_FAILURE_CLASS.PROVEN_BUSY) {
    return {
      status: NATIVE_BUSY_EXIT, reason: classified.reason || BUSY_REFUSED_FALLBACK, log: EMPTY,
      preDispatchRefusal: true, confirmedClosed: true, busyVerified: true,
      failureClass: classified.kind, requestId: classified.requestId, terminal: classified.terminal,
    };
  }
  return {
    status: 1, reason: classified.reason || error?.message || BAD_RESPONSE, log: EMPTY,
    confirmedClosed: classified.executionScopeClosed === true, busyVerified: false,
    failureClass: classified.kind, requestId: classified.requestId, terminal: classified.terminal,
  };
}

function nativeShard(
  shard, options, {root, script, bundleFor, args, call = request, contract = null},
) {
  const controller = new AbortController();
  const {machine, files} = shard;
  const {sha, deadlineMs, env = process.env} = options;
  async function execute() {
    const prepared = prepareShardBundleAndArgv(shard, options, {root, script, bundleFor, args});
    if (prepared.refusal) return prepared.refusal;
    const cadenceMs = machine.executionPolicy?.cadence_ms ?? 0;
    return withPhysicalHostSlot(machine.name, {cadenceMs}, async () => {
      const shardStartedAtMs = Date.now();
      let liveRequestId = null;
      let result;
      try {
        result = await call(
          {
            op: RUN, target: machine.target, argv: prepared.argv,
            timeoutSeconds: Math.ceil(deadlineMs / SECONDS),
          },
          controller.signal,
          {onRequest: (rid) => {
            liveRequestId = rid;
          }},
        );
      } catch (error) {
        return mapShardTransportError({
          error, liveRequestId, call, signal: controller.signal,
          deadlineMs: shardStartedAtMs + deadlineMs, contract,
        });
      }
      if (!Number.isInteger(result.status) || typeof result.log !== 'string' ||
        !result.log.split(NEWLINE).includes(`placement-head=${sha}`)) {
        throw new Error(result.errors || BAD_RESPONSE);
      }
      recordShardAccounting({
        machine, files, sha, bundleBytes: prepared.bundleBytes,
        result, startedAtMs: shardStartedAtMs, env,
      });
      return result;
    });
  }
  return {
    done: execute().catch((error) => ({status: 1, reason: error.message, log: EMPTY})),
    abort: () => controller.abort(),
    native: true,
  };
}

const PLACEMENT_INJECTION_SEPARATOR = ',';
const LINKS = [
  'injected=""',
  'assets_repo="${LAGRANGE_LEGACY_ASSETS_REPO:-$repo}"',
  'if [ -d /var/tmp/deps-ro/node_modules ]; then',
  '  ln -s /var/tmp/deps-ro/node_modules "$wt/node_modules" && echo "placement-link=node_modules" && ' +
    'injected="node_modules"',
  'fi',
  'for dir in node_modules data tools; do',
  '  if [ "$dir" = node_modules ] && [ -e "$wt/node_modules" ]; then continue; fi',
  '  for src_repo in "$repo" "$assets_repo"; do',
  '    [ -e "$src_repo/$dir" ] || continue',
  '    if [ ! -e "$wt/$dir" ] && git -C "$wt" check-ignore -q "$dir"; then',
  '      ln -s "$src_repo/$dir" "$wt/$dir" && echo "placement-link=$dir" && ' +
    `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$dir"`,
  '      break',
  '    fi',
  '    mkdir -p "$wt/$dir"',
  '    for entry in "$src_repo/$dir"/* "$src_repo/$dir"/.[!.]*; do',
  '      [ -e "$entry" ] || continue',
  '      name="$dir/${entry##*/}"',
  '      [ -e "$wt/$name" ] && continue',
  '      git -C "$wt" check-ignore -q "$name" || continue',
  '      ln -s "$entry" "$wt/$name" && echo "placement-link=$name" && ' +
    `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$name"`,
  '    done',
  '    if [ "$src_repo" = "$assets_repo" ]; then break; fi',
  '  done',
  'done',
];

function workspaceLinks(marker) {
  return [...LINKS, `cat > "$list" <<'${marker}'`];
}

export {
  OBSERVE_SCOPE,
  cancelNativeRequest,
  discoverNative,
  isolatedCommand,
  nativeShard,
  nativeStatus,
  observeNativeFleet,
  reconcileNativeRequest,
  refreshNativeMachine,
  request as callHarnessdNative,
  workspaceLinks,
};

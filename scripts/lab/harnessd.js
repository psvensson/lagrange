// One structured local Harnessd request per probe or shard. No host shell
// transport here. The native Lab controller binds the host and lease at start.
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

const CLIENT = '.local/share/harnessd/native-work-v1/scripts/native-lab-work.mjs';
const HOSTS = 'hosts';
const RUN = 'run';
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

const CLIENT_STDIO = ['pipe', 'pipe', 'inherit'];
const CLIENT_PATH = '/usr/bin:/bin';
const EVENT = Object.freeze({ABORT: 'abort', ERROR: 'error', CLOSE: 'close', DATA: 'data'});
const PLACEMENT_LOG_PARENT = 'test-output/placement';
const PREFLIGHT_SETUP_EXIT = 97;
const PREFLIGHT_REFUSED = 'Harnessd native preflight refused';
const REASON_SEP = ', ';
const BUNDLE_HASH = 'sha256';
const DIGEST_FORMAT = 'hex';
const NEWLINE = '\n';
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const PACKAGE_MANIFEST = 'package.json';
const GIT_ANCESTOR_ARGS = Object.freeze(['merge-base', '--is-ancestor']);
const VALID_THERMAL_SOURCES = new Set([THERMAL_SOURCE.MEASURED, THERMAL_SOURCE.UNMEASURABLE]);

function request(body, signal) {
  return new Promise((resolve, reject) => {
    const home = os.homedir();
    const child = spawn(process.execPath, [path.join(home, CLIENT)], {
      cwd: home, detached: true, stdio: CLIENT_STDIO,
      env: {HOME: home, PATH: CLIENT_PATH},
    });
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
    const chunks = [];
    let bytes = 0;
    signal?.addEventListener(EVENT.ABORT, abort, {once: true});
    child.once(EVENT.ERROR, (error) => {
      if (killTimer !== null) clearTimeout(killTimer);
      reject(error);
    });
    child.stdin.once(EVENT.ERROR, reject);
    child.stdout.on(EVENT.DATA, (data) => {
      bytes += data.length;
      if (bytes > OUTPUT_BOUND) abort();
      else chunks.push(data);
    });
    child.once(EVENT.CLOSE, (status) => {
      if (killTimer !== null) clearTimeout(killTimer);
      signal?.removeEventListener(EVENT.ABORT, abort);
      if (status || status === null || bytes > OUTPUT_BOUND) return reject(new Error(BAD_RESPONSE));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString(CODE)));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(body));
  });
}

// The machine.lock observation inside this probe must be busy. Lab3 owns
// it during the command and confirms its release before returning the result.
async function discoverNative({state, root, requirement, discoverFleet, localProbe, script,
  parse, placementMachines, controllerFactor, call = request}) {
  // A checkout without remote workers still measures this controller against
  // the placed commit. It must work even without the native client installed.
  const peers = new Map(Object.entries(state.nodes).filter(([name, node]) =>
    name !== LOCAL_HOST && node?.ssh));
  const available = peers.size ? await call({op: HOSTS}) : [];
  const targets = new Map(available.filter(({host, endpoint}) =>
    peers.has(host) && peers.get(host).ssh === endpoint).map((target) => [target.host, target]));
  const nodes = [...targets.keys()].map((name) => ({...state.nodes[name], name, ssh: name}));
  const stop = new AbortController();
  const abort = () => stop.abort();
  const runProbe = async (input, signal) => {
    if (!input.sshTarget) return localProbe(input);
    const target = targets.get(input.sshTarget);
    const argv = [SHELL, COMMAND, script, SHELL, input.repoPath, input.nodeMajor];
    const result = await call({op: RUN, target, argv, timeoutSeconds: PROBE_SECONDS}, signal);
    if (result.status !== 0) throw new Error(result.errors || BAD_RESPONSE);
    const cap = parse(result.log);
    if (!cap.bootId) throw new Error(BAD_RESPONSE);
    return cap;
  };
  const probe = (input) => runProbe(input, stop.signal);
  for (const name of SIGNALS) process.on(name, abort);
  let fleet;
  try {
    fleet = await discoverFleet({nodes, controllerRepoPath: root, probe, ...requirement});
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
  const fleetByName = new Map(fleet.map((entry) => [entry.name, entry]));
  const pinnedRequirement = requirement ? {
    nodeMinimum: requirement.nodeMinimum ?? null,
    nodeRange: requirement.nodeRange ?? null,
    lockGraphSha256: requirement.lockGraphSha256 ?? null,
  } : null;
  return {fleet, machines: eligible.map((machine) => ({
    ...machine,
    waitMs: 0,
    target: targets.get(machine.name),
    readiness: fleetByName.get(machine.name)?.readiness ?? null,
    requirement: pinnedRequirement,
    refreshTelemetry: targets.has(machine.name) ? () => runProbe({
      sshTarget: machine.name,
      repoPath: machine.repoPath,
      nodeMajor: machine.nodeMajor,
    }) : null,
  }))};
}

// Only this command's private mount contains the checkout and Git objects.
// Even SIGKILL cannot leave a registered worktree or ref in a shared clone.
const PREPARE = [
  'set -u',
  'repo="$1"; sha="$2"; node_major="$3"; factor="$4"; retry="$5"; tap_timeout="$6"',
  'check_base="$7"; exec_report="$8"; thermal_mode="$9"; shift 9',
  'digest="$1"; expected_boot="$2"; shift 2',
  'test "$(cat /proc/sys/kernel/random/boot_id)" = "$expected_boot" || exit 1',
  'test "$(stat -f -c %T /var/tmp)" = tmpfs || exit 1',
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

// Mount inside an unprivileged user namespace. Restore the caller mapping
// before reading Git objects, running project scripts or creating any files.
function isolatedCommand() {
  const mount = 'uid="$1"; gid="$2"; shift 2; ' +
    'mount -t tmpfs -o mode=700,size=1G tmpfs /var/tmp && ' +
    'exec /usr/bin/unshare --user --map-user="$uid" --map-group="$gid" -- "$@"';
  const enter = 'mount_cmd="$1"; shift; exec /usr/bin/unshare --user --map-root-user ' +
    '--mount --propagation private /bin/sh -c "$mount_cmd" sh "$(id -u)" "$(id -g)" "$@"';
  return [SHELL, COMMAND, enter, SHELL, mount];
}

function nonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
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
  if (nonEmptyText(nodeRange) || nonEmptyText(nodeMinimum)) {
    return {nodeRange, nodeMinimum};
  }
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
    options.requiredTools :
    (Array.isArray(shard?.requires) ? shard.requires : []);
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
    bundleBytes,
    maxBundleBytes: MAX_BUNDLE,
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

function nativeShard(shard, options, {root, script, bundleFor, args, call = request}) {
  const controller = new AbortController();
  const {machine, files} = shard;
  const {sha, deadlineMs} = options;
  async function execute() {
    const local = path.join(root, PLACEMENT_LOG_PARENT, randomUUID());
    fs.mkdirSync(path.dirname(local), {recursive: true});
    const file = bundleFor(machine, {root, sha, local});
    let bundle;
    try {
      const bundleBytes = file ? fs.statSync(file).size : 0;
      const preflight = preflightNativeShard(
        deriveNativePreflightInput(shard, options, {root, bundleBytes}),
      );
      if (!preflight.ok) {
        return {
          status: PREFLIGHT_SETUP_EXIT,
          reason: `${PREFLIGHT_REFUSED}: ${preflight.reasons.join(REASON_SEP)}`,
          log: EMPTY,
          preDispatchRefusal: true,
          confirmedClosed: true,
          preflightReasons: preflight.reasons,
        };
      }
      bundle = file ? fs.readFileSync(file) : Buffer.alloc(0);
    } finally {
      if (file) fs.unlinkSync(file);
    }
    const parts = [];
    const data = bundle.toString(ENCODING);
    for (let i = 0; i < data.length; i += BUNDLE_CHUNK) parts.push(data.slice(i, i + BUNDLE_CHUNK));
    const argv = [...isolatedCommand(), SHELL, COMMAND, script(files, PREPARE), SHELL,
      machine.repoPath, sha, machine.nodeMajor || EMPTY, String(machine.factor),
      ...args, createHash(BUNDLE_HASH).update(bundle).digest(DIGEST_FORMAT),
      machine.capability.bootId, ...parts];
    const result = await call({op: RUN, target: machine.target, argv,
      timeoutSeconds: Math.ceil(deadlineMs / SECONDS)}, controller.signal);
    if (!Number.isInteger(result.status) || typeof result.log !== 'string' ||
      !result.log.split(NEWLINE).includes(`placement-head=${sha}`)) {
      throw new Error(result.errors || BAD_RESPONSE);
    }
    return result;
  }
  return {
    done: execute().catch((error) => ({status: 1, reason: error.message, log: EMPTY})),
    abort: () => controller.abort(),
    native: true,
  };
}

// How the workspace injections a placement declares are joined: the
// separator the change taxonomy's reader splits on (scripts/checks/changed-paths.js).
const PLACEMENT_INJECTION_SEPARATOR = ',';
const LINKS = [
  // The workspace links the publisher's gate checkout gets - but only for
  // what this checkout ignores: an older checkout's copy of a tracked path
  // the placed commit deleted must not reappear in it (verifier round 1).
  // tools/ holds only fetched model checkers (tla2tools.jar, alloy), each
  // ignored on its own: linked entry by entry, as data/ is. Every link made is
  // declared a workspace injection, the publisher's own contract, so none is
  // ever repository content to the change taxonomy: an ignore rule written
  // for a directory (tools/alloy-*/) does not match a link to one.
  'injected=""',
  'for dir in node_modules data tools; do',
  '  [ -e "$repo/$dir" ] || continue',
  '  if [ ! -e "$wt/$dir" ] && git -C "$repo" check-ignore -q "$dir"; then',
  '    ln -s "$repo/$dir" "$wt/$dir" && echo "placement-link=$dir" && ' +
    `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$dir"`,
  '    continue',
  '  fi',
  '  mkdir -p "$wt/$dir"',
  '  for entry in "$repo/$dir"/* "$repo/$dir"/.[!.]*; do',
  '    [ -e "$entry" ] || continue',
  '    name="$dir/${entry##*/}"',
  '    [ -e "$wt/$name" ] && continue',
  '    git -C "$repo" check-ignore -q "$name" || continue',
  '    ln -s "$entry" "$wt/$name" && echo "placement-link=$name" && ' +
    `injected="\${injected:+$injected${PLACEMENT_INJECTION_SEPARATOR}}$name"`,
  '  done',
  'done',
];

function workspaceLinks(marker) {
  return [...LINKS, `cat > "$list" <<'${marker}'`];
}

export {discoverNative, nativeShard, refreshNativeMachine, workspaceLinks};

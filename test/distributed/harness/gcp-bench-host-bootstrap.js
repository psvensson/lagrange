/**
 * Canonical owner for the post-create, pre-placement GCP benchmark host
 * bootstrap handoff (`docs/benchmarks/cloud/provision-gcp.sh --bootstrap`).
 *
 * Replaces ad-hoc operator/agent shell scripts between VM creation and
 * `--place` with one deterministic, fail-closed path:
 * - reads back each VM's provider record (instance name, autoDelete, DELETE
 *   action, maxRunDuration, internal/external IPs, effective
 *   terminationTimestamp) and computes STOP_EPOCH via strict ISO-8601 parsing;
 * - verifies SSH host keys against a closed GCP serial port 1 key block
 *   (failing closed immediately on any mismatched key) and updates
 *   `known_hosts` atomically including OpenSSH hashed (`|1|...`) entries;
 * - invokes every SSH command with the canonical `sshOptions` isolation flags
 *   (`ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`) so a host
 *   `~/.ssh/config` ControlMaster cannot leak a pre-`usermod` session into the
 *   post-grant `docker info` check;
 * - grants Docker access only to the named SSH user (`sudo -n`), verifies
 *   Docker in a guaranteed-fresh isolated SSH session, and authenticates data
 *   hosts to Google Artifact Registry (`*-docker.pkg.dev`) via the VM metadata
 *   token under `bash -euo pipefail` when the Lagrange image targets AR.
 */
import {execFile} from 'node:child_process';
import {createHmac, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import {isIP} from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {parseGcpVmMaxRunDurationSeconds} from './gcp-vm-lifetime.js';
import {
  DateConstructor,
  arrayFilter,
  arrayFind,
  arrayIsArray,
  arrayJoin,
  arrayMap,
  arrayPush,
  dateNow,
  dateParse,
  dateToISOString,
  jsonParse,
  jsonStringify,
  numberIsFinite,
  numberIsSafeInteger,
  objectFreeze,
  stringIncludes,
  stringIndexOf,
  stringSlice,
  stringSplit,
  stringStartsWith,
  stringTrim,
  toNumber,
} from './real-product-captured-intrinsics.js';
import {deploymentFailure} from './real-product-deployment-contract.js';
import {fixedLocaleCommand, shellQuote, sshOptions} from './real-product-remote-shell.js';

const BOOTSTRAP_FAILURE = objectFreeze({
  INVALID_INPUT: 'bootstrap_invalid_input',
  READBACK_FAILED: 'bootstrap_readback_failed',
  READBACK_CONTRACT_VIOLATION: 'bootstrap_readback_contract_violation',
  HOST_KEY_UNAVAILABLE: 'bootstrap_host_key_unavailable',
  HOST_KEY_MISMATCH: 'bootstrap_host_key_mismatch',
  DOCKER_NOT_READY: 'bootstrap_docker_not_ready',
  DOCKER_ACCESS_FAILED: 'bootstrap_docker_access_failed',
  REGISTRY_AUTH_FAILED: 'bootstrap_registry_auth_failed',
  EXPIRED_STOP_WINDOW: 'bootstrap_expired_stop_window',
});

const MS_PER_SECOND = 1000;
const DIR_MODE_PRIVATE = 0o700;
const FILE_MODE_PRIVATE = 0o600;
const MAX_EXEC_BUFFER = 16 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 60000;
const DEFAULT_HOST_KEY_MAX_ATTEMPTS = 30;
const DEFAULT_DOCKER_MAX_ATTEMPTS = 40;
const DEFAULT_POLL_INTERVAL_MS = 4000;
const KEYSCAN_TIMEOUT_SECONDS = '5';
const KEYSCAN_TYPES = 'ed25519,ecdsa,rsa';
const SERIAL_PORT_ONE = '--port=1';
const REQUIRED_TERMINATION_ACTION = 'DELETE';
const HOST_ROLE_DATA = 'data';
const HOST_ROLE_CLIENT = 'client';
const MIN_VM_COUNT = 2;
const MAX_VM_COUNT = 16;
const MAX_ISO_MONTH = 12;
const MAX_ISO_DAY = 31;
const MAX_ISO_HOUR = 23;
const MAX_ISO_MINUTE = 59;
const MAX_ISO_SECOND = 59;
const MAX_TZ_HOUR = 23;
const MAX_TZ_MINUTE = 59;
const TEMP_SUFFIX_BYTES = 6;
const DIAGNOSTIC_TAIL_CHARS = 1200;
const HASHED_KNOWN_HOST_PREFIX = '|1|';
const SSH_DEFAULT_PORT = '22';

const CLUSTER_PREFIX_RE = /^[a-z][-a-z0-9]*$/u;
const SSH_USER_RE = /^[a-z_][a-z0-9_.-]*$/u;
const UNSAFE_SSH_PATH_RE = /["\r\n\0]/u;
const SECONDS_FIELD_RE = /^([1-9][0-9]*)s?$/u;
const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/u;
const SERIAL_KEYS_START = 'BEGIN SSH HOST KEY KEYS';
const SERIAL_KEYS_END = 'END SSH HOST KEY KEYS';
const HOST_KEY_LINE_RE =
  /(?:^|\s)(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa)\s+([A-Za-z0-9+/]+=*)(?:\s|$)/u;
const ARTIFACT_REGISTRY_HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-docker\.pkg\.dev$/u;

const DOCKER_INFO_COMMAND = 'docker info --format \'{{.ServerVersion}}\'';
const GCE_TOKEN_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const dateUtc = DateConstructor.UTC;

function defaultRunProcess(command, args, opts = {}) {
  const timeout = opts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  return new Promise((resolve) => {
    execFile(command, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: MAX_EXEC_BUFFER,
    }, (error, stdout, stderr) => {
      const exitCode = error ? (numberIsSafeInteger(error.code) ? error.code : 1) : 0;
      const errnoCode = error && typeof error.code === 'string' ? error.code : null;
      const errMessage = error && !stderr ? String(error.message) : '';
      resolve({
        exitCode,
        errnoCode,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? `${stderr}${errMessage}` : errMessage,
      });
    });
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function tailText(text) {
  const str = String(text ?? '');
  return str.length > DIAGNOSTIC_TAIL_CHARS ?
    stringSlice(str, str.length - DIAGNOSTIC_TAIL_CHARS) : str;
}

function isCalendarDateValid(year, month, day) {
  if (month < 1 || month > MAX_ISO_MONTH || day < 1 || day > MAX_ISO_DAY) return false;
  const probe = new DateConstructor(dateUtc(year, month - 1, day));
  return probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day;
}

/**
 * Parses a strict ISO-8601 timestamp with an explicit timezone (`Z` or
 * `[+-]HH:MM`) and optional sub-second precision into whole Unix seconds.
 * @param {string} raw
 * @param {string} label
 * @return {number}
 */
function parseIsoTimestampToEpochSeconds(raw, label) {
  if (typeof raw !== 'string') {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `${label} must be a non-empty ISO-8601 timestamp string`);
  }
  const trimmed = stringTrim(raw);
  const match = STRICT_ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `${label} must be a valid ISO-8601 timestamp with timezone, got ${jsonStringify(raw)}`);
  }
  const year = toNumber(match[1]);
  const month = toNumber(match[2]);
  const day = toNumber(match[3]);
  const hour = toNumber(match[4]);
  const minute = toNumber(match[5]);
  const second = toNumber(match[6]);
  const tzValid = match[7] === 'Z' ||
    (toNumber(match[9]) <= MAX_TZ_HOUR && toNumber(match[10]) <= MAX_TZ_MINUTE);
  const timeValid = hour <= MAX_ISO_HOUR && minute <= MAX_ISO_MINUTE && second <= MAX_ISO_SECOND;
  if (!isCalendarDateValid(year, month, day) || !timeValid || !tzValid) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `${label} contains an out-of-range calendar or timezone field: ${jsonStringify(raw)}`);
  }
  const parsedMs = dateParse(trimmed);
  if (!numberIsFinite(parsedMs)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `${label} could not be parsed as an instant: ${jsonStringify(raw)}`);
  }
  return Math.floor(parsedMs / MS_PER_SECOND);
}

/**
 * Extracts SSH public host keys from the latest closed
 * `BEGIN SSH HOST KEY KEYS` .. `END SSH HOST KEY KEYS` block on serial port 1.
 * Unclosed blocks return an empty array so partial boot output is never trusted.
 * @param {string} serialOutput
 * @return {Array<{type: string, key: string}>}
 */
function extractSerialConsoleHostKeys(serialOutput) {
  if (typeof serialOutput !== 'string' || serialOutput === '') return [];
  const lines = stringSplit(serialOutput, /\r?\n/u);
  let insideBlock = false;
  let currentSeen = new Set();
  let currentKeys = [];
  let latestClosedKeys = [];
  for (const line of lines) {
    if (stringIncludes(line, SERIAL_KEYS_START)) {
      insideBlock = true;
      currentSeen = new Set();
      currentKeys = [];
      continue;
    }
    if (stringIncludes(line, SERIAL_KEYS_END)) {
      if (insideBlock && currentKeys.length > 0) latestClosedKeys = currentKeys;
      insideBlock = false;
      continue;
    }
    if (!insideBlock) continue;
    const match = HOST_KEY_LINE_RE.exec(line);
    if (!match) continue;
    const entryKey = `${match[1]} ${match[2]}`;
    if (!currentSeen.has(entryKey)) {
      currentSeen.add(entryKey);
      arrayPush(currentKeys, {type: match[1], key: match[2]});
    }
  }
  return latestClosedKeys;
}

/**
 * Compares every `ssh-keyscan` key for `hostIp` against provider-verified keys.
 * Counts mismatched keys explicitly so callers fail closed on partial mismatch.
 * @param {Array<{type: string, key: string}>} providerKeys
 * @param {string} scannedOutput
 * @param {string} hostIp
 * @return {{matched: Array<{type: string, key: string}>, scannedCount: number,
 *   mismatchedCount: number}}
 */
function matchVerifiedHostKeys(providerKeys, scannedOutput, hostIp) {
  const allowed = new Set(arrayMap(providerKeys, (item) => `${item.type} ${item.key}`));
  const lines = stringSplit(String(scannedOutput ?? ''), /\r?\n/u);
  const matched = [];
  const seen = new Set();
  let scannedCount = 0;
  let mismatchedCount = 0;
  for (const rawLine of lines) {
    const trimmed = stringTrim(rawLine);
    if (!trimmed || trimmed[0] === '#') continue;
    const parts = stringSplit(trimmed, /[ \t]+/u);
    if (parts.length < 3 || parts[0] !== hostIp) continue;
    scannedCount += 1;
    const keySpec = `${parts[1]} ${parts[2]}`;
    if (!allowed.has(keySpec)) {
      mismatchedCount += 1;
      continue;
    }
    if (!seen.has(keySpec)) {
      seen.add(keySpec);
      arrayPush(matched, {type: parts[1], key: parts[2]});
    }
  }
  return {matched, scannedCount, mismatchedCount};
}

/**
 * Returns the Artifact Registry hostname when `imageRef` addresses Google
 * Artifact Registry (`*-docker.pkg.dev`), or `null` for other registries.
 * @param {string|null|undefined} imageRef
 * @return {string|null}
 */
function artifactRegistryHostOf(imageRef) {
  if (typeof imageRef !== 'string') return null;
  const trimmed = stringTrim(imageRef);
  const slash = stringIndexOf(trimmed, '/');
  if (slash <= 0) return null;
  const host = stringSlice(trimmed, 0, slash);
  return ARTIFACT_REGISTRY_HOST_RE.test(host) ? host : null;
}

function hashedKnownHostMatchesCandidate(token, candidates) {
  if (!stringStartsWith(token, HASHED_KNOWN_HOST_PREFIX)) return false;
  const parts = stringSplit(token, '|');
  if (parts.length !== 4 || !parts[2] || !parts[3]) return false;
  const salt = Buffer.from(parts[2], 'base64');
  for (const candidate of candidates) {
    const digest = createHmac('sha1', salt).update(candidate, 'utf8').digest('base64');
    if (digest === parts[3]) return true;
  }
  return false;
}

function knownHostTokenMatchesIp(token, candidates) {
  for (const candidate of candidates) {
    if (token === candidate) return true;
  }
  return hashedKnownHostMatchesCandidate(token, candidates);
}

function stripHostIpFromKnownHostLine(line, candidates) {
  const trimmed = stringTrim(line);
  if (!trimmed || trimmed[0] === '#') return line;
  const match = /^(@\S+[ \t]+)?(\S+)([ \t]+[\s\S]*)$/u.exec(trimmed);
  if (!match) return line;
  const markerPrefix = match[1] ?? '';
  const hostsField = match[2];
  const rest = match[3];
  const tokens = stringSplit(hostsField, ',');
  const remaining = arrayFilter(tokens, (token) => !knownHostTokenMatchesIp(token, candidates));
  if (remaining.length === tokens.length) return line;
  if (remaining.length === 0) return null;
  return `${markerPrefix}${arrayJoin(remaining, ',')}${rest}`;
}

/**
 * Atomically replaces any existing plaintext, bracketed (`[ip]:22`), or
 * OpenSSH HMAC-SHA1 hashed (`|1|...`) `hostIp` entries in `knownHostsPath`
 * with the provider-verified keys while preserving unrelated hosts on
 * comma-separated multi-host lines.
 * @param {string} knownHostsPath
 * @param {string} hostIp
 * @param {Array<{type: string, key: string}>} verifiedKeys
 */
function updateKnownHostsFile(knownHostsPath, hostIp, verifiedKeys) {
  const dir = path.dirname(knownHostsPath);
  fs.mkdirSync(dir, {recursive: true, mode: DIR_MODE_PRIVATE});
  const existing = fs.existsSync(knownHostsPath) ? fs.readFileSync(knownHostsPath, 'utf8') : '';
  const candidates = [hostIp, `[${hostIp}]:${SSH_DEFAULT_PORT}`];
  const kept = [];
  for (const rawLine of stringSplit(existing, /\r?\n/u)) {
    if (stringTrim(rawLine) === '') continue;
    const rewritten = stripHostIpFromKnownHostLine(rawLine, candidates);
    if (rewritten !== null) arrayPush(kept, rewritten);
  }
  for (const item of verifiedKeys) {
    arrayPush(kept, `${hostIp} ${item.type} ${item.key}`);
  }
  const tmpPath = `${knownHostsPath}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${arrayJoin(kept, '\n')}\n`, {mode: FILE_MODE_PRIVATE});
    fs.renameSync(tmpPath, knownHostsPath);
  } catch (error) {
    fs.rmSync(tmpPath, {force: true});
    throw error;
  }
}

/**
 * Builds isolated SSH arguments consuming the canonical `sshOptions` owner
 * (`ControlMaster=no`, `ControlPath=none`, `ControlPersist=no`, `BatchMode=yes`)
 * plus strict host-key verification against the explicitly named known_hosts.
 * @param {{sshKey: string, knownHostsPath: string}} opts
 * @return {Array<string>}
 */
function buildIsolatedBootstrapSshArgs({sshKey, knownHostsPath}) {
  if (UNSAFE_SSH_PATH_RE.test(knownHostsPath)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `knownHostsPath contains unsupported characters: ${jsonStringify(knownHostsPath)}`);
  }
  const knownHostsOption = stringIncludes(knownHostsPath, ' ') ?
    `UserKnownHostsFile="${knownHostsPath}"` : `UserKnownHostsFile=${knownHostsPath}`;
  return [
    ...sshOptions({sshKey}),
    '-o', 'StrictHostKeyChecking=yes',
    '-o', knownHostsOption,
  ];
}

/**
 * Builds the remote command that grants Docker access only to `sshUser` via
 * non-interactive `sudo -n` once `docker` is active.
 * @param {string} sshUser
 * @return {string}
 */
function buildDockerGrantCommand(sshUser) {
  return fixedLocaleCommand(
    `systemctl is-active --quiet docker && sudo -n usermod -aG docker ${shellQuote(sshUser)}`,
  );
}

/**
 * Builds the POSIX `/bin/sh`-safe remote command that runs under `bash -euo
 * pipefail` to authenticate Docker to Google Artifact Registry via the GCE
 * metadata OAuth access token without placing the token in argv or stdout.
 * @param {string} registryHost
 * @return {string}
 */
function buildArtifactRegistryLoginCommand(registryHost) {
  const innerPipeline =
    `curl -fsS -H 'Metadata-Flavor: Google' ${shellQuote(GCE_TOKEN_URL)} ` +
    '| python3 -c \'import json,sys; print(json.load(sys.stdin)["access_token"], end="")\' ' +
    `| docker login -u oauth2accesstoken --password-stdin ${shellQuote(`https://${registryHost}`)} >/dev/null`;
  return fixedLocaleCommand(`bash -euo pipefail -c ${shellQuote(innerPipeline)}`);
}

function parseSecondsField(raw) {
  if (numberIsSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const match = SECONDS_FIELD_RE.exec(stringTrim(raw));
    if (match) return toNumber(match[1]);
  }
  if (raw && typeof raw === 'object') return parseSecondsField(raw.seconds);
  return null;
}

function requireNonEmptyText(value, label) {
  if (typeof value !== 'string' || stringTrim(value) === '') {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT, `${label} is required`);
  }
  return stringTrim(value);
}

function parseExternalHosts(raw) {
  const items = arrayIsArray(raw) ?
    arrayMap(raw, (v) => stringTrim(String(v ?? ''))) :
    arrayFilter(arrayMap(stringSplit(String(raw ?? ''), ','), (v) => stringTrim(v)), Boolean);
  if (items.length < MIN_VM_COUNT || items.length > MAX_VM_COUNT) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `sshHosts must contain between ${MIN_VM_COUNT} and ${MAX_VM_COUNT} external IPs, ` +
      `got ${items.length}`);
  }
  const seen = new Set();
  for (const ip of items) {
    if (isIP(ip) === 0) {
      throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
        `invalid external host IP ${jsonStringify(ip)}`);
    }
    if (seen.has(ip)) {
      throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
        `duplicate external host IP ${jsonStringify(ip)}`);
    }
    seen.add(ip);
  }
  return items;
}

function parseExpectedLifetimeSeconds(raw) {
  try {
    return parseGcpVmMaxRunDurationSeconds(String(raw ?? ''), 'VM_MAX_RUN_DURATION_SECONDS');
  } catch (error) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT, error.message);
  }
}

function validateBootstrapInputs(options) {
  const project = requireNonEmptyText(options.project, 'project');
  const zone = requireNonEmptyText(options.zone, 'zone');
  const clusterPrefix = requireNonEmptyText(options.clusterPrefix, 'clusterPrefix');
  if (!CLUSTER_PREFIX_RE.test(clusterPrefix)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `clusterPrefix must match ${CLUSTER_PREFIX_RE}, got ${jsonStringify(clusterPrefix)}`);
  }
  const sshUser = requireNonEmptyText(options.sshUser, 'sshUser');
  if (!SSH_USER_RE.test(sshUser)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `sshUser is invalid: ${jsonStringify(sshUser)}`);
  }
  const sshKey = requireNonEmptyText(options.sshKey, 'sshKey');
  if (!fs.existsSync(sshKey)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.INVALID_INPUT,
      `sshKey file does not exist: ${sshKey}`);
  }
  const sshHosts = parseExternalHosts(options.sshHosts);
  const expectedMaxRunDurationSeconds = parseExpectedLifetimeSeconds(
    options.expectedMaxRunDurationSeconds,
  );
  const approvalExpiresEpoch = options.approvalExpiresAt !== undefined &&
    options.approvalExpiresAt !== null ?
    parseIsoTimestampToEpochSeconds(options.approvalExpiresAt, 'approvalExpiresAt') : null;
  const knownHostsPath = options.knownHostsPath !== undefined && options.knownHostsPath !== null ?
    requireNonEmptyText(options.knownHostsPath, 'knownHostsPath') :
    path.join(os.homedir(), '.ssh', 'known_hosts');
  const readbackDir = options.readbackDir !== undefined && options.readbackDir !== null ?
    requireNonEmptyText(options.readbackDir, 'readbackDir') : null;
  const registryAuthHost = artifactRegistryHostOf(options.lagrangeImage);
  return {
    project, zone, clusterPrefix, sshUser, sshKey, sshHosts,
    expectedMaxRunDurationSeconds, approvalExpiresEpoch, knownHostsPath,
    readbackDir, registryAuthHost,
  };
}

function parseReadbackInstanceJson(rawStdout, vmName) {
  try {
    return jsonParse(rawStdout);
  } catch (error) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_FAILED,
      `invalid JSON from gcloud describe for ${vmName}: ${error.message}`, {vmName});
  }
}

function verifyReadbackIdentityAndDisk(instance, vmName) {
  if (!instance || typeof instance !== 'object' || arrayIsArray(instance)) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `provider readback for ${vmName} is not a JSON object`, {vmName});
  }
  const observedName = typeof instance.name === 'string' ? stringTrim(instance.name) : '';
  if (observedName !== vmName) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} readback instance name (${observedName || 'missing'}) != expected (${vmName})`,
      {vmName});
  }
  const disks = arrayIsArray(instance.disks) ? instance.disks : [];
  const bootDisk = arrayFind(disks, (disk) => Boolean(disk) && disk.boot === true);
  if (!bootDisk || bootDisk.autoDelete !== true) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} boot disk autoDelete is not true`, {vmName});
  }
}

function verifyReadbackScheduling(instance, vmName, expectedSeconds) {
  const scheduling = instance.scheduling && typeof instance.scheduling === 'object' ?
    instance.scheduling : {};
  if (scheduling.instanceTerminationAction !== REQUIRED_TERMINATION_ACTION) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} instanceTerminationAction (${scheduling.instanceTerminationAction}) ` +
      `!= ${REQUIRED_TERMINATION_ACTION}`, {vmName});
  }
  const actualSeconds = parseSecondsField(scheduling.maxRunDuration);
  if (actualSeconds !== expectedSeconds) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} maxRunDuration (${actualSeconds}) != expected (${expectedSeconds})`, {vmName});
  }
}

function verifyReadbackAddresses(instance, vmName, expectedIp) {
  const interfaces = arrayIsArray(instance.networkInterfaces) ? instance.networkInterfaces : [];
  const primary = interfaces[0];
  const internalIp = primary && typeof primary.networkIP === 'string' ?
    stringTrim(primary.networkIP) : '';
  const accessConfigs = primary && arrayIsArray(primary.accessConfigs) ?
    primary.accessConfigs : [];
  const externalIp = accessConfigs[0] && typeof accessConfigs[0].natIP === 'string' ?
    stringTrim(accessConfigs[0].natIP) : '';
  if (!internalIp) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} readback is missing internal IP`, {vmName});
  }
  if (externalIp !== expectedIp) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION,
      `VM ${vmName} external IP (${externalIp || 'missing'}) != expected (${expectedIp})`, {vmName});
  }
  return {internalIp, externalIp};
}

function verifyReadbackTermination(instance, vmName) {
  const rawTimestamp = instance.resourceStatus?.scheduling?.terminationTimestamp;
  const terminationTimestamp = typeof rawTimestamp === 'string' ? stringTrim(rawTimestamp) : '';
  try {
    const terminationEpoch = parseIsoTimestampToEpochSeconds(
      terminationTimestamp,
      `${vmName}.resourceStatus.scheduling.terminationTimestamp`,
    );
    return {terminationTimestamp, terminationEpoch};
  } catch (error) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_CONTRACT_VIOLATION, error.message, {vmName});
  }
}

function verifyInstanceReadback(instance, vmName, expectedIp, expectedSeconds) {
  verifyReadbackIdentityAndDisk(instance, vmName);
  verifyReadbackScheduling(instance, vmName, expectedSeconds);
  const addresses = verifyReadbackAddresses(instance, vmName, expectedIp);
  const termination = verifyReadbackTermination(instance, vmName);
  return {...addresses, ...termination};
}

async function fetchAndVerifyReadbacks(cfg, runProcess) {
  if (cfg.readbackDir) {
    fs.mkdirSync(cfg.readbackDir, {recursive: true, mode: DIR_MODE_PRIVATE});
  }
  return Promise.all(arrayMap(cfg.sshHosts, async (externalIp, index) => {
    const vmName = `${cfg.clusterPrefix}-${index + 1}`;
    const res = await runProcess('gcloud', [
      'compute', 'instances', 'describe', vmName,
      `--project=${cfg.project}`, `--zone=${cfg.zone}`, '--format=json',
    ]);
    if (res.exitCode !== 0) {
      throw deploymentFailure(BOOTSTRAP_FAILURE.READBACK_FAILED,
        `gcloud compute instances describe failed for ${vmName}: ${tailText(res.stderr)}`,
        {vmName, exitCode: res.exitCode});
    }
    const instance = parseReadbackInstanceJson(res.stdout, vmName);
    if (cfg.readbackDir) {
      fs.writeFileSync(
        path.join(cfg.readbackDir, `${vmName}.json`),
        `${jsonStringify(instance, null, 2)}\n`,
        {mode: FILE_MODE_PRIVATE},
      );
    }
    const verified = verifyInstanceReadback(
      instance, vmName, externalIp, cfg.expectedMaxRunDurationSeconds,
    );
    const role = index === cfg.sshHosts.length - 1 ? HOST_ROLE_CLIENT : HOST_ROLE_DATA;
    return {vmName, role, ...verified};
  }));
}

function evaluateKeyscanResult({scan, providerKeys, vmName, externalIp}) {
  if (scan.errnoCode === 'ENOENT') {
    throw deploymentFailure(BOOTSTRAP_FAILURE.HOST_KEY_UNAVAILABLE,
      `ssh-keyscan executable not found while verifying ${vmName} (${externalIp}): ` +
      tailText(scan.stderr),
      {vmName, externalIp});
  }
  const comparison = matchVerifiedHostKeys(providerKeys, scan.stdout, externalIp);
  const allScannedFailed = comparison.scannedCount > 0 && comparison.matched.length === 0;
  if (comparison.mismatchedCount > 0 || allScannedFailed) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.HOST_KEY_MISMATCH,
      `ssh-keyscan returned ${comparison.mismatchedCount} unverified key(s) for ` +
      `${vmName} (${externalIp}) against closed GCP serial console host key block`,
      {vmName, externalIp, mismatchedCount: comparison.mismatchedCount});
  }
  if (comparison.matched.length > 0) return {verified: comparison.matched, detail: null};
  const detail = scan.exitCode !== 0 ?
    `ssh-keyscan exit ${scan.exitCode} for ${externalIp}: ${tailText(scan.stderr)}` :
    `ssh-keyscan returned no keys yet for ${externalIp}`;
  return {verified: null, detail};
}

async function verifyHostKeyViaProvider({vmName, externalIp, cfg, runProcess, sleep, opts}) {
  let lastDetail = 'serial port output did not publish a closed SSH host key block yet';
  for (let attempt = 1; attempt <= opts.hostKeyMaxAttempts; attempt += 1) {
    const serial = await runProcess('gcloud', [
      'compute', 'instances', 'get-serial-port-output', vmName,
      `--project=${cfg.project}`, `--zone=${cfg.zone}`, SERIAL_PORT_ONE,
    ]);
    const providerKeys = serial.exitCode === 0 ?
      extractSerialConsoleHostKeys(serial.stdout) : [];
    if (providerKeys.length > 0) {
      const scan = await runProcess('ssh-keyscan', [
        '-T', KEYSCAN_TIMEOUT_SECONDS, '-t', KEYSCAN_TYPES, '--', externalIp,
      ]);
      const outcome = evaluateKeyscanResult({scan, providerKeys, vmName, externalIp});
      if (outcome.verified) return outcome.verified;
      lastDetail = outcome.detail;
    } else if (serial.exitCode !== 0) {
      lastDetail = `gcloud serial-port-output exit ${serial.exitCode}: ${tailText(serial.stderr)}`;
    }
    if (attempt < opts.hostKeyMaxAttempts) await sleep(opts.pollIntervalMs);
  }
  throw deploymentFailure(BOOTSTRAP_FAILURE.HOST_KEY_UNAVAILABLE,
    `failed to verify SSH host keys for ${vmName} (${externalIp}): ${lastDetail}`,
    {vmName, externalIp});
}

async function grantAndVerifyDockerAccess({vmName, externalIp, sshBaseArgs, sshUser, runProcess,
  sleep, opts}) {
  const target = `${sshUser}@${externalIp}`;
  const grantCmd = buildDockerGrantCommand(sshUser);
  let granted = false;
  let lastGrantError = '';
  for (let attempt = 1; attempt <= opts.dockerMaxAttempts; attempt += 1) {
    const res = await runProcess('ssh', [...sshBaseArgs, target, grantCmd]);
    if (res.exitCode === 0) {
      granted = true;
      break;
    }
    lastGrantError = tailText(`${res.stdout}\n${res.stderr}`);
    if (attempt < opts.dockerMaxAttempts) await sleep(opts.pollIntervalMs);
  }
  if (!granted) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.DOCKER_NOT_READY,
      `docker service or usermod failed on ${vmName} (${externalIp}): ${lastGrantError}`,
      {vmName, externalIp});
  }
  // Guaranteed-fresh isolated SSH session (ControlMaster=no) proves group
  // membership took effect for subsequent --place and benchmark runner sessions.
  const verify = await runProcess('ssh', [
    ...sshBaseArgs, target, fixedLocaleCommand(DOCKER_INFO_COMMAND),
  ]);
  const dockerServerVersion = stringTrim(verify.stdout);
  if (verify.exitCode !== 0 || dockerServerVersion === '') {
    throw deploymentFailure(BOOTSTRAP_FAILURE.DOCKER_ACCESS_FAILED,
      `fresh isolated SSH session cannot access docker on ${vmName} (${externalIp}): ` +
      tailText(`${verify.stdout}\n${verify.stderr}`),
      {vmName, externalIp, exitCode: verify.exitCode});
  }
  return dockerServerVersion;
}

async function authenticateArtifactRegistry({vmName, externalIp, registryHost, sshBaseArgs,
  sshUser, runProcess}) {
  const target = `${sshUser}@${externalIp}`;
  const res = await runProcess('ssh', [
    ...sshBaseArgs, target, buildArtifactRegistryLoginCommand(registryHost),
  ]);
  if (res.exitCode !== 0) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.REGISTRY_AUTH_FAILED,
      `Artifact Registry docker login failed on ${vmName} (${externalIp}) for ${registryHost}: ` +
      tailText(`${res.stdout}\n${res.stderr}`),
      {vmName, externalIp, registryHost, exitCode: res.exitCode});
  }
}

/**
 * Bootstraps provisioned GCP benchmark hosts cleanly before `--place`.
 * @param {Object} options
 * @param {Object} [hooks]
 * @return {Promise<Object>}
 */
async function bootstrapGcpBenchmarkHosts(options, hooks = {}) {
  const cfg = validateBootstrapInputs(options);
  const runProcess = hooks.runProcess ?? defaultRunProcess;
  const sleep = hooks.sleep ?? defaultSleep;
  const nowMs = hooks.nowMs ?? dateNow;
  const timingOpts = {
    hostKeyMaxAttempts: options.hostKeyMaxAttempts ?? DEFAULT_HOST_KEY_MAX_ATTEMPTS,
    dockerMaxAttempts: options.dockerMaxAttempts ?? DEFAULT_DOCKER_MAX_ATTEMPTS,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
  };
  const readbacks = await fetchAndVerifyReadbacks(cfg, runProcess);
  const allStopEpochs = arrayMap(readbacks, (item) => item.terminationEpoch);
  if (cfg.approvalExpiresEpoch !== null) arrayPush(allStopEpochs, cfg.approvalExpiresEpoch);
  const stopEpoch = Math.min(...allStopEpochs);
  const nowEpoch = Math.floor(nowMs() / MS_PER_SECOND);
  if (stopEpoch <= nowEpoch) {
    throw deploymentFailure(BOOTSTRAP_FAILURE.EXPIRED_STOP_WINDOW,
      `computed STOP_EPOCH (${stopEpoch}) is not in the future (now ${nowEpoch})`);
  }
  const keyResults = await Promise.all(arrayMap(readbacks, async (host) => ({
    host,
    verifiedKeys: await verifyHostKeyViaProvider({
      vmName: host.vmName, externalIp: host.externalIp, cfg, runProcess, sleep, opts: timingOpts,
    }),
  })));
  // Serialize known_hosts updates to avoid concurrent rename races.
  for (const {host, verifiedKeys} of keyResults) {
    updateKnownHostsFile(cfg.knownHostsPath, host.externalIp, verifiedKeys);
  }
  const sshBaseArgs = buildIsolatedBootstrapSshArgs({
    sshKey: cfg.sshKey,
    knownHostsPath: cfg.knownHostsPath,
  });
  const bootstrappedHosts = await Promise.all(arrayMap(keyResults, async ({host, verifiedKeys}) => {
    const dockerServerVersion = await grantAndVerifyDockerAccess({
      vmName: host.vmName, externalIp: host.externalIp, sshBaseArgs, sshUser: cfg.sshUser,
      runProcess, sleep, opts: timingOpts,
    });
    let registryAuthenticated = false;
    if (cfg.registryAuthHost && host.role === HOST_ROLE_DATA) {
      await authenticateArtifactRegistry({
        vmName: host.vmName, externalIp: host.externalIp, registryHost: cfg.registryAuthHost,
        sshBaseArgs, sshUser: cfg.sshUser, runProcess,
      });
      registryAuthenticated = true;
    }
    return {
      vmName: host.vmName,
      internalIp: host.internalIp,
      externalIp: host.externalIp,
      role: host.role,
      terminationTimestamp: host.terminationTimestamp,
      terminationEpoch: host.terminationEpoch,
      verifiedKeyTypes: arrayMap(verifiedKeys, (k) => k.type),
      dockerServerVersion,
      registryAuthenticated,
    };
  }));
  const stopTimestamp = dateToISOString(new DateConstructor(stopEpoch * MS_PER_SECOND));
  return {
    status: 'bootstrapped',
    project: cfg.project,
    zone: cfg.zone,
    clusterPrefix: cfg.clusterPrefix,
    stopEpoch,
    stopTimestamp,
    registryAuthHost: cfg.registryAuthHost,
    hosts: bootstrappedHosts,
  };
}

export {
  BOOTSTRAP_FAILURE,
  artifactRegistryHostOf,
  bootstrapGcpBenchmarkHosts,
  buildArtifactRegistryLoginCommand,
  buildDockerGrantCommand,
  buildIsolatedBootstrapSshArgs,
  extractSerialConsoleHostKeys,
  matchVerifiedHostKeys,
  parseIsoTimestampToEpochSeconds,
  updateKnownHostsFile,
};

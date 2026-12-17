/**
 * Lab hosts for a comparative-benchmark campaign, through the existing lab
 * owners only (docs/development/home-lab.md): hosts come from the registered
 * inventory (scripts/lab/state.js selectNodesByRole, `harness` role) and its
 * recorded or freshly discovered facts (reachable, Docker reachable, machine
 * lock free, distinct boot identity); each is held with the machine-wide
 * flock + holder record (scripts/lab/probe.js holdLabMachine) under purpose
 * `bench:<campaignId>` in name order, and released failure-safe; the thermal
 * gate (scripts/checks/wait-for-thermal-headroom.js) runs on every held host
 * before deployment. Never hand-typed hosts, never a raw lock.
 *
 * Thermal policy: a host is eligible only when the lab probe recorded that the
 * thermal gate can measure it (the `thermal` fact fleet discovery records per
 * host, in the gate's THERMAL_SOURCE words), and is deployed on only
 * when the gate, run on the held host, measures headroom. A host the gate
 * cannot measure, or whose thermal fact was never recorded, stays excluded with
 * a typed reason (quest comparative-campaign-explicit-provisioning); a gate
 * that measures nothing refuses the campaign typed, never as a pass.
 */
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {
  CPU_SOURCES,
  HEADROOM,
  NVME_COMPOSITE_SOURCES,
  NVME_SOURCES,
  SELECTION_MODE,
  SOURCE_SEPARATOR,
  THERMAL_SOURCE,
  THERMAL_STATE,
  THERMAL_THRESHOLDS,
  UNMEASURED,
  classifyThermalReading,
  cooldownReason,
  isThermalCooled,
} from '../../../scripts/checks/wait-for-thermal-headroom.js';

import {LAB_HOLD, holdLabMachine, labHolderText} from '../../../scripts/lab/probe.js';
import {selectNodesByRole} from '../../../scripts/lab/state.js';
import {SCENARIO_REFUSAL} from './scenario-host-topology.js';
import {
  arrayFilter,
  arrayFind,
  arrayIncludes,
  arrayMap,
  numberIsFinite,
  objectHasOwn,
  stringReplace,
  stringSlice,
  stringSplit,
  stringStartsWith,
  stringTrim,
} from './real-product-captured-intrinsics.js';
import {
  DEPLOYMENT_FAILURE,
  deploymentFailure,
  requireCampaignId,
} from './real-product-deployment-contract.js';
import {errorText, settleConcurrentBatch, shellQuote} from './real-product-remote-shell.js';

const regExpExec = Function.call.bind(RegExp.prototype.exec);
const HARNESS_ROLE = 'harness';
const LINUX = 'linux';
const BENCH_PURPOSE_PREFIX = 'bench:';
const USABLE_LOCK_STATES = Object.freeze(['free', 'stale-record']);
const LAB_LOCK_PATH = '${LAB_LOCK_DIR:-$HOME/.lab}/machine.lock';
const LAB_HOLDER_PATH = '${LAB_LOCK_DIR:-$HOME/.lab}/machine.holder.json';
const THERMAL_GATE = 'scripts/checks/wait-for-thermal-headroom.js';
// Free bytes a data host's docker data root needs: the product images it must
// hold plus a margin. Measured 2026-11-01 on tv-dator (containerd store):
// psvensson/lagrange 0.4.0 788,149,562 B and pingcap/tikv v8.5.8
// 2,055,725,487 B; pd, tidb and postgres:17-alpine were on no lab host, so
// 1.5 GiB is reserved for them unmeasured; 2 GiB margin for container
// layers and logs of a smoke run (data in the container layer). 6.5 GiB.
const DATA_HOST_MIN_DOCKER_FREE_BYTES = Math.ceil(6.5 * 2 ** 30);

// Free bytes the load generator's checkout filesystem needs: the detached
// worktree at the harness commit it runs the workload from
// (prepareLoadGeneratorCheckout), MEASURED at preparation time from the tree
// that will be checked out, plus the run's evidence under the worktree's
// test-output (reserved, unmeasured). The load generator holds no image.
const LOAD_GENERATOR_RUN_EVIDENCE_BYTES = 64 * 2 ** 20;
const LOAD_GENERATOR_SELECTION_REFUSED = 'refused_load_generator_selection';
// A selection asked for without the measured requirement is refused (the
// campaign is blocked), never run with an assumed one.
const LOAD_GENERATOR_REQUIREMENT_UNMEASURED = 'refused_load_generator_requirement_unmeasured';
const CHECKOUT_EXCLUDED_DIRS = Object.freeze([
  'node_modules',
  'data',
  'test-output',
  '.git',
  '.claude',
  '.tap',
  '.tmp',
  'dist',
  'work',
  'tools',
]);
const DU_ARGS = Object.freeze(['-s', '-B1',
  ...arrayMap(CHECKOUT_EXCLUDED_DIRS, (dir) => `--exclude=./${dir}`), '.']);

/**
 * The load generator's disk requirement, measured: the allocated size of the
 * checkout tree at `root` (du, without the dependency, data, output and git
 * directories a worktree links or does not hold) plus the evidence margin.
 * @param {string} root the harness checkout
 * @return {{checkoutBytes: number, evidenceMarginBytes: number,
 *   requiredBytes: number, method: string, measuredAt: string}}
 */
function measureLoadGeneratorRequirement(root, {exec = execFileSync} = {}) {
  const answer = String(exec('du', [...DU_ARGS], {cwd: root, encoding: 'utf8'}));
  const checkoutBytes = Number(stringSplit(stringTrim(answer), /\s+/u)[0]);
  if (!Number.isSafeInteger(checkoutBytes) || checkoutBytes <= 0) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.LAB_HOST_UNAVAILABLE,
      `the harness checkout could not be measured: du answered ${JSON.stringify(answer)}`,
      {root});
  }
  return {checkoutBytes, evidenceMarginBytes: LOAD_GENERATOR_RUN_EVIDENCE_BYTES,
    requiredBytes: checkoutBytes + LOAD_GENERATOR_RUN_EVIDENCE_BYTES,
    method: `du ${DU_ARGS.join(' ')}`, measuredAt: new Date().toISOString()};
}

function dockerDiskLow(facts) {
  const free = Number(facts.capability.dockerRootFreeBytes);
  return !Number.isFinite(free) || free < DATA_HOST_MIN_DOCKER_FREE_BYTES;
}
// The gate's own bound is twenty polls of 30 s; one minute of slack for ssh.
const THERMAL_GATE_TIMEOUT_MS = 11 * 60 * 1000;
const THERMAL_GATE_SOURCE_SHA = createHash('sha256').update(fs.readFileSync(
  new URL('../../../scripts/checks/wait-for-thermal-headroom.js', import.meta.url))).digest('hex');
// The held host runs the controller's thermal owner from its own checkout,
// byte-identical (the same policy decides on every host), as a library caller,
// and answers with the owner's own decision record.
const REMOTE_THERMAL_GATE = [
  'import fs from \'node:fs\'; import {createHash} from \'node:crypto\';',
  'import {pathToFileURL} from \'node:url\';',
  'const [file, expected] = process.argv.slice(1);',
  // The imported owner has a CLI guard; this invocation is a library caller.
  'process.argv = [process.argv[0]];',
  'const actual = createHash(\'sha256\').update(fs.readFileSync(file)).digest(\'hex\');',
  'if (actual !== expected) {',
  '  console.log(JSON.stringify({sourceMismatch: actual}));',
  '} else {',
  '  const owner = await import(pathToFileURL(file).href);',
  '  console.log(JSON.stringify(owner.waitForThermalHeadroom()));',
  '}',
].join('\n');
const HOST_ROLE = Object.freeze({DATA: 'data', CLIENT: 'client'});

function benchPurpose(campaignId) {
  return `${BENCH_PURPOSE_PREFIX}${requireCampaignId(campaignId)}`;
}

function factsOf(node, fleet) {
  const discovered = fleet && arrayFind(fleet, (entry) => entry.name === node.name);
  if (discovered) return {capability: discovered.capability, error: discovered.error ?? null};
  if (fleet !== null) return {capability: null, error: 'not present in fresh discovery'};
  return {capability: node.testCapability ?? null,
    error: node.lastProbeFailure?.error ?? null};
}

function exclusionOf(node, facts, seenBootIds) {
  if (node.os !== LINUX) return `os ${node.os}`;
  if (!node.ssh || !node.ip) return 'no ssh target or ip in the inventory';
  if (facts.error || !facts.capability) return `unreachable: ${facts.error || 'never probed'}`;
  if (facts.capability.dockerReachable !== true) return 'docker not reachable';
  const thermal = thermalExclusion(facts.capability.thermal);
  if (thermal) return thermal;
  if (facts.capability.bootId && seenBootIds.has(facts.capability.bootId)) {
    return 'same machine as another inventory node';
  }
  return null;
}

// Why the probe's thermal fact excludes a host, or null when the gate can
// measure it. Each cause keeps its own typed reason: no sensor source, no fact
// recorded, or a word the probe does not write.
function thermalExclusion(thermal) {
  if (thermal === THERMAL_SOURCE.MEASURED) return null;
  if (thermal === THERMAL_SOURCE.UNMEASURABLE) {
    return 'host-ineligible: thermal_unmeasurable (the thermal gate has no sensor source there)';
  }
  if (thermal === null || thermal === undefined) {
    return 'host-ineligible: thermal_unrecorded (the lab probe recorded no thermal fact)';
  }
  return `host-ineligible: thermal_unrecognized (${JSON.stringify(thermal)})`;
}

function lockOf(facts) {
  const lock = facts.capability.machineLock;
  return {state: lock?.state || 'unknown',
    holder: lock?.holder ? labHolderText(lock.holder) : null};
}

function versionAtLeast(version, minimum) {
  const parts = (value) => arrayMap(stringSplit(stringReplace(String(value || ''), /^v/u, ''), '.'),
    (part) => Number.parseInt(part, 10) || 0);
  const [have, need] = [parts(version), parts(minimum)];
  for (let index = 0; index < need.length; index += 1) {
    if ((have[index] || 0) !== need[index]) return (have[index] || 0) > need[index];
  }
  return true;
}

// Why a host cannot be the load generator (it runs the canonical adapters
// from its own checkout): no checkout, or a Node older than the engines floor.
function loadGeneratorGap(facts, nodeMinimum, requirement) {
  const capability = facts.capability;
  if (!capability.repoPath || !capability.nodePath) return 'no checkout to run the workload from';
  if (nodeMinimum && !versionAtLeast(capability.nodeVersion, nodeMinimum)) {
    return `node ${capability.nodeVersion || 'unknown'} is below the engines floor ${nodeMinimum}`;
  }
  const free = Number(capability.repoFreeBytes);
  if (!Number.isFinite(free) || free < requirement.requiredBytes) {
    return `host-ineligible: disk_low (${capability.repoFreeBytes ?? 'unknown'} bytes free on ` +
      `the checkout filesystem, the harness worktree needs ${requirement.requiredBytes})`;
  }
  return null;
}

/**
 * Choose one load-generator host (a checkout and a Node at the engines floor)
 * and `dataHostCount` data hosts from the inventory: free hosts first, then
 * hosts another run holds (the hold waits for them, bounded, and refuses
 * naming the holder), each group in name order. Too few eligible hosts is a
 * typed topology refusal (blocked, never failed) naming every excluded host
 * and why. An explicit registered client is reserved before choosing data hosts;
 * an ineligible explicit choice is refused without substitution.
 * @param {{state: Object, fleet?: Array<Object>|null, dataHostCount: number,
 *   nodeMinimum?: string|null, loadGeneratorName?: string|null}} input
 * @return {Array<Object>}
 */
function selectLabBenchmarkHosts({state, fleet = null, dataHostCount, nodeMinimum = null,
  loadGeneratorRequirement = null, loadGeneratorName = null}) {
  if (!Number.isSafeInteger(loadGeneratorRequirement?.requiredBytes)) {
    throw deploymentFailure(LOAD_GENERATOR_REQUIREMENT_UNMEASURED,
      `${LOAD_GENERATOR_REQUIREMENT_UNMEASURED}: lab host selection needs the measured ` +
      'load-generator requirement (measureLoadGeneratorRequirement)', {loadGeneratorRequirement});
  }
  const required = dataHostCount + 1;
  const {eligible, excluded} = partitionEligibleHosts(state, fleet);
  const free = (entry) => arrayIncludes(USABLE_LOCK_STATES, entry.lock.state);
  const preferred = [...arrayFilter(eligible, free),
    ...arrayFilter(eligible, (entry) => !free(entry))];
  const requested = explicitLoadGenerator({state, eligible, excluded, name: loadGeneratorName,
    nodeMinimum, requirement: loadGeneratorRequirement});
  const data = chooseDataHosts(arrayFilter(preferred, (entry) => entry !== requested),
    dataHostCount, excluded);
  const client = requested ?? chooseLoadGenerator(preferred, data, free, {nodeMinimum,
    requirement: loadGeneratorRequirement}, excluded);
  const ordered = client && data.length === dataHostCount ? [...data, client] : [];
  if (ordered.length < required) {
    throw deploymentFailure(SCENARIO_REFUSAL.INSUFFICIENT_HOST_TOPOLOGY,
      `${SCENARIO_REFUSAL.INSUFFICIENT_HOST_TOPOLOGY}: the campaign needs ${required} ` +
      `harness hosts (${dataHostCount} data + 1 load generator); the inventory offers ` +
      `${ordered.length}; excluded: ${arrayMap(excluded,
        (entry) => `${entry.name} (${entry.reason})`).join('; ') || 'none'}`,
      {required, available: ordered.length, excluded});
  }
  return arrayMap(ordered.slice(0, required), ({node, facts, lock}, index) => ({
    name: node.name, ip: node.ip, sshTarget: node.ssh, bootId: facts.capability.bootId ?? null,
    repoPath: facts.capability.repoPath ?? null, nodePath: facts.capability.nodePath ?? null,
    lock, role: index < dataHostCount ? HOST_ROLE.DATA : HOST_ROLE.CLIENT}));
}

/**
 * The first look's one host: the named registered harness host runs the three
 * nodes and the load generator. The same host is returned twice, as the data
 * host and as the load generator, so the campaign's roles stay explicit; it
 * must be eligible as a data host and as a load generator, or the campaign is
 * refused naming why, never given another host.
 * @param {{state: Object, fleet?: Array<Object>|null, hostName: string,
 *   nodeMinimum?: string|null, loadGeneratorRequirement: Object}} input
 * @return {Array<Object>} [data entry, client entry]
 */
function selectSingleLabBenchmarkHost({state, fleet = null, hostName, nodeMinimum = null,
  loadGeneratorRequirement = null}) {
  if (!Number.isSafeInteger(loadGeneratorRequirement?.requiredBytes)) {
    throw deploymentFailure(LOAD_GENERATOR_REQUIREMENT_UNMEASURED,
      `${LOAD_GENERATOR_REQUIREMENT_UNMEASURED}: lab host selection needs the measured ` +
      'load-generator requirement (measureLoadGeneratorRequirement)', {loadGeneratorRequirement});
  }
  const {eligible, excluded} = partitionEligibleHosts(state, fleet);
  const entry = explicitLoadGenerator({state, eligible, excluded, name: hostName, nodeMinimum,
    requirement: loadGeneratorRequirement});
  if (dockerDiskLow(entry.facts)) {
    throw deploymentFailure(LOAD_GENERATOR_SELECTION_REFUSED,
      `${LOAD_GENERATOR_SELECTION_REFUSED}: ${hostName}: host-ineligible: docker_disk_low ` +
      `(${entry.facts.capability.dockerRootFreeBytes ?? 'unknown'} bytes free on the docker ` +
      `data root, a data host needs ${DATA_HOST_MIN_DOCKER_FREE_BYTES})`, {hostName});
  }
  const host = {name: entry.node.name, ip: entry.node.ip, sshTarget: entry.node.ssh,
    bootId: entry.facts.capability.bootId ?? null,
    repoPath: entry.facts.capability.repoPath ?? null,
    nodePath: entry.facts.capability.nodePath ?? null, lock: entry.lock};
  return [{...host, role: HOST_ROLE.DATA}, {...host, role: HOST_ROLE.CLIENT}];
}

// The operator's named load generator (--load-generator), or null when none
// was named (automatic selection). It must be an eligible harness host that
// can be a load generator; otherwise the campaign is refused with the reason,
// never given another host. Its recorded lock is kept: a held host is waited
// for by the hold, not replaced.
function explicitLoadGenerator({state, eligible, excluded, name, nodeMinimum, requirement}) {
  if (name === null) return null;
  const entry = arrayFind(eligible, (candidate) => candidate.node.name === name);
  const reason = entry ? loadGeneratorGap(entry.facts, nodeMinimum, requirement) :
    arrayFind(excluded, (candidate) => candidate.name === name)?.reason ??
      unselectableReason(state, name);
  if (reason) {
    throw deploymentFailure(LOAD_GENERATOR_SELECTION_REFUSED,
      `${LOAD_GENERATOR_SELECTION_REFUSED}: ${name}: ${reason}`,
      {loadGeneratorName: name, reason});
  }
  return entry;
}

function unselectableReason(state, name) {
  return objectHasOwn(state.nodes ?? {}, name) ?
    `no ${HARNESS_ROLE} role in the lab inventory` : 'not registered in the lab inventory';
}

// The inventory's harness nodes in name order, split into eligible hosts (with
// their facts and recorded lock) and excluded ones with the reason; one host
// per physical machine (boot id).
function partitionEligibleHosts(state, fleet) {
  const candidates = [...selectNodesByRole(state, HARNESS_ROLE)]
    .sort((left, right) => (left.name < right.name ? -1 : 1));
  const eligible = [];
  const excluded = [];
  const seenBootIds = new Set();
  for (const node of candidates) {
    const facts = factsOf(node, fleet);
    const reason = exclusionOf(node, facts, seenBootIds);
    if (reason) {
      excluded.push({name: node.name, reason});
      continue;
    }
    if (facts.capability.bootId) seenBootIds.add(facts.capability.bootId);
    eligible.push({node, facts, lock: lockOf(facts)});
  }
  return {eligible, excluded};
}

// Data hosts first, in preference order, from hosts with room for the product
// images on the docker data root; a host without it is excluded with the gap.
function chooseDataHosts(preferred, dataHostCount, excluded) {
  const data = [];
  for (const entry of preferred) {
    if (dockerDiskLow(entry.facts)) {
      excluded.push({name: entry.node.name, reason: 'host-ineligible: docker_disk_low ' +
        `(${entry.facts.capability.dockerRootFreeBytes ?? 'unknown'} bytes free on the ` +
        `docker data root, a data host needs ${DATA_HOST_MIN_DOCKER_FREE_BYTES})`});
    } else if (data.length < dataHostCount) {
      data.push(entry);
    }
  }
  return data;
}

// The load generator from the hosts that are not data hosts (it needs only
// the checkout and a Node at the floor): the LAST capable free one, else the
// last capable one. Every host that cannot be one is recorded in `excluded`.
function chooseLoadGenerator(preferred, data, free, {nodeMinimum, requirement}, excluded) {
  const capable = arrayFilter(preferred, (entry) => !arrayIncludes(data, entry) &&
    !loadGeneratorGap(entry.facts, nodeMinimum, requirement));
  for (const entry of preferred) {
    const gap = loadGeneratorGap(entry.facts, nodeMinimum, requirement);
    if (gap) excluded.push({name: entry.node.name, reason: `not a load generator: ${gap}`});
  }
  const capableFree = arrayFilter(capable, free);
  if (capableFree.length > 0) return capableFree[capableFree.length - 1];
  return capable.length > 0 ? capable[capable.length - 1] : null;
}

/** What a dry run would lock, per host, under the lab convention. */
function plannedLabLocks(hosts, campaignId) {
  return arrayMap(hosts, (host) => ({name: host.name, ip: host.ip,
    purpose: benchPurpose(campaignId), lockPath: LAB_LOCK_PATH, holderPath: LAB_HOLDER_PATH,
    recordedLock: host.lock ?? null}));
}

function releaseLabBenchmarkHosts(sessions) {
  return settleConcurrentBatch(sessions, (session) => session.release());
}

/**
 * Hold every host before any deployment, one at a time in name order within
 * one budget; a host another run holds releases the holds already taken and
 * refuses the campaign, naming the holder.
 */
async function holdLabBenchmarkHosts({hosts, campaignId, waitMs, expectedMs,
  hold = holdLabMachine, now = Date.now}) {
  const purpose = benchPurpose(campaignId);
  const sessions = [];
  const deadline = now() + waitMs;
  const ordered = [...hosts].sort((left, right) => (left.name < right.name ? -1 : 1));
  for (const host of ordered) {
    const session = hold({name: host.name, sshTarget: host.sshTarget},
      {waitMs: Math.max(0, deadline - now()), purpose, expectedMs});
    sessions.push(session);
    const outcome = await session.outcome;
    if (outcome.state !== LAB_HOLD.HELD) {
      await releaseLabBenchmarkHosts(sessions);
      throw deploymentFailure(DEPLOYMENT_FAILURE.LAB_HOST_UNAVAILABLE,
        `lab host ${host.name} not held: ` + (outcome.state === LAB_HOLD.BUSY ?
          labHolderText(outcome.holder) : outcome.reason), {host: host.name, outcome});
    }
  }
  return sessions;
}

/** The holder record each held host carries now, as its holder wrote it. */
async function readLabHolderRecords({hosts, sshRun, opts}) {
  const records = {};
  for (const host of hosts) {
    try {
      records[host.name] = JSON.parse(await sshRun(host.ip, opts,
        `cat "${LAB_HOLDER_PATH}"`));
    } catch (error) {
      records[host.name] = {unreadable: errorText(error)};
    }
  }
  return records;
}

// Remote lab decisions must carry the same sensor pairs and reason as a
// default, non-publisher call here. A HOTTEST source can use a device's
// other input when the preferred label was absent.
function validSensorPair(celsius, name, sources) {
  if (celsius === null) return name === UNMEASURED;
  if (!numberIsFinite(celsius) || typeof name !== 'string') return false;
  for (const source of sources) {
    const prefix = source.driver + SOURCE_SEPARATOR;
    if (!stringStartsWith(name, prefix)) continue;
    const label = stringSlice(name, prefix.length);
    if (stringTrim(label) && (source.mode === SELECTION_MODE.HOTTEST ||
        regExpExec(source.label, label))) return true;
  }
  return false;
}

function hasLabTemperatures(reading) {
  if (!reading || objectHasOwn(reading, 'cpuLimits')) return false;
  const {cpuCelsius, nvmeCompositeCelsius, nvmeCelsius} = reading;
  if (cpuCelsius === null && nvmeCompositeCelsius === null && nvmeCelsius === null) return false;
  return validSensorPair(cpuCelsius, reading.cpuSource, CPU_SOURCES) &&
    validSensorPair(nvmeCompositeCelsius, reading.nvmeCompositeSource, NVME_COMPOSITE_SOURCES) &&
    validSensorPair(nvmeCelsius, reading.nvmeSource, NVME_SOURCES);
}

function isMeasuredLabDecision(result) {
  const reading = result?.reading;
  if (!hasLabTemperatures(reading)) return false;
  const {cpuCelsius, nvmeCompositeCelsius, nvmeCelsius} = reading;
  const classified = classifyThermalReading({cpuCelsius, nvmeCompositeCelsius, nvmeCelsius,
    cpuLimits: THERMAL_THRESHOLDS});
  if (result.outcome === HEADROOM.OK) {
    return reading.state === THERMAL_STATE.OK && classified.state === THERMAL_STATE.OK &&
      reading.reason === classified.reason;
  }
  return result.outcome === HEADROOM.EXHAUSTED && reading.state === THERMAL_STATE.HOLD &&
    !isThermalCooled(classified) && reading.reason === cooldownReason(classified);
}

// The thermal owner's decision on one held host, from its own checkout; a gate
// that cannot run there (no checkout/node, source mismatch, ssh or bad JSON)
// refuses as thermal_unmeasurable, never as thermal_exhausted.
async function runThermalGate(host, sshRun, opts) {
  if (!host.repoPath || !host.nodePath) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_UNMEASURABLE,
      `lab host ${host.name} has no recorded checkout or node path to run the thermal gate`,
      {host: host.name, cause: 'missing_checkout_or_node'});
  }
  let stdout;
  try {
    const args = arrayMap([THERMAL_GATE, THERMAL_GATE_SOURCE_SHA], shellQuote).join(' ');
    stdout = await sshRun(host.ip, opts,
      `cd ${shellQuote(host.repoPath)} && ${shellQuote(host.nodePath)} --input-type=module ` +
      `-e ${shellQuote(REMOTE_THERMAL_GATE)} ${args}`, THERMAL_GATE_TIMEOUT_MS);
  } catch (error) {
    const cause = errorText(error);
    throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_UNMEASURABLE,
      `lab host ${host.name} thermal gate could not run: ${cause}`,
      {host: host.name, cause: 'ssh_failed'});
  }
  let result;
  try {
    result = JSON.parse(stdout);
  } catch (error) {
    const detail = errorText(error);
    throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_UNMEASURABLE,
      `lab host ${host.name} thermal gate returned invalid JSON: ${detail}`,
      {host: host.name, cause: 'invalid_json', detail});
  }
  if (result?.sourceMismatch) {
    throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_UNMEASURABLE,
      `lab host ${host.name} thermal gate source differs. Please sync the pinned checkout`,
      {host: host.name, cause: 'source_mismatch', expected: THERMAL_GATE_SOURCE_SHA,
        actual: result.sourceMismatch});
  }
  return result;
}

/**
 * Run the thermal gate on every held host. Only measured headroom admits a
 * host: valid exhausted headroom (including hysteresis cooldown) refuses as
 * thermal_exhausted; unmeasurable, skipped, or invalid/contradictory answers
 * refuse as thermal_unmeasurable, never silently as a pass.
 */
async function checkLabThermalHeadroom({hosts, sshRun, opts}) {
  const results = {};
  for (const host of hosts) {
    const result = await runThermalGate(host, sshRun, opts);
    if (!isMeasuredLabDecision(result)) {
      const reason = typeof result?.reading?.reason === 'string' ?
        result.reading.reason : 'invalid answer';
      throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_UNMEASURABLE,
        `lab host ${host.name} thermal gate has no valid measurement: ${reason}`,
        {host: host.name, result});
    }
    if (result.outcome === HEADROOM.EXHAUSTED) {
      throw deploymentFailure(DEPLOYMENT_FAILURE.THERMAL_EXHAUSTED,
        `lab host ${host.name} thermal headroom exhausted: ${result.reading.reason}`,
        {host: host.name, result});
    }
    results[host.name] = result;
  }
  return results;
}

export {
  versionAtLeast,
  THERMAL_GATE,
  checkLabThermalHeadroom,
  holdLabBenchmarkHosts,
  measureLoadGeneratorRequirement,
  plannedLabLocks,
  readLabHolderRecords,
  releaseLabBenchmarkHosts,
  selectLabBenchmarkHosts,
  selectSingleLabBenchmarkHost,
};

// The prerequisite step of the classified test runner: ONE preparation of what
// the selected obligations need, before anything expensive starts, on every
// surface that enters through the runner (land's npm test, the push gate's
// cone, test:all, the local corpus, release and every placed shard).
//
// It derives what the selection needs from the selected files' own source,
// now (deriveTestRequirements: no generated copy that a new or changed file
// could be missing from), provisions what is provisionable (the pinned
// dataset, through its own digest-refusing fetcher), observes what is not (a
// user namespace by entering one, docker by asking it, an executable by its
// place on PATH, node by its version) and answers with the typed refusal of
// every prerequisite that is missing, naming it and the files that need it.
// It never runs a test. The probe answer has the lab probe's own shape
// (scripts/lab/probe.js), so a lab host and the machine this process runs on
// are asked the same question by the same placement rule.

import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {fleetRequirement} from '../lab/probe.js';
import {
  NODE_CAPABILITY_PREFIX,
  PREREQUISITE_REFUSAL,
  PREREQUISITE_REFUSAL_EXIT,
  REQUIRED_DATASETS,
  REQUIRES_DOCKER,
  REQUIRES_EXEC_PREFIX,
  REQUIRES_USERNS,
  UNPARSEABLE_REQUIREMENT_PREFIX,
  UNREADABLE_REQUIREMENT_PREFIX,
  UNRESOLVABLE_REQUIREMENT_PREFIX,
} from './test-resource-classification-constants.js';
import {
  deriveTestRequirements, nodeAtLeast, nodeSatisfiesEngineRange, unmetRequirements,
} from './test-resource-classification-requirements.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayPush = Function.call.bind(Array.prototype.push);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySort = Function.call.bind(Array.prototype.sort);
const objectHasOwn = Object.hasOwn;
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const PROBE_TIMEOUT_MS = 10000;
const USERNS_PROGRAM = '/usr/bin/unshare';
const USERNS_ARGUMENTS = Object.freeze(['-Ur', '/usr/bin/true']);
const DOCKER_PROGRAM = 'docker';
const DOCKER_ARGUMENTS = Object.freeze(['info']);
const PATH_SEPARATOR = ':';
const EXECUTABLE_BITS = 0o111;
const SHA256 = 'sha256';
const HEX = 'hex';
const STATUS_SUCCESS = 0;
const STDIO_IGNORE = 'ignore';
const STDIO_INHERIT = 'inherit';
const LISTED_FILES = 20;
// What a refusal names when the package's requirement could not be read.
const REQUIREMENT_FILES = 'package.json+package-lock.json';
const LIST_SEPARATOR = ' ';
const NEWLINE = '\n';
const MORE_FILES = ' ...';
const EMPTY = '';
const GTE_PREFIX = '>=';
const CURRENT_DIRECTORY = '.';
const MACHINE_WIDE_PREFIXES = Object.freeze([
  NODE_CAPABILITY_PREFIX,
  UNREADABLE_REQUIREMENT_PREFIX,
  UNRESOLVABLE_REQUIREMENT_PREFIX,
  UNPARSEABLE_REQUIREMENT_PREFIX,
]);

// The probes, each answering one question about the machine this process runs
// on, in the environment the selection would run in. A test of the step may
// replace any of them, or give the real ones a constructed environment.
function datasetSha256(file) {
  if (!fs.existsSync(file)) return null;
  return createHash(SHA256).update(fs.readFileSync(file)).digest(HEX);
}

function usernsAvailable(env) {
  const entered = spawnSync(USERNS_PROGRAM, USERNS_ARGUMENTS,
    {env, stdio: STDIO_IGNORE, timeout: PROBE_TIMEOUT_MS});
  return entered.status === STATUS_SUCCESS;
}

function dockerReachable(env) {
  const asked = spawnSync(DOCKER_PROGRAM, DOCKER_ARGUMENTS,
    {env, stdio: STDIO_IGNORE, timeout: PROBE_TIMEOUT_MS});
  return asked.status === STATUS_SUCCESS;
}

function onPath(name, env) {
  const directories = stringSplit(env.PATH ?? EMPTY, PATH_SEPARATOR);
  return arraySome(directories, (directory) => {
    const stat = fs.statSync(path.join(directory || CURRENT_DIRECTORY, name),
      {throwIfNoEntry: false});
    return stat !== undefined && stat.isFile() && (stat.mode & EXECUTABLE_BITS) !== 0;
  });
}

// The dataset's own fetcher: it writes only bytes of the pinned digest, and
// this step verifies the file afterwards in any case.
function provisionDataset(root, dataset) {
  const fetched = spawnSync(process.execPath, [dataset.fetchScript],
    {cwd: root, stdio: STDIO_INHERIT});
  return fetched.status ?? 1;
}

const DEFAULT_PROBES = Object.freeze({
  datasetSha256, usernsAvailable, dockerReachable, onPath,
});

// capability -> the files that need it, sorted, from file -> capabilities.
function needsOf(requires) {
  const needs = {};
  for (const file of arraySort(Object.keys(requires))) {
    for (const requirement of requires[file]) {
      if (!objectHasOwn(needs, requirement)) needs[requirement] = [];
      arrayPush(needs[requirement], file);
    }
  }
  return needs;
}

// The probe answer for what the selection needs and nothing else, in the lab
// capability record's own shape.
function observe(needs, {root, env, probes, provision}) {
  const capability = {tools: {}};
  for (const requirement of Object.keys(needs)) {
    if (requirement === REQUIRES_USERNS) {
      capability.usernsAvailable = probes.usernsAvailable(env);
    } else if (requirement === REQUIRES_DOCKER) {
      capability.dockerReachable = probes.dockerReachable(env);
    } else if (objectHasOwn(REQUIRED_DATASETS, requirement)) {
      const dataset = REQUIRED_DATASETS[requirement];
      const file = path.join(root, dataset.file);
      capability[dataset.probeKey] = probes.datasetSha256(file);
      if (capability[dataset.probeKey] === null) {
        provision(dataset);
        capability[dataset.probeKey] = probes.datasetSha256(file);
      }
    } else if (stringStartsWith(requirement, REQUIRES_EXEC_PREFIX)) {
      capability.tools[stringSlice(requirement, REQUIRES_EXEC_PREFIX.length)] =
        probes.onPath(stringSlice(requirement, REQUIRES_EXEC_PREFIX.length), env);
    }
  }
  return capability;
}

function nodeCapabilityLabel(requirement) {
  const range = requirement.nodeRange;
  if (typeof range === 'string' && stringStartsWith(range, GTE_PREFIX)) {
    return `${NODE_CAPABILITY_PREFIX}${stringTrim(stringSlice(range, GTE_PREFIX.length))}`;
  }
  return `${NODE_CAPABILITY_PREFIX}${requirement.nodeMinimum}`;
}

// The node version the package requires, from its package and lock files; a
// file that cannot be read is itself a refusal, named, never an exception.
function nodeRefusal(root, files, nodeVersion) {
  let requirement;
  try {
    requirement = fleetRequirement(root);
  } catch (error) {
    const unreadable = typeof error.path === 'string' ?
      path.relative(root, error.path) : REQUIREMENT_FILES;
    return [{capability: `${UNREADABLE_REQUIREMENT_PREFIX}${unreadable}`, files}];
  }
  const satisfied = requirement.nodeRange ?
    nodeSatisfiesEngineRange(nodeVersion, requirement.nodeRange) :
    nodeAtLeast(nodeVersion, requirement.nodeMinimum);
  return satisfied ? [] : [{capability: nodeCapabilityLabel(requirement), files}];
}

/**
 * Prepare the selected obligations on one host, before any of them starts.
 * With no refusal the host is ready; otherwise every refusal names the
 * missing prerequisite and the files that need it. Nothing runs a test.
 * @param {string[]} files the selected obligations (test files, or a script a
 *   stage executes)
 * @param {{root: string, env?: Object, probes?: Object, provisionDataset?: Function,
 *   nodeVersion?: string}} host
 * @return {{ready: boolean, refusals: Array<{capability: string, files: string[]}>,
 *   requires: Object<string, string[]>, capability: Object}}
 */
export function prepareSelectedObligations(files, host) {
  const {root, env = process.env, nodeVersion = process.version} = host;
  const probes = {...DEFAULT_PROBES, ...host.probes};
  const provision = (dataset) => (host.provisionDataset ?? provisionDataset)(root, dataset);
  const derived = deriveTestRequirements(root, files);
  const requires = Object.fromEntries(arrayMap(Object.keys(derived),
    (file) => [file, Object.keys(derived[file])]));
  const needs = needsOf(requires);
  const capability = observe(needs, {root, env, probes, provision});
  const refusals = nodeRefusal(root, arraySort([...files]), nodeVersion);
  for (const requirement of Object.keys(needs)) {
    if (unmetRequirements(capability, [requirement]).length > 0) {
      arrayPush(refusals, {capability: requirement, files: needs[requirement]});
    }
  }
  return {ready: refusals.length === 0, refusals, requires, capability};
}

/**
 * The refusals that concern a subset of the selection (what one host is about
 * to run), each narrowed to the files of that subset.
 * @param {Array<{capability: string, files: string[]}>} refusals
 * @param {string[]} files
 * @return {Array<{capability: string, files: string[]}>}
 */
export function refusalsFor(refusals, files) {
  const narrowed = [];
  for (const refusal of refusals) {
    const kept = arrayFilter(refusal.files, (file) => arrayIncludes(files, file));
    if (kept.length > 0) arrayPush(narrowed, {capability: refusal.capability, files: kept});
  }
  return narrowed;
}

/**
 * The refusal as the runner's stream says it: the capability, then how many
 * files need it and the first of them by name.
 * @param {{capability: string, files: string[]}} refusal
 * @return {string}
 */
function formatPrerequisiteRefusal(refusal) {
  const listed = arrayJoin(arraySlice(refusal.files, 0, LISTED_FILES), LIST_SEPARATOR);
  const more = refusal.files.length > LISTED_FILES ? MORE_FILES : EMPTY;
  return `# ${PREREQUISITE_REFUSAL}: ${refusal.capability}: ` +
    `${refusal.files.length} file(s) need it, nothing started: ${listed}${more}${NEWLINE}`;
}

/**
 * Whether a refusal concerns the machine or checkout as a whole, so no other
 * host is asked.
 * @param {{capability: string}} refusal
 * @return {boolean}
 */
export function isMachineWideRefusal(refusal) {
  return arraySome(MACHINE_WIDE_PREFIXES, (prefix) => stringStartsWith(refusal.capability, prefix));
}

/**
 * The refusals that stop a stage before it starts what it runs on this machine
 * itself: every refusal of the machine or checkout as a whole, and every
 * capability needed by at least one file in `here` (keeping all union files
 * sharing that refused capability in the refusal output).
 * @param {Array<{capability: string, files: string[]}>} refusals
 * @param {string[]} here
 * @return {Array<{capability: string, files: string[]}>}
 */
export function refusalsHere(refusals, here) {
  return arrayFilter(refusals, (refusal) => isMachineWideRefusal(refusal) ||
    arraySome(refusal.files, (file) => arrayIncludes(here, file)));
}

/**
 * Say every refusal on the runner's stream and answer the refusal status.
 * @param {Function} write
 * @param {Array<{capability: string, files: string[]}>} refusals
 * @return {number} the refusal exit status
 */
export function reportRefusals(write, refusals) {
  for (const refusal of refusals) write(formatPrerequisiteRefusal(refusal));
  return PREREQUISITE_REFUSAL_EXIT;
}

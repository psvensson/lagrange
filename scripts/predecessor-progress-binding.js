// Strict cryptographic binding construction and comparison for predecessor
// proof progress retention. Keeps binding closure paths and canonical hashing
// isolated from storage/validation orchestration.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  IMPACT_CONTRACTS_PATH,
  MOVIELENS_DATA_RELATIVE_PATH,
  SAFETY_SPINE_PATH,
} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {IMPORT_GRAPH_PATH, PROOF_CONE_COVERAGE_PATH} from './checks/impact-proof-cone-constants.js';
import {
  PREDECESSOR_PROGRESS_REFUSAL,
  PREDECESSOR_PROGRESS_SCHEMA,
  PREDECESSOR_PROGRESS_TTL_MS,
} from './predecessor-progress-constants.js';
import {AUTOMATIC_RERUN_MAX_FILES, RETRY_POLICY} from './test-execution-report.js';
import {describeEnvelope} from './test-execution-sections.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const jsonStringify = JSON.stringify.bind(JSON);
const objectKeys = Object.keys;
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const NUL = '\0';
const EMPTY = '';
const EXIT_SUCCESS = 0;
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const COMMA = ',';
const TAPRC_PATH = '.taprc';
const DEFAULT_ROUTE = 'predecessor';
const LAB_DIR_PATH = 'scripts/lab';
const REV_PARSE = 'rev-parse';
const TREE_SUFFIX = '^{tree}';
const LS_TREE_ARGS = Object.freeze(['ls-tree', '-r', '-z']);
const PATHSPEC_SEPARATOR = '--';
const LOCKFILE_DIGEST_VERSION = 1;
const NO_MISMATCH = null;

const LOCKFILE_PATHS = Object.freeze([
  'package.json',
  'package-lock.json',
  'node_modules/.package-lock.json',
]);

const PREPARED_INPUT_PATHS = Object.freeze([
  'test/shards/impact-graph-seal.json',
  'test/shards/primary-classes.json',
  'test/shards/resource-classes.json',
  'test/shards/subsystem-classes.json',
  'test/shards/retry-dispositions.json',
  SAFETY_SPINE_PATH,
  IMPACT_CONTRACTS_PATH,
  IMPORT_GRAPH_PATH,
  PROOF_CONE_COVERAGE_PATH,
]);

const EXECUTOR_CLOSURE_PATHS = Object.freeze([
  'scripts/run-classified-test-files.js',
  'scripts/run-test-files.js',
  'scripts/test-dispatch-gate.js',
  'scripts/test-machine-factor.js',
  'scripts/test-execution-thermal.js',
  'scripts/lab/probe.js',
  'scripts/lab/harnessd.js',
  'scripts/lab/placement-batches.js',
  'scripts/lab/placement-deadline-policy.js',
  'scripts/lab/placement-scheduler.js',
  'scripts/lab/placement-timing.js',
  'scripts/lab/placement-subreaper.py',
  'scripts/lab/placement-worker.js',
  'scripts/lab/placement-execution-report-relay.js',
  'scripts/checks/proof-checkout-preparation.js',
  'scripts/checks/test-resource-classification-constants.js',
  'scripts/checks/wait-for-thermal-headroom.js',
  'scripts/checks/thermal-watchdog.js',
  'scripts/checks/acceptance-command-deadline.js',
  'scripts/checks/acceptance-proof-manifest-constants.js',
  'scripts/checks/acceptance-proof-manifest-runner.js',
  'scripts/entrypoint-identity.js',
  '.taprc',
]);

const VALIDATOR_CLOSURE_PATHS = Object.freeze([
  'scripts/test-execution-report.js',
  'scripts/test-execution-continuation.js',
  'scripts/test-execution-retention.js',
  'scripts/test-execution-sections.js',
  'scripts/test-execution-delta.js',
  'scripts/test-execution-delta-invocations.js',
  'scripts/test-execution-invocation-dispatch.js',
  'scripts/test-execution-invocation-plan.js',
  'scripts/test-retry-policy.js',
  'scripts/predecessor-progress-constants.js',
  'scripts/predecessor-progress-binding.js',
  'scripts/predecessor-progress-retention.js',
  'scripts/proof-authority.js',
  'scripts/release-proof-obligations.js',
  'scripts/release-tail-evidence.js',
  'scripts/select-change-tests.js',
  'scripts/checks/daily-change-selection.js',
  'scripts/checks/changed-paths.js',
  'scripts/checks/proof-machinery.js',
  'scripts/checks/proof-machinery-execution-closure.js',
  'scripts/checks/proof-machinery-recovery.js',
  'scripts/checks/push-gate-change-proof.js',
  'scripts/checks/push-gate-effective-plan.js',
  'scripts/checks/change-selection-constants.js',
  'scripts/checks/change-selection-runtime-coverage.js',
]);

const CONFIG_ENV_KEYS = Object.freeze([
  'LAGRANGE_PLACEMENT',
  'LAGRANGE_LANE_JOBS_CAP',
  'LAGRANGE_RETRY_FAILED_ONCE',
  'LAGRANGE_PUSH_FULL_CORPUS',
  'LAGRANGE_TEST_MACHINE_FACTOR',
  'LAGRANGE_TEST_MAX_OLD_SPACE_MB',
  'TAP_TIMEOUT',
  'TAP_TIMEOUT_FLOOR',
  'NODE_OPTIONS',
  'CI',
  'GITHUB_ACTIONS',
]);

const PREDECESSOR_TREE_PREFIXES = Object.freeze(['package.json', 'scripts', 'src']);

const BINDING_MISMATCH_CHECKS = Object.freeze([
  ['candidateSha', PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_SHA_MISMATCH],
  ['candidateTree', PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_TREE_MISMATCH],
  ['baseSha', PREDECESSOR_PROGRESS_REFUSAL.BASE_SHA_MISMATCH],
  ['baseTree', PREDECESSOR_PROGRESS_REFUSAL.BASE_TREE_MISMATCH],
  ['planDigest', PREDECESSOR_PROGRESS_REFUSAL.PLAN_DIGEST_MISMATCH],
  ['predecessorDigest', PREDECESSOR_PROGRESS_REFUSAL.PREDECESSOR_DIGEST_MISMATCH],
  ['executorClosureDigest', PREDECESSOR_PROGRESS_REFUSAL.EXECUTOR_CLOSURE_MISMATCH],
  ['validatorClosureDigest', PREDECESSOR_PROGRESS_REFUSAL.VALIDATOR_CLOSURE_MISMATCH],
  ['laneAndInvocationDigest', PREDECESSOR_PROGRESS_REFUSAL.LANE_INVOCATION_MISMATCH],
  ['lockfileDigest', PREDECESSOR_PROGRESS_REFUSAL.LOCKFILE_MISMATCH],
  ['configurationDigest', PREDECESSOR_PROGRESS_REFUSAL.CONFIGURATION_MISMATCH],
  ['datasetDigest', PREDECESSOR_PROGRESS_REFUSAL.DATASET_MISMATCH],
  ['preparedInputsDigest', PREDECESSOR_PROGRESS_REFUSAL.PREPARED_INPUTS_MISMATCH],
]);

const NULLABLE_BINDING_FIELDS = Object.freeze({datasetDigest: true});

export function sha256(content) {
  return createHash(DIGEST_ALGORITHM).update(content).digest(DIGEST_ENCODING);
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return jsonStringify(value);
  if (Array.isArray(value)) return `[${arrayJoin(arrayMap(value, canonicalJson), COMMA)}]`;
  const keys = arraySort([...objectKeys(value)]);
  const entries = arrayMap(keys, (key) => `${jsonStringify(key)}:${canonicalJson(value[key])}`);
  return `{${arrayJoin(entries, COMMA)}}`;
}

export function digestValue(value) {
  return sha256(canonicalJson(value));
}

export function fileDigestOrNull(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) return null;
  return sha256(fs.readFileSync(filePath));
}

function gitRun(checkoutRoot, args, git) {
  return git(args, {cwd: checkoutRoot, encoding: UTF8, env: gitProcessEnvironment()});
}

function gitTreeSha(checkoutRoot, revision, git) {
  if (typeof revision !== 'string' || revision.length === 0) return null;
  const result = gitRun(checkoutRoot, [REV_PARSE, `${revision}${TREE_SUFFIX}`], git);
  return result?.status === EXIT_SUCCESS ? stringTrim(String(result.stdout ?? EMPTY)) : null;
}

function gitTreePrefixDigest(checkoutRoot, revision, paths, git) {
  if (typeof revision !== 'string' || revision.length === 0) return null;
  const result = gitRun(
    checkoutRoot, [...LS_TREE_ARGS, revision, PATHSPEC_SEPARATOR, ...paths], git,
  );
  if (result?.status !== EXIT_SUCCESS) return null;
  const records = arrayFilter(stringSplit(String(result.stdout ?? EMPTY), NUL), Boolean);
  return sha256(arrayJoin(arraySort(records), NEWLINE));
}

function closureDigestForPaths(checkoutRoot, baseSha, candidateSha, paths, git) {
  const entries = {};
  for (let index = 0; index < paths.length; index += 1) {
    const rel = paths[index];
    entries[rel] = {worktreeDigest: fileDigestOrNull(path.join(checkoutRoot, rel))};
  }
  const baseTreeDigest = gitTreePrefixDigest(checkoutRoot, baseSha, paths, git);
  const candidateTreeDigest = gitTreePrefixDigest(checkoutRoot, candidateSha, paths, git);
  return digestValue({baseTreeDigest, candidateTreeDigest, entries});
}

function fileMapDigest(checkoutRoot, relativePaths) {
  const digests = {};
  for (let index = 0; index < relativePaths.length; index += 1) {
    const rel = relativePaths[index];
    digests[rel] = fileDigestOrNull(path.join(checkoutRoot, rel));
  }
  return digestValue(digests);
}

function configurationSnapshot(checkoutRoot, env) {
  const selectedEnv = {};
  for (let index = 0; index < CONFIG_ENV_KEYS.length; index += 1) {
    const key = CONFIG_ENV_KEYS[index];
    selectedEnv[key] = env[key] ?? null;
  }
  return {
    envelope: describeEnvelope(checkoutRoot, env),
    env: selectedEnv,
    taprcDigest: fileDigestOrNull(path.join(checkoutRoot, TAPRC_PATH)),
  };
}

function laneAndInvocationDigest(checkoutRoot, planned, lanePlan, env) {
  const normalizedLanes = Array.isArray(lanePlan) ?
    arrayMap(lanePlan, (lane) => ({
      lane: lane.resourceClass ?? lane.lane ?? null,
      jobs: lane.jobs ?? null,
      files: arraySort([...(lane.files ?? [])]),
    })) :
    arraySort([...planned]);
  return digestValue({
    lanes: normalizedLanes,
    taprcDigest: fileDigestOrNull(path.join(checkoutRoot, TAPRC_PATH)),
    retryMode: env.LAGRANGE_RETRY_FAILED_ONCE ?? null,
    jobsCap: env.LAGRANGE_LANE_JOBS_CAP ?? null,
    placement: env.LAGRANGE_PLACEMENT ?? null,
  });
}

export function computePredecessorPlanDigest({
  planned = [], retained = [], liveChecks = [], route = DEFAULT_ROUTE,
}) {
  return digestValue({
    planned: arraySort([...new Set(planned)]),
    retained: arraySort([...new Set(retained)]),
    liveChecks: arraySort([...new Set(liveChecks)]),
    route,
  });
}

export function buildPredecessorProgressBinding({
  checkoutRoot,
  baseSha,
  candidateSha,
  baseTree = null,
  candidateTree = null,
  planDigest = null,
  planned = [],
  retained = [],
  liveChecks = [],
  route = DEFAULT_ROUTE,
  predecessorDigest = null,
  lanePlan = null,
  env = process.env,
  git = spawnGit,
  policy = null,
}) {
  const resolvedBaseTree = baseTree ?? gitTreeSha(checkoutRoot, baseSha, git);
  const resolvedCandidateTree = candidateTree ?? gitTreeSha(checkoutRoot, candidateSha, git);
  const resolvedPlanDigest = planDigest ??
    computePredecessorPlanDigest({planned, retained, liveChecks, route});
  const resolvedPredecessorDigest = predecessorDigest ??
    gitTreePrefixDigest(checkoutRoot, baseSha, [...PREDECESSOR_TREE_PREFIXES], git);
  const binding = {
    schema: PREDECESSOR_PROGRESS_SCHEMA,
    baseSha: baseSha ?? null,
    baseTree: resolvedBaseTree,
    candidateSha: candidateSha ?? null,
    candidateTree: resolvedCandidateTree,
    planDigest: resolvedPlanDigest,
    predecessorDigest: resolvedPredecessorDigest,
    executorClosureDigest: closureDigestForPaths(
      checkoutRoot, baseSha, candidateSha, [...EXECUTOR_CLOSURE_PATHS, LAB_DIR_PATH], git,
    ),
    validatorClosureDigest: closureDigestForPaths(
      checkoutRoot, baseSha, candidateSha, [...VALIDATOR_CLOSURE_PATHS], git,
    ),
    laneAndInvocationDigest: laneAndInvocationDigest(checkoutRoot, planned, lanePlan, env),
    lockfileDigest: digestValue({
      version: LOCKFILE_DIGEST_VERSION,
      files: fileMapDigest(checkoutRoot, LOCKFILE_PATHS),
    }),
    runtime: {node: process.version, platform: process.platform, arch: process.arch},
    configurationDigest: digestValue(configurationSnapshot(checkoutRoot, env)),
    datasetDigest: fileDigestOrNull(path.join(checkoutRoot, MOVIELENS_DATA_RELATIVE_PATH)),
    preparedInputsDigest: fileMapDigest(checkoutRoot, PREPARED_INPUT_PATHS),
    policy: policy ?? {
      schema: PREDECESSOR_PROGRESS_SCHEMA,
      retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
      automaticRerunMaxFiles: AUTOMATIC_RERUN_MAX_FILES,
      ttlMs: PREDECESSOR_PROGRESS_TTL_MS,
    },
  };
  return {binding, bindingDigest: digestValue(binding)};
}

export function firstBindingMismatch(actual, expected) {
  if (!actual || typeof actual !== 'object') {
    return PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_STATE;
  }
  for (let index = 0; index < BINDING_MISMATCH_CHECKS.length; index += 1) {
    const [field, code] = BINDING_MISMATCH_CHECKS[index];
    const allowNull = NULLABLE_BINDING_FIELDS[field] === true;
    const validActual = allowNull ?
      (actual[field] === null || (typeof actual[field] === 'string' && actual[field].length > 0)) :
      (typeof actual[field] === 'string' && actual[field].length > 0);
    if (!validActual || actual[field] !== expected[field]) return code;
  }
  if (canonicalJson(actual.runtime) !== canonicalJson(expected.runtime)) {
    return PREDECESSOR_PROGRESS_REFUSAL.RUNTIME_MISMATCH;
  }
  if (canonicalJson(actual.policy) !== canonicalJson(expected.policy)) {
    return PREDECESSOR_PROGRESS_REFUSAL.POLICY_MISMATCH;
  }
  return NO_MISMATCH;
}

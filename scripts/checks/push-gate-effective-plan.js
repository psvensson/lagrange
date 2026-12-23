// Side-effect-free machine-readable effective planner for the push gate.
//
// Resolves the real range, refusals, candidate/predecessor/retained union,
// placement closure eligibility, live checks, static and manifest command IDs,
// reasons, execution route, lane estimates, and deterministic `planDigest`
// without mutating any checkout, scope, report, or retention state.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  changedRecords,
  committedChangedRecords,
  declaredWorkspaceInjections,
  isWorkspaceInjection,
} from './changed-paths.js';
import {
  PACKAGE_LOCKFILE_PATH,
  PACKAGE_MANIFEST_PATH,
  PROOF_MODE,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  SELECTION_REFUSED,
} from './change-selection-constants.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  predecessorExecutionClosureIdentical,
  proofMachineryChanges,
  selectPredecessorProof,
} from './proof-machinery.js';
import {REQUIRES_DOCKER} from './test-resource-classification-constants.js';
import {deriveTestRequirements} from './test-resource-classification-requirements.js';
import {
  DOCKER_UNAVAILABLE_REASON,
  FLEET_REFUSAL_CODE,
  isFleetOnlyMode,
} from '../lab/fleet-policy.js';
import {
  DEFAULT_REMOTE_SETUP_MS,
  classifyFleetFileCosts,
  classifyProjectedFleetNodes,
  needsTimingController,
  planFleetShards,
  selectPreferredWorker,
  summarizeProjectedFleetShards,
} from '../lab/placement-batches.js';
import {statePath} from '../lab/state.js';
import {wholeCorpusFiles} from '../plan-test-lane.js';
import {
  estimateFileCosts,
  laneJobsCap,
  lastResultsRoots,
  planClassifiedTestFiles,
} from '../run-classified-test-files.js';
import {
  planTestPaths,
  releaseProofSatisfiesRefusal,
} from '../select-change-tests.js';
import {describeCheckout} from '../test-execution-report.js';
import {
  EFFECTIVE_PLAN_SCHEMA,
  EXECUTION_ROUTE as BASE_EXECUTION_ROUTE,
  PREDECESSOR_PROGRESS_CONSUME_ENABLED,
} from '../predecessor-progress-constants.js';

const EXECUTION_ROUTE = Object.freeze({
  ...BASE_EXECUTION_ROUTE,
  PREDECESSOR_FLEET_BASE: 'predecessor-fleet-base',
});

export {EFFECTIVE_PLAN_SCHEMA, EXECUTION_ROUTE};

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const jsonParse = JSON.parse.bind(JSON);
const jsonStringify = JSON.stringify.bind(JSON);
const mathMax = Math.max;
const mathRound = Math.round;
const objectKeys = Object.keys;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringReplace = Function.call.bind(String.prototype.replace);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const EMPTY = '';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const REV_PARSE = 'rev-parse';
const VERIFY_FLAG = '--verify';
const QUIET_FLAG = '--quiet';
const TREE_SUFFIX = '^{tree}';
const COMMIT_SUFFIX = '^{commit}';
const DEFAULT_HEAD = 'HEAD';
const NUL = '\0';
const STATUS_PORCELAIN_ARGS = Object.freeze([
  'status', '--porcelain', '--untracked-files=normal', '-z',
]);
const PORCELAIN_STATUS_LEN = 2;
const PORCELAIN_PATH_OFFSET = 3;
const RENAMED_CODE = 'R';
const COPIED_CODE = 'C';
const COMMITTED_FLAG = '--committed';
const HEAD_FLAG = '--head';
const DASH_PREFIX = '-';
const EQUALS_SIGN = '=';
const COMMITTED_FLAG_EQUALS = `${COMMITTED_FLAG}${EQUALS_SIGN}`;
const HEAD_FLAG_EQUALS = `${HEAD_FLAG}${EQUALS_SIGN}`;
const COMMITTED_BOOLEAN_ERROR =
  'error: boolean flag does not take a value: --committed';
const DUPLICATE_COMMITTED_ERROR = 'error: duplicate option --committed';
const DUPLICATE_HEAD_ERROR = 'error: duplicate option --head';
const MISSING_HEAD_ERROR =
  'error: missing value for --head (expected a non-empty value not starting with "-")';
const TOOL_PSQL = 'psql';
const TOOL_JAVA = 'java';
const MANIFEST_MODEL_CONTRACTS = 'model-contracts';
const POSTPUSH_MANIFEST_PATH = 'test/manifests/project-hardening-proof-postpush-manifest.json';
const LIVE_CHECK_MOVIELENS = 'movielens-3node';
const REASON_PREDECESSOR_SELECTED = 'predecessor-selected';
const REASON_PREDECESSOR_RETAINED = 'predecessor-retained';
const REASON_FULL_CORPUS = 'full-corpus';
const COMMA = ',';
const PLACEMENT_REASON_UNAVAILABLE = 'placed-runner-unavailable';
const PLACEMENT_REASON_IDENTICAL = 'execution-closure-identical';
const PLACEMENT_REASON_DIRTY = 'checkout-not-clean';
const RELEASE_RECEIPT_REQUIRED_MSG = 'Release proof receipt is required for this change';
const CODE_PREDECESSOR_REFUSED = 'PREDECESSOR_REFUSED';
const CODE_MANIFEST_UNREADABLE = 'MANIFEST_UNREADABLE';
const CODE_FLEET_CAPABILITY_REFUSED = FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE;
const TIMING_CONTROLLER_CAPABILITY = 'controller-timing';
const TIMING_UNAVAILABLE_REASON = `unmet capability: ${TIMING_CONTROLLER_CAPABILITY}`;
const UNKNOWN_ESTIMATION_FAILURE = 'unknown estimation failure';
const NO_ESTIMATION_ERROR = null;
const NO_PLACEMENT_REASON = null;
const NO_BLOCKER = null;

const DUPLICATION_CONTRACT_PATTERN =
  /^scripts\/(?:check-duplication|metric-check-helpers|metric-report-(?:inputs|constants|provenance)|metric-cycle-input-facts|checks\/(?:run-static-audits|proof-obligations-registry))\.js$/u;

function sha256(content) {
  return createHash(DIGEST_ALGORITHM).update(content).digest(DIGEST_ENCODING);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return jsonStringify(value);
  if (Array.isArray(value)) return `[${arrayJoin(arrayMap(value, canonicalJson), COMMA)}]`;
  const keys = arraySort([...objectKeys(value)]);
  const entries = arrayMap(keys, (key) => `${jsonStringify(key)}:${canonicalJson(value[key])}`);
  return `{${arrayJoin(entries, COMMA)}}`;
}

function gitTreeOf(root, revision, git) {
  if (typeof revision !== 'string' || revision.length === 0) return null;
  const result = git([REV_PARSE, `${revision}${TREE_SUFFIX}`], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  });
  return result?.status === EXIT_SUCCESS ? stringTrim(String(result.stdout ?? EMPTY)) : null;
}

function gitCommitOf(root, revision, git) {
  if (typeof revision !== 'string' || revision.length === 0) return null;
  const result = git([REV_PARSE, VERIFY_FLAG, QUIET_FLAG, `${revision}${COMMIT_SUFFIX}`], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  });
  return result?.status === EXIT_SUCCESS ? stringTrim(String(result.stdout ?? EMPTY)) : null;
}

function parsePorcelainDirtyPaths(stdout) {
  const entries = arrayFilter(
    stringSplit(String(stdout ?? EMPTY), NUL),
    (item) => item.length > 0,
  );
  const paths = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const statusCode = entry.slice(0, PORCELAIN_STATUS_LEN);
    const candidate = stringReplace(entry.slice(PORCELAIN_PATH_OFFSET), /\/+$/u, EMPTY);
    if (candidate.length > 0) paths.push(candidate);
    if (stringIncludes(statusCode, RENAMED_CODE) || stringIncludes(statusCode, COPIED_CODE)) {
      const rawOldPath = entries[index + 1];
      const oldPath = rawOldPath ? stringReplace(rawOldPath, /\/+$/u, EMPTY) : EMPTY;
      if (oldPath) paths.push(oldPath);
      index += 1;
    }
  }
  return paths;
}

function isWorkingTreeClean(root, env, git) {
  const status = git([...STATUS_PORCELAIN_ARGS], {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  });
  if (status?.status !== EXIT_SUCCESS) return false;
  const injections = declaredWorkspaceInjections(env);
  const dirty = arrayFilter(
    parsePorcelainDirtyPaths(status.stdout),
    (candidate) => !isWorkspaceInjection(candidate, injections),
  );
  return dirty.length === 0;
}

export function describeStrictCheckout(
  root,
  {head = null, env = process.env, git = spawnGit} = {},
) {
  const currentHead = gitCommitOf(root, DEFAULT_HEAD, git);
  const resolvedHead = head ? gitCommitOf(root, head, git) : currentHead;
  if (!resolvedHead) return {head: null, tree: null, clean: false, root: null};
  const tree = gitTreeOf(root, resolvedHead, git);
  const clean = resolvedHead === currentHead && isWorkingTreeClean(root, env, git);
  return {head: resolvedHead, tree, clean, root};
}

function parseHeadOption(argv, index, token) {
  const inline = stringStartsWith(token, HEAD_FLAG_EQUALS);
  const value = inline ? token.slice(HEAD_FLAG_EQUALS.length) : argv[index + 1];
  if (typeof value !== 'string' || stringTrim(value).length === 0 ||
      stringStartsWith(value, DASH_PREFIX)) {
    return {ok: false, error: MISSING_HEAD_ERROR};
  }
  return {ok: true, value, nextIndex: inline ? index : index + 1};
}

export function extractCommittedCliArgs(argv = []) {
  let committed = false;
  let head = null;
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === COMMITTED_FLAG) {
      if (committed) return {ok: false, error: DUPLICATE_COMMITTED_ERROR};
      committed = true;
    } else if (typeof token === 'string' && stringStartsWith(token, COMMITTED_FLAG_EQUALS)) {
      return {ok: false, error: COMMITTED_BOOLEAN_ERROR};
    } else if (token === HEAD_FLAG ||
        (typeof token === 'string' && stringStartsWith(token, HEAD_FLAG_EQUALS))) {
      if (head !== null) return {ok: false, error: DUPLICATE_HEAD_ERROR};
      const parsed = parseHeadOption(argv, index, token);
      if (!parsed.ok) return parsed;
      head = parsed.value;
      index = parsed.nextIndex;
    } else {
      rest.push(token);
    }
  }
  return {ok: true, committed, head, rest};
}

export function resolveEffectiveChangedRecords({
  root, base = null, head = null, committed = false,
}) {
  if (committed === true || (typeof head === 'string' && head.length > 0)) {
    return committedChangedRecords({root, base, head: head || DEFAULT_HEAD});
  }
  return changedRecords({root, base});
}

export function isDuplicationRequired(fullCorpus, changedPaths = []) {
  if (fullCorpus) return true;
  if (arrayIncludes(changedPaths, PACKAGE_MANIFEST_PATH) ||
      arrayIncludes(changedPaths, PACKAGE_LOCKFILE_PATH)) {
    return true;
  }
  for (let index = 0; index < changedPaths.length; index += 1) {
    if (regExpTest(DUPLICATION_CONTRACT_PATTERN, changedPaths[index])) return true;
  }
  return false;
}

export function readManifestCommandIds(root) {
  const manifestFile = path.join(root, POSTPUSH_MANIFEST_PATH);
  if (!fs.existsSync(manifestFile)) return {ok: true, commandIds: []};
  try {
    const manifest = jsonParse(fs.readFileSync(manifestFile, UTF8));
    const commands = Array.isArray(manifest?.commands) ? manifest.commands : [];
    return {
      ok: true,
      commandIds: arrayFilter(arrayMap(commands, (command) => command?.id), Boolean),
    };
  } catch (error) {
    return {ok: false, error: `unreadable manifest ${POSTPUSH_MANIFEST_PATH}: ${error.message}`,
      commandIds: []};
  }
}

function candidateTestsOf(plan) {
  return Array.isArray(plan?.tests) ? arraySort([...new Set(planTestPaths(plan))]) : [];
}

function buildReasonsByFile({plan, predecessorTests, retainedTests, fullCorpusExtra}) {
  const byFile = new Map();
  const add = (file, reason) => {
    if (!byFile.has(file)) byFile.set(file, new Set());
    byFile.get(file).add(reason);
  };
  const entries = Array.isArray(plan?.tests) ? plan.tests : [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const reasons = Array.isArray(entry?.reasons) ? entry.reasons : [];
    for (let r = 0; r < reasons.length; r += 1) add(entry.path, reasons[r]);
  }
  for (let index = 0; index < predecessorTests.length; index += 1) {
    add(predecessorTests[index], REASON_PREDECESSOR_SELECTED);
  }
  for (let index = 0; index < retainedTests.length; index += 1) {
    add(retainedTests[index], REASON_PREDECESSOR_RETAINED);
  }
  for (let index = 0; index < fullCorpusExtra.length; index += 1) {
    add(fullCorpusExtra[index], REASON_FULL_CORPUS);
  }
  const result = {};
  const sortedFiles = arraySort([...byFile.keys()]);
  for (let index = 0; index < sortedFiles.length; index += 1) {
    const file = sortedFiles[index];
    result[file] = arraySort([...byFile.get(file)]);
  }
  return result;
}

function defaultEstimateLanes(root, files, env = process.env) {
  if (files.length === 0) {
    return {ok: true, lanes: [], totalEstimatedMs: 0, unknownCount: 0};
  }
  // Lane membership does not need the runner's timing-based dispatch order.
  const lanePlan = planClassifiedTestFiles(root, files, []);
  const resultsRoots = lastResultsRoots(root);
  const cap = laneJobsCap(env);
  const unmeasuredFiles = new Set();
  const costs = estimateFileCosts(lanePlan, resultsRoots, cap, (file) => unmeasuredFiles.add(file));
  const costByFile = new Map();
  for (let index = 0; index < costs.length; index += 1) {
    costByFile.set(costs[index].file, costs[index]);
  }
  const lanes = [];
  let totalEstimatedMs = 0;
  let totalUnknown = 0;
  for (let laneIndex = 0; laneIndex < lanePlan.length; laneIndex += 1) {
    const lane = lanePlan[laneIndex];
    let laneSumMs = 0;
    let slowestFileMs = 0;
    let laneUnknown = 0;
    let jobs = 1;
    for (let index = 0; index < lane.files.length; index += 1) {
      const file = lane.files[index];
      const entry = costByFile.get(file);
      jobs = entry.jobs;
      laneSumMs += entry.ms;
      slowestFileMs = mathMax(slowestFileMs, entry.ms);
      if (unmeasuredFiles.has(file)) laneUnknown += 1;
    }
    const estimatedMs = mathMax(slowestFileMs, mathRound(laneSumMs / jobs));
    totalEstimatedMs += estimatedMs;
    totalUnknown += laneUnknown;
    lanes.push({
      lane: lane.resourceClass,
      jobs,
      fileCount: lane.files.length,
      estimatedMs,
      unknownCount: laneUnknown,
    });
  }
  return {ok: true, lanes, totalEstimatedMs, unknownCount: totalUnknown};
}

function resolvePredecessorPlacement({predecessor, checkout, root, git, closureCheck}) {
  if (predecessor.hasPlacedRunner !== true) {
    return {placementEligible: false, placementReason: PLACEMENT_REASON_UNAVAILABLE};
  } else if (checkout.clean !== true) {
    return {placementEligible: false, placementReason: PLACEMENT_REASON_DIRTY};
  } else {
    const closure = closureCheck({
      directory: predecessor.directory,
      root,
      base: predecessor.base,
      sha: checkout.head,
      git,
    });
    return {
      placementEligible: closure.identical === true,
      placementReason: closure.identical ? PLACEMENT_REASON_IDENTICAL : closure.reason,
    };
  }
}

function emptyPredecessorState({active, base = null, supportsProgressPersistence = false,
  retainedTests = [], outstandingDeleted = [], blocked = NO_BLOCKER}) {
  return {
    active,
    base,
    supportsProgressPersistence,
    placementEligible: false,
    placementReason: NO_PLACEMENT_REASON,
    selectedCount: 0,
    predecessorTests: [],
    retainedTests,
    outstandingDeleted,
    unionTests: [],
    runLiveE2e: false,
    blocked,
  };
}

function evaluatePredecessorState({
  root, checkout, machineryChanges, predecessor, predecessorProblem, candidateTests,
  git, closureCheck,
}) {
  if (machineryChanges.length === 0) {
    return emptyPredecessorState({active: false});
  } else if (predecessorProblem) {
    return emptyPredecessorState({active: true, blocked: predecessorProblem});
  } else {
    const selected = selectPredecessorProof({predecessor, candidateTests});
    const retainedTests = arraySort([...(predecessor?.retained?.required ?? [])]);
    const outstandingDeleted = arraySort([...(predecessor?.retained?.outstanding ?? [])]);
    if (!selected.ready) {
      return emptyPredecessorState({
        active: true,
        base: predecessor?.base ?? null,
        supportsProgressPersistence: predecessor?.hasProgressSupport === true,
        retainedTests,
        outstandingDeleted,
        blocked: selected.blocked,
      });
    }
    const predecessorPlan = predecessor.plan();
    const predecessorTests = arraySort([...new Set(predecessor.planTestPaths(predecessorPlan))]);
    const placement = resolvePredecessorPlacement({
      predecessor, checkout, root, git, closureCheck,
    });
    return {
      active: true,
      base: predecessor.base,
      supportsProgressPersistence: predecessor.hasProgressSupport === true,
      placementEligible: placement.placementEligible,
      placementReason: placement.placementReason,
      selectedCount: selected.ownCount,
      predecessorTests,
      retainedTests,
      outstandingDeleted,
      unionTests: selected.tests,
      runLiveE2e: selected.runLiveE2e === true,
      blocked: NO_BLOCKER,
    };
  }
}

function resolveRoute({ok, inert, fullCorpus, predecessorState, fleetOnly}) {
  if (!ok) return EXECUTION_ROUTE.REFUSED;
  if (predecessorState.active) {
    if (fullCorpus) return EXECUTION_ROUTE.PREDECESSOR_PLUS_FULL_CORPUS;
    if (predecessorState.placementEligible) return EXECUTION_ROUTE.PREDECESSOR_PLACED;
    return fleetOnly ?
      EXECUTION_ROUTE.PREDECESSOR_FLEET_BASE : EXECUTION_ROUTE.PREDECESSOR_LOCAL;
  }
  if (fullCorpus) return EXECUTION_ROUTE.FULL_CORPUS;
  if (inert) return EXECUTION_ROUTE.INERT;
  return EXECUTION_ROUTE.CONE;
}

function resolveReleaseProofRefusals({plan, headSha, releaseProofCheck}) {
  const refusals = [...(plan?.refusals ?? [])];
  let refusalCode = plan?.refusalCode ?? null;
  const releaseRequired = refusalCode === REFUSAL_RELEASE_PROOF_REQUIRED;
  const releaseSatisfied = releaseRequired && releaseProofCheck(plan, {sha: headSha});
  if (releaseRequired && !releaseSatisfied) {
    refusals.push(RELEASE_RECEIPT_REQUIRED_MSG);
  } else if (releaseSatisfied) {
    refusalCode = null;
    refusals.length = 0;
  }
  return {refusals, refusalCode, releaseSatisfied};
}

function computeLaneEstimates({root, effectiveTests, env, estimateLanes}) {
  const empty = {
    advisory: true,
    unavailableReason: NO_ESTIMATION_ERROR,
    lanes: [],
    totalEstimatedMs: 0,
    unknownCount: 0,
  };
  if (effectiveTests.length === 0) return {laneEstimates: empty, warning: NO_ESTIMATION_ERROR};
  try {
    const estimated = estimateLanes(root, effectiveTests, env);
    if (estimated?.ok === false) {
      const reason = `lane-estimation-unavailable: ${estimated.reason ?? UNKNOWN_ESTIMATION_FAILURE}`;
      return {laneEstimates: {...empty, unavailableReason: reason}, warning: reason};
    }
    return {
      laneEstimates: {
        advisory: true,
        unavailableReason: NO_ESTIMATION_ERROR,
        lanes: estimated.lanes,
        totalEstimatedMs: estimated.totalEstimatedMs,
        unknownCount: estimated.unknownCount ?? 0,
      },
      warning: NO_ESTIMATION_ERROR,
    };
  } catch (error) {
    const reason = `lane-estimation-unavailable: ${error.message}`;
    return {laneEstimates: {...empty, unavailableReason: reason}, warning: reason};
  }
}

function buildPlanDigest(corePayload) {
  const {base, baseTree, head, headTree, clean} = corePayload.range;
  return sha256(canonicalJson({
    schema: corePayload.schema,
    ok: corePayload.ok,
    range: {base, baseTree, head, headTree, clean},
    mode: corePayload.mode,
    route: corePayload.route,
    refusalCode: corePayload.refusalCode,
    refusals: corePayload.refusals,
    predecessor: {
      active: corePayload.predecessor.active,
      base: corePayload.predecessor.base,
      retainedTests: corePayload.predecessor.retainedTests,
      outstandingDeleted: corePayload.predecessor.outstandingDeleted,
    },
    effectiveTests: corePayload.tests.effective,
    liveChecks: corePayload.liveChecks,
    staticObligations: corePayload.staticObligations,
  }));
}

function loadLocalLabStateSync(labState) {
  if (labState && typeof labState === 'object') return labState;
  try {
    return jsonParse(fs.readFileSync(statePath(), UTF8));
  } catch {
    return {controller: {}, nodes: {}};
  }
}

function projectCommandRouting({projectedMachines, scarceHosts, liveChecks, staticObligations}) {
  const pick = (predicate, preferHighHeadroom = false) => {
    const chosen = selectPreferredWorker(
      arrayFilter(projectedMachines, predicate), {preferHighHeadroom, scarceHosts},
    );
    return chosen ? chosen.name : null;
  };
  const manifestCommands = {};
  for (const id of staticObligations.manifestCommandIds || []) {
    manifestCommands[id] = id === MANIFEST_MODEL_CONTRACTS ?
      pick((m) => m.capability?.tools?.[TOOL_JAVA] === true, true) : pick(() => true);
  }
  return {
    duplication: staticObligations.duplicationRequired ? pick(() => true) : null,
    [LIVE_CHECK_MOVIELENS]: arrayIncludes(liveChecks, LIVE_CHECK_MOVIELENS) ?
      pick((m) => m.capability?.tools?.[TOOL_PSQL] === true, true) : null,
    manifestCommands,
  };
}

function computeFleetHardCapabilityRefusals(root, effectiveTests) {
  if (!Array.isArray(effectiveTests) || effectiveTests.length === 0) return [];
  const derived = deriveTestRequirements(root, effectiveTests);
  const dockerFiles = [];
  const timingFiles = [];
  for (let index = 0; index < effectiveTests.length; index += 1) {
    const file = effectiveTests[index];
    const reqs = derived[file];
    if (reqs && Object.hasOwn(reqs, REQUIRES_DOCKER)) dockerFiles.push(file);
    if (needsTimingController(file)) timingFiles.push(file);
  }
  const refusals = [];
  if (dockerFiles.length > 0) {
    refusals.push({
      capability: REQUIRES_DOCKER,
      reason: DOCKER_UNAVAILABLE_REASON,
      files: arraySort(dockerFiles),
    });
  }
  if (timingFiles.length > 0) {
    refusals.push({
      capability: TIMING_CONTROLLER_CAPABILITY,
      reason: TIMING_UNAVAILABLE_REASON,
      files: arraySort(timingFiles),
    });
  }
  return refusals;
}

function buildFleetPlanProjection({
  root, effectiveTests, liveChecks, staticObligations, env, labState,
}) {
  const state = loadLocalLabStateSync(labState);
  const {eligibleWorkers, excludedWorkers, projectedMachines} =
    classifyProjectedFleetNodes(state, env);
  const costs = effectiveTests.length > 0 ?
    classifyFleetFileCosts(root, effectiveTests, {fallbackOnMissingManifests: true}) : [];
  const planned = costs.length > 0 ?
    planFleetShards(costs, projectedMachines, {
      setupMs: DEFAULT_REMOTE_SETUP_MS, dropIdle: false,
    }) :
    {shards: [], capabilityRefusals: [], outstanding: []};
  const {shardsByHost, projectedMakespanMs} = summarizeProjectedFleetShards(
    planned.shards, costs, projectedMachines, DEFAULT_REMOTE_SETUP_MS,
  );
  const scarceHosts = new Set(arrayMap(
    arrayFilter(Object.values(shardsByHost), (s) => s.scarceCount > 0),
    (s) => s.host,
  ));
  const commandRouting = projectCommandRouting({
    projectedMachines, scarceHosts, liveChecks, staticObligations,
  });
  return {
    advisory: true, eligibleWorkers, excludedWorkers, commandRouting, shardsByHost,
    projectedMakespanMs, capabilityRefusals: planned.capabilityRefusals,
    outstandingFiles: planned.outstanding,
  };
}

function computeEffectiveTestSelection({
  root, fullCorpus, decision, predecessorState, candidateTests, refusals, corpusFilesFn,
}) {
  const blocked = decision?.mode === PROOF_MODE.REFUSED || refusals.length > 0;
  const corpusTests = fullCorpus && !blocked ?
    arraySort([...new Set(corpusFilesFn(root))]) : [];
  if (blocked) return {corpusTests, effectiveTests: []};
  const baseTests = predecessorState.active ? predecessorState.unionTests : candidateTests;
  return {
    corpusTests,
    effectiveTests: arraySort([...new Set([...baseTests, ...corpusTests])]),
  };
}

function isPlanOk(decision, plan, releaseSatisfied, refusals) {
  if (decision?.mode === PROOF_MODE.REFUSED || refusals.length > 0) return false;
  return plan?.kind !== SELECTION_REFUSED || releaseSatisfied;
}

function resolveEffectivePlanFlags({
  plan, decision, fullCorpus, predecessorState, effectiveTests, refusals,
  releaseSatisfied, fleetOnly, changedPaths,
}) {
  const ok = isPlanOk(decision, plan, releaseSatisfied, refusals);
  const inert = ok && !fullCorpus && !predecessorState.active &&
    plan?.inert === true && effectiveTests.length === 0;
  const liveNeeded = plan?.runLiveE2e === true || predecessorState.runLiveE2e === true;
  const liveChecks = ok && !inert && liveNeeded ? [LIVE_CHECK_MOVIELENS] : [];
  const route = resolveRoute({ok, inert, fullCorpus, predecessorState, fleetOnly});
  const duplicationRequired = ok && isDuplicationRequired(fullCorpus, changedPaths);
  return {ok, inert, liveChecks, route, duplicationRequired};
}

function assembleEffectivePlanPayload({
  ok, range, baseTree, checkout, decision, route, inert, refusalCode, refusals,
  changedPaths, machineryChanges, predecessorState, candidateTests, corpusTests,
  effectiveTests, reasonsByFile, liveChecks, staticObligations, laneEstimates,
  advisoryWarnings,
}) {
  return {
    schema: EFFECTIVE_PLAN_SCHEMA, ok, exitCode: ok ? EXIT_SUCCESS : EXIT_FAILURE,
    range: {
      base: range?.base ?? null, baseTree, head: checkout.head ?? null,
      headTree: checkout.tree ?? null, clean: checkout.clean === true,
      source: range?.source ?? null,
    },
    mode: decision?.mode ?? null, route, inert, refusalCode, refusals,
    reasons: [...(decision?.reasons ?? [])], changedPaths, machineryChanges,
    predecessor: {
      active: predecessorState.active, base: predecessorState.base,
      supportsProgressPersistence: predecessorState.supportsProgressPersistence,
      progressConsumptionEnabled:
        PREDECESSOR_PROGRESS_CONSUME_ENABLED && predecessorState.supportsProgressPersistence,
      placementEligible: predecessorState.placementEligible,
      placementReason: predecessorState.placementReason,
      selectedCount: predecessorState.selectedCount,
      retainedTests: predecessorState.retainedTests,
      outstandingDeleted: predecessorState.outstandingDeleted,
      blocked: predecessorState.blocked,
    },
    tests: {
      candidate: candidateTests, predecessor: predecessorState.predecessorTests,
      retained: predecessorState.retainedTests, fullCorpus: corpusTests,
      effective: effectiveTests, reasonsByFile,
    },
    liveChecks, staticObligations, laneEstimates, advisoryWarnings,
  };
}

export function buildEffectivePushProofPlan({
  root, range, plan, decision, predecessor = null, predecessorProblem = null,
  head = null, committed = false, env = process.env, git = spawnGit,
  describeCheckoutFn = null, corpusFilesFn = wholeCorpusFiles,
  releaseProofCheck = releaseProofSatisfiesRefusal,
  closureCheck = predecessorExecutionClosureIdentical,
  estimateLanes = defaultEstimateLanes, labState = null,
}) {
  const resolvedHead = head ?? range?.head ?? null;
  const fleetOnly = isFleetOnlyMode(env);
  const strictCheckout = committed === true || head !== null || fleetOnly;
  const checkout = typeof describeCheckoutFn === 'function' ?
    describeCheckoutFn(root) :
    (strictCheckout ?
      describeStrictCheckout(root, {head: resolvedHead, env, git}) :
      describeCheckout(root));
  const baseTree = range?.base ? gitTreeOf(root, range.base, git) : null;
  const changedPaths = arraySort([...(plan?.changedPaths ?? [])]);
  const machineryChanges = proofMachineryChanges(changedPaths);
  const fullCorpus = decision?.mode === PROOF_MODE.FULL_CORPUS;
  const candidateTests = candidateTestsOf(plan);
  const release = resolveReleaseProofRefusals({plan, headSha: checkout.head, releaseProofCheck});
  const {refusals, releaseSatisfied} = release;
  let {refusalCode} = release;
  const predecessorState = evaluatePredecessorState({
    root, checkout, machineryChanges, predecessor, predecessorProblem,
    candidateTests, git, closureCheck,
  });
  if (predecessorState.blocked) {
    refusals.push(predecessorState.blocked);
    refusalCode = refusalCode ?? CODE_PREDECESSOR_REFUSED;
  }
  const manifestInfo = readManifestCommandIds(root);
  if (!manifestInfo.ok) {
    refusals.push(manifestInfo.error);
    refusalCode = refusalCode ?? CODE_MANIFEST_UNREADABLE;
  }
  const {corpusTests, effectiveTests} = computeEffectiveTestSelection({
    root, fullCorpus, decision, predecessorState, candidateTests, refusals, corpusFilesFn,
  });
  const hardCapabilityRefusals = fleetOnly && effectiveTests.length > 0 ?
    computeFleetHardCapabilityRefusals(root, effectiveTests) : [];
  for (let index = 0; index < hardCapabilityRefusals.length; index += 1) {
    const entry = hardCapabilityRefusals[index];
    refusals.push(
      `fleet capability refusal (${entry.capability}): ${entry.reason} ` +
      `[${arrayJoin(entry.files, COMMA)}]`,
    );
    refusalCode = refusalCode ?? CODE_FLEET_CAPABILITY_REFUSED;
  }
  const {laneEstimates, warning: laneWarning} = computeLaneEstimates({
    root, effectiveTests, env, estimateLanes,
  });
  const advisoryWarnings = laneWarning === NO_ESTIMATION_ERROR ? [] : [laneWarning];
  const {ok, inert, liveChecks, route, duplicationRequired} = resolveEffectivePlanFlags({
    plan, decision, fullCorpus, predecessorState, effectiveTests, refusals,
    releaseSatisfied, fleetOnly, changedPaths,
  });
  const reasonsByFile = ok ? buildReasonsByFile({
    plan, predecessorTests: predecessorState.predecessorTests,
    retainedTests: predecessorState.retainedTests, fullCorpusExtra: corpusTests,
  }) : {};
  const staticObligations = {
    duplicationRequired, manifestPath: POSTPUSH_MANIFEST_PATH,
    manifestCommandIds: manifestInfo.commandIds,
  };
  const corePayload = assembleEffectivePlanPayload({
    ok, range, baseTree, checkout, decision, route, inert, refusalCode, refusals,
    changedPaths, machineryChanges, predecessorState, candidateTests, corpusTests,
    effectiveTests, reasonsByFile, liveChecks, staticObligations, laneEstimates,
    advisoryWarnings,
  });
  const planDigest = buildPlanDigest(corePayload);
  const fleetPlan = fleetOnly && (ok || hardCapabilityRefusals.length > 0) ?
    buildFleetPlanProjection({
      root, effectiveTests, liveChecks, staticObligations, env, labState,
    }) : null;
  const committedMeta = committed === true ? {committed: true} : {};
  return fleetPlan ?
    {...corePayload, ...committedMeta, fleetPlan, planDigest} :
    {...corePayload, ...committedMeta, planDigest};
}

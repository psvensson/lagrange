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
  EXECUTION_ROUTE,
  PREDECESSOR_PROGRESS_CONSUME_ENABLED,
} from '../predecessor-progress-constants.js';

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
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const EMPTY = '';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';
const REV_PARSE = 'rev-parse';
const TREE_SUFFIX = '^{tree}';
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
const UNKNOWN_ESTIMATION_FAILURE = 'unknown estimation failure';
const NO_ESTIMATION_ERROR = null;
const NO_PLACEMENT_REASON = null;
const NO_BLOCKER = null;

const DUPLICATION_CONTRACT_PATTERN =
  /^scripts\/(?:check-duplication|metric-check-helpers|metric-report-(?:inputs|constants|provenance)|metric-cycle-input-facts|checks\/run-static-audits)\.js$/u;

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

function resolveRoute({ok, inert, fullCorpus, predecessorState}) {
  if (!ok) return EXECUTION_ROUTE.REFUSED;
  if (predecessorState.active) {
    if (fullCorpus) return EXECUTION_ROUTE.PREDECESSOR_PLUS_FULL_CORPUS;
    return predecessorState.placementEligible ?
      EXECUTION_ROUTE.PREDECESSOR_PLACED : EXECUTION_ROUTE.PREDECESSOR_LOCAL;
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
  return sha256(canonicalJson({
    schema: corePayload.schema,
    ok: corePayload.ok,
    range: corePayload.range,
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

/**
 * Compute the complete, side-effect-free machine-readable effective push-gate
 * plan. Refusals set `ok: false` and `exitCode: 1`.
 * @param {Object} input
 * @return {Object}
 */
export function buildEffectivePushProofPlan({
  root,
  range,
  plan,
  decision,
  predecessor = null,
  predecessorProblem = null,
  env = process.env,
  git = spawnGit,
  describeCheckoutFn = describeCheckout,
  corpusFilesFn = wholeCorpusFiles,
  releaseProofCheck = releaseProofSatisfiesRefusal,
  closureCheck = predecessorExecutionClosureIdentical,
  estimateLanes = defaultEstimateLanes,
}) {
  const checkout = describeCheckoutFn(root);
  const baseTree = range?.base ? gitTreeOf(root, range.base, git) : null;
  const changedPaths = arraySort([...(plan?.changedPaths ?? [])]);
  const machineryChanges = proofMachineryChanges(changedPaths);
  const fullCorpus = decision?.mode === PROOF_MODE.FULL_CORPUS;
  const candidateTests = candidateTestsOf(plan);
  const release = resolveReleaseProofRefusals({plan, headSha: checkout.head, releaseProofCheck});
  const {refusals, releaseSatisfied} = release;
  let {refusalCode} = release;

  const predecessorState = evaluatePredecessorState({
    root,
    checkout,
    machineryChanges,
    predecessor,
    predecessorProblem,
    candidateTests,
    git,
    closureCheck,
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

  const blocked = decision?.mode === PROOF_MODE.REFUSED || refusals.length > 0;
  const corpusTests = fullCorpus && !blocked ? arraySort([...new Set(corpusFilesFn(root))]) : [];
  const effectiveTests = blocked ?
    [] :
    arraySort([...new Set([
      ...(predecessorState.active ? predecessorState.unionTests : candidateTests),
      ...corpusTests,
    ])]);

  const {laneEstimates, warning: laneWarning} = computeLaneEstimates({
    root, effectiveTests, env, estimateLanes,
  });
  const advisoryWarnings = laneWarning === NO_ESTIMATION_ERROR ? [] : [laneWarning];

  const ok = decision?.mode !== PROOF_MODE.REFUSED &&
    (plan?.kind !== SELECTION_REFUSED || releaseSatisfied) &&
    refusals.length === 0;
  const inert = ok && !fullCorpus && !predecessorState.active &&
    plan?.inert === true && effectiveTests.length === 0;
  const runLiveE2e = ok && !inert &&
    (plan?.runLiveE2e === true || predecessorState.runLiveE2e === true);
  const liveChecks = runLiveE2e ? [LIVE_CHECK_MOVIELENS] : [];
  const route = resolveRoute({ok, inert, fullCorpus, predecessorState});
  const duplicationRequired = ok && isDuplicationRequired(fullCorpus, changedPaths);
  const reasonsByFile = ok ? buildReasonsByFile({
    plan,
    predecessorTests: predecessorState.predecessorTests,
    retainedTests: predecessorState.retainedTests,
    fullCorpusExtra: corpusTests,
  }) : {};

  const corePayload = {
    schema: EFFECTIVE_PLAN_SCHEMA,
    ok,
    exitCode: ok ? EXIT_SUCCESS : EXIT_FAILURE,
    range: {
      base: range?.base ?? null,
      baseTree,
      head: checkout.head ?? null,
      headTree: checkout.tree ?? null,
      clean: checkout.clean === true,
      source: range?.source ?? null,
    },
    mode: decision?.mode ?? null,
    route,
    inert,
    refusalCode,
    refusals,
    reasons: [...(decision?.reasons ?? [])],
    changedPaths,
    machineryChanges,
    predecessor: {
      active: predecessorState.active,
      base: predecessorState.base,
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
      candidate: candidateTests,
      predecessor: predecessorState.predecessorTests,
      retained: predecessorState.retainedTests,
      fullCorpus: corpusTests,
      effective: effectiveTests,
      reasonsByFile,
    },
    liveChecks,
    staticObligations: {
      duplicationRequired,
      manifestPath: POSTPUSH_MANIFEST_PATH,
      manifestCommandIds: manifestInfo.commandIds,
    },
    laneEstimates,
    advisoryWarnings,
  };
  return {...corePayload, planDigest: buildPlanDigest(corePayload)};
}

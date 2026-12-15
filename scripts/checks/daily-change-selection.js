// Tier 1 daily merge-gate test selector (owner policy 2026-12-04 15:20 CET).
//
// Selects the bounded daily verification set for daytime pushes and PRs:
//   1. Changed classified test files directly.
//   2. Direct 1-hop classified test importers from the sealed import graph
//      (plus 1-hop same-directory non-barrel parents within the owner
//      subsystem when direct count is 0), and transitive test-support helper
//      closures via helperImportClosure for test-support edits.
//   3. Named-file and spawned-script observers from the subsystem census.
//   4. The developer-smoke contract manifest (17 core contract tests).
//   5. The safety spine (the one loader, select-change-tests.js) for every
//      non-inert range; an inert range selects none.
//   6. The interaction witnesses of the changed source paths for every
//      non-inert range: each matching contract's witness
//      tests, and each touched coupled pair's named witness tests, all from
//      the registry owner (impact-contract-registry.js). The old
//      whole-subsystem join for a coupled pair stays out of Tier 1 and is
//      named in the plan explanation as owed to nightly or release. A registry
//      the owner reports problems for, or a witness no classified test backs,
//      throws; nothing is skipped.
//   7. Live local 3-node MovieLens E2E execution when any non-inert changed
//      path touches the live E2E dependency closure (run-movielens-3node-e2e.js
//      or src/index.js import closures), its static runtime/dataset/package
//      surfaces, or proof machinery; fails closed on missing/unsealed graph,
//      unclassifiable paths, or vanished non-test files.
//
// Tier 2 nightly and Tier 3 release cuts retain the full 2,941-test corpus and
// subsystem-wide release qualification via change-selection.js.

import fs from 'node:fs';
import path from 'node:path';

import {
  OBSERVATION_DRIFT_PROBLEM,
  observationDrift,
  observersOf,
} from './test-subsystem-classification.js';
import {
  OBSERVATION_KIND_FILE,
  SUBSYSTEM_MANIFEST_PATH,
} from './test-subsystem-classification-constants.js';
import {isTestCensusPath, derivePrimaryClasses} from './test-primary-classification.js';
import {PRIMARY_CLASS_CONVERGENCE_PROBE} from './test-primary-classification-constants.js';
import {
  helperImportClosure,
  isTestSupportPath,
  loadSealedImporters,
} from './helper-import-closure.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
import {
  contractsForChangedPath,
  evaluateCoupledPairGuards,
  expandContractTests,
  loadImpactContractRegistry,
} from './impact-contract-registry.js';
import {loadSafetySpine} from '../select-change-tests.js';
import {
  appendArrayValue,
  createOrderedStringMap,
  createOrderedStringSet,
  orderedStringMapGet,
  orderedStringMapHas,
  orderedStringMapKeys,
  orderedStringMapSet,
  orderedStringSetAdd,
  orderedStringSetHas,
  orderedStringSetValues,
  sortStrings,
} from './change-proof-string-collections.js';
import {
  CATEGORY_OWNED,
  HELPER_IMPORT_GRAPH_HINT,
  OBSERVATION_DRIFT_HINT,
  OBSERVATION_DRIFT_LIMIT,
  PACKAGE_LOCKFILE_PATH,
  PACKAGE_MANIFEST_PATH,
  REASON_CHANGED_TEST,
  REASON_COUPLED_WITNESS,
  REASON_HELPER_IMPORTER,
  REASON_IMPACT_WITNESS,
  REASON_OBSERVER,
  REASON_SAFETY_SPINE,
  REFUSAL_UNKNOWN_SCOPE,
  REFUSED_IMPORT_GRAPH_PROBLEM,
  REFUSED_UNCLASSIFIED_TEST_PROBLEM,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  proofMachineryChanges,
} from './change-selection-constants.js';

const UTF8 = 'utf8';
const TEST_SUFFIX = '.test.js';
const BARREL_BASENAME = 'index.js';
const AMBIGUITY_SEPARATOR = ', ';
const DRIFT_ELLIPSIS = ', ...';
const REASON_SEPARATOR = ': ';
const REASON_DIRECT_IMPORTER = 'direct-importer';
const REASON_DEVELOPER_SMOKE = 'developer-smoke';
const DEVELOPER_SMOKE_MANIFEST_PATH = 'test/manifests/developer-smoke-proof-manifest.json';
const IMPACT_REGISTRY_PROBLEM = 'impact contract registry is unusable';
const IMPACT_WITNESS_PROBLEM = 'impact witness is not a classified test';
const PROBLEM_SEPARATOR = '; ';
const SUBSYSTEM_PROOF_OWED = 'its subsystem-wide proof is owed to nightly or release';
const PATH_LIST_SEPARATOR = ', ';
const LIVE_E2E_REQUIRED_GRAPH_ENTRYPOINTS = Object.freeze([
  'examples/service-data-affinity/run-movielens-3node-e2e.js',
  'src/index.js',
]);
const LIVE_E2E_WORKER_ENTRYPOINTS = Object.freeze([
  'src/runtime/wasi-component-cell-worker.js',
  'src/runtime/wasi-component-derivation-worker.js',
  'src/threading/service-worker.js',
]);
const LIVE_E2E_ENTRYPOINTS = Object.freeze([
  ...LIVE_E2E_REQUIRED_GRAPH_ENTRYPOINTS,
  ...LIVE_E2E_WORKER_ENTRYPOINTS,
]);
const LIVE_E2E_STATIC_PREFIXES = Object.freeze([
  'examples/service-data-affinity/',
  'vendor/raft-rs-wasm/',
  'wit/',
  'data/examples/movielens-100k/',
]);
const LIVE_E2E_STATIC_FILES = Object.freeze([
  PACKAGE_MANIFEST_PATH,
  PACKAGE_LOCKFILE_PATH,
]);

const arraySlice = Function.call.bind(Array.prototype.slice);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arraySome = Function.call.bind(Array.prototype.some);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const objectKeys = Object.keys;
const objectHasOwn = Object.hasOwn;
const mapGet = Function.call.bind(Map.prototype.get);
const jsonParse = JSON.parse.bind(JSON);

function readJsonFile(root, relativePath) {
  return jsonParse(fs.readFileSync(path.join(root, relativePath), UTF8));
}

function addReason(planMap, testPath, reason) {
  if (!orderedStringMapHas(planMap, testPath)) {
    orderedStringMapSet(planMap, testPath, createOrderedStringSet());
  }
  orderedStringSetAdd(orderedStringMapGet(planMap, testPath), reason);
}

function hasPathInSet(collection, value) {
  if (!collection) return false;
  if (typeof collection.has === 'function') return collection.has(value);
  return Object.hasOwn(collection, value);
}

/**
 * Load the test files declared in test/manifests/developer-smoke-proof-manifest.json.
 * @param {string} root
 * @return {string[]}
 */
export function loadDeveloperSmokeTests(root) {
  const manifest = readJsonFile(root, DEVELOPER_SMOKE_MANIFEST_PATH);
  const tests = createOrderedStringSet();
  const commands = Array.isArray(manifest?.commands) ? manifest.commands : [];
  for (let cmdIndex = 0; cmdIndex < commands.length; cmdIndex += 1) {
    const argv = Array.isArray(commands[cmdIndex]?.argv) ? commands[cmdIndex].argv : [];
    for (let argIndex = 0; argIndex < argv.length; argIndex += 1) {
      const token = argv[argIndex];
      if (typeof token === 'string' && stringEndsWith(token, TEST_SUFFIX)) {
        orderedStringSetAdd(tests, token);
      }
    }
  }
  return sortStrings(orderedStringSetValues(tests));
}

function matchesOwnerSubsystem(testPath, classes, ownerSubsystem) {
  const testSubsystem = classes[testPath];
  if (!testSubsystem) return false;
  return ownerSubsystem === null || testSubsystem === ownerSubsystem;
}

function addDirectTestImporters(
  planMap, importers, targetPath, classes, ownerSubsystem, source,
  {requireOwnerSubsystem = false} = {},
) {
  const direct = importers[targetPath];
  if (!Array.isArray(direct)) return 0;
  let added = 0;
  for (let index = 0; index < direct.length; index += 1) {
    const candidate = direct[index];
    if (!isTestCensusPath(candidate)) continue;
    if (requireOwnerSubsystem) {
      if (!matchesOwnerSubsystem(candidate, classes, ownerSubsystem)) continue;
    } else if (!objectHasOwn(classes, candidate)) {
      continue;
    }
    addReason(planMap, candidate, `${REASON_DIRECT_IMPORTER}${REASON_SEPARATOR}${source}`);
    added += 1;
  }
  return added;
}

function addSameDirParentImporters(planMap, importers, changedPath, classes, ownerSubsystem) {
  if (path.posix.basename(changedPath) === BARREL_BASENAME) return;
  const direct = importers[changedPath];
  if (!Array.isArray(direct)) return;
  const targetDir = path.posix.dirname(changedPath);
  for (let index = 0; index < direct.length; index += 1) {
    const parent = direct[index];
    if (isTestCensusPath(parent)) continue;
    if (path.posix.dirname(parent) !== targetDir) continue;
    if (path.posix.basename(parent) === BARREL_BASENAME) continue;
    addDirectTestImporters(planMap, importers, parent, classes, ownerSubsystem, changedPath,
      {requireOwnerSubsystem: true});
  }
}

function addHelperImporters(planMap, importers, changedPath, classes) {
  const tests = helperImportClosure(importers, changedPath, classes);
  for (let index = 0; index < tests.length; index += 1) {
    addReason(planMap, tests[index],
      `${REASON_HELPER_IMPORTER}${REASON_SEPARATOR}${changedPath}`);
  }
}

function admitObserversForPath(planMap, observations, changedPath, classes) {
  const observers = observersOf(observations, changedPath, classes);
  let admitted = 0;
  for (let index = 0; index < observers.length; index += 1) {
    const entry = observers[index];
    // Tier 1 daily selection admits exact file/script observers; whole-tree
    // directory census scans belong to Tier 2 nightly and Tier 3 release.
    if (entry.kind !== OBSERVATION_KIND_FILE) {
      continue;
    }
    addReason(planMap, entry.test,
      `${REASON_OBSERVER}${REASON_SEPARATOR}${entry.kind}${REASON_SEPARATOR}${changedPath}`);
    admitted += 1;
  }
  return admitted;
}

function admitNonInertPath(state, changedPath) {
  const {planMap, subsystems, refusals, classes, vanished, importers} = state;
  if (isTestCensusPath(changedPath)) {
    if (hasPathInSet(vanished, changedPath)) return;
    if (!classes[changedPath]) {
      appendArrayValue(refusals, `${REFUSED_UNCLASSIFIED_TEST_PROBLEM}: ${changedPath}`);
      return;
    }
    addReason(planMap, changedPath, REASON_CHANGED_TEST);
    orderedStringSetAdd(subsystems, classes[changedPath]);
    return;
  }
  const verdict = categoryForPath(changedPath, classes);
  if (!verdict.category) {
    appendArrayValue(refusals, `${verdict.problem}: ${changedPath}`);
    return;
  }
  appendArrayValue(state.sourcePaths, changedPath);
  const ownerSubsystem = verdict.category === CATEGORY_OWNED ?
    verdict.subsystem :
    (subsystemForSourcePath(changedPath).subsystem || null);
  if (ownerSubsystem) orderedStringSetAdd(subsystems, ownerSubsystem);
  const directHits = addDirectTestImporters(
    planMap, importers, changedPath, classes, ownerSubsystem, changedPath);
  if (isTestSupportPath(changedPath)) {
    addHelperImporters(planMap, importers, changedPath, classes);
  } else if (directHits === 0) {
    addSameDirParentImporters(planMap, importers, changedPath, classes, ownerSubsystem);
  }
}

function noInteractionWitnesses() {
  return {witnessCount: 0, coupledPairs: [], explanation: []};
}

// The registry owner validates the whole registry (shape, live paths, pair
// coverage, witness classification); any problem or an unreadable registry
// refuses the selection with the owner's own wording.
function loadImpactRegistry(root) {
  const loaded = loadImpactContractRegistry(root);
  if (!loaded.registry || loaded.problems.length > 0) {
    throw new Error(`${IMPACT_REGISTRY_PROBLEM}: ${arrayJoin(loaded.problems, PROBLEM_SEPARATOR)}`);
  }
  return loaded.registry;
}

// What the owner's expansion drops silently: an exact witness the subsystem
// classification does not know, or a contract whose entries expand to nothing.
function requireClassifiedWitnesses(registry, classes, name, tests) {
  const entries = mapGet(registry.contractTests, name);
  for (let index = 0; index < entries.length; index += 1) {
    if (stringEndsWith(entries[index], TEST_SUFFIX) && !objectHasOwn(classes, entries[index])) {
      throw new Error(`${IMPACT_WITNESS_PROBLEM}: contract ${name}${REASON_SEPARATOR}${entries[index]}`);
    }
  }
  if (tests.size === 0) {
    throw new Error(`${IMPACT_WITNESS_PROBLEM}: contract ${name}${REASON_SEPARATOR}no classified test`);
  }
}

function addWitnessReasons(planMap, tests, reason) {
  for (const testPath of tests) addReason(planMap, testPath, reason);
}

function firedPairRecord(pair) {
  const changedPaths = createOrderedStringSet();
  const endpointIds = objectKeys(pair.matchedPaths);
  for (let index = 0; index < endpointIds.length; index += 1) {
    const matched = pair.matchedPaths[endpointIds[index]];
    for (let pathIndex = 0; pathIndex < matched.length; pathIndex += 1) {
      orderedStringSetAdd(changedPaths, matched[pathIndex]);
    }
  }
  const owedSubsystems = createOrderedStringSet();
  for (let index = 0; index < pair.oppositeOwnerSpecs.length; index += 1) {
    const opposite = subsystemForSourcePath(pair.oppositeOwnerSpecs[index]).subsystem;
    if (opposite) orderedStringSetAdd(owedSubsystems, opposite);
  }
  return {
    id: pair.id,
    changedPaths: sortStrings(orderedStringSetValues(changedPaths)),
    owedSubsystems: sortStrings(orderedStringSetValues(owedSubsystems)),
  };
}

function explainInteractionWitnesses(witnessCount, contractCount, coupledPairs) {
  const lines = [
    `interaction witnesses: ${witnessCount} tests ` +
      `(${contractCount} impact contracts, ${coupledPairs.length} coupled pairs fired)`,
  ];
  for (let index = 0; index < coupledPairs.length; index += 1) {
    const pair = coupledPairs[index];
    lines.push(`coupled pair ${pair.id} fired by ${arrayJoin(pair.changedPaths, PATH_LIST_SEPARATOR)}: ` +
      `its named witness tests are in the plan; ${SUBSYSTEM_PROOF_OWED}: ` +
      `${arrayJoin(pair.owedSubsystems, PATH_LIST_SEPARATOR)}`);
  }
  return lines;
}

// Unions the impact-contract witnesses and the touched coupled pairs' named
// witnesses of the changed source paths into the plan, all from the registry
// owner. The pair's opposite subsystem is NOT joined (Tier 1 is bounded); it
// is reported.
function addInteractionWitnesses(root, state) {
  const registry = loadImpactRegistry(root);
  const classified = objectKeys(state.classes);
  const contractIds = createOrderedStringSet();
  for (let index = 0; index < state.sourcePaths.length; index += 1) {
    const names = contractsForChangedPath(registry, state.sourcePaths[index]);
    for (let nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
      const name = names[nameIndex];
      if (orderedStringSetHas(contractIds, name)) continue;
      orderedStringSetAdd(contractIds, name);
      const tests = expandContractTests(registry, [name], classified);
      requireClassifiedWitnesses(registry, state.classes, name, tests);
      addWitnessReasons(state.planMap, tests, `${REASON_IMPACT_WITNESS}${REASON_SEPARATOR}${name}`);
    }
  }
  const evaluated = evaluateCoupledPairGuards(registry, state.sourcePaths);
  const coupledPairs = [];
  for (let index = 0; index < evaluated.touchedPairs.length; index += 1) {
    const pair = evaluated.touchedPairs[index];
    addWitnessReasons(state.planMap, pair.witnessTests,
      `${REASON_COUPLED_WITNESS}${REASON_SEPARATOR}${pair.id}`);
    appendArrayValue(coupledPairs, firedPairRecord(pair));
  }
  return {contractCount: orderedStringSetValues(contractIds).length, coupledPairs};
}

function countWitnessTests(tests) {
  let count = 0;
  for (let index = 0; index < tests.length; index += 1) {
    const reasons = tests[index].reasons;
    for (let reasonIndex = 0; reasonIndex < reasons.length; reasonIndex += 1) {
      if (stringStartsWith(reasons[reasonIndex], REASON_IMPACT_WITNESS) ||
          stringStartsWith(reasons[reasonIndex], REASON_COUPLED_WITNESS)) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

function dailyRefusal(changedPaths, refusals) {
  return {
    kind: SELECTION_REFUSED,
    inert: false,
    refusalCode: REFUSAL_UNKNOWN_SCOPE,
    refusals,
    changedPaths: [...changedPaths],
    subsystems: [],
    tests: [],
    directCount: 0,
    smokeCount: 0,
    spineCount: 0,
    selectedCount: 0,
    runLiveE2e: false,
    observedElsewhere: [],
    ...noInteractionWitnesses(),
  };
}

function partitionConvergenceProbes(planMap, root) {
  const {classes: primary} = derivePrimaryClasses(root);
  const tests = [];
  const observedElsewhere = [];
  const keys = sortStrings(orderedStringMapKeys(planMap));
  for (let index = 0; index < keys.length; index += 1) {
    const testPath = keys[index];
    const reasons = sortStrings(orderedStringSetValues(orderedStringMapGet(planMap, testPath)));
    const entry = {path: testPath, reasons};
    // A spine test is never left out, whatever its class (as the one
    // execution plan builder does): the spine is unconditional authority.
    if (primary[testPath] === PRIMARY_CLASS_CONVERGENCE_PROBE &&
        !arrayIncludes(reasons, REASON_SAFETY_SPINE)) {
      appendArrayValue(observedElsewhere, entry);
    } else {
      appendArrayValue(tests, entry);
    }
  }
  return {tests, observedElsewhere};
}

function checkObservationDrift(root, manifest, changedPaths) {
  const ignored = Object.create(null);
  for (let index = 0; index < changedPaths.length; index += 1) {
    ignored[changedPaths[index]] = true;
  }
  const drifted = observationDrift(root, manifest, {ignore: ignored});
  if (drifted.length === 0) return null;
  const shown = arrayJoin(arraySlice(drifted, 0, OBSERVATION_DRIFT_LIMIT), AMBIGUITY_SEPARATOR);
  const suffix = drifted.length > OBSERVATION_DRIFT_LIMIT ? DRIFT_ELLIPSIS : '';
  return `${OBSERVATION_DRIFT_PROBLEM}: ${shown}${suffix}${REASON_SEPARATOR} ` +
    `${OBSERVATION_DRIFT_HINT}`;
}

function collectDailyPaths(state, changedPaths) {
  let hasNonInert = false;
  for (let index = 0; index < changedPaths.length; index += 1) {
    const changedPath = changedPaths[index];
    admitObserversForPath(state.planMap, state.observations, changedPath, state.classes);
    if (isInertPath(changedPath)) continue;
    hasNonInert = true;
    admitNonInertPath(state, changedPath);
  }
  return hasNonInert;
}

function matchesLiveE2eStaticSurface(changedPath) {
  if (arrayIncludes(LIVE_E2E_STATIC_FILES, changedPath)) return true;
  for (let index = 0; index < LIVE_E2E_STATIC_PREFIXES.length; index += 1) {
    if (stringStartsWith(changedPath, LIVE_E2E_STATIC_PREFIXES[index])) return true;
  }
  return false;
}

function buildForwardDependencyMap(importers) {
  const forward = createOrderedStringMap();
  const targets = objectKeys(importers);
  for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
    const target = targets[targetIndex];
    const direct = importers[target];
    if (!Array.isArray(direct)) continue;
    for (let index = 0; index < direct.length; index += 1) {
      const importer = direct[index];
      if (!orderedStringMapHas(forward, importer)) {
        orderedStringMapSet(forward, importer, []);
      }
      appendArrayValue(orderedStringMapGet(forward, importer), target);
    }
  }
  return forward;
}

function liveE2eDependencyClosure(importers) {
  if (!importers || typeof importers !== 'object' || Array.isArray(importers)) return null;
  const forward = buildForwardDependencyMap(importers);
  for (let index = 0; index < LIVE_E2E_REQUIRED_GRAPH_ENTRYPOINTS.length; index += 1) {
    if (!orderedStringMapHas(forward, LIVE_E2E_REQUIRED_GRAPH_ENTRYPOINTS[index])) return null;
  }
  const closure = createOrderedStringSet(LIVE_E2E_ENTRYPOINTS);
  const frontier = [...LIVE_E2E_ENTRYPOINTS];
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    const deps = orderedStringMapGet(forward, frontier[cursor]);
    if (!Array.isArray(deps)) continue;
    for (let index = 0; index < deps.length; index += 1) {
      const dep = deps[index];
      if (orderedStringSetHas(closure, dep)) continue;
      orderedStringSetAdd(closure, dep);
      appendArrayValue(frontier, dep);
    }
  }
  return closure;
}

function resolveLiveE2eImporters(root, importers) {
  if (importers !== null && importers !== undefined) return importers;
  if (typeof root !== 'string' || root.length === 0) return null;
  const sealed = loadSealedImporters(root);
  return sealed.ok ? sealed.importers : null;
}

function pathRequiresLiveE2e(changedPath, closure, vanishedPaths, classes) {
  if (matchesLiveE2eStaticSurface(changedPath)) return true;
  if (orderedStringSetHas(closure, changedPath)) return true;
  if (isTestCensusPath(changedPath)) return false;
  if (hasPathInSet(vanishedPaths, changedPath)) return true;
  return !categoryForPath(changedPath, classes).category;
}

/**
 * Whether the live 3-node MovieLens E2E journey is owed for `changedPaths`.
 * Uses the exact sealed import closure of run-movielens-3node-e2e.js union
 * src/index.js plus static runtime/dataset/package surfaces and proof
 * machinery. Fails closed (returns true) when the sealed import graph is
 * missing/unsealed, lacks either entrypoint, or any non-inert path is
 * unclassifiable or vanished outside tests.
 * @param {{root?: string, changedPaths: string[], vanishedPaths?: Object,
 *   importers?: Object|null, classes?: Object|null}} input
 * @return {boolean}
 */
export function requiresLiveMovieLensE2e({
  root,
  changedPaths,
  vanishedPaths = createOrderedStringSet(),
  importers = null,
  classes = null,
}) {
  if (!Array.isArray(changedPaths)) return true;
  if (proofMachineryChanges(changedPaths).length > 0) return true;
  const nonInert = [];
  for (let index = 0; index < changedPaths.length; index += 1) {
    const changedPath = changedPaths[index];
    if (matchesLiveE2eStaticSurface(changedPath)) return true;
    if (!isInertPath(changedPath)) appendArrayValue(nonInert, changedPath);
  }
  if (nonInert.length === 0) return false;
  const closure = liveE2eDependencyClosure(resolveLiveE2eImporters(root, importers));
  if (closure === null) return true;
  const classMap = classes || {};
  for (let index = 0; index < nonInert.length; index += 1) {
    if (pathRequiresLiveE2e(nonInert[index], closure, vanishedPaths, classMap)) return true;
  }
  return false;
}

function finalizeDailyPlan(root, state, changedPaths, hasNonInert) {
  const directCount = orderedStringMapKeys(state.planMap).length;
  const liveStaticHit = arraySome(changedPaths, matchesLiveE2eStaticSurface);
  if (!hasNonInert && directCount === 0 && !liveStaticHit) {
    return {
      kind: SELECTION_PRECISE,
      inert: true,
      refusalCode: null,
      refusals: [],
      changedPaths: [...changedPaths],
      subsystems: [],
      tests: [],
      directCount: 0,
      smokeCount: 0,
      spineCount: 0,
      selectedCount: 0,
      runLiveE2e: false,
      observedElsewhere: [],
      ...noInteractionWitnesses(),
    };
  }
  const smokeTests = loadDeveloperSmokeTests(root);
  for (let index = 0; index < smokeTests.length; index += 1) {
    addReason(state.planMap, smokeTests[index], REASON_DEVELOPER_SMOKE);
  }
  const spineTests = hasNonInert ? loadSafetySpine(root) : [];
  for (let index = 0; index < spineTests.length; index += 1) {
    addReason(state.planMap, spineTests[index], REASON_SAFETY_SPINE);
  }
  const interaction = hasNonInert ?
    addInteractionWitnesses(root, state) : {contractCount: 0, coupledPairs: []};
  const {tests, observedElsewhere} = partitionConvergenceProbes(state.planMap, root);
  const witnessCount = countWitnessTests(tests);
  const runLiveE2e = (hasNonInert || liveStaticHit) && requiresLiveMovieLensE2e({
    root,
    changedPaths,
    vanishedPaths: state.vanished,
    importers: state.importers,
    classes: state.classes,
  });
  return {
    kind: SELECTION_PRECISE,
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: [...changedPaths],
    subsystems: sortStrings(orderedStringSetValues(state.subsystems)),
    tests,
    directCount,
    smokeCount: smokeTests.length,
    spineCount: spineTests.length,
    selectedCount: directCount,
    runLiveE2e,
    observedElsewhere,
    witnessCount,
    coupledPairs: interaction.coupledPairs,
    explanation: hasNonInert ? explainInteractionWitnesses(
      witnessCount, interaction.contractCount, interaction.coupledPairs) : [],
  };
}

/**
 * Select the bounded Tier 1 daily merge-gate proof plan.
 * @param {{root: string, changedPaths: string[], vanishedPaths?: Object}} input
 * @return {Object}
 */
export function selectDailyProofPlan({
  root,
  changedPaths,
  vanishedPaths = createOrderedStringSet(),
}) {
  const manifest = readJsonFile(root, SUBSYSTEM_MANIFEST_PATH);
  const driftMessage = checkObservationDrift(root, manifest, changedPaths);
  if (driftMessage) return dailyRefusal(changedPaths, [driftMessage]);
  const sealed = loadSealedImporters(root);
  if (!sealed.ok) {
    return dailyRefusal(changedPaths, [
      `${REFUSED_IMPORT_GRAPH_PROBLEM} (${sealed.problem}); ${HELPER_IMPORT_GRAPH_HINT}`,
    ]);
  }
  const state = {
    planMap: createOrderedStringMap(),
    subsystems: createOrderedStringSet(),
    refusals: [],
    classes: manifest?.classes || {},
    observations: manifest?.observations || {},
    vanished: vanishedPaths,
    importers: sealed.importers || {},
    sourcePaths: [],
  };
  const hasNonInert = collectDailyPaths(state, changedPaths);
  if (state.refusals.length > 0) return dailyRefusal(changedPaths, state.refusals);
  return finalizeDailyPlan(root, state, changedPaths, hasNonInert);
}

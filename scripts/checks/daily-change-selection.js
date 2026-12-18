// Tier 1 daily merge-gate test selector (owner policy 2026-12-04 15:20 CET,
// Step 4 selection-coverage & monotonicity update 2026-12-18).
//
// Selects the bounded daily verification set for daytime pushes and PRs:
//   1. Changed classified test files directly.
//   2. Direct 1-hop test importers from the sealed import graph (candidate +
//      optional base edges): same-subsystem always, PLUS cross-subsystem direct
//      importers for all non-broad-utility modules with NO dynamic count cutoff
//      (only explicitly reviewed ambient-plumbing/constant-vocabulary utilities
//      and test-support helpers defer cross-subsystem readers).
//   3. Monotonic 1-hop same-directory non-barrel parent same-subsystem direct
//      importers (ALWAYS unioned, even when direct test importers are present).
//   4. Named-file and spawned-script observers from the subsystem census.
//   5. Strictly additive fresh runtime coverage edges (test/shards/impact-coverage.json)
//      validated by exact per-file SHA-256 digest; stale/missing snapshots never prune.
//   6. Packaging smoke tests (PRIMARY_CLASS_PACKAGING) and explicit wider-obligation
//      explanation whenever a release-surface / Dockerfile / dependency file changes.
//   7. The developer-smoke contract manifest (17 core contract tests) and the
//      safety spine (select-change-tests.js) for every non-inert range (45 distinct
//      fixed smoke+safety files in the real repository).
//   8. Interaction witnesses of changed source paths from impact-contract-registry.js.
//   9. Live local 3-node MovieLens E2E execution for every non-inert diff.
//
// Tier 2 nightly and Tier 3 release cuts retain the full corpus and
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
import {
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_PACKAGING,
} from './test-primary-classification-constants.js';
import {isTestSupportPath, loadSealedImporters} from './helper-import-closure.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
import {
  preloadRuntimeCoverage,
  resolveFreshRuntimeCoverageEdges,
} from './change-selection-runtime-coverage.js';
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
  CATEGORY_RELEASE_PROOF,
  HELPER_IMPORT_GRAPH_HINT,
  OBSERVATION_DRIFT_HINT,
  OBSERVATION_DRIFT_LIMIT,
  REASON_CHANGED_TEST,
  REASON_COUPLED_WITNESS,
  REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER,
  REASON_IMPACT_WITNESS,
  REASON_OBSERVER,
  REASON_PACKAGING_SMOKE,
  REASON_RUNTIME_COVERAGE,
  REASON_SAFETY_SPINE,
  REASON_SAME_DIR_PARENT_IMPORTER,
  REFUSAL_UNKNOWN_SCOPE,
  REFUSED_IMPORT_GRAPH_PROBLEM,
  REFUSED_UNCLASSIFIED_TEST_PROBLEM,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
  broadCrossSubsystemUtilityRule,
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
const RELEASE_PROOF_OWED =
  'packaging smoke tests are in the plan; full distribution and release proof ' +
  'is owed to nightly or npm run check:release';
const PATH_LIST_SEPARATOR = ', ';
const TEST_SUPPORT_ROLE = 'test-support-helper';
const UNAVAILABLE_DELETED_REASON = 'deleted-or-replaced';
const UNAVAILABLE_UNCLASSIFIED_REASON = 'unclassified';
const NO_UTILITY_ROLE = null;
const NO_RUNTIME_COVERAGE = Object.freeze({
  status: 'skipped', observedTestCount: 0, freshPaths: [], stalePaths: [], addedCount: 0,
});

const arraySlice = Function.call.bind(Array.prototype.slice);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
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
  return objectHasOwn(collection, value);
}

function utilityRoleForPath(changedPath) {
  const rule = broadCrossSubsystemUtilityRule(changedPath);
  if (rule) return rule.role;
  if (isTestSupportPath(changedPath)) return TEST_SUPPORT_ROLE;
  return NO_UTILITY_ROLE;
}

function combinedImportersFor(importers, baseImporters, targetPath) {
  const merged = createOrderedStringSet();
  const sources = [importers?.[targetPath], baseImporters?.[targetPath]];
  for (let sIndex = 0; sIndex < sources.length; sIndex += 1) {
    const entries = sources[sIndex];
    if (!Array.isArray(entries)) continue;
    for (let index = 0; index < entries.length; index += 1) {
      orderedStringSetAdd(merged, entries[index]);
    }
  }
  return sortStrings(orderedStringSetValues(merged));
}

function recordUnavailableTest(state, testPath, source) {
  const key = `${testPath}${REASON_SEPARATOR}${source}`;
  if (orderedStringSetHas(state.unavailableKeys, key)) return;
  orderedStringSetAdd(state.unavailableKeys, key);
  const reason = hasPathInSet(state.vanished, testPath) ?
    UNAVAILABLE_DELETED_REASON : UNAVAILABLE_UNCLASSIFIED_REASON;
  appendArrayValue(state.unavailableTests, {test: testPath, source, reason});
}

function recordDeferredBroadUtility(state, targetPath, role, omittedCount) {
  if (omittedCount <= 0 || orderedStringMapHas(state.deferredBroadMap, targetPath)) return;
  orderedStringMapSet(state.deferredBroadMap, targetPath, {
    path: targetPath, role, omittedCrossSubsystemCount: omittedCount,
  });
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

function addDirectTestImporters(state, targetPath, ownerSubsystem, source, {
  allowCrossSubsystem, reasonPrefix,
}) {
  const direct = combinedImportersFor(state.importers, state.baseImporters, targetPath);
  const utilityRole = allowCrossSubsystem ? utilityRoleForPath(targetPath) : NO_UTILITY_ROLE;
  let added = 0;
  let omittedCross = 0;
  for (let index = 0; index < direct.length; index += 1) {
    const candidate = direct[index];
    if (!isTestCensusPath(candidate)) continue;
    if (!state.classes[candidate]) {
      recordUnavailableTest(state, candidate, source);
      continue;
    }
    if (matchesOwnerSubsystem(candidate, state.classes, ownerSubsystem)) {
      addReason(state.planMap, candidate, `${reasonPrefix}${REASON_SEPARATOR}${source}`);
      added += 1;
    } else if (allowCrossSubsystem && utilityRole === NO_UTILITY_ROLE) {
      addReason(
        state.planMap,
        candidate,
        `${REASON_CROSS_SUBSYSTEM_DIRECT_IMPORTER}${REASON_SEPARATOR}${source}`,
      );
      added += 1;
    } else if (allowCrossSubsystem) {
      omittedCross += 1;
    }
  }
  if (utilityRole !== NO_UTILITY_ROLE) {
    recordDeferredBroadUtility(state, targetPath, utilityRole, omittedCross);
  }
  return added;
}

function addSameDirParentImporters(state, changedPath, ownerSubsystem) {
  const direct = combinedImportersFor(state.importers, state.baseImporters, changedPath);
  const targetDir = path.posix.dirname(changedPath);
  for (let index = 0; index < direct.length; index += 1) {
    const parent = direct[index];
    if (isTestCensusPath(parent)) continue;
    if (path.posix.dirname(parent) !== targetDir) continue;
    if (path.posix.basename(parent) === BARREL_BASENAME) continue;
    addDirectTestImporters(state, parent, ownerSubsystem, changedPath, {
      allowCrossSubsystem: false,
      reasonPrefix: REASON_SAME_DIR_PARENT_IMPORTER,
    });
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
  const {planMap, subsystems, refusals, classes, vanished} = state;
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
  if (verdict.category === CATEGORY_RELEASE_PROOF) {
    appendArrayValue(state.releaseSurfacePaths, changedPath);
  }
  const ownerSubsystem = verdict.category === CATEGORY_OWNED ?
    verdict.subsystem :
    (subsystemForSourcePath(changedPath).subsystem || null);
  if (ownerSubsystem) orderedStringSetAdd(subsystems, ownerSubsystem);
  addDirectTestImporters(state, changedPath, ownerSubsystem, changedPath, {
    allowCrossSubsystem: true,
    reasonPrefix: REASON_DIRECT_IMPORTER,
  });
  // Monotonicity: always union same-directory non-barrel parent obligations
  // even when direct test importers are already present.
  addSameDirParentImporters(state, changedPath, ownerSubsystem);
}

function noInteractionWitnesses() {
  return {
    witnessCount: 0,
    coupledPairs: [],
    explanation: [],
    deferredBroadUtilities: [],
    unavailableTests: [],
    releaseSurfacePaths: [],
    runtimeCoverage: NO_RUNTIME_COVERAGE,
  };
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

function explainDailyObligations(witnessCount, contractCount, coupledPairs, releaseSurfacePaths) {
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
  if (releaseSurfacePaths.length > 0) {
    lines.push(
      `release-surface path(s) ${arrayJoin(sortStrings(releaseSurfacePaths), PATH_LIST_SEPARATOR)}: ` +
      `${RELEASE_PROOF_OWED}`,
    );
  }
  return lines;
}

// Unions the impact-contract witnesses and the touched coupled pairs' named
// witnesses of the changed source paths into the plan, all from the registry
// owner. The pair's opposite subsystem is NOT joined (Tier 1 is bounded); it
// is reported.
function addInteractionWitnesses(root, state, preloadedRegistry = null) {
  const registry = preloadedRegistry ?? loadImpactRegistry(root);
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

function addPackagingSmokeTests(state, primaryClasses) {
  if (state.releaseSurfacePaths.length === 0) return;
  const packagingTests = sortStrings(objectKeys(primaryClasses));
  const surfacePaths = sortStrings(state.releaseSurfacePaths);
  for (let index = 0; index < packagingTests.length; index += 1) {
    const testPath = packagingTests[index];
    if (primaryClasses[testPath] !== PRIMARY_CLASS_PACKAGING) continue;
    if (!state.classes[testPath]) continue;
    for (let pathIndex = 0; pathIndex < surfacePaths.length; pathIndex += 1) {
      addReason(
        state.planMap,
        testPath,
        `${REASON_PACKAGING_SMOKE}${REASON_SEPARATOR}${surfacePaths[pathIndex]}`,
      );
    }
  }
}

function addFreshRuntimeCoverage(root, state, preloaded = null) {
  const resolved = resolveFreshRuntimeCoverageEdges({
    root,
    sourcePaths: state.sourcePaths,
    classes: state.classes,
    isBroadUtility: (target) => utilityRoleForPath(target) !== NO_UTILITY_ROLE,
    preloaded,
  });
  let addedCount = 0;
  for (let index = 0; index < resolved.edges.length; index += 1) {
    const {source, tests} = resolved.edges[index];
    for (let testIndex = 0; testIndex < tests.length; testIndex += 1) {
      addReason(state.planMap, tests[testIndex], `${REASON_RUNTIME_COVERAGE}${REASON_SEPARATOR}${source}`);
      addedCount += 1;
    }
  }
  return {
    status: resolved.status,
    observedTestCount: resolved.observedTestCount,
    freshPaths: resolved.freshPaths,
    stalePaths: resolved.stalePaths,
    addedCount,
  };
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

function partitionConvergenceProbes(planMap, primary) {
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

function deferredBroadList(deferredBroadMap) {
  const keys = sortStrings(orderedStringMapKeys(deferredBroadMap));
  const list = [];
  for (let index = 0; index < keys.length; index += 1) {
    appendArrayValue(list, orderedStringMapGet(deferredBroadMap, keys[index]));
  }
  return list;
}

function finalizeDailyPlan(root, state, changedPaths, hasNonInert, universe = null) {
  const runtimeCoverage = hasNonInert ?
    addFreshRuntimeCoverage(root, state, universe?.coverage ?? null) : NO_RUNTIME_COVERAGE;
  const primary = universe?.primary ??
    (hasNonInert || orderedStringMapKeys(state.planMap).length > 0 ?
      derivePrimaryClasses(root).classes : {});
  if (hasNonInert) addPackagingSmokeTests(state, primary);
  const directCount = orderedStringMapKeys(state.planMap).length;
  if (!hasNonInert && directCount === 0) {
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
  const smokeTests = universe?.smokeTests ?? loadDeveloperSmokeTests(root);
  for (let index = 0; index < smokeTests.length; index += 1) {
    addReason(state.planMap, smokeTests[index], REASON_DEVELOPER_SMOKE);
  }
  const spineTests = hasNonInert ? (universe?.spineTests ?? loadSafetySpine(root)) : [];
  for (let index = 0; index < spineTests.length; index += 1) {
    addReason(state.planMap, spineTests[index], REASON_SAFETY_SPINE);
  }
  const interaction = hasNonInert ?
    addInteractionWitnesses(root, state, universe?.registry ?? null) :
    {contractCount: 0, coupledPairs: []};
  const {tests, observedElsewhere} = partitionConvergenceProbes(state.planMap, primary);
  const witnessCount = countWitnessTests(tests);
  const releaseSurfacePaths = sortStrings(state.releaseSurfacePaths);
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
    runLiveE2e: hasNonInert,
    observedElsewhere,
    witnessCount,
    coupledPairs: interaction.coupledPairs,
    deferredBroadUtilities: deferredBroadList(state.deferredBroadMap),
    unavailableTests: state.unavailableTests,
    releaseSurfacePaths,
    runtimeCoverage,
    explanation: hasNonInert ? explainDailyObligations(
      witnessCount, interaction.contractCount, interaction.coupledPairs, releaseSurfacePaths) : [],
  };
}

/**
 * Load and validate the immutable selection universe once so batch replays
 * evaluate thousands of paths in-process without regenerating the universe per file.
 * @param {string} root
 * @return {Object}
 */
export function loadDailySelectionUniverse(root) {
  const manifest = readJsonFile(root, SUBSYSTEM_MANIFEST_PATH);
  const driftMessage = checkObservationDrift(root, manifest, []);
  const sealed = loadSealedImporters(root);
  return {
    manifest,
    driftMessage,
    sealed,
    primary: derivePrimaryClasses(root).classes,
    smokeTests: loadDeveloperSmokeTests(root),
    spineTests: loadSafetySpine(root),
    registry: loadImpactRegistry(root),
    coverage: preloadRuntimeCoverage(root, manifest?.classes || {}),
  };
}

/**
 * Select the bounded Tier 1 daily merge-gate proof plan.
 * @param {{root: string, changedPaths: string[], vanishedPaths?: Object,
 *   baseImporters?: Object<string, string[]>|null, universe?: Object|null}} input
 * @return {Object}
 */
export function selectDailyProofPlan({
  root,
  changedPaths,
  vanishedPaths = createOrderedStringSet(),
  baseImporters = null,
  universe = null,
}) {
  const manifest = universe ? universe.manifest : readJsonFile(root, SUBSYSTEM_MANIFEST_PATH);
  const driftMessage = universe ?
    universe.driftMessage : checkObservationDrift(root, manifest, changedPaths);
  if (driftMessage) return dailyRefusal(changedPaths, [driftMessage]);
  const sealed = universe ? universe.sealed : loadSealedImporters(root);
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
    baseImporters,
    sourcePaths: [],
    releaseSurfacePaths: [],
    deferredBroadMap: createOrderedStringMap(),
    unavailableKeys: createOrderedStringSet(),
    unavailableTests: [],
  };
  const hasNonInert = collectDailyPaths(state, changedPaths);
  if (state.refusals.length > 0) return dailyRefusal(changedPaths, state.refusals);
  return finalizeDailyPlan(root, state, changedPaths, hasNonInert, universe);
}

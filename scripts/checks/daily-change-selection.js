// Tier 1 daily merge-gate test selector (owner policy 2026-12-04 15:20 CET).
//
// Selects the bounded daily verification set for daytime pushes and PRs:
//   1. Changed classified test files directly.
//   2. Direct 1-hop same-subsystem test importers from the sealed import graph
//      (plus 1-hop same-directory non-barrel parents when direct count is 0).
//   3. Named-file and spawned-script observers from the subsystem census.
//   4. The developer-smoke contract manifest (17 core contract tests).
//   5. The safety spine (the one loader, select-change-tests.js) for every
//      non-inert range; an inert range selects none.
//   6. Live local 3-node MovieLens E2E execution for every non-inert diff.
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
import {loadSealedImporters} from './helper-import-closure.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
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
  orderedStringSetValues,
  sortStrings,
} from './change-proof-string-collections.js';
import {
  CATEGORY_OWNED,
  HELPER_IMPORT_GRAPH_HINT,
  OBSERVATION_DRIFT_HINT,
  OBSERVATION_DRIFT_LIMIT,
  REASON_CHANGED_TEST,
  REASON_OBSERVER,
  REASON_SAFETY_SPINE,
  REFUSAL_UNKNOWN_SCOPE,
  REFUSED_IMPORT_GRAPH_PROBLEM,
  REFUSED_UNCLASSIFIED_TEST_PROBLEM,
  SELECTION_PRECISE,
  SELECTION_REFUSED,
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

const arraySlice = Function.call.bind(Array.prototype.slice);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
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

function addDirectTestImporters(planMap, importers, targetPath, classes, ownerSubsystem, source) {
  const direct = importers[targetPath];
  if (!Array.isArray(direct)) return 0;
  let added = 0;
  for (let index = 0; index < direct.length; index += 1) {
    const candidate = direct[index];
    if (!isTestCensusPath(candidate)) continue;
    if (!matchesOwnerSubsystem(candidate, classes, ownerSubsystem)) continue;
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
    addDirectTestImporters(planMap, importers, parent, classes, ownerSubsystem, changedPath);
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
  const ownerSubsystem = verdict.category === CATEGORY_OWNED ?
    verdict.subsystem :
    (subsystemForSourcePath(changedPath).subsystem || null);
  if (ownerSubsystem) orderedStringSetAdd(subsystems, ownerSubsystem);
  const directHits = addDirectTestImporters(
    planMap, importers, changedPath, classes, ownerSubsystem, changedPath);
  if (directHits === 0) {
    addSameDirParentImporters(planMap, importers, changedPath, classes, ownerSubsystem);
  }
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

function finalizeDailyPlan(root, state, changedPaths, hasNonInert) {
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
  const {tests, observedElsewhere} = partitionConvergenceProbes(state.planMap, root);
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
  };
  const hasNonInert = collectDailyPaths(state, changedPaths);
  if (state.refusals.length > 0) return dailyRefusal(changedPaths, state.refusals);
  return finalizeDailyPlan(root, state, changedPaths, hasNonInert);
}

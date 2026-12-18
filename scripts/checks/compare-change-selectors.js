#!/usr/bin/env node
// Zero-execution in-process comparison of independent baseline (pre-Step-4) vs
// proposed Tier 1 daily test selection (Step 4). Evaluates:
//   1. Every current source path in the sealed import graph (cached once),
//      comparing FULL independent baseline vs FULL proposed plans and separating
//      static deltas from runtime-coverage deltas.
//   2. The last N (default 40) actual main push ranges using true before/after
//      Git diffs, explicitly separating historical Git diff inputs from current
//      sealed-graph projection and recording unavailable historical inputs.
// Executes ZERO selected test suites; estimates file time from .tap/test-results.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {
  CATEGORY_OWNED,
  REASON_RUNTIME_COVERAGE,
  SELECTION_REFUSED,
} from './change-selection-constants.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
import {
  loadDailySelectionUniverse,
  selectDailyProofPlan,
} from './daily-change-selection.js';
import {
  contractsForChangedPath,
  evaluateCoupledPairGuards,
  expandContractTests,
} from './impact-contract-registry.js';
import {observersOf} from './test-subsystem-classification.js';
import {OBSERVATION_KIND_FILE} from './test-subsystem-classification-constants.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {isTestCensusPath} from './test-primary-classification.js';
import {
  PRIMARY_CLASS_CONVERGENCE_PROBE,
  PRIMARY_CLASS_PACKAGING,
} from './test-primary-classification-constants.js';
import {
  estimateFileCosts,
  lastResultsRoots,
  planClassifiedTestFiles,
} from '../run-classified-test-files.js';
import {isDirectExecution} from '../entrypoint-identity.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const jsonStringify = JSON.stringify.bind(JSON);
const mathRound = Math.round;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const TAB = '\t';
const SPACE = ' ';
const BARREL_BASENAME = 'index.js';
const NODE_MODULES_PREFIX = 'node_modules/';
const DEFAULT_PUSH_COUNT = 40;
const DEFAULT_REF = 'HEAD';
const UNTIMED_FALLBACK_MS = 10000;
const EXIT_SUCCESS = 0;
const SAMPLE_LIMIT = 25;
const SHORT_SHA_LEN = 9;
const SUBJECT_LIMIT = 80;
const MS_PER_SECOND = 1000;
const DECIMAL_RADIX = 10;
const RENAME_FIELD_COUNT = 3;
const LEGACY_INERT_PATTERNS = Object.freeze([
  /^docs\//u,
  /^data\//u,
  /^architecture\/(?!models\/|contracts\/invariants\.json$)/u,
]);
const STATUS_DELETE = 'D';
const STATUS_RENAME = 'R';
const OUT_FLAG = '--out';
const COUNT_FLAG = '--count';
const REF_FLAG = '--ref';
const GIT_DIFF_NAME_STATUS_ARGS = Object.freeze(['diff', '--name-status', '-M']);
const GIT_LOG_FIRST_PARENT_ARGS = Object.freeze(['log', '--first-parent', '-n']);
const GIT_LOG_FORMAT_ARG = '--format=%H %s';
const REPO_RELATIVE_UP = '../..';
const CLOUD_TOOLS_CONTRACT = 'cloud-benchmark-provisioning-tools';
const RUNTIME_REASON_PREFIX = `${REASON_RUNTIME_COVERAGE}:`;
const HISTORICAL_INPUT_CAVEAT =
  'Push ranges use true historical base..head Git diffs evaluated against the current ' +
  'sealed import graph and test census (historical import-graph files are gitignored). ' +
  'Historical paths deleted before HEAD are counted in unavailableHistoricalPaths.';
const SEALED_GRAPH_ERROR_PREFIX =
  'compare-change-selectors requires a valid sealed import graph: ';
const SEALED_GRAPH_UNREADABLE = 'unreadable';
const CLI_HEADER = 'compare-change-selectors (0 suites executed):\n';
const EVALUATION_MODE = Object.freeze({
  CURRENT_GRAPH_ON_HISTORICAL_DIFF: 'current-sealed-graph-over-historical-git-diff',
  CURRENT_GRAPH_PER_SOURCE: 'current-sealed-graph-all-sources',
});

function gitLines(root, args) {
  const result = spawnGit(args, {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  if (result.status !== EXIT_SUCCESS) return null;
  return arrayFilter(stringSplit(String(result.stdout ?? ''), NEWLINE), Boolean);
}

function buildCostLookup(root, classes) {
  const allTests = arraySort(objectKeys(classes));
  const costs = estimateFileCosts(
    planClassifiedTestFiles(root, allTests),
    lastResultsRoots(root),
  );
  const byFile = new Map();
  for (let index = 0; index < costs.length; index += 1) {
    byFile.set(costs[index].file, costs[index].ms);
  }
  return byFile;
}

function sumEstimatedMs(files, costByFile) {
  let total = 0;
  for (let index = 0; index < files.length; index += 1) {
    total += costByFile.get(files[index]) ?? UNTIMED_FALLBACK_MS;
  }
  return mathRound(total);
}

function isLegacyInert(filePath) {
  if (isInertPath(filePath)) return true;
  return arraySome(LEGACY_INERT_PATTERNS, (pattern) => regExpTest(pattern, filePath));
}

function addBaselineSameSubDirect(selected, direct, classes, owner) {
  let hits = 0;
  for (let index = 0; index < direct.length; index += 1) {
    const candidate = direct[index];
    if (!isTestCensusPath(candidate) || !objectHasOwn(classes, candidate)) continue;
    if (owner === null || classes[candidate] === owner) {
      selected.add(candidate);
      hits += 1;
    }
  }
  return hits;
}

function addBaselineParentFallback(selected, changedPath, direct, importers, classes, owner) {
  if (path.posix.basename(changedPath) === BARREL_BASENAME) return;
  const targetDir = path.posix.dirname(changedPath);
  for (let index = 0; index < direct.length; index += 1) {
    const parent = direct[index];
    if (isTestCensusPath(parent)) continue;
    if (path.posix.dirname(parent) !== targetDir ||
        path.posix.basename(parent) === BARREL_BASENAME) continue;
    const parentImporters = objectHasOwn(importers, parent) ? importers[parent] : [];
    addBaselineSameSubDirect(selected, parentImporters, classes, owner);
  }
}

function addBaselineObservers(selected, observations, changedPath, classes) {
  const observers = observersOf(observations, changedPath, classes);
  for (let index = 0; index < observers.length; index += 1) {
    if (observers[index].kind === OBSERVATION_KIND_FILE) {
      selected.add(observers[index].test);
    }
  }
}

function addBaselineInteractionWitnesses(selected, registry, sourcePaths, classes) {
  if (!registry) return;
  const classified = objectKeys(classes);
  const contractIds = new Set();
  for (let index = 0; index < sourcePaths.length; index += 1) {
    const names = contractsForChangedPath(registry, sourcePaths[index]);
    for (let mIndex = 0; mIndex < names.length; mIndex += 1) {
      const name = names[mIndex];
      if (name === CLOUD_TOOLS_CONTRACT || contractIds.has(name)) continue;
      contractIds.add(name);
      for (const testPath of expandContractTests(registry, [name], classified)) {
        if (objectHasOwn(classes, testPath)) selected.add(testPath);
      }
    }
  }
  const evaluated = evaluateCoupledPairGuards(registry, sourcePaths);
  for (let index = 0; index < evaluated.touchedPairs.length; index += 1) {
    for (const testPath of evaluated.touchedPairs[index].witnessTests) {
      if (objectHasOwn(classes, testPath)) selected.add(testPath);
    }
  }
}

function partitionBaselineProbes(selected, spineSet, primary) {
  const tests = new Set();
  const observedElsewhere = new Set();
  for (const testPath of selected) {
    const isProbe = objectHasOwn(primary, testPath) &&
      primary[testPath] === PRIMARY_CLASS_CONVERGENCE_PROBE;
    if (isProbe && !spineSet.has(testPath)) observedElsewhere.add(testPath);
    else tests.add(testPath);
  }
  return {tests, observedElsewhere};
}

function emptyBaselineResult(refused) {
  return {refused, live: false, testSet: new Set(), observedElsewhere: new Set()};
}

function admitBaselineNonInertPath(
  changedPath,
  {selected, sourcePaths, classes, importers, vanished},
) {
  if (isTestCensusPath(changedPath)) {
    if (vanished.has(changedPath)) return true;
    if (!objectHasOwn(classes, changedPath)) return false;
    selected.add(changedPath);
    return true;
  }
  const verdict = categoryForPath(changedPath, classes);
  if (!verdict.category) return false;
  sourcePaths.push(changedPath);
  const owner = verdict.category === CATEGORY_OWNED ?
    verdict.subsystem : (subsystemForSourcePath(changedPath).subsystem || null);
  const direct = objectHasOwn(importers, changedPath) ? importers[changedPath] : [];
  if (addBaselineSameSubDirect(selected, direct, classes, owner) === 0) {
    addBaselineParentFallback(selected, changedPath, direct, importers, classes, owner);
  }
  return true;
}

function addBaselineFixedObligations({
  selected, universe, sourcePaths, classes, hasNonInert,
}) {
  for (let index = 0; index < universe.smokeTests.length; index += 1) {
    selected.add(universe.smokeTests[index]);
  }
  const spineSet = new Set();
  if (!hasNonInert) return spineSet;
  for (let index = 0; index < universe.spineTests.length; index += 1) {
    selected.add(universe.spineTests[index]);
    spineSet.add(universe.spineTests[index]);
  }
  addBaselineInteractionWitnesses(selected, universe.registry, sourcePaths, classes);
  return spineSet;
}

function evaluateBaselineDailyPlan({changedPaths, vanished, universe}) {
  const classes = universe.manifest?.classes || {};
  const observations = universe.manifest?.observations || {};
  const importers = universe.sealed?.importers || {};
  const selected = new Set();
  const sourcePaths = [];
  let hasNonInert = false;
  for (let index = 0; index < changedPaths.length; index += 1) {
    const changedPath = changedPaths[index];
    addBaselineObservers(selected, observations, changedPath, classes);
    if (isLegacyInert(changedPath)) continue;
    hasNonInert = true;
    const admitted = admitBaselineNonInertPath(changedPath, {
      selected, sourcePaths, classes, importers, vanished,
    });
    if (!admitted) return emptyBaselineResult(true);
  }
  if (!hasNonInert && selected.size === 0) return emptyBaselineResult(false);
  const spineSet = addBaselineFixedObligations({
    selected, universe, sourcePaths, classes, hasNonInert,
  });
  const {tests, observedElsewhere} = partitionBaselineProbes(selected, spineSet, universe.primary);
  return {refused: false, live: hasNonInert, testSet: tests, observedElsewhere};
}

function diffSets(baselineSet, proposedSet) {
  const added = [];
  const removed = [];
  const unchanged = [];
  for (const item of proposedSet) {
    if (baselineSet.has(item)) unchanged.push(item);
    else added.push(item);
  }
  for (const item of baselineSet) {
    if (!proposedSet.has(item)) removed.push(item);
  }
  return {
    added: arraySort(added),
    removed: arraySort(removed),
    unchanged: arraySort(unchanged),
  };
}

function parseRangeChanges(root, baseSha, headSha) {
  const lines = gitLines(root, [...GIT_DIFF_NAME_STATUS_ARGS, `${baseSha}..${headSha}`]);
  if (lines === null) return null;
  const changed = new Set();
  const vanished = new Set();
  const unavailableInCurrentTree = [];
  for (let index = 0; index < lines.length; index += 1) {
    const parts = stringSplit(lines[index], TAB);
    const status = parts[0] || '';
    if (stringStartsWith(status, STATUS_RENAME) && parts.length >= RENAME_FIELD_COUNT) {
      changed.add(parts[1]);
      changed.add(parts[2]);
      vanished.add(parts[1]);
    } else if (parts.length >= 2) {
      changed.add(parts[1]);
      if (stringStartsWith(status, STATUS_DELETE)) vanished.add(parts[1]);
    }
  }
  for (const rel of changed) {
    if (!fs.existsSync(path.join(root, rel))) {
      vanished.add(rel);
      unavailableInCurrentTree.push(rel);
    }
  }
  return {
    changedPaths: arraySort([...changed]),
    vanished,
    unavailableInCurrentTree: arraySort(unavailableInCurrentTree),
  };
}

function isRuntimeOnlyEntry(entry) {
  return entry.reasons.length > 0 &&
    !arraySome(entry.reasons, (reason) => !stringStartsWith(reason, RUNTIME_REASON_PREFIX));
}

function compareAllCurrentSources({root, universe, classes, importers, costByFile, primary}) {
  const sourcePaths = arraySort(arrayFilter(
    objectKeys(importers),
    (filePath) => !isTestCensusPath(filePath) &&
      !stringStartsWith(filePath, NODE_MODULES_PREFIX) &&
      fs.existsSync(path.join(root, filePath)),
  ));
  let addedStaticTotal = 0;
  let addedRuntimeTotal = 0;
  let removedTotal = 0;
  let changedCount = 0;
  let refusedCount = 0;
  const samples = [];
  for (let index = 0; index < sourcePaths.length; index += 1) {
    const src = sourcePaths[index];
    const baseline = evaluateBaselineDailyPlan({
      root, changedPaths: [src], vanished: new Set(), universe,
    });
    const proposed = selectDailyProofPlan({root, changedPaths: [src], universe});
    if (proposed.kind === SELECTION_REFUSED || baseline.refused) {
      refusedCount += 1;
      continue;
    }
    const proposedSet = new Set(arrayMap(proposed.tests, (entry) => entry.path));
    const runtimeOnlySet = new Set(arrayMap(
      arrayFilter(proposed.tests, isRuntimeOnlyEntry),
      (entry) => entry.path,
    ));
    const delta = diffSets(baseline.testSet, proposedSet);
    if (delta.added.length === 0 && delta.removed.length === 0) continue;
    const runtimeAdded = arrayFilter(delta.added, (item) => runtimeOnlySet.has(item));
    const staticAdded = arrayFilter(delta.added, (item) => !runtimeOnlySet.has(item));
    changedCount += 1;
    addedStaticTotal += staticAdded.length;
    addedRuntimeTotal += runtimeAdded.length;
    removedTotal += delta.removed.length;
    if (samples.length < SAMPLE_LIMIT) {
      const verdict = categoryForPath(src, classes);
      const owner = verdict.category === CATEGORY_OWNED ?
        verdict.subsystem : (subsystemForSourcePath(src).subsystem || null);
      samples.push({
        source: src,
        owner,
        addedStaticCount: staticAdded.length,
        addedRuntimeCount: runtimeAdded.length,
        removedCount: delta.removed.length,
        addedEstimatedMs: sumEstimatedMs(delta.added, costByFile),
      });
    }
  }
  return {
    totalSources: sourcePaths.length,
    classifiedPackagingTests: arrayFilter(
      objectKeys(primary), (item) => primary[item] === PRIMARY_CLASS_PACKAGING,
    ).length,
    sourcesWithDelta: changedCount,
    sourcesRefused: refusedCount,
    totalAddedStaticEdges: addedStaticTotal,
    totalAddedRuntimeEdges: addedRuntimeTotal,
    totalAddedDirectEdges: addedStaticTotal + addedRuntimeTotal,
    totalRemovedDirectEdges: removedTotal,
    samples,
  };
}

function evaluatePushRange({root, universe, baseLine, headLine, costByFile}) {
  const headSpace = stringIndexOf(headLine, SPACE);
  const baseSpace = stringIndexOf(baseLine, SPACE);
  const headSha = stringSlice(headLine, 0, headSpace);
  const baseSha = stringSlice(baseLine, 0, baseSpace);
  const subject = stringSlice(headLine, headSpace + 1);
  const parsed = parseRangeChanges(root, baseSha, headSha);
  if (!parsed) return null;
  const proposed = selectDailyProofPlan({
    root,
    changedPaths: parsed.changedPaths,
    vanishedPaths: parsed.vanished,
    baseCommit: baseSha,
    universe,
  });
  const baseline = evaluateBaselineDailyPlan({
    root, changedPaths: parsed.changedPaths, vanished: parsed.vanished, universe,
  });
  const proposedSet = new Set(arrayMap(proposed.tests, (entry) => entry.path));
  const delta = diffSets(baseline.testSet, proposedSet);
  const baseMs = sumEstimatedMs([...baseline.testSet], costByFile);
  const propMs = sumEstimatedMs([...proposedSet], costByFile);
  return {
    baseSha: stringSlice(baseSha, 0, SHORT_SHA_LEN),
    headSha: stringSlice(headSha, 0, SHORT_SHA_LEN),
    subject: stringSlice(subject, 0, SUBJECT_LIMIT),
    changedCount: parsed.changedPaths.length,
    unavailableHistoricalPaths: parsed.unavailableInCurrentTree.length,
    baselineCount: baseline.testSet.size,
    proposedCount: proposedSet.size,
    addedCount: delta.added.length,
    removedCount: delta.removed.length,
    unchangedCount: delta.unchanged.length,
    baselineRefused: baseline.refused,
    refused: proposed.kind === SELECTION_REFUSED,
    baselineLive: baseline.live,
    proposedLive: proposed.runLiveE2e,
    deferredBroadUtilities: proposed.deferredBroadUtilities || [],
    observedElsewhereCount: (proposed.observedElsewhere || []).length,
    unavailableTestsCount: (proposed.unavailableTests || []).length,
    baselineEstimatedMs: baseMs,
    proposedEstimatedMs: propMs,
    addedEstimatedMs: sumEstimatedMs(delta.added, costByFile),
  };
}

function comparePushRanges({root, universe, pushCount, ref, costByFile}) {
  const commits = gitLines(root, [
    ...GIT_LOG_FIRST_PARENT_ARGS, String(pushCount + 1), GIT_LOG_FORMAT_ARG, ref,
  ]) || [];
  const pushes = [];
  let baselineTotal = 0;
  let proposedTotal = 0;
  let baselineMs = 0;
  let proposedMs = 0;
  let removedTotal = 0;
  let unavailableRanges = 0;
  for (let index = 0; index + 1 < commits.length && pushes.length < pushCount; index += 1) {
    const row = evaluatePushRange({
      root, universe, baseLine: commits[index + 1], headLine: commits[index], costByFile,
    });
    if (!row) {
      unavailableRanges += 1;
      continue;
    }
    baselineTotal += row.baselineCount;
    proposedTotal += row.proposedCount;
    baselineMs += row.baselineEstimatedMs;
    proposedMs += row.proposedEstimatedMs;
    removedTotal += row.removedCount;
    pushes.push(row);
  }
  return {
    requested: pushCount,
    evaluated: pushes.length,
    unavailableRanges,
    totalBaselineTests: baselineTotal,
    totalProposedTests: proposedTotal,
    totalAddedTests: proposedTotal - baselineTotal + removedTotal,
    totalRemovedTests: removedTotal,
    totalBaselineEstimatedMs: baselineMs,
    totalProposedEstimatedMs: proposedMs,
    pushes,
  };
}

/**
 * Run zero-execution in-process independent baseline-vs-proposed comparison
 * over all current source paths and the last `pushCount` main push ranges.
 * @param {{root: string, pushCount?: number, ref?: string}} options
 * @return {Object}
 */
export function compareChangeSelectors({
  root,
  pushCount = DEFAULT_PUSH_COUNT,
  ref = DEFAULT_REF,
}) {
  const universe = loadDailySelectionUniverse(root);
  if (!universe.sealed?.ok) {
    throw new Error(
      `${SEALED_GRAPH_ERROR_PREFIX}${universe.sealed?.problem || SEALED_GRAPH_UNREADABLE}`,
    );
  }
  const classes = universe.manifest?.classes || {};
  const importers = universe.sealed?.importers || {};
  const costByFile = buildCostLookup(root, classes);
  return {
    generatedAt: new Date().toISOString(),
    executedTestSuites: 0,
    evaluationModes: EVALUATION_MODE,
    historicalInputCaveat: HISTORICAL_INPUT_CAVEAT,
    allCurrentSources: compareAllCurrentSources({
      root, universe, classes, importers, costByFile, primary: universe.primary,
    }),
    recentMainPushes: comparePushRanges({
      root, universe, pushCount, ref, costByFile,
    }),
  };
}

function parseCliArgs(argv) {
  let outFile = null;
  let pushCount = DEFAULT_PUSH_COUNT;
  let ref = DEFAULT_REF;
  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === OUT_FLAG && argv[index + 1]) {
      outFile = argv[index + 1];
      index += 1;
    } else if (flag === COUNT_FLAG && argv[index + 1]) {
      pushCount = Number.parseInt(argv[index + 1], DECIMAL_RADIX);
      index += 1;
    } else if (flag === REF_FLAG && argv[index + 1]) {
      ref = argv[index + 1];
      index += 1;
    }
  }
  return {outFile, pushCount, ref};
}

function formatSummaryLine(report) {
  const src = report.allCurrentSources;
  const pushes = report.recentMainPushes;
  const baseSec = (pushes.totalBaselineEstimatedMs / MS_PER_SECOND).toFixed(1);
  const propSec = (pushes.totalProposedEstimatedMs / MS_PER_SECOND).toFixed(1);
  return `${CLI_HEADER}` +
    `  sources: ${src.totalSources} evaluated, ${src.sourcesWithDelta} with delta ` +
    `(+${src.totalAddedStaticEdges} static, +${src.totalAddedRuntimeEdges} runtime, ` +
    `-${src.totalRemovedDirectEdges} removed, ${src.sourcesRefused} refused)\n` +
    `  pushes: ${pushes.evaluated}/${pushes.requested} evaluated ` +
    `(${pushes.unavailableRanges} unavailable), ` +
    `tests ${pushes.totalBaselineTests} -> ${pushes.totalProposedTests} ` +
    `(+${pushes.totalAddedTests}/-${pushes.totalRemovedTests}), ` +
    `est ${baseSec}s -> ${propSec}s\n`;
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), REPO_RELATIVE_UP);
  const {outFile, pushCount, ref} = parseCliArgs(process.argv);
  const report = compareChangeSelectors({root, pushCount, ref});
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), {recursive: true});
    fs.writeFileSync(outFile, `${jsonStringify(report, null, 2)}${NEWLINE}`, UTF8);
  }
  process.stdout.write(formatSummaryLine(report));
}

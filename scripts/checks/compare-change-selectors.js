#!/usr/bin/env node
// Zero-execution in-process comparison of baseline vs proposed Tier 1 daily
// test selection (Step 4). Evaluates:
//   1. Every current source path in the sealed import graph (cached once).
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
  SELECTION_REFUSED,
} from './change-selection-constants.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
import {
  loadDailySelectionUniverse,
  selectDailyProofPlan,
} from './daily-change-selection.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {isTestCensusPath} from './test-primary-classification.js';
import {PRIMARY_CLASS_PACKAGING} from './test-primary-classification-constants.js';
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
const stringIncludes = Function.call.bind(String.prototype.includes);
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
const LEGACY_DOCS_PREFIX = 'docs/';
const LEGACY_DATA_PREFIX = 'data/';
const STATUS_DELETE = 'D';
const STATUS_RENAME = 'R';
const OUT_FLAG = '--out';
const COUNT_FLAG = '--count';
const REF_FLAG = '--ref';
const GIT_DIFF_NAME_STATUS_ARGS = Object.freeze(['diff', '--name-status', '-M']);
const GIT_LOG_FIRST_PARENT_ARGS = Object.freeze(['log', '--first-parent', '-n']);
const GIT_LOG_FORMAT_ARG = '--format=%H %s';
const REPO_RELATIVE_UP = '../..';
const SHARED_REASON_SMOKE = 'developer-smoke';
const SHARED_REASON_SPINE = 'safety-spine';
const SHARED_REASON_CHANGED = 'changed-test';
const SHARED_PREFIX_OBSERVER = 'observer:';
const SHARED_PREFIX_COUPLED = 'coupled-pair-witness:';
const SHARED_PREFIX_IMPACT = 'impact-witness:';
const HISTORICAL_INPUT_CAVEAT =
  'Push ranges use true historical base..head Git diffs evaluated against the current ' +
  'sealed import graph and test census (historical import-graph files are gitignored). ' +
  'Historical paths deleted before HEAD are counted in unavailableHistoricalPaths.';
const CLI_HEADER = 'compare-change-selectors (0 suites executed):\n';
const DIRECT_REASON_PREFIXES = Object.freeze([
  'direct-importer:',
  'cross-subsystem-direct-importer:',
  'same-dir-parent-importer:',
  'packaging-smoke:',
  'runtime-coverage:',
]);
const CLOUD_TOOLS_CONTRACT = 'cloud-benchmark-provisioning-tools';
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
  return isInertPath(filePath) ||
    stringStartsWith(filePath, LEGACY_DOCS_PREFIX) ||
    stringStartsWith(filePath, LEGACY_DATA_PREFIX);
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
    addBaselineSameSubDirect(selected, importers[parent] || [], classes, owner);
  }
}

function baselineExtraTestsForPaths({changedPaths, vanished, classes, importers, baseTests}) {
  const selected = new Set(baseTests);
  for (let index = 0; index < changedPaths.length; index += 1) {
    const changedPath = changedPaths[index];
    if (isLegacyInert(changedPath)) continue;
    if (isTestCensusPath(changedPath)) {
      if (!vanished.has(changedPath) && objectHasOwn(classes, changedPath)) {
        selected.add(changedPath);
      }
      continue;
    }
    const verdict = categoryForPath(changedPath, classes);
    if (!verdict.category) continue;
    const owner = verdict.category === CATEGORY_OWNED ?
      verdict.subsystem : (subsystemForSourcePath(changedPath).subsystem || null);
    const direct = importers[changedPath] || [];
    const directHits = addBaselineSameSubDirect(selected, direct, classes, owner);
    if (directHits === 0) {
      addBaselineParentFallback(selected, changedPath, direct, importers, classes, owner);
    }
  }
  return selected;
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

function isSharedBaselineReason(reason) {
  return reason === SHARED_REASON_SMOKE ||
    reason === SHARED_REASON_SPINE ||
    reason === SHARED_REASON_CHANGED ||
    stringStartsWith(reason, SHARED_PREFIX_OBSERVER) ||
    stringStartsWith(reason, SHARED_PREFIX_COUPLED) ||
    (stringStartsWith(reason, SHARED_PREFIX_IMPACT) &&
      !stringIncludes(reason, CLOUD_TOOLS_CONTRACT));
}

function baselinePlanSummary({proposed, changedPaths, vanished, classes, importers}) {
  if (proposed.kind === SELECTION_REFUSED) {
    return {refused: true, live: false, testSet: new Set()};
  }
  const hasLegacyNonInert = arraySome(changedPaths, (item) => !isLegacyInert(item));
  const hasObserver = arraySome(proposed.tests, (entry) =>
    arraySome(entry.reasons, (reason) => stringStartsWith(reason, SHARED_PREFIX_OBSERVER)));
  if (!hasLegacyNonInert && !hasObserver) {
    return {refused: false, live: false, testSet: new Set()};
  }
  const shared = new Set();
  for (let index = 0; index < proposed.tests.length; index += 1) {
    const entry = proposed.tests[index];
    if (arraySome(entry.reasons, isSharedBaselineReason)) shared.add(entry.path);
  }
  const testSet = baselineExtraTestsForPaths({
    changedPaths, vanished, classes, importers, baseTests: shared,
  });
  return {refused: false, live: hasLegacyNonInert, testSet};
}

function isDirectOrNewReason(reason) {
  return arraySome(DIRECT_REASON_PREFIXES, (prefix) => stringStartsWith(reason, prefix));
}

function compareAllCurrentSources({root, universe, classes, importers, costByFile, primary}) {
  const sourcePaths = arraySort(arrayFilter(
    objectKeys(importers),
    (filePath) => !isTestCensusPath(filePath) &&
      !stringStartsWith(filePath, NODE_MODULES_PREFIX) &&
      fs.existsSync(path.join(root, filePath)),
  ));
  let addedTotal = 0;
  let removedTotal = 0;
  let changedCount = 0;
  let refusedCount = 0;
  const samples = [];
  for (let index = 0; index < sourcePaths.length; index += 1) {
    const src = sourcePaths[index];
    const verdict = categoryForPath(src, classes);
    if (!verdict.category) {
      refusedCount += 1;
      continue;
    }
    const owner = verdict.category === CATEGORY_OWNED ?
      verdict.subsystem : (subsystemForSourcePath(src).subsystem || null);
    const oldSet = baselineExtraTestsForPaths({
      changedPaths: [src], vanished: new Set(), classes, importers, baseTests: [],
    });
    const proposed = selectDailyProofPlan({root, changedPaths: [src], universe});
    const combinedEntries = [...proposed.tests, ...(proposed.observedElsewhere || [])];
    const newDirect = new Set(arrayMap(
      arrayFilter(combinedEntries, (entry) => arraySome(entry.reasons, isDirectOrNewReason)),
      (entry) => entry.path,
    ));
    const delta = diffSets(oldSet, newDirect);
    if (delta.added.length === 0 && delta.removed.length === 0) continue;
    changedCount += 1;
    addedTotal += delta.added.length;
    removedTotal += delta.removed.length;
    if (samples.length < SAMPLE_LIMIT) {
      samples.push({
        source: src,
        owner,
        addedCount: delta.added.length,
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
    totalAddedDirectEdges: addedTotal,
    totalRemovedDirectEdges: removedTotal,
    samples,
  };
}

function evaluatePushRange({root, universe, baseLine, headLine, classes, importers, costByFile}) {
  const headSpace = stringIndexOf(headLine, SPACE);
  const baseSpace = stringIndexOf(baseLine, SPACE);
  const headSha = stringSlice(headLine, 0, headSpace);
  const baseSha = stringSlice(baseLine, 0, baseSpace);
  const subject = stringSlice(headLine, headSpace + 1);
  const parsed = parseRangeChanges(root, baseSha, headSha);
  if (!parsed) return null;
  const proposed = selectDailyProofPlan({
    root, changedPaths: parsed.changedPaths, vanishedPaths: parsed.vanished, universe,
  });
  const proposedSet = new Set(arrayMap(proposed.tests, (entry) => entry.path));
  const baseline = baselinePlanSummary({
    proposed, changedPaths: parsed.changedPaths, vanished: parsed.vanished, classes, importers,
  });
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

function comparePushRanges({root, universe, pushCount, ref, classes, importers, costByFile}) {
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
      root, universe, baseLine: commits[index + 1], headLine: commits[index],
      classes, importers, costByFile,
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
 * Run zero-execution in-process old-vs-proposed selector comparison over all
 * current source paths and the last `pushCount` main push ranges.
 * @param {{root: string, pushCount?: number, ref?: string}} options
 * @return {Object}
 */
export function compareChangeSelectors({
  root, pushCount = DEFAULT_PUSH_COUNT, ref = DEFAULT_REF,
}) {
  const universe = loadDailySelectionUniverse(root);
  if (!universe.sealed.ok) {
    throw new Error(`sealed import graph unavailable: ${universe.sealed.problem}`);
  }
  const classes = universe.manifest.classes || {};
  const {importers} = universe.sealed;
  const costByFile = buildCostLookup(root, classes);
  const {primary} = universe;
  return {
    schemaVersion: 1,
    executedTestSuites: 0,
    evaluationModes: EVALUATION_MODE,
    historicalInputCaveat: HISTORICAL_INPUT_CAVEAT,
    allCurrentSources: compareAllCurrentSources({
      root, universe, classes, importers, costByFile, primary,
    }),
    lastMainPushes: comparePushRanges({
      root, universe, pushCount, ref, classes, importers, costByFile,
    }),
  };
}

function parseCliArgs(args) {
  let outPath = null;
  let pushCount = DEFAULT_PUSH_COUNT;
  let ref = DEFAULT_REF;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === OUT_FLAG) {
      outPath = args[index + 1];
      index += 1;
    } else if (args[index] === COUNT_FLAG) {
      pushCount = Number.parseInt(args[index + 1], DECIMAL_RADIX) || DEFAULT_PUSH_COUNT;
      index += 1;
    } else if (args[index] === REF_FLAG) {
      ref = args[index + 1];
      index += 1;
    }
  }
  return {outPath, pushCount, ref};
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const {outPath, pushCount, ref} = parseCliArgs(process.argv.slice(2));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), REPO_RELATIVE_UP);
  const report = compareChangeSelectors({root, pushCount, ref});
  const text = `${jsonStringify(report, null, 2)}${NEWLINE}`;
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), {recursive: true});
    fs.writeFileSync(outPath, text, UTF8);
  }
  const s = report.allCurrentSources;
  const p = report.lastMainPushes;
  process.stdout.write(
    `${CLI_HEADER}` +
    `  sources: ${s.totalSources} evaluated, ${s.sourcesWithDelta} with delta ` +
    `(+${s.totalAddedDirectEdges} added, -${s.totalRemovedDirectEdges} removed, ${s.sourcesRefused} refused)\n` +
    `  last ${p.evaluated} pushes: baseline=${p.totalBaselineTests} -> proposed=${p.totalProposedTests} ` +
    `(+${p.totalAddedTests}, -${p.totalRemovedTests}), ` +
    `estFileTime ${(p.totalBaselineEstimatedMs / MS_PER_SECOND).toFixed(1)}s -> ` +
    `${(p.totalProposedEstimatedMs / MS_PER_SECOND).toFixed(1)}s\n`,
  );
}

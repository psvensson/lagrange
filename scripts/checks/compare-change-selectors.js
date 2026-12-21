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
  CATEGORY_OWNED, REASON_RUNTIME_COVERAGE, SELECTION_REFUSED,
} from './change-selection-constants.js';
import {categoryForPath, isInertPath, subsystemForSourcePath} from './change-selection.js';
import {loadDailySelectionUniverse, selectDailyProofPlan} from './daily-change-selection.js';
import {contractsForChangedPath, evaluateCoupledPairGuards, expandContractTests}
  from './impact-contract-registry.js';
import {observersOf} from './test-subsystem-classification.js';
import {OBSERVATION_KIND_FILE} from './test-subsystem-classification-constants.js';
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {isTestCensusPath} from './test-primary-classification.js';
import {PRIMARY_CLASS_CONVERGENCE_PROBE, PRIMARY_CLASS_PACKAGING}
  from './test-primary-classification-constants.js';
import {estimateFileCosts, lastResultsRoots, planClassifiedTestFiles}
  from '../run-classified-test-files.js';
import {isDirectExecution} from '../entrypoint-identity.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const jsonParse = JSON.parse.bind(JSON);
const jsonStringify = JSON.stringify.bind(JSON);
const mathRound = Math.round;
const numberParseInt = Number.parseInt;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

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
  /^docs\//u, /^data\//u, /^architecture\/(?!models\/|contracts\/invariants\.json$)/u,
]);
const STATUS_DELETE = 'D';
const STATUS_RENAME = 'R';
const OUT_FLAG = '--out';
const COUNT_FLAG = '--count';
const REF_FLAG = '--ref';
const PUSH_RANGES_FLAG = '--push-ranges';
const FIRST_PARENT_FLAG = '--first-parent';
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const JSON_SUFFIX = '.json';
const PUBLISH_RECEIPTS_DIR = 'publish-receipts';
const MAIN_REMOTE_REF = 'refs/heads/main';
const LINEAGE_SCAN_LIMIT = '1000';
const GIT_COMMON_DIR_ARGS = Object.freeze(['rev-parse', '--git-common-dir']);
const GIT_CAT_COMMIT_ARGS = Object.freeze(['cat-file', '-e']);
const GIT_COMMIT_SUFFIX = '^{commit}';
const GIT_REV_LIST_COUNT_ARGS = Object.freeze(['rev-list', '--count']);
const GIT_REV_LIST_LINEAGE_ARGS = Object.freeze(['rev-list', '--first-parent', '-n', LINEAGE_SCAN_LIMIT]);
const GIT_SHOW_SUBJECT_ARGS = Object.freeze(['show', '-s', '--format=%s']);
const GIT_DIFF_NAME_STATUS_ARGS = Object.freeze(['diff', '--name-status', '-M']);
const GIT_LOG_FIRST_PARENT_ARGS = Object.freeze(['log', '--first-parent', '-n']);
const GIT_LOG_FORMAT_ARG = '--format=%H %s';
const REPO_RELATIVE_UP = '../..';
const CLOUD_TOOLS_CONTRACT = 'cloud-benchmark-provisioning-tools';
const RUNTIME_REASON_PREFIX = `${REASON_RUNTIME_COVERAGE}:`;
const HISTORICAL_INPUT_CAVEAT =
  'Ranges use historical base..head Git diffs projected onto the CURRENT ' +
  'sealed import graph and test census (historical import-graph files are gitignored). ' +
  'Historical paths deleted before HEAD are counted in unavailableHistoricalPaths.';
const HISTORICAL_RECONSTRUCTION_UNAVAILABLE_REASON =
  'historical-sealed-import-graph-not-retained-in-git';
const SEALED_GRAPH_ERROR_PREFIX =
  'compare-change-selectors requires a valid sealed import graph: ';
const SEALED_GRAPH_UNREADABLE = 'unreadable';
const CLI_HEADER = 'compare-change-selectors (0 suites executed):\n';
const EVALUATION_MODE = Object.freeze({
  CURRENT_GRAPH_PROJECTION: 'current-sealed-graph-projection',
  HISTORICAL_RECONSTRUCTION: 'historical-sealed-graph-reconstruction',
});
const RANGE_SOURCE = Object.freeze({
  ACTUAL_PUSH_RANGES: 'actual-push-ranges', FIRST_PARENT_COMMITS: 'first-parent-commits',
});
const RANGE_SOURCE_DETAIL = Object.freeze({
  EXPLICIT_PUSH_RANGES: 'explicit-push-ranges', LOCAL_PUBLISH_RECEIPTS: 'local-publish-receipts',
  GIT_FIRST_PARENT_LOG: 'git-first-parent-log',
});
const MISSING_RANGE_REASON = Object.freeze({
  INVALID_SHA: 'invalid-sha', BASE_COMMIT_UNRESOLVABLE: 'base-commit-unresolvable',
  HEAD_COMMIT_UNRESOLVABLE: 'head-commit-unresolvable', GIT_DIFF_UNAVAILABLE: 'git-diff-unavailable',
  INSUFFICIENT_HISTORY: 'insufficient-history',
  MALFORMED_PUBLISH_RECEIPT: 'malformed-publish-receipt',
});
const RECEIPT_STATUS = Object.freeze({VALID: 'valid', IGNORED: 'ignored', MALFORMED: 'malformed'});
const RECONSTRUCTION_STATUS = Object.freeze({UNAVAILABLE: 'unavailable'});

function gitLines(root, args) {
  const result = spawnGit(args, {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  if (result.status !== EXIT_SUCCESS) return null;
  return arrayFilter(stringSplit(String(result.stdout ?? ''), NEWLINE), Boolean);
}

function buildCostLookup(root, classes) {
  const costs = estimateFileCosts(
    planClassifiedTestFiles(root, arraySort(objectKeys(classes))), lastResultsRoots(root),
  );
  const byFile = new Map();
  for (let i = 0; i < costs.length; i += 1) byFile.set(costs[i].file, costs[i].ms);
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

function indexObservedFiles(index, testPath, files) {
  for (let j = 0; j < files.length; j += 1) {
    const observed = files[j];
    const list = index.get(observed);
    if (!list) index.set(observed, [testPath]);
    else if (list[list.length - 1] !== testPath) list.push(testPath);
  }
}

function buildFileObserverIndex(observations, classes) {
  const index = new Map();
  const testPaths = arraySort(objectKeys(observations || {}));
  for (let i = 0; i < testPaths.length; i += 1) {
    const testPath = testPaths[i];
    if (!objectHasOwn(classes, testPath)) continue;
    const files = observations[testPath]?.[OBSERVATION_KIND_FILE];
    if (Array.isArray(files)) indexObservedFiles(index, testPath, files);
  }
  return index;
}

function addBaselineObservers(selected, observations, changedPath, classes, fileObserverIndex) {
  if (fileObserverIndex) {
    const tests = fileObserverIndex.get(changedPath);
    if (!tests) return;
    for (let index = 0; index < tests.length; index += 1) selected.add(tests[index]);
    return;
  }
  const observers = observersOf(observations, changedPath, classes);
  for (let index = 0; index < observers.length; index += 1) {
    if (observers[index].kind === OBSERVATION_KIND_FILE) selected.add(observers[index].test);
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

function evaluateBaselineDailyPlan({changedPaths, vanished, universe, fileObserverIndex = null}) {
  const classes = universe.manifest?.classes || {};
  const observations = universe.manifest?.observations || {};
  const importers = universe.sealed?.importers || {};
  const selected = new Set();
  const sourcePaths = [];
  let hasNonInert = false;
  for (let index = 0; index < changedPaths.length; index += 1) {
    const changedPath = changedPaths[index];
    addBaselineObservers(selected, observations, changedPath, classes, fileObserverIndex);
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
  return {added: arraySort(added), removed: arraySort(removed), unchanged: arraySort(unchanged)};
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
    changedPaths: arraySort([...changed]), vanished,
    unavailableInCurrentTree: arraySort(unavailableInCurrentTree),
  };
}

function isRuntimeOnlyEntry(entry) {
  return entry.reasons.length > 0 &&
    !arraySome(entry.reasons, (reason) => !stringStartsWith(reason, RUNTIME_REASON_PREFIX));
}

function compareAllCurrentSources({
  root, universe, classes, importers, costByFile, primary, fileObserverIndex,
}) {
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
      root, changedPaths: [src], vanished: new Set(), universe, fileObserverIndex,
    });
    const proposed = selectDailyProofPlan({root, changedPaths: [src], universe});
    if (proposed.kind === SELECTION_REFUSED || baseline.refused) {
      refusedCount += 1;
      continue;
    }
    const proposedSet = new Set(arrayMap(proposed.tests, (entry) => entry.path));
    const runtimeOnlySet = new Set(
      arrayMap(arrayFilter(proposed.tests, isRuntimeOnlyEntry), (entry) => entry.path),
    );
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
        source: src, owner, addedStaticCount: staticAdded.length,
        addedRuntimeCount: runtimeAdded.length, removedCount: delta.removed.length,
        addedEstimatedMs: sumEstimatedMs(delta.added, costByFile),
      });
    }
  }
  return {
    totalSources: sourcePaths.length,
    classifiedPackagingTests: arrayFilter(
      objectKeys(primary), (item) => primary[item] === PRIMARY_CLASS_PACKAGING,
    ).length,
    sourcesWithDelta: changedCount, sourcesRefused: refusedCount,
    totalAddedStaticEdges: addedStaticTotal, totalAddedRuntimeEdges: addedRuntimeTotal,
    totalAddedDirectEdges: addedStaticTotal + addedRuntimeTotal,
    totalRemovedDirectEdges: removedTotal, samples,
  };
}

function isValidFullSha(value) {
  return typeof value === 'string' && regExpTest(FULL_SHA_PATTERN, value);
}

function gitStatusZero(root, args) {
  const result = spawnGit(args, {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  return result.status === EXIT_SUCCESS;
}

function gitFirstLine(root, args) {
  const lines = gitLines(root, args);
  return lines && lines.length > 0 ? stringTrim(lines[0]) : null;
}

function resolvePublishReceiptsDir(root, explicitDir) {
  if (typeof explicitDir === 'string' && explicitDir.length > 0) return explicitDir;
  const commonDir = gitFirstLine(root, GIT_COMMON_DIR_ARGS);
  if (!commonDir) return null;
  return path.join(path.resolve(root, commonDir), PUBLISH_RECEIPTS_DIR);
}

function parseReceiptJson(filePath) {
  try {
    return {ok: true, value: jsonParse(fs.readFileSync(filePath, UTF8))};
  } catch (error) {
    return {ok: false, error: error?.message || ''};
  }
}

function readPublishReceiptCandidate(filePath) {
  const file = path.basename(filePath);
  const parsed = parseReceiptJson(filePath);
  const rec = parsed.ok && parsed.value && typeof parsed.value === 'object' &&
    !Array.isArray(parsed.value) ? parsed.value : null;
  const validShas = Boolean(
    rec && isValidFullSha(rec.remoteBefore) && isValidFullSha(rec.remoteAfter),
  );
  const status = !rec ? RECEIPT_STATUS.MALFORMED :
    rec.remoteRef !== MAIN_REMOTE_REF ? RECEIPT_STATUS.IGNORED :
      !validShas ? RECEIPT_STATUS.MALFORMED :
        rec.remoteBefore === rec.remoteAfter ? RECEIPT_STATUS.IGNORED : RECEIPT_STATUS.VALID;
  return status !== RECEIPT_STATUS.VALID ? {status, file} : {
    status,
    range: {
      baseSha: rec.remoteBefore, headSha: rec.remoteAfter,
      publishedAt: typeof rec.publishedAt === 'string' ? rec.publishedAt : null,
      label: typeof rec.head === 'string' ? stringSlice(rec.head, 0, SHORT_SHA_LEN) : null,
    },
  };
}

function compareReceiptsDesc(left, right) {
  const leftAt = left.publishedAt || '';
  const rightAt = right.publishedAt || '';
  if (rightAt !== leftAt) return rightAt < leftAt ? -1 : 1;
  return right.headSha < left.headSha ? -1 : 1;
}

function loadLocalPublishPushRanges({root, ref, pushCount, publishReceiptsDir}) {
  const dir = resolvePublishReceiptsDir(root, publishReceiptsDir);
  if (!dir || !fs.existsSync(dir)) return {candidates: [], malformedReceipts: []};
  const lineage = new Set(gitLines(root, [...GIT_REV_LIST_LINEAGE_ARGS, ref]) || []);
  if (lineage.size === 0) return {candidates: [], malformedReceipts: []};
  const candidates = [];
  const malformedReceipts = [];
  for (const name of fs.readdirSync(dir)) {
    if (!stringEndsWith(name, JSON_SUFFIX)) continue;
    const parsed = readPublishReceiptCandidate(path.join(dir, name));
    if (parsed.status === RECEIPT_STATUS.MALFORMED) malformedReceipts.push(parsed.file);
    else if (parsed.status === RECEIPT_STATUS.VALID && lineage.has(parsed.range.headSha)) {
      candidates.push(parsed.range);
    }
  }
  arraySort(malformedReceipts);
  arraySort(candidates, compareReceiptsDesc);
  const seen = new Set();
  const deduped = [];
  for (let index = 0; index < candidates.length && deduped.length < pushCount; index += 1) {
    const key = `${candidates[index].baseSha}..${candidates[index].headSha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidates[index]);
  }
  return {candidates: deduped, malformedReceipts};
}

function loadFirstParentCommitRanges({root, ref, pushCount}) {
  const commits = gitLines(root, [
    ...GIT_LOG_FIRST_PARENT_ARGS, String(pushCount + 1), GIT_LOG_FORMAT_ARG, ref,
  ]) || [];
  const ranges = [];
  for (let index = 0; index + 1 < commits.length && ranges.length < pushCount; index += 1) {
    const headSpace = stringIndexOf(commits[index], SPACE);
    const baseSpace = stringIndexOf(commits[index + 1], SPACE);
    ranges.push({
      baseSha: stringSlice(commits[index + 1], 0, baseSpace),
      headSha: stringSlice(commits[index], 0, headSpace),
      subject: stringSlice(commits[index], headSpace + 1),
      publishedAt: null, label: null,
    });
  }
  return ranges;
}

function rangeSelection(
  rangeSource, rangeSourceDetail, requested, candidates, malformedReceipts = [],
) {
  return {rangeSource, rangeSourceDetail, requested, candidates, malformedReceipts};
}

function resolveCandidateRanges({
  root, ref, pushCount, pushRanges, publishReceiptsDir, useFirstParentCommits,
}) {
  if (Array.isArray(pushRanges)) {
    const limit = Number.isInteger(pushCount) && pushCount > 0 ? pushCount : pushRanges.length;
    return rangeSelection(RANGE_SOURCE.ACTUAL_PUSH_RANGES,
      RANGE_SOURCE_DETAIL.EXPLICIT_PUSH_RANGES, limit, arraySlice(pushRanges, 0, limit));
  }
  const effectiveCount = Number.isInteger(pushCount) && pushCount > 0 ?
    pushCount : DEFAULT_PUSH_COUNT;
  if (!useFirstParentCommits) {
    const receipts = loadLocalPublishPushRanges(
      {root, ref, pushCount: effectiveCount, publishReceiptsDir},
    );
    if (receipts.candidates.length > 0 || receipts.malformedReceipts.length > 0) {
      return rangeSelection(RANGE_SOURCE.ACTUAL_PUSH_RANGES,
        RANGE_SOURCE_DETAIL.LOCAL_PUBLISH_RECEIPTS,
        effectiveCount, receipts.candidates, receipts.malformedReceipts);
    }
  }
  return rangeSelection(RANGE_SOURCE.FIRST_PARENT_COMMITS,
    RANGE_SOURCE_DETAIL.GIT_FIRST_PARENT_LOG, effectiveCount,
    loadFirstParentCommitRanges({root, ref, pushCount: effectiveCount}));
}

function missingRangeRecord(index, candidate, reason) {
  return {
    index, reason,
    baseSha: typeof candidate?.baseSha === 'string' ? candidate.baseSha : null,
    headSha: typeof candidate?.headSha === 'string' ? candidate.headSha : null,
    label: typeof candidate?.label === 'string' ? candidate.label : null,
  };
}

function failRange(index, candidate, reason) {
  return {ok: false, missing: missingRangeRecord(index, candidate, reason)};
}

function validateAndParseRange(root, candidate, index) {
  const baseSha = candidate?.baseSha;
  const headSha = candidate?.headSha;
  if (!isValidFullSha(baseSha) || !isValidFullSha(headSha)) {
    return failRange(index, candidate, MISSING_RANGE_REASON.INVALID_SHA);
  }
  if (!gitStatusZero(root, [...GIT_CAT_COMMIT_ARGS, `${baseSha}${GIT_COMMIT_SUFFIX}`])) {
    return failRange(index, candidate, MISSING_RANGE_REASON.BASE_COMMIT_UNRESOLVABLE);
  }
  if (!gitStatusZero(root, [...GIT_CAT_COMMIT_ARGS, `${headSha}${GIT_COMMIT_SUFFIX}`])) {
    return failRange(index, candidate, MISSING_RANGE_REASON.HEAD_COMMIT_UNRESOLVABLE);
  }
  const parsed = parseRangeChanges(root, baseSha, headSha);
  if (!parsed) return failRange(index, candidate, MISSING_RANGE_REASON.GIT_DIFF_UNAVAILABLE);
  const countText = gitFirstLine(root, [...GIT_REV_LIST_COUNT_ARGS, `${baseSha}..${headSha}`]);
  const commitCount = countText !== null ? numberParseInt(countText, DECIMAL_RADIX) : null;
  const subject = typeof candidate?.subject === 'string' && candidate.subject.length > 0 ?
    candidate.subject : (gitFirstLine(root, [...GIT_SHOW_SUBJECT_ARGS, headSha]) || '');
  return {ok: true, baseSha, headSha, subject, commitCount, parsed};
}

function evaluateSingleRange({root, universe, candidate, index, costByFile, fileObserverIndex}) {
  const validated = validateAndParseRange(root, candidate, index);
  if (!validated.ok) return validated;
  const {baseSha, headSha, subject, commitCount, parsed} = validated;
  const proposed = selectDailyProofPlan({
    root, changedPaths: parsed.changedPaths, vanishedPaths: parsed.vanished,
    baseCommit: baseSha, universe,
  });
  const baseline = evaluateBaselineDailyPlan({
    root, changedPaths: parsed.changedPaths, vanished: parsed.vanished, universe, fileObserverIndex,
  });
  const proposedSet = new Set(arrayMap(proposed.tests, (entry) => entry.path));
  const delta = diffSets(baseline.testSet, proposedSet);
  const baseMs = sumEstimatedMs([...baseline.testSet], costByFile);
  const propMs = sumEstimatedMs([...proposedSet], costByFile);
  return {
    ok: true,
    row: {
      baseSha: stringSlice(baseSha, 0, SHORT_SHA_LEN),
      headSha: stringSlice(headSha, 0, SHORT_SHA_LEN),
      fullBaseSha: baseSha, fullHeadSha: headSha, commitCount,
      publishedAt: candidate?.publishedAt ?? null, label: candidate?.label ?? null,
      subject: stringSlice(subject, 0, SUBJECT_LIMIT),
      changedCount: parsed.changedPaths.length,
      unavailableHistoricalPaths: parsed.unavailableInCurrentTree.length,
      baselineCount: baseline.testSet.size, proposedCount: proposedSet.size,
      addedCount: delta.added.length, removedCount: delta.removed.length,
      unchangedCount: delta.unchanged.length, baselineRefused: baseline.refused,
      refused: proposed.kind === SELECTION_REFUSED, baselineLive: baseline.live,
      proposedLive: proposed.runLiveE2e,
      deferredBroadUtilities: proposed.deferredBroadUtilities || [],
      observedElsewhereCount: (proposed.observedElsewhere || []).length,
      unavailableTestsCount: (proposed.unavailableTests || []).length,
      baselineEstimatedMs: baseMs, proposedEstimatedMs: propMs,
      addedEstimatedMs: sumEstimatedMs(delta.added, costByFile),
    },
  };
}

function comparePushRanges({
  root, universe, pushCount, ref, pushRanges, publishReceiptsDir,
  useFirstParentCommits, costByFile, fileObserverIndex,
}) {
  const resolved = resolveCandidateRanges({
    root, ref, pushCount, pushRanges, publishReceiptsDir, useFirstParentCommits,
  });
  const entries = [];
  const missingRanges = arrayMap(resolved.malformedReceipts, (file) =>
    missingRangeRecord(null, {label: file}, MISSING_RANGE_REASON.MALFORMED_PUBLISH_RECEIPT));
  const totals = {baseline: 0, proposed: 0, baselineMs: 0, proposedMs: 0, removed: 0, commits: 0};
  for (let index = 0; index < resolved.candidates.length; index += 1) {
    const outcome = evaluateSingleRange({
      root, universe, candidate: resolved.candidates[index], index, costByFile, fileObserverIndex,
    });
    if (!outcome.ok) {
      missingRanges.push(outcome.missing);
      continue;
    }
    const row = outcome.row;
    totals.baseline += row.baselineCount;
    totals.proposed += row.proposedCount;
    totals.baselineMs += row.baselineEstimatedMs;
    totals.proposedMs += row.proposedEstimatedMs;
    totals.removed += row.removedCount;
    if (Number.isInteger(row.commitCount)) totals.commits += row.commitCount;
    entries.push(row);
  }
  if (resolved.candidates.length < resolved.requested) {
    missingRanges.push(missingRangeRecord(
      resolved.candidates.length, null, MISSING_RANGE_REASON.INSUFFICIENT_HISTORY,
    ));
  }
  return {
    rangeSource: resolved.rangeSource, rangeSourceDetail: resolved.rangeSourceDetail,
    requested: resolved.requested, evaluated: entries.length,
    unavailableRanges: missingRanges.length, missingRanges,
    totalCommitsSpanned: totals.commits, totalBaselineTests: totals.baseline,
    totalProposedTests: totals.proposed,
    totalAddedTests: totals.proposed - totals.baseline + totals.removed,
    totalRemovedTests: totals.removed, totalBaselineEstimatedMs: totals.baselineMs,
    totalProposedEstimatedMs: totals.proposedMs, entries,
  };
}

function buildHistoricalReconstructionSection(rangeSummary) {
  const missingRanges = [
    ...arrayMap(rangeSummary.entries, (entry) => ({
      baseSha: entry.fullBaseSha, headSha: entry.fullHeadSha,
      reason: HISTORICAL_RECONSTRUCTION_UNAVAILABLE_REASON,
    })),
    ...arrayMap(rangeSummary.missingRanges, ({baseSha, headSha, reason}) =>
      ({baseSha, headSha, reason})),
  ];
  return {
    mode: EVALUATION_MODE.HISTORICAL_RECONSTRUCTION, available: false,
    status: RECONSTRUCTION_STATUS.UNAVAILABLE, reason: HISTORICAL_RECONSTRUCTION_UNAVAILABLE_REASON,
    evaluatedRanges: 0, missingRanges,
  };
}

/**
 * Run zero-execution in-process independent baseline-vs-proposed comparison
 * over all current source paths and actual push ranges (or explicitly labeled
 * first-parent commit ranges when push receipts/ranges are absent).
 * @param {Object} options
 * @return {Object}
 */
export function compareChangeSelectors({
  root, pushCount = null, ref = DEFAULT_REF, pushRanges = null,
  publishReceiptsDir = null, useFirstParentCommits = false,
}) {
  const universe = loadDailySelectionUniverse(root);
  if (!universe.sealed?.ok) {
    throw new Error(
      `${SEALED_GRAPH_ERROR_PREFIX}${universe.sealed?.problem || SEALED_GRAPH_UNREADABLE}`,
    );
  }
  const classes = universe.manifest?.classes || {};
  const importers = universe.sealed?.importers || {};
  const fileObserverIndex = buildFileObserverIndex(universe.manifest?.observations || {}, classes);
  const costByFile = buildCostLookup(root, classes);
  const allCurrentSources = compareAllCurrentSources({
    root, universe, classes, importers, costByFile, primary: universe.primary, fileObserverIndex,
  });
  const ranges = comparePushRanges({
    root, universe, pushCount, ref, pushRanges, publishReceiptsDir,
    useFirstParentCommits, costByFile, fileObserverIndex,
  });
  return {
    generatedAt: new Date().toISOString(), executedTestSuites: 0,
    evaluationModes: EVALUATION_MODE,
    currentGraphProjection: {
      mode: EVALUATION_MODE.CURRENT_GRAPH_PROJECTION, caveat: HISTORICAL_INPUT_CAVEAT,
      allCurrentSources, ranges,
    },
    historicalReconstruction: buildHistoricalReconstructionSection(ranges),
  };
}

function readPushRangesFile(filePath) {
  const parsed = jsonParse(fs.readFileSync(filePath, UTF8));
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.ranges)) return parsed.ranges;
  throw new Error(`Invalid --push-ranges JSON in ${filePath}: expected array or {ranges: []}`);
}

const VALUE_CLI_FLAGS = Object.freeze({
  [OUT_FLAG]: ['outFile', (v) => v],
  [COUNT_FLAG]: ['pushCount', (v) => numberParseInt(v, DECIMAL_RADIX)],
  [REF_FLAG]: ['ref', (v) => v],
  [PUSH_RANGES_FLAG]: ['pushRangesFile', (v) => v],
});

function parseCliArgs(argv) {
  const opts = {
    outFile: null, pushCount: null, ref: DEFAULT_REF,
    pushRangesFile: null, useFirstParentCommits: false,
  };
  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === FIRST_PARENT_FLAG) opts.useFirstParentCommits = true;
    else if (objectHasOwn(VALUE_CLI_FLAGS, flag) && argv[index + 1]) {
      const [key, parse] = VALUE_CLI_FLAGS[flag];
      opts[key] = parse(argv[++index]);
    }
  }
  return opts;
}

function formatSummaryLine(report) {
  const src = report.currentGraphProjection.allCurrentSources;
  const ranges = report.currentGraphProjection.ranges;
  const hist = report.historicalReconstruction;
  const baseSec = (ranges.totalBaselineEstimatedMs / MS_PER_SECOND).toFixed(1);
  const propSec = (ranges.totalProposedEstimatedMs / MS_PER_SECOND).toFixed(1);
  return `${CLI_HEADER}` +
    `  currentGraphProjection.sources: ${src.totalSources} evaluated, ${src.sourcesWithDelta} with delta ` +
    `(+${src.totalAddedStaticEdges} static, +${src.totalAddedRuntimeEdges} runtime, ` +
    `-${src.totalRemovedDirectEdges} removed, ${src.sourcesRefused} refused)\n` +
    `  currentGraphProjection.ranges [${ranges.rangeSource}/${ranges.rangeSourceDetail}]: ` +
    `${ranges.evaluated}/${ranges.requested} evaluated (${ranges.unavailableRanges} missing, ` +
    `${ranges.totalCommitsSpanned} commits spanned), ` +
    `tests ${ranges.totalBaselineTests} -> ${ranges.totalProposedTests} ` +
    `(+${ranges.totalAddedTests}/-${ranges.totalRemovedTests}), ` +
    `est ${baseSec}s -> ${propSec}s\n` +
    `  historicalReconstruction: ${hist.status} (${hist.reason}; ` +
    `${hist.missingRanges.length} ranges unverified historically)\n`;
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), REPO_RELATIVE_UP);
  const {outFile, pushCount, ref, pushRangesFile, useFirstParentCommits} =
    parseCliArgs(process.argv);
  const pushRanges = pushRangesFile ? readPushRangesFile(pushRangesFile) : null;
  const report = compareChangeSelectors({root, pushCount, ref, pushRanges, useFirstParentCommits});
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), {recursive: true});
    fs.writeFileSync(outFile, `${jsonStringify(report, null, 2)}${NEWLINE}`, UTF8);
  }
  process.stdout.write(formatSummaryLine(report));
}

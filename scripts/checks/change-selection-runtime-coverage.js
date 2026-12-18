// Strictly additive runtime file-to-test coverage edge loader for Tier 1
// daily selection. Reads test/shards/impact-coverage.json, checks exact
// per-file SHA-256 content freshness without lowering freshness thresholds,
// and only ever adds classified test edges. Missing, corrupt, partial or stale
// snapshots never prune static, contract or spine obligations.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  COVERAGE_SCHEMA_VERSION,
  PROOF_CONE_COVERAGE_PATH,
} from './impact-proof-cone-constants.js';
import {
  appendArrayValue,
  createOrderedStringMap,
  createOrderedStringSet,
  orderedStringMapGet,
  orderedStringMapHas,
  orderedStringMapSet,
  orderedStringSetAdd,
  orderedStringSetValues,
  sortStrings,
} from './change-proof-string-collections.js';

const jsonParse = JSON.parse.bind(JSON);
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

const UTF8 = 'utf8';
const DIGEST_ALGO = 'sha256';
const DIGEST_ENC = 'hex';
const NO_DIGEST = null;
const NO_SNAPSHOT = null;
const COVERAGE_STATUS = Object.freeze({
  AVAILABLE: 'available',
  MISSING: 'missing',
  INVALID: 'invalid',
});

function fileSha256(root, relativePath) {
  const absolute = path.join(root, relativePath);
  if (!fs.existsSync(absolute)) return NO_DIGEST;
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile()) return NO_DIGEST;
  return createHash(DIGEST_ALGO).update(fs.readFileSync(absolute)).digest(DIGEST_ENC);
}

function buildReverseIndex(testsMap, classes) {
  const bySource = createOrderedStringMap();
  const testNames = objectKeys(testsMap);
  for (let index = 0; index < testNames.length; index += 1) {
    const testPath = testNames[index];
    if (!objectHasOwn(classes, testPath)) continue;
    const covered = testsMap[testPath];
    if (!Array.isArray(covered)) continue;
    for (let itemIndex = 0; itemIndex < covered.length; itemIndex += 1) {
      const sourcePath = covered[itemIndex];
      if (typeof sourcePath !== 'string' || sourcePath.length === 0) continue;
      if (!orderedStringMapHas(bySource, sourcePath)) {
        orderedStringMapSet(bySource, sourcePath, createOrderedStringSet());
      }
      orderedStringSetAdd(orderedStringMapGet(bySource, sourcePath), testPath);
    }
  }
  return bySource;
}

function isValidCoverageSnapshot(parsed) {
  return Boolean(
    parsed && typeof parsed === 'object' &&
    parsed.schemaVersion === COVERAGE_SCHEMA_VERSION &&
    parsed.tests && typeof parsed.tests === 'object' && !Array.isArray(parsed.tests) &&
    parsed.fileDigests && typeof parsed.fileDigests === 'object' &&
    !Array.isArray(parsed.fileDigests),
  );
}

function loadRuntimeCoverageSnapshot(root) {
  const filePath = path.join(root, PROOF_CONE_COVERAGE_PATH);
  if (!fs.existsSync(filePath)) {
    return {status: COVERAGE_STATUS.MISSING, snapshot: NO_SNAPSHOT};
  }
  try {
    const parsed = jsonParse(fs.readFileSync(filePath, UTF8));
    return isValidCoverageSnapshot(parsed) ?
      {status: COVERAGE_STATUS.AVAILABLE, snapshot: parsed} :
      {status: COVERAGE_STATUS.INVALID, snapshot: NO_SNAPSHOT};
  } catch {
    return {status: COVERAGE_STATUS.INVALID, snapshot: NO_SNAPSHOT};
  }
}

export function preloadRuntimeCoverage(root, classes) {
  const loaded = loadRuntimeCoverageSnapshot(root);
  if (loaded.status !== COVERAGE_STATUS.AVAILABLE) return loaded;
  return {...loaded, bySource: buildReverseIndex(loaded.snapshot.tests, classes)};
}

/**
 * Resolve fresh runtime-observed test edges for `sourcePaths`. Strictly
 * additive: stale, missing, partial or corrupt snapshots return zero edges
 * and explicitly report status so callers never prune obligations.
 * @param {{root: string, sourcePaths: string[], classes: Object<string, string>,
 *   isBroadUtility: Function, preloaded?: Object|null}} input
 * @return {{status: string, observedTestCount: number, freshPaths: string[],
 *   stalePaths: string[], edges: Array<{source: string, tests: string[]}>}}
 */
export function resolveFreshRuntimeCoverageEdges({
  root, sourcePaths, classes, isBroadUtility, preloaded = null,
}) {
  const loaded = preloaded ?? loadRuntimeCoverageSnapshot(root);
  if (loaded.status !== COVERAGE_STATUS.AVAILABLE) {
    return {
      status: loaded.status,
      observedTestCount: 0,
      freshPaths: [],
      stalePaths: [],
      edges: [],
    };
  }
  const {snapshot} = loaded;
  const bySource = loaded.bySource ?? buildReverseIndex(snapshot.tests, classes);
  const freshPaths = [];
  const stalePaths = [];
  const edges = [];
  for (let index = 0; index < sourcePaths.length; index += 1) {
    const sourcePath = sourcePaths[index];
    if (isBroadUtility(sourcePath) || !orderedStringMapHas(bySource, sourcePath)) continue;
    const expected = objectHasOwn(snapshot.fileDigests, sourcePath) ?
      snapshot.fileDigests[sourcePath] : NO_DIGEST;
    const actual = fileSha256(root, sourcePath);
    if (typeof expected === 'string' && actual !== NO_DIGEST && expected === actual) {
      appendArrayValue(freshPaths, sourcePath);
      const tests = sortStrings(orderedStringSetValues(orderedStringMapGet(bySource, sourcePath)));
      appendArrayValue(edges, {source: sourcePath, tests});
    } else {
      appendArrayValue(stalePaths, sourcePath);
    }
  }
  return {
    status: loaded.status,
    observedTestCount: objectKeys(snapshot.tests).length,
    freshPaths: sortStrings(freshPaths),
    stalePaths: sortStrings(stalePaths),
    edges,
  };
}

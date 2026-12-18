// Strictly additive runtime file-to-test coverage edge loader for Tier 1
// daily selection. Reads test/shards/impact-coverage.json, enforces strict
// realpath containment (rejecting symlinked leaves and symlinked ancestor
// escapes), verifies BOTH the pre-edit source blob digest (at `baseCommit`,
// or live disk when no base commit is given) AND each candidate test file's
// own live digest against `snapshot.fileDigests` without lowering freshness
// thresholds, and only ever adds classified test edges. Missing, corrupt,
// partial or stale snapshots never prune static, contract or spine obligations.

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
import {spawnGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';

const jsonParse = JSON.parse.bind(JSON);
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const DIGEST_ALGO = 'sha256';
const DIGEST_ENC = 'hex';
const NO_DIGEST = null;
const NO_SNAPSHOT = null;
const EXIT_SUCCESS = 0;
const GIT_CAT_FILE_BLOB_ARGS = Object.freeze(['cat-file', 'blob']);
const GIT_SPEC_SEPARATOR = ':';
const COVERAGE_STATUS = Object.freeze({
  AVAILABLE: 'available',
  MISSING: 'missing',
  INVALID: 'invalid',
});

function resolveRealRoot(root) {
  try {
    return fs.realpathSync(root);
  } catch {
    return NO_DIGEST;
  }
}

function isContainedPath(realRoot, realTarget) {
  return realRoot !== NO_DIGEST &&
    stringStartsWith(realTarget, `${realRoot}${path.sep}`);
}

function fileSha256(root, realRoot, relativePath) {
  if (realRoot === NO_DIGEST) return NO_DIGEST;
  const absolute = path.join(root, relativePath);
  let lstat;
  try {
    lstat = fs.lstatSync(absolute);
  } catch {
    return NO_DIGEST;
  }
  if (!lstat.isFile()) return NO_DIGEST;
  let realTarget;
  try {
    realTarget = fs.realpathSync(absolute);
  } catch {
    return NO_DIGEST;
  }
  if (!isContainedPath(realRoot, realTarget)) return NO_DIGEST;
  return createHash(DIGEST_ALGO).update(fs.readFileSync(realTarget)).digest(DIGEST_ENC);
}

function gitBlobSha256(root, baseCommit, relativePath) {
  const result = spawnGit(
    [...GIT_CAT_FILE_BLOB_ARGS, `${baseCommit}${GIT_SPEC_SEPARATOR}${relativePath}`],
    {cwd: root, encoding: null, env: gitProcessEnvironment()},
  );
  if (result.status !== EXIT_SUCCESS || !Buffer.isBuffer(result.stdout)) return NO_DIGEST;
  return createHash(DIGEST_ALGO).update(result.stdout).digest(DIGEST_ENC);
}

function resolveSourceDigest({root, realRoot, sourcePath, baseCommit, baseDigests}) {
  if (baseDigests && objectHasOwn(baseDigests, sourcePath)) {
    return typeof baseDigests[sourcePath] === 'string' ? baseDigests[sourcePath] : NO_DIGEST;
  }
  if (typeof baseCommit === 'string' && baseCommit.length > 0) {
    return gitBlobSha256(root, baseCommit, sourcePath);
  }
  return fileSha256(root, realRoot, sourcePath);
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
  return {
    ...loaded,
    realRoot: resolveRealRoot(root),
    bySource: buildReverseIndex(loaded.snapshot.tests, classes),
  };
}

function freshCandidateTests({root, realRoot, candidates, fileDigests, testDigestCache}) {
  const fresh = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const testPath = candidates[index];
    const expectedTest = objectHasOwn(fileDigests, testPath) ? fileDigests[testPath] : NO_DIGEST;
    if (typeof expectedTest !== 'string') continue;
    let actualTest;
    if (testDigestCache.has(testPath)) {
      actualTest = testDigestCache.get(testPath);
    } else {
      actualTest = fileSha256(root, realRoot, testPath);
      testDigestCache.set(testPath, actualTest);
    }
    if (actualTest !== NO_DIGEST && actualTest === expectedTest) {
      appendArrayValue(fresh, testPath);
    }
  }
  return sortStrings(fresh);
}

function emptyResolution(status) {
  return {status, observedTestCount: 0, freshPaths: [], stalePaths: [], edges: []};
}

/**
 * Resolve fresh runtime-observed test edges for `sourcePaths`. Strictly
 * additive: verifies pre-edit source digest (at `baseCommit` when provided)
 * AND each candidate test's own live digest with strict realpath containment.
 * @param {{root: string, sourcePaths: string[], classes: Object<string, string>,
 *   isBroadUtility: Function, baseCommit?: string|null,
 *   baseDigests?: Object<string, string>|null, preloaded?: Object|null}} input
 * @return {{status: string, observedTestCount: number, freshPaths: string[],
 *   stalePaths: string[], edges: Array<{source: string, tests: string[]}>}}
 */
export function resolveFreshRuntimeCoverageEdges({
  root,
  sourcePaths,
  classes,
  isBroadUtility,
  baseCommit = null,
  baseDigests = null,
  preloaded = null,
}) {
  const loaded = preloaded ?? loadRuntimeCoverageSnapshot(root);
  if (loaded.status !== COVERAGE_STATUS.AVAILABLE) {
    return emptyResolution(loaded.status);
  }
  const {snapshot} = loaded;
  const realRoot = loaded.realRoot ?? resolveRealRoot(root);
  const bySource = loaded.bySource ?? buildReverseIndex(snapshot.tests, classes);
  const testDigestCache = new Map();
  const freshPaths = [];
  const stalePaths = [];
  const edges = [];
  for (let index = 0; index < sourcePaths.length; index += 1) {
    const sourcePath = sourcePaths[index];
    if (isBroadUtility(sourcePath) || !orderedStringMapHas(bySource, sourcePath)) continue;
    const expected = objectHasOwn(snapshot.fileDigests, sourcePath) ?
      snapshot.fileDigests[sourcePath] : NO_DIGEST;
    const actual = resolveSourceDigest({root, realRoot, sourcePath, baseCommit, baseDigests});
    if (typeof expected !== 'string' || actual === NO_DIGEST || expected !== actual) {
      appendArrayValue(stalePaths, sourcePath);
      continue;
    }
    const candidates = sortStrings(
      orderedStringSetValues(orderedStringMapGet(bySource, sourcePath)),
    );
    const tests = freshCandidateTests({
      root, realRoot, candidates, fileDigests: snapshot.fileDigests, testDigestCache,
    });
    if (tests.length > 0) {
      appendArrayValue(freshPaths, sourcePath);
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

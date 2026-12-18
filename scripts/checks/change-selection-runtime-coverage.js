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
import {GIT_OUTPUT_BOUND, spawnGit} from './git-invocation.js';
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
const GIT_CAT_FILE_BATCH_ARGS = Object.freeze(['cat-file', '--batch']);
const GIT_GREP_ARGS = Object.freeze(['grep', '-l', '-F']);
const GIT_TEST_PATHSPEC = 'test/';
const GIT_E_FLAG = '-e';
const GIT_DOUBLE_DASH = '--';
const GIT_SPEC_SEPARATOR = ':';
const BARREL_BASENAME = 'index.js';
const BARREL_SUFFIX = '/index.js';
const BARREL_STEM = 'index';
const DOT_DIR = '.';
const JS_EXTENSION = '.js';
const NEWLINE = '\n';
const SPACE = ' ';
const NEWLINE_BYTE = 0x0a;
const MISSING_SUFFIX = ' missing';
const DECIMAL_RADIX = 10;
const SIDE_EFFECT_GROUP_INDEX = 3;
const RELATIVE_SPECIFIER_PATTERN =
  /(?:import|export)\s[^'"]*?from\s*['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)|import\s*['"](\.[^'"]+)['"]/gu;
const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const bufferIndexOf = Function.call.bind(Buffer.prototype.indexOf);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringLastIndexOf = Function.call.bind(String.prototype.lastIndexOf);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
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

function resolveSourceRuntimeEntry(sourcePath, context) {
  const {root, realRoot, snapshot, bySource, isBroadUtility, baseCommit, baseDigests,
    testDigestCache, freshPaths, stalePaths, edges} = context;
  if (isBroadUtility(sourcePath) || !orderedStringMapHas(bySource, sourcePath)) return;
  const expected = objectHasOwn(snapshot.fileDigests, sourcePath) ?
    snapshot.fileDigests[sourcePath] : NO_DIGEST;
  const actual = resolveSourceDigest({root, realRoot, sourcePath, baseCommit, baseDigests});
  if (typeof expected !== 'string' || actual === NO_DIGEST || expected !== actual) {
    appendArrayValue(stalePaths, sourcePath);
    return;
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
  const context = {
    root,
    realRoot: loaded.realRoot ?? resolveRealRoot(root),
    snapshot,
    bySource: loaded.bySource ?? buildReverseIndex(snapshot.tests, classes),
    isBroadUtility,
    baseCommit,
    baseDigests,
    testDigestCache: new Map(),
    freshPaths: [],
    stalePaths: [],
    edges: [],
  };
  for (let index = 0; index < sourcePaths.length; index += 1) {
    resolveSourceRuntimeEntry(sourcePaths[index], context);
  }
  return {
    status: loaded.status,
    observedTestCount: objectKeys(snapshot.tests).length,
    freshPaths: sortStrings(context.freshPaths),
    stalePaths: sortStrings(context.stalePaths),
    edges: context.edges,
  };
}

/**
 * Conservatively return every classified test recorded in a valid runtime
 * coverage snapshot as executing any path in `changedPaths`. Used by delta
 * continuation invalidation so multi-commit fix chains (`C0 -> C1 -> C2`)
 * never reuse a prior pass when `C1` already diverged from `C0`'s snapshot.
 * @param {string} root
 * @param {string[]} changedPaths
 * @param {Object<string, string>} classes
 * @return {string[]}
 */
export function runtimeCoveredTestsForChangedPaths(root, changedPaths, classes) {
  const loaded = loadRuntimeCoverageSnapshot(root);
  if (loaded.status !== COVERAGE_STATUS.AVAILABLE) return [];
  const bySource = buildReverseIndex(loaded.snapshot.tests, classes);
  const matched = createOrderedStringSet();
  for (let index = 0; index < changedPaths.length; index += 1) {
    const sourcePath = changedPaths[index];
    if (!orderedStringMapHas(bySource, sourcePath)) continue;
    const tests = orderedStringSetValues(orderedStringMapGet(bySource, sourcePath));
    for (let tIndex = 0; tIndex < tests.length; tIndex += 1) {
      orderedStringSetAdd(matched, tests[tIndex]);
    }
  }
  return sortStrings(orderedStringSetValues(matched));
}

function hasPathInCollection(collection, value) {
  if (!collection) return false;
  if (typeof collection.has === 'function') return collection.has(value);
  return objectHasOwn(collection, value);
}

function sourceImportsTarget(sourceText, importerPath, targetPath) {
  const importerDir = path.posix.dirname(importerPath);
  for (const match of stringMatchAll(sourceText, RELATIVE_SPECIFIER_PATTERN)) {
    const spec = match[1] || match[2] || match[SIDE_EFFECT_GROUP_INDEX];
    const resolved = path.posix.normalize(path.posix.join(importerDir, spec));
    if (resolved === targetPath ||
        `${resolved}${JS_EXTENSION}` === targetPath ||
        `${resolved}${BARREL_SUFFIX}` === targetPath) {
      return true;
    }
  }
  return false;
}

function readGitBlobsBatch(root, baseCommit, filePaths) {
  const blobs = new Map();
  if (filePaths.length === 0) return blobs;
  const specs = arrayMap(filePaths, (rel) => `${baseCommit}${GIT_SPEC_SEPARATOR}${rel}`);
  const input = `${arrayJoin(specs, NEWLINE)}${NEWLINE}`;
  const batch = spawnGit(GIT_CAT_FILE_BATCH_ARGS, {
    cwd: root, input, encoding: null,
    bound: GIT_OUTPUT_BOUND.HISTORY_BLOB_BATCH, env: gitProcessEnvironment(),
  });
  if (batch.status !== EXIT_SUCCESS || !Buffer.isBuffer(batch.stdout)) return blobs;
  const buf = batch.stdout;
  let offset = 0;
  for (let index = 0; index < filePaths.length && offset < buf.length; index += 1) {
    const nl = bufferIndexOf(buf, NEWLINE_BYTE, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString(UTF8);
    offset = nl + 1;
    if (stringEndsWith(header, MISSING_SUFFIX)) continue;
    const sizeText = stringSlice(header, stringLastIndexOf(header, SPACE) + 1);
    const size = Number.parseInt(sizeText, DECIMAL_RADIX);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;
    blobs.set(filePaths[index], buf.subarray(offset, offset + size).toString(UTF8));
    offset += size + 1;
  }
  return blobs;
}

function grepCandidatesAtBase(root, baseCommit, needles, pathspecs) {
  const args = [...GIT_GREP_ARGS];
  for (let index = 0; index < needles.length; index += 1) {
    appendArrayValue(args, GIT_E_FLAG);
    appendArrayValue(args, needles[index]);
  }
  appendArrayValue(args, baseCommit);
  appendArrayValue(args, GIT_DOUBLE_DASH);
  for (let index = 0; index < pathspecs.length; index += 1) {
    appendArrayValue(args, pathspecs[index]);
  }
  const grep = spawnGit(args, {cwd: root, encoding: UTF8, env: gitProcessEnvironment()});
  if (grep.status !== EXIT_SUCCESS || typeof grep.stdout !== 'string') return [];
  const found = [];
  const lines = stringSplit(grep.stdout, NEWLINE);
  for (let index = 0; index < lines.length; index += 1) {
    const colon = stringIndexOf(lines[index], GIT_SPEC_SEPARATOR);
    if (colon >= 0) appendArrayValue(found, stringSlice(lines[index], colon + 1));
  }
  return found;
}

function collectVanishedGrepCandidates(root, baseCommit, targetPath, isTestPath) {
  const targetDir = path.posix.dirname(targetPath);
  const isBarrel = path.posix.basename(targetPath) === BARREL_BASENAME;
  const stem = isBarrel ?
    path.posix.basename(targetDir) :
    path.posix.basename(targetPath, path.posix.extname(targetPath));
  if (!stem || stem === DOT_DIR) return [];
  const raw = isBarrel ? [
    ...grepCandidatesAtBase(root, baseCommit, [stem], [GIT_TEST_PATHSPEC]),
    ...grepCandidatesAtBase(root, baseCommit, [stem, BARREL_STEM], [targetDir]),
  ] : grepCandidatesAtBase(root, baseCommit, [stem], [GIT_TEST_PATHSPEC, targetDir]);
  const deduped = createOrderedStringSet();
  for (let index = 0; index < raw.length; index += 1) {
    const candidate = raw[index];
    if (candidate === targetPath) continue;
    if (isTestPath(candidate) || path.posix.dirname(candidate) === targetDir) {
      orderedStringSetAdd(deduped, candidate);
    }
  }
  return sortStrings(orderedStringSetValues(deduped));
}

function baseImportersForSingleVanished(root, baseCommit, targetPath, isTestPath) {
  const candidates = collectVanishedGrepCandidates(root, baseCommit, targetPath, isTestPath);
  if (candidates.length === 0) return [];
  const blobs = readGitBlobsBatch(root, baseCommit, candidates);
  const found = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const sourceText = blobs.get(candidate);
    if (sourceText && sourceImportsTarget(sourceText, candidate, targetPath)) {
      appendArrayValue(found, candidate);
    }
  }
  return sortStrings(found);
}

/**
 * Resolve direct test and same-directory parent importers of vanished (deleted
 * or renamed-away) source modules at `baseCommit` using batched `git cat-file`.
 * @param {string} root
 * @param {string|null} baseCommit
 * @param {string[]} changedPaths
 * @param {Object} vanished
 * @param {{isInert: Function, isTestPath: Function}} predicates
 * @return {Object<string, string[]>|null}
 */
export function resolveBaseImportersForVanished(
  root, baseCommit, changedPaths, vanished, {isInert, isTestPath},
) {
  if (typeof baseCommit !== 'string' || baseCommit.length === 0) return null;
  const resolved = Object.create(null);
  let count = 0;
  for (let index = 0; index < changedPaths.length; index += 1) {
    const relPath = changedPaths[index];
    if (!hasPathInCollection(vanished, relPath) || isInert(relPath) || isTestPath(relPath)) {
      continue;
    }
    const importers = baseImportersForSingleVanished(root, baseCommit, relPath, isTestPath);
    if (importers.length > 0) {
      resolved[relPath] = importers;
      count += 1;
    }
  }
  return count > 0 ? resolved : null;
}

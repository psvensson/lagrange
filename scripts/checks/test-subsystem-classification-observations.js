// Observation surface census for subsystem test classification.
//
// Derives what each test observes beyond its imports (repository files,
// directories and process.env names) from its source text and helper closure.
// Git repositories use an exact content-bound module/closure cache verified
// against live file bytes on every call; non-Git scratch trees recompute from
// the filesystem per call.

import fs from 'node:fs';
import path from 'node:path';
import {execGit} from './git-invocation.js';
import {gitProcessEnvironment} from './git-process-environment.js';
import {
  OBSERVATION_ARRAY_MINIMUM_ROOTS,
  OBSERVATION_BARE_ROOT_ARRAY_PATTERN,
  OBSERVATION_BARE_ROOT_CALL_PATTERN,
  OBSERVATION_CALL_OPENER_PATTERN,
  OBSERVATION_DRIFT_PROBLEM,
  OBSERVATION_ENV_DESTRUCTURING_PATTERN,
  OBSERVATION_ENV_NAME_PATTERN,
  OBSERVATION_ENV_PATTERNS,
  OBSERVATION_FILESYSTEM_CALL_NAME_PATTERN,
  OBSERVATION_HELPER_ROOTS,
  OBSERVATION_HELPER_SUFFIXES,
  OBSERVATION_IGNORED_SEGMENT,
  OBSERVATION_IMPORT_LINE_PATTERN,
  OBSERVATION_IMPORT_SPECIFIER_PATTERN,
  OBSERVATION_KIND_DIRECTORY,
  OBSERVATION_KIND_ENV,
  OBSERVATION_KIND_FILE,
  OBSERVATION_KIND_NONE,
  OBSERVATION_LITERAL_PATTERN,
  OBSERVATION_RELATIVE_PATTERN,
  OBSERVATION_REPOSITORY_FILES,
  OBSERVATION_REPOSITORY_ROOTS,
  OBSERVATION_SCHEMA_VERSION,
  OBSERVATION_TEMPLATE_HOLE,
  OBSERVATION_TEST_DIRECTORY_ANCHOR_PATTERN,
  OBSERVATION_TEST_SUFFIX,
  OBSERVATION_URL_CALL_PREFIX,
  OBSERVATION_VOCABULARY_MODULE_SUFFIX,
} from './test-subsystem-classification-constants.js';

// Ambient-intrinsic hardening (system-guidelines): capture every primitive at
// module load so a poisoned prototype cannot alter or empty the census.
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySome = Function.call.bind(Array.prototype.some);
const arraySort = Function.call.bind(Array.prototype.sort);
const bufferEquals = Function.call.bind(Buffer.prototype.equals);
const bufferToString = Function.call.bind(Buffer.prototype.toString);
const mathMax = Math.max;
const objectCreate = Object.create;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const regExpExec = Function.call.bind(RegExp.prototype.exec);
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringIndexOf = Function.call.bind(String.prototype.indexOf);
const stringLastIndexOf = Function.call.bind(String.prototype.lastIndexOf);
const stringMatchAll = Function.call.bind(String.prototype.matchAll);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const POSIX_SEPARATOR = '/';
const CURRENT_DIRECTORY = '.';
const PARENT_DIRECTORY = '..';
const NEWLINE_SEPARATOR = '\n';
const OBSERVATIONS_FIELD = 'observations';
const QUOTE_CHARACTERS = Object.freeze(['\'', '"', '`']);
const OPEN_PAREN = '(';
const CLOSE_PAREN = ')';
const ARGUMENT_COMMA = ',';
const BACKSLASH = '\\';
const IMPORT_META_URL = 'import.meta.url';
const ENV_SURFACE_MARKER = 'process.env';
const BARE_ROOT_CONTEXT_WINDOW = 80;
const ARRAY_OPEN = '[';
const ARRAY_CLOSE = ']';
const POSIX_LOCALE = 'C';
const DYNAMIC_IMPORT_GROUP = 4;
const GIT_WORKTREE_ARGUMENTS = Object.freeze(['rev-parse', '--is-inside-work-tree']);
const GIT_NOT_REPOSITORY_PREFIX = 'fatal: not a git repository';
const GIT_NOT_REPOSITORY_STATUS = 128;
const GIT_METADATA_ENTRY = '.git';
const GIT_TRACKED_ARGUMENTS = Object.freeze(['ls-files', '-z']);
const GIT_UNTRACKED_ARGUMENTS = Object.freeze(
  ['ls-files', '-z', '--others', '--exclude-standard']);
const NUL = '\0';
const SURFACE_KINDS = Object.freeze([
  OBSERVATION_KIND_FILE,
  OBSERVATION_KIND_DIRECTORY,
  OBSERVATION_KIND_ENV,
]);

function stringLookupMap(values) {
  const map = objectCreate(null);
  for (let index = 0; index < values.length; index += 1) {
    map[values[index]] = true;
  }
  return map;
}

const REPOSITORY_ROOTS_MAP = stringLookupMap(OBSERVATION_REPOSITORY_ROOTS);
const REPOSITORY_FILES_MAP = stringLookupMap(OBSERVATION_REPOSITORY_FILES);

const pathIndexByRoot = objectCreate(null);
const moduleObservationByRoot = objectCreate(null);
const testSurfacesByRoot = objectCreate(null);
let observationVersion = 0;

function stripTrailingSeparators(candidate) {
  let end = candidate.length;
  while (end > 1 && candidate[end - 1] === POSIX_SEPARATOR) end -= 1;
  return stringSlice(candidate, 0, end);
}

// A bare root name ('test', 'data') is ambiguous with an ordinary string, so
// a repository-relative literal must carry a separator; a bare root reaches
// the census only as a call or array argument, or through a joined call.
function isRepositoryLiteral(literal) {
  if (REPOSITORY_FILES_MAP[literal] === true) return true;
  if (stringIndexOf(literal, POSIX_SEPARATOR) <= 0) return false;
  const stripped = stripTrailingSeparators(literal);
  const slash = stringIndexOf(stripped, POSIX_SEPARATOR);
  return slash > 0 && REPOSITORY_ROOTS_MAP[stringSlice(stripped, 0, slash)] === true;
}

function isBareRoot(literal) {
  return REPOSITORY_ROOTS_MAP[literal] === true;
}

// A template literal observes its static prefix: `solve/quests/${id}/x`
// observes the solve/quests tree.
function staticPrefix(literal) {
  const hole = stringIndexOf(literal, OBSERVATION_TEMPLATE_HOLE);
  return hole < 0 ? literal : stringSlice(literal, 0, hole);
}

function resolveCandidate(testPath, rawLiteral, options = {}) {
  const literal = staticPrefix(rawLiteral);
  if (literal.length === 0) return null;
  const relative = literal[0] === CURRENT_DIRECTORY &&
    regExpTest(OBSERVATION_RELATIVE_PATTERN, literal);
  if (options.anchoredAtTest || relative) {
    const resolved = stripTrailingSeparators(path.posix.normalize(
      path.posix.join(path.posix.dirname(testPath), literal)));
    return stringStartsWith(resolved, PARENT_DIRECTORY) ? null : resolved;
  }
  if (options.repositoryRoot || isRepositoryLiteral(literal)) {
    return stripTrailingSeparators(path.posix.normalize(literal));
  }
  return null;
}

// A surface is REPOSITORY content: a tracked file, an untracked file git does
// not ignore, or a directory holding one. Resolving against the raw
// filesystem made an ignored leftover directory (solve/log in one working
// tree) a surface there and not in an exact checkout of the same commit, so
// the committed census disagreed with the gate's regeneration. Outside a git
// repository (the census witness's scratch tree) the filesystem is the index.
function buildPathIndex(root) {
  const files = objectCreate(null);
  const directories = objectCreate(null);
  const options = {cwd: root, encoding: UTF8,
    env: {...gitProcessEnvironment(), LC_ALL: POSIX_LOCALE}};
  // Only a genuinely non-Git scratch tree may use physical observations.
  // An unreadable/oversized index must never broaden repository authority.
  try {
    execGit([...GIT_WORKTREE_ARGUMENTS], options);
  } catch (error) {
    if (error.status === GIT_NOT_REPOSITORY_STATUS &&
        stringStartsWith(String(error.stderr), GIT_NOT_REPOSITORY_PREFIX) &&
        !fs.existsSync(path.join(root, GIT_METADATA_ENTRY))) return null;
    throw error;
  }
  const listed = execGit([...GIT_TRACKED_ARGUMENTS], options) +
    execGit([...GIT_UNTRACKED_ARGUMENTS], options);
  const entries = stringSplit(listed, NUL);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length === 0) continue;
    files[entry] = true;
    let parent = path.posix.dirname(entry);
    while (parent !== CURRENT_DIRECTORY && directories[parent] !== true) {
      directories[parent] = true;
      parent = path.posix.dirname(parent);
    }
  }
  return {files, directories};
}

function pathIndex(root) {
  if (!objectHasOwn(pathIndexByRoot, root)) {
    pathIndexByRoot[root] = buildPathIndex(root);
  }
  return pathIndexByRoot[root];
}

function filesystemKind(root, relative) {
  let kind = OBSERVATION_KIND_NONE;
  try {
    const stat = fs.statSync(path.join(root, relative));
    if (stat.isDirectory()) kind = OBSERVATION_KIND_DIRECTORY;
    else if (stat.isFile()) kind = OBSERVATION_KIND_FILE;
  } catch (_error) {
    kind = OBSERVATION_KIND_NONE;
  }
  return kind;
}

function surfaceKind(root, relative, index) {
  if (index === null) return filesystemKind(root, relative);
  if (index.files[relative] === true) return OBSERVATION_KIND_FILE;
  if (index.directories[relative] === true) return OBSERVATION_KIND_DIRECTORY;
  return OBSERVATION_KIND_NONE;
}

// Uniqueness through an own-property map: `new Set(values)` looks up the
// prototype's add dynamically, which the collection-pollution falsifier
// replaces.
function sortedUnique(values) {
  const seen = objectCreate(null);
  const unique = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (seen[value] === true) continue;
    seen[value] = true;
    unique[unique.length] = value;
  }
  return arraySort(unique);
}

// The argument text of the call opening at `openIndex` (the index of its
// '('), read with balanced parentheses and quote awareness, or null when the
// call never closes. Returns the closing index too.
function callArgumentText(source, openIndex) {
  let depth = 0;
  let quote = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== null) {
      if (character === BACKSLASH) index += 1;
      else if (character === quote) quote = null;
      continue;
    }
    if (arrayIncludes(QUOTE_CHARACTERS, character)) {
      quote = character;
    } else if (character === OPEN_PAREN) {
      depth += 1;
    } else if (character === CLOSE_PAREN) {
      depth -= 1;
      if (depth === 0) {
        return {text: stringSlice(source, openIndex + 1, index), closeIndex: index};
      }
    }
  }
  return null;
}

// Top-level comma-separated arguments of a call's argument text.
function splitArguments(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== null) {
      current += character;
      if (character === BACKSLASH) {
        current += text[index + 1] || '';
        index += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (arrayIncludes(QUOTE_CHARACTERS, character)) quote = character;
    else if (character === OPEN_PAREN) depth += 1;
    else if (character === CLOSE_PAREN) depth -= 1;
    if (character === ARGUMENT_COMMA && depth === 0) {
      parts[parts.length] = current;
      current = '';
      continue;
    }
    current += character;
  }
  parts[parts.length] = current;
  return parts;
}

function quotedBody(argument) {
  const trimmed = stringTrim(argument);
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if (!arrayIncludes(QUOTE_CHARACTERS, quote) ||
      trimmed[trimmed.length - 1] !== quote) return null;
  return stringSlice(trimmed, 1, -1);
}

function firstPathSegment(joinedLiteral) {
  const slash = stringIndexOf(joinedLiteral, POSIX_SEPARATOR);
  return slash < 0 ? joinedLiteral : stringSlice(joinedLiteral, 0, slash);
}

function parseJoinedCall(callText, isUrl, consumed) {
  const parts = splitArguments(callText);
  const literals = [];
  let anchoredAtTest = false;
  for (let index = 0; index < parts.length; index += 1) {
    const body = quotedBody(parts[index]);
    if (body !== null) {
      if (isUrl && index > 0) continue;
      literals[literals.length] = body;
      consumed[body] = true;
    } else if (literals.length === 0 &&
        regExpTest(OBSERVATION_TEST_DIRECTORY_ANCHOR_PATTERN, parts[index])) {
      anchoredAtTest = true;
    } else if (isUrl && stringIncludes(parts[index], IMPORT_META_URL)) {
      anchoredAtTest = true;
    }
  }
  if (literals.length === 0) return null;
  const joinedLiteral = arrayJoin(literals, POSIX_SEPARATOR);
  const repositoryRoot = !anchoredAtTest &&
    !regExpTest(OBSERVATION_RELATIVE_PATTERN, joinedLiteral) &&
    isBareRoot(firstPathSegment(joinedLiteral));
  return {literal: joinedLiteral, anchoredAtTest, repositoryRoot};
}

// One joined path per join/resolve/new URL call: the literal arguments in
// order, anchored at the test's directory when a leading __dirname,
// dirname(...), import.meta or a URL base of import.meta.url says so.
function joinedCallCandidates(source) {
  const candidates = [];
  const consumed = objectCreate(null);
  for (const opener of stringMatchAll(source, OBSERVATION_CALL_OPENER_PATTERN)) {
    const openIndex = opener.index + opener[0].length - 1;
    const call = callArgumentText(source, openIndex);
    if (call === null) continue;
    const isUrl = stringStartsWith(opener[0], OBSERVATION_URL_CALL_PREFIX);
    const parsed = parseJoinedCall(call.text, isUrl, consumed);
    if (parsed !== null) candidates[candidates.length] = parsed;
  }
  return {candidates, consumed};
}

// Whether a bare root literal at `index` is a surface: the argument of a
// file-system-flavoured call, or one of several roots in an array literal.
function bareRootIsSurface(source, index) {
  const before = stringSlice(source, mathMax(0, index - BARE_ROOT_CONTEXT_WINDOW), index);
  const call = regExpExec(OBSERVATION_BARE_ROOT_CALL_PATTERN, before);
  if (call) {
    return regExpTest(OBSERVATION_FILESYSTEM_CALL_NAME_PATTERN, call[1]);
  }
  if (!regExpTest(OBSERVATION_BARE_ROOT_ARRAY_PATTERN, before)) return false;
  const arrayStart = stringLastIndexOf(source, ARRAY_OPEN, index);
  const arrayEnd = stringIndexOf(source, ARRAY_CLOSE, index);
  if (arrayStart < 0 || arrayEnd < 0) return false;
  let roots = 0;
  for (const entry of stringMatchAll(stringSlice(source, arrayStart, arrayEnd),
    OBSERVATION_LITERAL_PATTERN)) {
    if (isBareRoot(entry[2])) roots += 1;
  }
  return roots >= OBSERVATION_ARRAY_MINIMUM_ROOTS;
}

function lineOf(source, index) {
  const lineStart = stringLastIndexOf(source, NEWLINE_SEPARATOR, index - 1) + 1;
  let lineEnd = stringIndexOf(source, NEWLINE_SEPARATOR, index);
  if (lineEnd < 0) lineEnd = source.length;
  return stringSlice(source, lineStart, lineEnd);
}

function envSurfaces(source) {
  if (!stringIncludes(source, ENV_SURFACE_MARKER)) return [];
  const names = [];
  for (let index = 0; index < OBSERVATION_ENV_PATTERNS.length; index += 1) {
    const pattern = OBSERVATION_ENV_PATTERNS[index];
    for (const match of stringMatchAll(source, pattern)) names[names.length] = match[1];
  }
  for (const match of stringMatchAll(source, OBSERVATION_ENV_DESTRUCTURING_PATTERN)) {
    for (const name of stringMatchAll(match[1], OBSERVATION_ENV_NAME_PATTERN)) {
      names[names.length] = name[1];
    }
  }
  return names;
}

// The surfaces one module's own source text names, anchored at that module.
function ownSurfaces(root, modulePath, source, index) {
  const files = [];
  const directories = [];
  const record = (resolved) => {
    if (resolved === null || resolved === modulePath ||
        resolved === CURRENT_DIRECTORY ||
        stringIncludes(resolved, OBSERVATION_IGNORED_SEGMENT)) return;
    const kind = surfaceKind(root, resolved, index);
    if (kind === OBSERVATION_KIND_FILE) files[files.length] = resolved;
    else if (kind === OBSERVATION_KIND_DIRECTORY) directories[directories.length] = resolved;
  };
  const joined = joinedCallCandidates(source);
  for (let candidateIndex = 0; candidateIndex < joined.candidates.length; candidateIndex += 1) {
    const candidate = joined.candidates[candidateIndex];
    record(resolveCandidate(modulePath, candidate.literal, candidate));
  }
  for (const match of stringMatchAll(source, OBSERVATION_LITERAL_PATTERN)) {
    const literal = match[2];
    if (joined.consumed[literal] === true) continue;
    const prefix = staticPrefix(literal);
    if (prefix.length === 0) continue;
    const bareRoot = isBareRoot(literal);
    const relative = !bareRoot && prefix[0] === CURRENT_DIRECTORY &&
      regExpTest(OBSERVATION_RELATIVE_PATTERN, prefix);
    if (!bareRoot && !relative && !isRepositoryLiteral(prefix)) continue;
    if (regExpTest(OBSERVATION_IMPORT_LINE_PATTERN, lineOf(source, match.index))) {
      continue;
    }
    const bareRootArgument = bareRoot && bareRootIsSurface(source, match.index);
    record(resolveCandidate(modulePath, literal, {repositoryRoot: bareRootArgument}));
  }
  return {files, directories, env: envSurfaces(source)};
}

function isHelperModule(relative) {
  if (stringEndsWith(relative, OBSERVATION_TEST_SUFFIX) ||
      stringEndsWith(relative, OBSERVATION_VOCABULARY_MODULE_SUFFIX)) {
    return false;
  }
  return arraySome(OBSERVATION_HELPER_ROOTS,
    (prefix) => stringStartsWith(relative, prefix)) &&
    arraySome(OBSERVATION_HELPER_SUFFIXES,
      (suffix) => stringEndsWith(relative, suffix));
}

// The helper modules a source imports by relative specifier, resolved
// against the importing module's directory; only existing non-test modules
// under the helper roots are followed.
function importedHelpers(modulePath, source) {
  const helpers = [];
  for (const match of stringMatchAll(source, OBSERVATION_IMPORT_SPECIFIER_PATTERN)) {
    const specifier = match[2] || match[DYNAMIC_IMPORT_GROUP];
    if (!specifier || !regExpTest(OBSERVATION_RELATIVE_PATTERN, specifier)) {
      continue;
    }
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(modulePath), specifier));
    if (isHelperModule(resolved)) helpers[helpers.length] = resolved;
  }
  return helpers;
}

function rootCacheFor(mapByRoot, root) {
  if (!objectHasOwn(mapByRoot, root)) {
    mapByRoot[root] = objectCreate(null);
  }
  return mapByRoot[root];
}

function readModuleBytes(root, modulePath) {
  let bytes = null;
  try {
    bytes = fs.readFileSync(path.join(root, modulePath));
  } catch (_error) {
    bytes = null;
  }
  return bytes;
}

function recordMissingModule(rootCache, modulePath, index) {
  if (rootCache === null) return {index, bytes: null, version: 0, own: null, helpers: null};
  const cached = objectHasOwn(rootCache, modulePath) ? rootCache[modulePath] : null;
  if (cached !== null && cached.index === index && cached.bytes === null) {
    return cached;
  }
  observationVersion += 1;
  const entry = {index, bytes: null, version: observationVersion, own: null, helpers: null};
  rootCache[modulePath] = entry;
  return entry;
}

function moduleObservation(root, modulePath, index, callCache) {
  if (objectHasOwn(callCache, modulePath)) return callCache[modulePath];
  const rootCache = index === null ? null : rootCacheFor(moduleObservationByRoot, root);
  const bytes = readModuleBytes(root, modulePath);
  if (bytes === null) {
    const missing = recordMissingModule(rootCache, modulePath, index);
    callCache[modulePath] = missing;
    return missing;
  }
  const cached = rootCache !== null && objectHasOwn(rootCache, modulePath) ?
    rootCache[modulePath] : null;
  if (cached !== null && cached.index === index &&
      cached.bytes !== null && bufferEquals(cached.bytes, bytes)) {
    callCache[modulePath] = cached;
    return cached;
  }
  const source = bufferToString(bytes, UTF8);
  const own = ownSurfaces(root, modulePath, source, index);
  const helpers = importedHelpers(modulePath, source);
  observationVersion += 1;
  const entry = {index, bytes, version: observationVersion, own, helpers};
  if (rootCache !== null) rootCache[modulePath] = entry;
  callCache[modulePath] = entry;
  return entry;
}

function appendAll(target, values) {
  for (let index = 0; index < values.length; index += 1) {
    target[target.length] = values[index];
  }
}

function buildSurfacesRecord(files, directories, env) {
  const surfaces = {};
  if (files.length > 0) surfaces[OBSERVATION_KIND_FILE] = sortedUnique(files);
  if (directories.length > 0) {
    surfaces[OBSERVATION_KIND_DIRECTORY] = sortedUnique(directories);
  }
  if (env.length > 0) surfaces[OBSERVATION_KIND_ENV] = sortedUnique(env);
  return surfaces;
}

function cloneSurfaces(surfaces) {
  const copy = {};
  for (let index = 0; index < SURFACE_KINDS.length; index += 1) {
    const kind = SURFACE_KINDS[index];
    if (objectHasOwn(surfaces, kind)) copy[kind] = arraySlice(surfaces[kind]);
  }
  return copy;
}

function cachedSurfacesIfCurrent(root, testPath, index, callCache) {
  if (index === null || !objectHasOwn(testSurfacesByRoot, root)) return null;
  const testCache = testSurfacesByRoot[root];
  if (!objectHasOwn(testCache, testPath)) return null;
  const cached = testCache[testPath];
  if (cached.index !== index) return null;
  for (let moduleIndex = 0; moduleIndex < cached.modules.length; moduleIndex += 1) {
    const current = moduleObservation(root, cached.modules[moduleIndex], index, callCache);
    if (current.version !== cached.versions[moduleIndex]) return null;
  }
  return cached.surfaces;
}

function computeObservationSurfaces(root, testPath, index, callCache) {
  const hit = cachedSurfacesIfCurrent(root, testPath, index, callCache);
  if (hit !== null) return hit;
  const files = [];
  const directories = [];
  const env = [];
  const visited = objectCreate(null);
  const frontier = [testPath];
  const versions = [];
  visited[testPath] = true;
  for (let cursor = 0; cursor < frontier.length; cursor += 1) {
    const modulePath = frontier[cursor];
    const observed = moduleObservation(root, modulePath, index, callCache);
    versions[versions.length] = observed.version;
    if (observed.own === null) continue;
    appendAll(files, observed.own.files);
    appendAll(directories, observed.own.directories);
    appendAll(env, observed.own.env);
    for (let helperIndex = 0; helperIndex < observed.helpers.length; helperIndex += 1) {
      const helper = observed.helpers[helperIndex];
      if (visited[helper] === true) continue;
      visited[helper] = true;
      frontier[frontier.length] = helper;
    }
  }
  const surfaces = buildSurfacesRecord(files, directories, env);
  if (index !== null) {
    rootCacheFor(testSurfacesByRoot, root)[testPath] = {
      index, modules: frontier, versions, surfaces,
    };
  }
  return surfaces;
}

/**
 * The observation surfaces of one test: what its own source names plus what
 * every helper in its relative import closure (non-test modules under test/
 * and scripts/) names, anchored at each module.
 * @param {string} root repository root
 * @param {string} testPath repository-relative test path
 * @return {{files?: string[], directories?: string[], env?: string[]}}
 */
export function observationSurfacesOf(root, testPath) {
  const index = pathIndex(root);
  const callCache = objectCreate(null);
  return cloneSurfaces(computeObservationSurfaces(root, testPath, index, callCache));
}

/**
 * The observation census over every classified test: test path -> surfaces,
 * omitting tests that observe nothing.
 * @param {string} root
 * @param {string[]} census the test paths
 * @return {Object<string, Object>}
 */
export function deriveObservations(root, census) {
  const observations = {};
  const sortedCensus = arraySort(arraySlice(census));
  if (sortedCensus.length === 0) return observations;
  const index = pathIndex(root);
  const callCache = objectCreate(null);
  for (let testIndex = 0; testIndex < sortedCensus.length; testIndex += 1) {
    const testPath = sortedCensus[testIndex];
    const surfaces = computeObservationSurfaces(root, testPath, index, callCache);
    if (objectKeys(surfaces).length > 0) observations[testPath] = cloneSurfaces(surfaces);
  }
  return observations;
}

// Structural comparison: a polluted JSON.stringify must not turn every
// census into drift (the collection-pollution falsifier exercises this).
function stringListsEqual(left, right) {
  const leftList = left || [];
  const rightList = right || [];
  if (leftList.length !== rightList.length) return false;
  for (let index = 0; index < leftList.length; index += 1) {
    if (leftList[index] !== rightList[index]) return false;
  }
  return true;
}

function surfacesEqual(left, right) {
  const leftSurfaces = left || {};
  const rightSurfaces = right || {};
  for (let index = 0; index < SURFACE_KINDS.length; index += 1) {
    const kind = SURFACE_KINDS[index];
    if (!stringListsEqual(leftSurfaces[kind], rightSurfaces[kind])) return false;
  }
  return true;
}

/**
 * The tests whose committed observation entry differs from the live census.
 * Only tests present both in the tree and in the manifest are compared: an
 * unclassified test is the classification's problem, a deleted one nobody's.
 * A caller may ignore tests it already selects (its own changed tests): drift
 * matters for the UNCHANGED test the census would otherwise misplace.
 * @param {string} root
 * @param {Object} manifest the committed subsystem manifest
 * @param {{ignore?: Object<string, boolean>}} [options]
 * @return {string[]} sorted test paths that drifted
 */
export function observationDrift(root, manifest, options = {}) {
  const classes = manifest?.classes || {};
  const declared = manifest?.[OBSERVATIONS_FIELD] || {};
  const ignored = options.ignore || {};
  const testPaths = objectKeys(classes);
  const drifted = [];
  if (testPaths.length === 0) return drifted;
  const index = pathIndex(root);
  const callCache = objectCreate(null);
  for (let testIndex = 0; testIndex < testPaths.length; testIndex += 1) {
    const testPath = testPaths[testIndex];
    if (objectHasOwn(ignored, testPath)) continue;
    if (!fs.existsSync(path.join(root, testPath))) continue;
    const live = computeObservationSurfaces(root, testPath, index, callCache);
    if (!surfacesEqual(declared[testPath], live)) {
      drifted[drifted.length] = testPath;
    }
  }
  return arraySort(drifted);
}

/**
 * Every classified test that observes changedPath: by file, or by a directory
 * the path lies under.
 * @param {Object} observations manifest observations
 * @param {string} changedPath repository-relative
 * @param {Object} classes the classification (only classified tests count)
 * @return {Array<{test: string, kind: string}>} sorted by test path
 */
export function observersOf(observations, changedPath, classes) {
  const observers = [];
  const testPaths = arraySort(objectKeys(observations || {}));
  for (let index = 0; index < testPaths.length; index += 1) {
    const testPath = testPaths[index];
    if (!objectHasOwn(classes, testPath)) continue;
    const surfaces = observations[testPath];
    if (arrayIncludes(surfaces[OBSERVATION_KIND_FILE] || [], changedPath)) {
      observers[observers.length] = {test: testPath, kind: OBSERVATION_KIND_FILE};
      continue;
    }
    if (arraySome(surfaces[OBSERVATION_KIND_DIRECTORY] || [],
      (directory) => stringStartsWith(changedPath, directory + POSIX_SEPARATOR))) {
      observers[observers.length] = {test: testPath, kind: OBSERVATION_KIND_DIRECTORY};
    }
  }
  return observers;
}

export {OBSERVATION_DRIFT_PROBLEM, OBSERVATION_SCHEMA_VERSION};

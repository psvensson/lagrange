// Source-derived detection for tests that require a native host UID namespace
// (where root UID 0 is mapped on `/tmp` and host PID 1 is foreign-owned).
//
// Uses memoized per-file import targets and cycle-safe DFS reachability so
// scanning the entire 3,100+ test corpus finishes in well under one second.

import fs from 'node:fs';
import path from 'node:path';

const UTF8 = 'utf8';
const POSIX_SEP = '/';
const NIGHTLY_ADMISSION_MODULE = 'scripts/nightly-lab-admission.js';
const RELATIVE_IMPORT =
  /(?:import|export)\s+(?:[^'"]*\s+from\s+)?['"](\.\.?\/[^'"]+\.[mc]?js)['"]|import\(\s*['"](\.\.?\/[^'"]+\.[mc]?js)['"]\s*\)/gu;
const HOST_PID1_EPERM_PID = /\bpid:\s*1\b/u;
const HOST_PID1_EPERM_TOKEN = /\bEPERM\b/u;
const SOURCE_ROOTS = Object.freeze(['test/', 'scripts/', 'examples/', 'src/']);
const INDEX_FIRST_CAPTURE = 1;
const INDEX_SECOND_CAPTURE = 2;

function normalizeRel(root, absPath) {
  const rel = path.relative(root, absPath).split(path.sep).join(POSIX_SEP);
  return SOURCE_ROOTS.some((prefix) => rel.startsWith(prefix)) ? rel : null;
}

function readSourceSafe(absPath) {
  try {
    return fs.readFileSync(absPath, UTF8);
  } catch {
    return null;
  }
}

function cachedSourceOf(root, relFile, sourceCache) {
  if (sourceCache.has(relFile)) return sourceCache.get(relFile);
  const source = readSourceSafe(path.join(root, relFile));
  sourceCache.set(relFile, source);
  return source;
}

function cachedImportTargets(root, relFile, sourceCache, importsCache) {
  if (importsCache.has(relFile)) return importsCache.get(relFile);
  const source = cachedSourceOf(root, relFile, sourceCache);
  const targets = [];
  if (source !== null) {
    const dir = path.dirname(path.join(root, relFile));
    RELATIVE_IMPORT.lastIndex = 0;
    let match = RELATIVE_IMPORT.exec(source);
    while (match !== null) {
      const spec = match[INDEX_FIRST_CAPTURE] ?? match[INDEX_SECOND_CAPTURE];
      const resolved = normalizeRel(root, path.resolve(dir, spec));
      if (resolved !== null) targets.push(resolved);
      match = RELATIVE_IMPORT.exec(source);
    }
  }
  importsCache.set(relFile, targets);
  return targets;
}

function hasHostPid1EpermAssertion(root, relFile, sourceCache) {
  const source = cachedSourceOf(root, relFile, sourceCache);
  return source !== null && HOST_PID1_EPERM_PID.test(source) && HOST_PID1_EPERM_TOKEN.test(source);
}

function reachesNightlyAdmission(root, node, state) {
  if (node === NIGHTLY_ADMISSION_MODULE) return true;
  if (state.reachCache.has(node)) return state.reachCache.get(node);
  if (state.active.has(node)) {
    state.sawCycle = true;
    return false;
  }
  state.active.add(node);
  const targets = cachedImportTargets(root, node, state.sourceCache, state.importsCache);
  let reached = false;
  for (const target of targets) {
    if (reachesNightlyAdmission(root, target, state)) {
      reached = true;
      break;
    }
  }
  state.active.delete(node);
  if (reached || !state.sawCycle) state.reachCache.set(node, reached);
  return reached;
}

function deriveHostUidMapFiles(root, files) {
  const state = {
    sourceCache: new Map(),
    importsCache: new Map(),
    reachCache: new Map(),
    active: new Set(),
    sawCycle: false,
  };
  const needed = new Set();
  for (const file of files) {
    state.sawCycle = false;
    const needs = hasHostPid1EpermAssertion(root, file, state.sourceCache) ||
      reachesNightlyAdmission(root, file, state);
    if (needs) needed.add(file);
  }
  return needed;
}

/**
 * Mark every cost record whose source requires a native host UID namespace
 * (`requiresHostUidMap: true`) so placement routes it directly to a native
 * host-UID-map machine (the controller) without altering `cost.requires`.
 * @param {string} root
 * @param {Array<{file: string}>} costs
 * @return {Array<{file: string, requiresHostUidMap?: boolean}>}
 */
export function attachHostUidMapRequirements(root, costs) {
  if (!root || !Array.isArray(costs) || costs.length === 0) return costs;
  const needed = deriveHostUidMapFiles(root, costs.map((cost) => cost.file));
  if (needed.size === 0) return costs;
  return costs.map((cost) => (needed.has(cost.file) ?
    {...cost, requiresHostUidMap: true} : cost));
}

#!/usr/bin/env node
// Observed-coverage edge generator (developer-velocity epic V4a).
//
// Runs each given test file under V8 coverage and records which production
// files it actually executed — the edges static imports cannot see (dynamic
// registration, DI, factories, plugin lookup, late-bound owners). The output
// snapshot carries the import-graph source digest as its freshness bound; a
// digest mismatch widens the proof cone instead of silently narrowing it.
//
// Usage:
//   node scripts/checks/impact-coverage-collect.js --out test/shards/impact-coverage.json <test files...>
//   node scripts/checks/impact-coverage-collect.js --shard <name>   (collect a curated shard)
//
// Full-universe collection is intentionally a periodic (nightly/release)
// operation, never a per-Quest cost.

import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  COVERAGE_SCHEMA_VERSION,
  ERR_NO_TEST_FILES,
  JSON_FILE_SUFFIX,
  TAP_NOT_OK,
  TAP_OK,
  IMPORT_GRAPH_PATH,
  PROOF_CONE_COVERAGE_PATH,
} from './impact-proof-cone-constants.js';

const arraySome = Function.call.bind(Array.prototype.some);
const stringEndsWith = Function.call.bind(String.prototype.endsWith);
const stringSplit = Function.call.bind(String.prototype.split);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8_ENCODING = 'utf8';
const DIRECTORY_SEPARATOR = '/';
const FILE_URL_PREFIX = 'file://';
const SRC_PREFIX = 'src/';
const SCRIPTS_PREFIX = 'scripts/';
const TEST_PREFIX = 'test/';
const TEST_FILE_SUFFIX = '.test.js';
const OUT_FLAG = '--out';
const NEWLINE = '\n';
const SHARD_FLAG = '--shard';
const MERGE_FLAG = '--merge';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const objectEntries = Object.entries;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function productionPathFromUrl(url) {
  if (!stringStartsWith(url, FILE_URL_PREFIX)) return null;
  const absolute = url.slice(FILE_URL_PREFIX.length);
  const relative = stringSplit(path.relative(root, absolute), path.sep).join(DIRECTORY_SEPARATOR);
  if (stringStartsWith(relative, SRC_PREFIX) ||
      stringStartsWith(relative, SCRIPTS_PREFIX) ||
      (stringStartsWith(relative, TEST_PREFIX) &&
       stringEndsWith(relative, TEST_FILE_SUFFIX))) {
    return relative;
  }
  return null;
}

export function coveredProductionFiles(coverageDir) {
  const covered = new Set();
  if (!fs.existsSync(coverageDir)) return covered;
  for (const entry of fs.readdirSync(coverageDir)) {
    if (!stringEndsWith(entry, JSON_FILE_SUFFIX)) continue;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(coverageDir, entry), UTF8_ENCODING));
    } catch {
      continue;
    }
    for (const script of parsed.result || []) {
      const production = productionPathFromUrl(script.url || '');
      if (!production) continue;
      const executed = arraySome(script.functions || [], (fn) =>
        arraySome(fn.ranges || [], (range) => range.count > 0));
      if (executed) covered.add(production);
    }
  }
  return covered;
}

export function collectCoverageForTest(rootDir, testPath) {
  const coverageDir = fs.mkdtempSync(path.join(rootDir, 'test-output/.impact-coverage-'));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(rootDir, testPath)],
      {
        cwd: rootDir,
        env: {...process.env, NODE_V8_COVERAGE: coverageDir},
        encoding: UTF8_ENCODING,
        timeout: 600000,
      });
    const covered = coveredProductionFiles(coverageDir);
    if (fs.existsSync(path.join(rootDir, testPath))) covered.add(testPath);
    return {testPath, exitCode: result.status, covered: [...covered].sort()};
  } finally {
    fs.rmSync(coverageDir, {recursive: true, force: true});
  }
}

function sourceDigest(rootDir) {
  const graphPath = path.join(rootDir, IMPORT_GRAPH_PATH);
  if (!fs.existsSync(graphPath)) return null;
  const graph = JSON.parse(fs.readFileSync(graphPath, UTF8_ENCODING));
  return graph.sourceDigest || null;
}

function hashFileIntoDigests(rootDir, digests, relPath) {
  if (objectHasOwn(digests, relPath)) return;
  const absolute = path.join(rootDir, relPath);
  if (!fs.existsSync(absolute)) return;
  digests[relPath] = crypto.createHash(HASH_ALGORITHM)
    .update(fs.readFileSync(absolute)).digest(HASH_ENCODING);
}

export function collectFileDigests(rootDir, tests) {
  const digests = {};
  const entries = objectEntries(tests);
  for (let index = 0; index < entries.length; index += 1) {
    const [, covered] = entries[index];
    for (let itemIndex = 0; itemIndex < covered.length; itemIndex += 1) {
      hashFileIntoDigests(rootDir, digests, covered[itemIndex]);
    }
  }
  return digests;
}

function copyExistingTestsMap(existing) {
  const mergedTests = {};
  if (!existing || typeof existing.tests !== 'object' || Array.isArray(existing.tests)) {
    return mergedTests;
  }
  const priorNames = objectKeys(existing.tests);
  for (let index = 0; index < priorNames.length; index += 1) {
    const name = priorNames[index];
    if (Array.isArray(existing.tests[name])) {
      mergedTests[name] = arraySort([...new Set(existing.tests[name])]);
    }
  }
  return mergedTests;
}

function existingDigestsOf(existing) {
  return existing && typeof existing.fileDigests === 'object' &&
    !Array.isArray(existing.fileDigests) ? existing.fileDigests : {};
}

/**
 * Merge newly observed runtime coverage records into an existing snapshot so
 * integrated runs can refresh coverage incrementally without losing valid
 * observations for untouched tests. Existing fileDigests are preserved for
 * carried tests and overwritten for freshly observed files.
 * @param {Object|null} existing
 * @param {{tests: Object<string, string[]>, fileDigests: Object<string, string>,
 *   sourceDigest: string|null, collectedAt: string}} collected
 * @return {Object}
 */
export function mergeCoverageSnapshots(existing, collected) {
  const mergedTests = copyExistingTestsMap(existing);
  const freshEntries = objectEntries(collected.tests || {});
  for (let index = 0; index < freshEntries.length; index += 1) {
    const [testName, files] = freshEntries[index];
    mergedTests[testName] = arraySort([...new Set(files)]);
  }
  return {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    sourceDigest: collected.sourceDigest ?? existing?.sourceDigest ?? null,
    collectedAt: collected.collectedAt,
    fileDigests: {...existingDigestsOf(existing), ...(collected.fileDigests || {})},
    tests: mergedTests,
  };
}

/**
 * Identify runtime-observed file-to-test edges absent from the static import
 * graph (dynamic imports, late-bound registries, plugin/DI dispatch).
 * @param {Object} snapshot
 * @param {Object<string, string[]>} importers
 * @return {Array<{source: string, tests: string[]}>}
 */
export function findDynamicOnlyEdges(snapshot, importers) {
  const bySource = new Map();
  const entries = objectEntries(snapshot?.tests || {});
  for (let index = 0; index < entries.length; index += 1) {
    const [testPath, covered] = entries[index];
    if (!Array.isArray(covered)) continue;
    for (let itemIndex = 0; itemIndex < covered.length; itemIndex += 1) {
      const srcPath = covered[itemIndex];
      if (srcPath === testPath) continue;
      const staticImporters = objectHasOwn(importers || {}, srcPath) ? importers[srcPath] : [];
      if (arrayIncludes(staticImporters, testPath)) continue;
      if (!bySource.has(srcPath)) bySource.set(srcPath, new Set());
      bySource.get(srcPath).add(testPath);
    }
  }
  return arrayMap(arraySort([...bySource.keys()]), (source) => ({
    source,
    tests: arraySort([...bySource.get(source)]),
  }));
}

function readExistingSnapshot(targetPath) {
  if (!fs.existsSync(targetPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(targetPath, UTF8_ENCODING));
  } catch {
    return null;
  }
}

function main() {
  const args = process.argv.slice(2);
  let outPath = PROOF_CONE_COVERAGE_PATH;
  let mergeMode = false;
  const testFiles = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === OUT_FLAG) {
      outPath = args[index + 1];
      index += 1;
    } else if (args[index] === MERGE_FLAG) {
      mergeMode = true;
    } else if (args[index] === SHARD_FLAG) {
      const shardPath = path.join(root, 'test/shards', `${args[index + 1]}.txt`);
      const lines = stringSplit(fs.readFileSync(shardPath, UTF8_ENCODING), NEWLINE);
      for (const line of lines) {
        const trimmed = stringTrim(line);
        if (trimmed.length > 0) testFiles.push(trimmed);
      }
      index += 1;
    } else {
      testFiles.push(args[index]);
    }
  }
  if (testFiles.length === 0) {
    console.error(ERR_NO_TEST_FILES);
    process.exit(1);
  }
  const tests = {};
  for (const testPath of testFiles) {
    const result = collectCoverageForTest(root, testPath);
    tests[testPath] = result.covered;
    console.log(`${result.exitCode === 0 ? TAP_OK : TAP_NOT_OK} ${testPath}: ` +
      `${result.covered.length} production file(s)`);
  }
  const target = path.join(root, outPath);
  const collected = {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    sourceDigest: sourceDigest(root),
    collectedAt: new Date().toISOString(),
    // Per-file content digests at collection time: the selector treats an
    // edge as stale only when the bytes of a file it binds actually change,
    // so unrelated commits never invalidate the snapshot.
    fileDigests: collectFileDigests(root, tests),
    tests,
  };
  const snapshot = mergeMode ?
    mergeCoverageSnapshots(readExistingSnapshot(target), collected) :
    collected;
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, JSON.stringify(snapshot, null, 2));
  console.log(`wrote ${outPath}: ${objectKeys(snapshot.tests).length} test(s), ` +
    `digest ${snapshot.sourceDigest}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}

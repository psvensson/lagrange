#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {
  FROM_REPORT_FLAG, beginMetricMeasurement, finishMetricMeasurement,
  readReusableMetricReport, requireCurrentMetricReport,
} from './metric-report-provenance.js';

const ENCODING_UTF8 = 'utf8';
const NUM_ZERO = 0;
const NUM_ONE = 1;
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const DIRECTORY_SRC = 'src';
const DIRECTORY_TEST = 'test';
const JAVASCRIPT_EXTENSION = '.js';
const CLI_FLAG_STRICT = '--strict';
const CLI_FLAG_TOP = '--top';
const CLI_FLAG_BASE = '--base';
const CLI_FLAG_OWNER_BOUNDARY_GUIDANCE = '--owner-boundary-guidance';
const CLI_FLAG_PREFIX = '--';
const NEWLINE = '\n';
const EMPTY_TEXT = '';
const SOURCE_LINE_THRESHOLD = 800;
const TEST_LINE_THRESHOLD = 1500;
const SOURCE_BASELINE_COUNT = 21;
const TEST_BASELINE_COUNT = 21;
const DEFAULT_TOP_COUNT = 25;
const PROCESS_ARG_SCRIPT_INDEX = 1;
const SEGMENT_FILE_PATTERN =
  /(?:^|\/)[^/]+-segment-\d+(?:-stage-\d+)?\.js$/u;
const OWNER_BOUNDARY_GUIDANCE_TITLE = 'Owner-boundary extraction guidance:';
const OWNER_BOUNDARY_GUIDANCE_EMPTY =
  'No oversized segment files matched the owner-boundary guidance pattern.';
const OWNER_BOUNDARY_GUIDANCE_ACTION =
  'extract one semantically named owner/boundary helper behind the existing entrypoint; keep the public segment seam stable, do not carry segment/stage/part ordinals or any digit characters into new filenames, and move only one decision table, state model, or evidence-normalization concern.';
const FILE_SIZE_SCOPE = Object.freeze({
  SOURCE: 'source',
  TEST: 'test',
});
const FILE_SIZE_THRESHOLDS = Object.freeze({
  [FILE_SIZE_SCOPE.SOURCE]: SOURCE_LINE_THRESHOLD,
  [FILE_SIZE_SCOPE.TEST]: TEST_LINE_THRESHOLD,
});
const FILE_SIZE_BASELINES = Object.freeze({
  [FILE_SIZE_SCOPE.SOURCE]: SOURCE_BASELINE_COUNT,
  [FILE_SIZE_SCOPE.TEST]: TEST_BASELINE_COUNT,
});
const CHECKED_JAVASCRIPT_PATH = /^(?:src|test|scripts)\/[\s\S]+\.(?:js|mjs|cjs)$/u;
const CHANGE_RATCHET_MODULE = './checks/file-size-change-ratchet.js';
const METRIC_ID_FILE_SIZE = 'fileSize';

function parseComparisonBase(args) {
  const index = args.indexOf(CLI_FLAG_BASE);
  if (index < 0) return null;
  const base = args[index + 1];
  if (!base || base.startsWith(CLI_FLAG_PREFIX)) {
    throw new Error(`${CLI_FLAG_BASE} requires a comparison commit`);
  }
  return base;
}

function parseTopCount(args) {
  const optionIndex = args.indexOf(CLI_FLAG_TOP);
  if (optionIndex < NUM_ZERO) {
    return DEFAULT_TOP_COUNT;
  }
  const value = Number(args[optionIndex + NUM_ONE]);
  return Number.isInteger(value) && value > NUM_ZERO ? value : DEFAULT_TOP_COUNT;
}

function parseExplicitFilePaths(args) {
  const filePaths = [];
  for (let index = NUM_ZERO; index < args.length; index += NUM_ONE) {
    const arg = args[index];
    if (arg === CLI_FLAG_TOP || arg === CLI_FLAG_BASE) {
      index += NUM_ONE;
      continue;
    }
    if (arg.startsWith(CLI_FLAG_PREFIX)) {
      continue;
    }
    filePaths.push(arg);
  }
  return filePaths;
}

function policyForPath(filePath) {
  if (!CHECKED_JAVASCRIPT_PATH.test(filePath)) return null;
  const scope = filePath.startsWith(`${DIRECTORY_TEST}/`) ?
    FILE_SIZE_SCOPE.TEST : FILE_SIZE_SCOPE.SOURCE;
  return {scope, threshold: FILE_SIZE_THRESHOLDS[scope]};
}

function normalizeRelativePath(filePath) {
  return path.relative(process.cwd(), filePath);
}

async function listJavaScriptFiles(directoryPath) {
  const entries = await fs.readdir(directoryPath, {withFileTypes: true});
  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJavaScriptFiles(entryPath)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(JAVASCRIPT_EXTENSION)) {
      files.push(entryPath);
    }
  }
  return files;
}

function countLines(content) {
  if (content.length === NUM_ZERO) {
    return NUM_ZERO;
  }
  return content.split(/\r?\n/u).length;
}

async function buildFileSizeEntries(scope, directoryPath) {
  const threshold = FILE_SIZE_THRESHOLDS[scope];
  const filePaths = await listJavaScriptFiles(directoryPath);
  const entries = [];
  for (const filePath of filePaths) {
    const content = await fs.readFile(filePath, ENCODING_UTF8);
    const lines = countLines(content);
    if (lines > threshold) {
      entries.push({
        scope,
        path: normalizeRelativePath(filePath),
        lines,
        threshold,
      });
    }
  }
  return entries.sort((left, right) => right.lines - left.lines);
}

function classifyFileSizeScope(filePath) {
  return normalizeRelativePath(path.resolve(filePath)).startsWith(
    `${DIRECTORY_TEST}${path.sep}`,
  ) ?
    FILE_SIZE_SCOPE.TEST :
    FILE_SIZE_SCOPE.SOURCE;
}

async function buildExplicitFileSizeEntries(filePaths) {
  const entries = [];
  for (const filePath of filePaths) {
    const resolvedPath = path.resolve(filePath);
    const scope = classifyFileSizeScope(resolvedPath);
    const threshold = FILE_SIZE_THRESHOLDS[scope];
    const content = await fs.readFile(resolvedPath, ENCODING_UTF8);
    const lines = countLines(content);
    if (lines > threshold) {
      entries.push({
        scope,
        path: normalizeRelativePath(resolvedPath),
        lines,
        threshold,
      });
    }
  }
  return entries.sort((left, right) => right.lines - left.lines);
}

function formatEntry(entry) {
  return `${entry.lines} ${entry.path} (threshold ${entry.threshold})`;
}

function buildOwnerBoundaryGuidanceEntries(entries) {
  return entries
    .filter((entry) => SEGMENT_FILE_PATTERN.test(entry.path))
    .map((entry) => ({
      ...entry,
      guidance: OWNER_BOUNDARY_GUIDANCE_ACTION,
    }));
}

function buildRatchetErrors(sourceEntries, testEntries, strictMode) {
  if (strictMode) {
    return [
      ...sourceEntries,
      ...testEntries,
    ].map((entry) => `Oversized ${entry.scope} file: ${formatEntry(entry)}`);
  }
  const errors = [];
  if (sourceEntries.length > FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.SOURCE]) {
    errors.push(
      `Source oversized-file count ${sourceEntries.length} exceeds baseline ` +
      `${FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.SOURCE]}.`,
    );
  }
  if (testEntries.length > FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.TEST]) {
    errors.push(
      `Test oversized-file count ${testEntries.length} exceeds baseline ` +
      `${FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.TEST]}.`,
    );
  }
  return errors;
}

function printSummary(sourceEntries, testEntries, topCount) {
  console.log(
    `Source oversized-file ratchet: ${sourceEntries.length}/` +
    `${FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.SOURCE]} over ` +
    `${SOURCE_LINE_THRESHOLD} lines.`,
  );
  console.log(
    `Test oversized-file ratchet: ${testEntries.length}/` +
    `${FILE_SIZE_BASELINES[FILE_SIZE_SCOPE.TEST]} over ` +
    `${TEST_LINE_THRESHOLD} lines.`,
  );
  const largestEntries = [...sourceEntries, ...testEntries]
    .sort((left, right) => right.lines - left.lines)
    .slice(NUM_ZERO, topCount);
  if (largestEntries.length === NUM_ZERO) {
    return;
  }
  console.log(EMPTY_TEXT);
  console.log(`Largest oversized files (${topCount} max):`);
  console.log(largestEntries.map(formatEntry).join(NEWLINE));
}

function printOwnerBoundaryGuidance(entries) {
  const guidanceEntries = buildOwnerBoundaryGuidanceEntries(entries);
  console.log(EMPTY_TEXT);
  console.log(OWNER_BOUNDARY_GUIDANCE_TITLE);
  if (guidanceEntries.length === NUM_ZERO) {
    console.log(OWNER_BOUNDARY_GUIDANCE_EMPTY);
    return;
  }
  console.log(
    guidanceEntries
      .map((entry) => `${formatEntry(entry)} - ${entry.guidance}`)
      .join(NEWLINE),
  );
}

async function resolveFileSizeEntries(explicitFilePaths, fromReport) {
  if (fromReport) {
    if (explicitFilePaths.length > NUM_ZERO) {
      throw new Error(
        `Refusing ${FROM_REPORT_FLAG}: whole-tree report consumption cannot combine with explicit file paths`,
      );
    }
    const report = requireCurrentMetricReport(process.cwd(), METRIC_ID_FILE_SIZE);
    if (!Array.isArray(report.sourceEntries) || !Array.isArray(report.testEntries)) {
      throw new Error(`Refusing ${FROM_REPORT_FLAG}: malformed file-size report`);
    }
    return {sourceEntries: report.sourceEntries, testEntries: report.testEntries};
  }
  if (explicitFilePaths.length > NUM_ZERO) {
    const explicitEntries = await buildExplicitFileSizeEntries(explicitFilePaths);
    return {
      sourceEntries: explicitEntries.filter((entry) => entry.scope === FILE_SIZE_SCOPE.SOURCE),
      testEntries: explicitEntries.filter((entry) => entry.scope === FILE_SIZE_SCOPE.TEST),
    };
  }
  const cached = readReusableMetricReport(process.cwd(), METRIC_ID_FILE_SIZE);
  if (Array.isArray(cached?.sourceEntries) && Array.isArray(cached?.testEntries)) {
    return {sourceEntries: cached.sourceEntries, testEntries: cached.testEntries};
  }
  const measurement = beginMetricMeasurement(METRIC_ID_FILE_SIZE);
  const sourceEntries = await buildFileSizeEntries(FILE_SIZE_SCOPE.SOURCE, DIRECTORY_SRC);
  const testEntries = await buildFileSizeEntries(FILE_SIZE_SCOPE.TEST, DIRECTORY_TEST);
  finishMetricMeasurement(measurement, {
    sourceEntries,
    testEntries,
    thresholds: FILE_SIZE_THRESHOLDS,
    baselines: FILE_SIZE_BASELINES,
  });
  return {sourceEntries, testEntries};
}

async function main() {
  const args = process.argv.slice(2);
  const strictMode = args.includes(CLI_FLAG_STRICT);
  const fromReport = args.includes(FROM_REPORT_FLAG);
  const ownerBoundaryGuidance = args.includes(CLI_FLAG_OWNER_BOUNDARY_GUIDANCE);
  const topCount = parseTopCount(args);
  const base = parseComparisonBase(args);
  const explicitFilePaths = parseExplicitFilePaths(args);
  const {sourceEntries, testEntries} = await resolveFileSizeEntries(explicitFilePaths, fromReport);
  printSummary(sourceEntries, testEntries, topCount);
  if (ownerBoundaryGuidance) {
    printOwnerBoundaryGuidance([...sourceEntries, ...testEntries]);
  }
  // Inventory consumers import this module without invoking the CLI. The
  // comparison dependency belongs to the command that claims change proof.
  const {fileSizeChangeErrors} = await import(CHANGE_RATCHET_MODULE);
  const compared = fileSizeChangeErrors({root: process.cwd(), base,
    paths: explicitFilePaths.length > 0 ? explicitFilePaths : null, policyForPath, countLines});
  console.log(`Per-file size comparison base: ${compared.base}`);
  const errors = [
    ...buildRatchetErrors(sourceEntries, testEntries, strictMode), ...compared.errors,
  ];
  if (errors.length > NUM_ZERO) {
    console.error(EMPTY_TEXT);
    console.error(errors.join(NEWLINE));
    process.exit(EXIT_FAILURE);
  }
  process.exit(EXIT_SUCCESS);
}

function isDirectRun() {
  return path.resolve(process.argv[PROCESS_ARG_SCRIPT_INDEX] || EMPTY_TEXT) ===
    fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  try {
    await main();
  } catch (error) {
    console.error(`File-size check unavailable: ${error.message}`);
    process.exitCode = EXIT_FAILURE;
  }
}

export {
  buildExplicitFileSizeEntries,
  buildOwnerBoundaryGuidanceEntries,
  FILE_SIZE_BASELINES,
  FILE_SIZE_SCOPE,
  FILE_SIZE_THRESHOLDS,
};

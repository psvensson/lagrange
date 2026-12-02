#!/usr/bin/env node
// Offline recomputation of the comparative benchmark publication.
//
// Copies the inputs (raw observation store, forensic files, invalidation ledger,
// history) and the published artifacts into a scratch root, regenerates every
// derived artifact there through the one regeneration path, and fails (exit 1,
// naming the first difference) when a published artifact differs, a raw record is
// missing or corrupt, a forensic record has no ledger entry, a published numeric
// cell is covered by the ledger, a smoke cell carries a capacity figure, or the
// publication carries winner/completion fields.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {readInvalidationLedger} from '../../test/distributed/harness/benchmark-invalidation-ledger.js';
import {
  CLAIM_CELL_STATUS,
  METRIC_BEARING_STATUSES,
  REASON_PREFIX,
} from '../../test/distributed/harness/benchmark-claim-admission.js';
import {
  regenerateAllBenchmarkArtifactsFromAdmitted,
} from '../../test/distributed/harness/raw-observation-campaign-specs.js';
import {
  verifyRetainedRawObservationText,
} from '../../test/distributed/harness/raw-observation-forensic-reader.js';
import {readRawObservationSources} from '../../test/distributed/harness/raw-observation-store.js';
import {
  BENCHMARK_PROFILE_CLASS,
} from '../../test/distributed/harness/benchmark-workload-dispatch.js';
import {
  HEADLINE_STATE,
  buildComparativeHeadlineViewModel,
} from '../../test/distributed/harness/comparative-headline-view-model.js';

const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayFilter = Function.call.bind(Array.prototype.filter);
const arraySome = Function.call.bind(Array.prototype.some);
const arrayIndexOf = Function.call.bind(Array.prototype.indexOf);
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const UTF8 = 'utf8';
const JSON_ROOT = '$';
const RESEARCH_IN_STORE_MESSAGE = 'published store carries a research-class record';
const CAPACITY_RUN_FIELDS = Object.freeze([
  'committedPerSec',
  'terminalCompletedPerSec',
  'conflictExhaustedPerSec',
  'latencyMs',
]);
const DATA_DIR = 'data/tidb-comparison';
const DOCS_DIR = 'docs/benchmarks';
const MATRIX_PATH = `${DATA_DIR}/multi-system-matrix.json`;
const README_FILENAME = 'README.md';
const HTML_FILENAME = 'index.html';
const OVERVIEW_SVG_FILENAME = 'comparative-overview.svg';
const HTML_OVERVIEW_IMG_MARKER = `src="${OVERVIEW_SVG_FILENAME}"`;
const SVG_ACCESSIBLE_ROLE_MARKER = 'role="img"';
const HONEST_EMPTY_COHORT_MARKER = 'No admitted comparable capacity cohort yet';
const HEADLINE_SCENARIO_KEYS = Object.freeze(['scenarioA', 'scenarioB']);
const MISSING_OVERVIEW_EMBED_MESSAGE =
  'reader-first overview artifacts missing required SVG embed or accessibility role';
const PASS_MESSAGE = 'comparative-benchmark-recompute: PASS\n';
const FORBIDDEN_KEYS = Object.freeze([
  'winningSystem', 'whyItWins', 'runnerUp', 'operatingBoundaryMap', 'completedSlices',
  'remainingSlicesCount', 'rpoZeroSurvivability', 'semanticProofPassed', 'semanticProofTotal',
]);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

class RecomputeDifference extends Error {}

function differ(message) {
  throw new RecomputeDifference(message);
}

function listFiles(dir, rel = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true}).sort(
    (a, b) => (a.name < b.name ? -1 : 1))) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), relPath));
    else out.push(relPath);
  }
  return out;
}

function copyInputs(rootDir, scratch) {
  for (const rel of [DATA_DIR, DOCS_DIR]) {
    const from = path.join(rootDir, rel);
    if (!fs.existsSync(from)) differ(`${rel} is missing`);
    fs.cpSync(from, path.join(scratch, rel), {recursive: true});
  }
}

// Every retained (non-v2) line must be an intact forensic record and must be
// covered by an invalidation-ledger entry.
function checkRetainedRecords(rootDir) {
  const raw = readRawObservationSources(rootDir);
  for (const source of raw.sources) {
    try {
      verifyRetainedRawObservationText(fs.readFileSync(path.join(rootDir, source.path), UTF8),
        source.path);
    } catch (err) {
      differ(err.message);
    }
  }
  const ledger = readInvalidationLedger(rootDir);
  for (const f of raw.retainedReferences) {
    const covered = arraySome(ledger, (inv) => inv.scope.file === f.file &&
      (inv.scope.campaignGitCommit === null ||
        inv.scope.campaignGitCommit === f.campaignGitCommit) &&
      (inv.scope.receiptIds === 'all' || arrayIncludes(inv.scope.receiptIds, f.recordId)));
    if (!covered) differ(`forensic record ${f.file}#${f.recordId} has no ledger entry`);
  }
}

// Research records never enter the published store: any run of the research
// class there is a defect of whoever wrote it.
function checkNoResearchRecords(rootDir) {
  const raw = readRawObservationSources(rootDir);
  const research = arrayFilter(raw.runs, ({run}) =>
    run?.plan?.profileClass === BENCHMARK_PROFILE_CLASS.RESEARCH ||
    run?.subkind === BENCHMARK_PROFILE_CLASS.RESEARCH);
  if (research.length > 0) {
    differ(`${RESEARCH_IN_STORE_MESSAGE}: ${research[0].file} run ${research[0].run.runId}`);
  }
}

function walkForbidden(value, trail) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (arrayIncludes(FORBIDDEN_KEYS, key)) differ(`${MATRIX_PATH} carries ${trail}.${key}`);
    walkForbidden(child, `${trail}.${key}`);
  }
}

function eachCell(matrix, visit) {
  for (const t of matrix.targets) {
    for (const [column, cell] of Object.entries(t.claims)) visit(cell, `${t.targetId}/${column}`);
  }
  for (const exp of matrix.experiments) {
    for (const r of exp.rows) {
      for (const [column, cell] of Object.entries(r.cells)) {
        visit(cell, `${exp.experimentId}/${r.rowId}/${column}`);
      }
    }
  }
}

function isDisallowedHeadlineEntry(entry) {
  if (entry.cellStatus !== CLAIM_CELL_STATUS.VALID_OBSERVED) return true;
  if (entry.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE) return true;
  return arraySome(entry.cellReasons || [], (r) => stringStartsWith(r, REASON_PREFIX.INVALIDATED));
}

function carriesHeadlineCapacity(entry) {
  return entry.capacity !== null ||
    (Array.isArray(entry.runs) && entry.runs.length > 0) ||
    Boolean(entry.completeComparable);
}

function checkHeadlineContextIntegrity(matrix) {
  const byScenario = matrix.headlineContext ? matrix.headlineContext.cohortsByScenario : null;
  if (!byScenario || typeof byScenario !== 'object') return;
  for (const scenarioKey of HEADLINE_SCENARIO_KEYS) {
    for (const entry of byScenario[scenarioKey] || []) {
      if (isDisallowedHeadlineEntry(entry) && carriesHeadlineCapacity(entry)) {
        differ(`headlineContext.${scenarioKey}/${entry.targetId}: non-admitted cohort carries capacity`);
      }
    }
  }
}

function checkHeadlinePublicationConsistency(matrix, rootDir) {
  const readme = fs.readFileSync(path.join(rootDir, DOCS_DIR, README_FILENAME), UTF8);
  const html = fs.readFileSync(path.join(rootDir, DOCS_DIR, HTML_FILENAME), UTF8);
  const svg = fs.readFileSync(path.join(rootDir, DOCS_DIR, OVERVIEW_SVG_FILENAME), UTF8);
  if (!stringIncludes(readme, OVERVIEW_SVG_FILENAME) ||
      !stringIncludes(html, HTML_OVERVIEW_IMG_MARKER) ||
      !stringIncludes(svg, SVG_ACCESSIBLE_ROLE_MARKER)) {
    differ(MISSING_OVERVIEW_EMBED_MESSAGE);
  }
  const vm = buildComparativeHeadlineViewModel(matrix);
  for (const scenario of [vm.scenarioA, vm.scenarioB]) {
    const marker = scenario.state === HEADLINE_STATE.NO_COMPARABLE_COHORT ?
      HONEST_EMPTY_COHORT_MARKER : scenario.cohort.campaignId;
    if (!stringIncludes(readme, marker) || !stringIncludes(html, marker) ||
        !stringIncludes(svg, marker)) {
      differ(`${scenario.scenarioKey}: MD/HTML/SVG disagree on headline marker ${marker}`);
    }
  }
}

function checkPublishedCells(matrix) {
  walkForbidden(matrix, JSON_ROOT);
  checkHeadlineContextIntegrity(matrix);
  eachCell(matrix, (cell, where) => {
    const bearsMetrics = arrayIncludes(METRIC_BEARING_STATUSES, cell.status);
    if (!bearsMetrics && cell.metrics !== null) differ(`${where}: ${cell.status} carries metrics`);
    if (bearsMetrics && arraySome(cell.reasons,
      (r) => stringStartsWith(r, REASON_PREFIX.INVALIDATED))) {
      differ(`${where}: a published numeric cell is covered by the invalidation ledger`);
    }
    const carriesCapacity = (m) => arraySome(CAPACITY_RUN_FIELDS, (field) => field in m);
    const isSmoke = cell.metrics?.profileClass === BENCHMARK_PROFILE_CLASS.SMOKE;
    if (isSmoke && (cell.metrics.capacity !== null ||
        arraySome(cell.metrics.runs, carriesCapacity))) {
      differ(`${where}: a smoke run carries a capacity figure`);
    }
  });
}

function compareTrees(rootDir, scratch) {
  for (const rel of [DATA_DIR, DOCS_DIR]) {
    const published = listFiles(path.join(rootDir, rel));
    const regenerated = listFiles(path.join(scratch, rel));
    for (const file of regenerated) {
      if (!arrayIncludes(published, file)) differ(`${rel}/${file} is generated but not published`);
    }
    for (const file of published) {
      const a = fs.readFileSync(path.join(rootDir, rel, file));
      const b = fs.readFileSync(path.join(scratch, rel, file));
      if (!a.equals(b)) differ(`${rel}/${file} differs from its regeneration`);
    }
  }
}

/**
 * Recompute the publication from the raw records.
 * @param {string} rootDir
 * @return {Promise<{ok: boolean, difference: string|null}>}
 */
async function recomputeComparativeBenchmarks(rootDir = REPO_ROOT) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'comparative-recompute-'));
  try {
    checkRetainedRecords(rootDir);
    checkNoResearchRecords(rootDir);
    copyInputs(rootDir, scratch);
    await regenerateAllBenchmarkArtifactsFromAdmitted(scratch);
    compareTrees(rootDir, scratch);
    const publishedMatrix = JSON.parse(fs.readFileSync(path.join(rootDir, MATRIX_PATH), UTF8));
    checkPublishedCells(publishedMatrix);
    checkHeadlinePublicationConsistency(publishedMatrix, rootDir);
    return {ok: true, difference: null};
  } catch (err) {
    return {ok: false, difference: err instanceof RecomputeDifference ? err.message :
      `recomputation failed: ${err.message}`};
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

const isDirectCli = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  const rootFlag = arrayIndexOf(process.argv, '--root');
  const rootDir = rootFlag > 0 ? path.resolve(process.argv[rootFlag + 1]) : REPO_ROOT;
  const result = await recomputeComparativeBenchmarks(rootDir);
  if (!result.ok) {
    process.stderr.write(`comparative-benchmark-recompute: FAIL: ${result.difference}\n`);
    process.exit(1);
  }
  process.stdout.write(PASS_MESSAGE);
}

export {recomputeComparativeBenchmarks};

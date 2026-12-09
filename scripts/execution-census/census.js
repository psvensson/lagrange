#!/usr/bin/env node
// Execution census aggregator and CLI entrypoint: builds duration-ranked
// lagrange-execution-census/v1 cost reports from ingested observations, 4-way
// repeat classification, and the 5-invariant adversarial auditor.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {spawnGit} from '../checks/git-invocation.js';
import {
  EXECUTION_SURFACE, PROOF_OBLIGATION, REPEAT_CLASS,
} from '../test-execution-sections.js';
import {
  AUDIT_PROBLEM, DIMENSION, SUB_REASON, auditCensusInvariants, classifyExecutionRepeat,
  diffEnvironmentDimensions, evaluateDependencyCurrency,
} from './classify.js';
import {
  canonicalItemKey, ingestExecutionObservations, isQualifyingPass,
} from './ingest.js';

const CENSUS_REPORT_SCHEMA = 'lagrange-execution-census/v1';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const PERCENT_SCALE = 100;
const PERCENT_PRECISION = 2;
const DEFAULT_TOP = 20;
const JSON_INDENT = 2;
const EDGE_SEP = '->';

const SORT_MODE = Object.freeze({
  DUPLICATE_MS: 'duplicate-ms',
  REPEATED_MS: 'repeated-ms',
  TOTAL_MS: 'total-ms',
  COUNT: 'count',
});
const VALID_SORT_MODES = Object.freeze(Object.values(SORT_MODE));
const VALID_SURFACES = Object.freeze(Object.values(EXECUTION_SURFACE));
const ALL_REPEAT_CLASSES = Object.freeze(Object.values(REPEAT_CLASS));
const CLI_FLAG = Object.freeze({
  SHA: '--sha', RANGE: '--range', SINCE: '--since', INPUT: '--input',
  SURFACE: '--surface', SORT: '--sort', TOP: '--top', JSON: '--json', OUT: '--out',
});
const INVALID_TOP_ERROR = 'invalid --top';
const INVALID_SURFACE_PREFIX = 'invalid --surface: ';
const INVALID_SORT_PREFIX = 'invalid --sort: ';
const UNKNOWN_ARG_PREFIX = 'unknown argument: ';
const FLAG_VALUE_REQUIRED_SUFFIX = ' requires a value';

function createItemAggregate(obs) {
  return {
    itemKey: obs.itemKey, itemKind: obs.itemKind, id: obs.id, subtestPattern: obs.subtestPattern,
    totalCount: 0, repeatCount: 0, unnecessaryDuplicateCount: 0,
    totalWorkerMs: 0, repeatedWorkerMs: 0, unnecessaryDuplicateMs: 0,
    unmeasuredDurationCount: 0, surfaces: new Set(),
    repeatClasses: new Set(), subReasons: new Set(),
  };
}

function createAggregationState() {
  return {
    historyByKey: new Map(),
    byClass: Object.fromEntries(ALL_REPEAT_CLASSES.map((cls) => [
      cls, {count: 0, workerMs: 0, cpuMs: 0, unmeasuredCount: 0},
    ])),
    itemsByKey: new Map(),
    surfaceMap: new Map(),
    edgeMap: new Map(),
    obligationMap: new Map(),
    classified: [],
    totalWorkerMs: 0,
    repeatedWorkerMs: 0,
    unnecessaryDuplicateMs: 0,
    totalCpuMs: 0,
    unmeasuredDurationCount: 0,
  };
}

function recordDurationTotals(state, obs, verdict) {
  const ms = obs.durationMs;
  const cpu = obs.cpuMs ?? 0;
  const isRepeat = verdict.repeatClass !== REPEAT_CLASS.INITIAL;
  const isUnnecessary = verdict.repeatClass === REPEAT_CLASS.UNNECESSARY_DUPLICATE;
  if (ms === null) state.unmeasuredDurationCount += 1;
  else {
    state.totalWorkerMs += ms;
    if (isRepeat) state.repeatedWorkerMs += ms;
    if (isUnnecessary) state.unnecessaryDuplicateMs += ms;
  }
  state.totalCpuMs += cpu;
  const clsEntry = state.byClass[verdict.repeatClass];
  clsEntry.count += 1;
  clsEntry.workerMs += ms ?? 0;
  clsEntry.cpuMs += cpu;
  if (ms === null) clsEntry.unmeasuredCount += 1;
  return {ms, isRepeat, isUnnecessary};
}

function recordItemAndSurfaceMetrics(state, obs, verdict, {ms, isRepeat, isUnnecessary}) {
  const item = state.itemsByKey.get(obs.itemKey) ?? createItemAggregate(obs);
  item.totalCount += 1;
  if (isRepeat) item.repeatCount += 1;
  if (isUnnecessary) item.unnecessaryDuplicateCount += 1;
  if (ms === null) item.unmeasuredDurationCount += 1;
  else {
    item.totalWorkerMs += ms;
    if (isRepeat) item.repeatedWorkerMs += ms;
    if (isUnnecessary) item.unnecessaryDuplicateMs += ms;
  }
  item.surfaces.add(obs.surface);
  item.repeatClasses.add(verdict.repeatClass);
  item.subReasons.add(verdict.subReason);
  state.itemsByKey.set(obs.itemKey, item);

  const surf = state.surfaceMap.get(obs.surface) ?? {
    count: 0, workerMs: 0, repeatedWorkerMs: 0, unnecessaryDuplicateMs: 0,
    unmeasuredDurationCount: 0,
  };
  surf.count += 1;
  if (ms === null) surf.unmeasuredDurationCount += 1;
  else {
    surf.workerMs += ms;
    if (isRepeat) surf.repeatedWorkerMs += ms;
    if (isUnnecessary) surf.unnecessaryDuplicateMs += ms;
  }
  state.surfaceMap.set(obs.surface, surf);
}

function getOrCreateObligationEntry(obligationMap, obligation) {
  let entry = obligationMap.get(obligation);
  if (!entry) {
    entry = {
      executedCount: 0, reusedCount: 0, workerMs: 0,
      unnecessaryDuplicateMs: 0, unaccountedCount: 0,
    };
    obligationMap.set(obligation, entry);
  }
  return entry;
}

function recordCrossSurfaceEdge(state, obs, verdict, {ms, isRepeat, isUnnecessary}) {
  if (!isRepeat || !verdict.priorObservation) return;
  const edgeKey = `${verdict.priorObservation.surface}${EDGE_SEP}${obs.surface}`;
  const edge = state.edgeMap.get(edgeKey) ?? {
    fromSurface: verdict.priorObservation.surface, toSurface: obs.surface,
    count: 0, workerMs: 0, unnecessaryDuplicateMs: 0,
  };
  edge.count += 1;
  edge.workerMs += ms ?? 0;
  if (isUnnecessary) edge.unnecessaryDuplicateMs += ms ?? 0;
  state.edgeMap.set(edgeKey, edge);
}

function recordExecutedObligations(state, obs, {ms, isUnnecessary}) {
  for (const obl of obs.obligations ?? [PROOF_OBLIGATION.UNCLASSIFIED_DIRECT]) {
    const entry = getOrCreateObligationEntry(state.obligationMap, obl);
    entry.executedCount += 1;
    entry.workerMs += ms ?? 0;
    if (isUnnecessary) entry.unnecessaryDuplicateMs += ms ?? 0;
  }
}

function sortItems(items, sortMode) {
  return items.sort((left, right) => {
    if (sortMode === SORT_MODE.COUNT) {
      return right.repeatCount - left.repeatCount ||
        right.unnecessaryDuplicateMs - left.unnecessaryDuplicateMs ||
        left.itemKey.localeCompare(right.itemKey);
    }
    if (sortMode === SORT_MODE.REPEATED_MS) {
      return right.repeatedWorkerMs - left.repeatedWorkerMs ||
        right.unnecessaryDuplicateMs - left.unnecessaryDuplicateMs ||
        left.itemKey.localeCompare(right.itemKey);
    }
    if (sortMode === SORT_MODE.TOTAL_MS) {
      return right.totalWorkerMs - left.totalWorkerMs || left.itemKey.localeCompare(right.itemKey);
    }
    return right.unnecessaryDuplicateMs - left.unnecessaryDuplicateMs ||
      right.repeatedWorkerMs - left.repeatedWorkerMs ||
      right.totalWorkerMs - left.totalWorkerMs ||
      left.itemKey.localeCompare(right.itemKey);
  });
}

function finalizeClassTotals(byClass, totalWorkerMs) {
  const out = {};
  for (const cls of ALL_REPEAT_CLASSES) {
    const entry = byClass[cls];
    out[cls] = {
      ...entry,
      shareOfTotalPct: totalWorkerMs > 0 ?
        Number(((entry.workerMs / totalWorkerMs) * PERCENT_SCALE).toFixed(PERCENT_PRECISION)) : 0,
    };
  }
  return out;
}

function resolveIngestedInput(options) {
  if (!Array.isArray(options.observations)) return ingestExecutionObservations(options);
  return {
    observations: options.observations, reuseClaims: options.reuseClaims ?? [],
    reportRecords: options.reportRecords ?? [], verifications: options.verifications ?? [],
    invocationWalls: options.invocationWalls ?? new Map(), sources: options.sources ?? [],
  };
}

function classifyAndAccumulate(observations, context) {
  const state = createAggregationState();
  for (const obs of observations) {
    const history = state.historyByKey.get(obs.itemKey) ?? {
      lastPass: null, lastAttempt: null, allAttempts: [],
    };
    const verdict = classifyExecutionRepeat(obs, history, context);
    state.classified.push({observation: obs, ...verdict});
    history.allAttempts.push(obs);
    history.lastAttempt = obs;
    if (isQualifyingPass(obs)) history.lastPass = obs;
    state.historyByKey.set(obs.itemKey, history);
    const metrics = recordDurationTotals(state, obs, verdict);
    recordItemAndSurfaceMetrics(state, obs, verdict, metrics);
    recordCrossSurfaceEdge(state, obs, verdict, metrics);
    recordExecutedObligations(state, obs, metrics);
  }
  return state;
}

function recordReuseAndMissingObligations(obligationMap, reuseClaims, missingObligations) {
  for (const claim of reuseClaims) {
    const obl = claim.obligation ?? PROOF_OBLIGATION.UNCLASSIFIED_DIRECT;
    getOrCreateObligationEntry(obligationMap, obl).reusedCount += 1;
  }
  for (const missing of missingObligations) {
    const obl = missing.obligation ?? PROOF_OBLIGATION.UNCLASSIFIED_DIRECT;
    getOrCreateObligationEntry(obligationMap, obl).unaccountedCount += 1;
  }
}

function computeInvocationWallMs(invocationWalls) {
  const wallValues = [...invocationWalls.values()];
  return wallValues.length > 0 ? wallValues.reduce((sum, value) => sum + value, 0) : null;
}

function buildExecutionCensusReport(options = {}) {
  const root = options.cwd ?? process.cwd();
  const git = options.git ?? spawnGit;
  const sortMode = VALID_SORT_MODES.includes(options.sort) ? options.sort : SORT_MODE.DUPLICATE_MS;
  const top = Number.isInteger(options.top) && options.top > 0 ? options.top : DEFAULT_TOP;
  const ingested = resolveIngestedInput(options);
  const memo = {blobs: new Map(), diffs: new Map(), graphLoaded: false, graph: null};
  const state = classifyAndAccumulate(ingested.observations, {
    root, memo, git, dependencyEvaluator: options.dependencyEvaluator,
  });
  const invariants = auditCensusInvariants({
    observations: ingested.observations, reuseClaims: ingested.reuseClaims,
    reportRecords: ingested.reportRecords, root, memo, git,
    dependencyEvaluator: options.dependencyEvaluator,
  });
  recordReuseAndMissingObligations(
    state.obligationMap, ingested.reuseClaims, invariants.unaccountedObligations);
  const topRepeatedItems = sortItems([...state.itemsByKey.values()].map((item) => ({
    ...item, surfaces: [...item.surfaces].sort(), repeatClasses: [...item.repeatClasses].sort(),
    subReasons: [...item.subReasons].sort(),
  })), sortMode).slice(0, top);
  const crossSurfaceMatrix = [...state.edgeMap.values()].sort(
    (left, right) => right.unnecessaryDuplicateMs - left.unnecessaryDuplicateMs ||
      right.workerMs - left.workerMs);

  return {
    schema: CENSUS_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    filters: {
      sha: options.sha ?? null, range: options.range ?? null, since: options.since ?? null,
      surface: options.surface ?? null, sort: sortMode, top,
    },
    totals: {
      observationCount: ingested.observations.length,
      reuseClaimCount: ingested.reuseClaims.length,
      uniqueItems: state.itemsByKey.size,
      totalWorkerMs: state.totalWorkerMs,
      repeatedWorkerMs: state.repeatedWorkerMs,
      unnecessaryDuplicateMs: state.unnecessaryDuplicateMs,
      totalCpuMs: state.totalCpuMs,
      unmeasuredDurationCount: state.unmeasuredDurationCount,
      invocationWallMs: computeInvocationWallMs(ingested.invocationWalls),
    },
    byClass: finalizeClassTotals(state.byClass, state.totalWorkerMs),
    topRepeatedItems,
    surfaceBreakdown: Object.fromEntries([...state.surfaceMap.entries()].sort()),
    crossSurfaceMatrix,
    obligationAccounting: Object.fromEntries([...state.obligationMap.entries()].sort()),
    invariants,
    verifications: ingested.verifications,
    observations: state.classified,
  };
}

const SIMPLE_VALUE_FLAGS = Object.freeze({
  [CLI_FLAG.SHA]: 'sha',
  [CLI_FLAG.RANGE]: 'range',
  [CLI_FLAG.SINCE]: 'since',
  [CLI_FLAG.OUT]: 'out',
});

function requireFlagArg(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${flag}${FLAG_VALUE_REQUIRED_SUFFIX}`);
  }
  return value;
}

function applyValidatedCliFlag(parsed, token, value) {
  if (token === CLI_FLAG.INPUT) {
    parsed.inputs.push(value);
  } else if (token === CLI_FLAG.SURFACE) {
    if (!VALID_SURFACES.includes(value)) throw new Error(`${INVALID_SURFACE_PREFIX}${value}`);
    parsed.surface = value;
  } else if (token === CLI_FLAG.SORT) {
    if (!VALID_SORT_MODES.includes(value)) throw new Error(`${INVALID_SORT_PREFIX}${value}`);
    parsed.sort = value;
  } else if (token === CLI_FLAG.TOP) {
    const parsedTop = Number.parseInt(value, 10);
    if (!Number.isInteger(parsedTop) || parsedTop < 1) throw new Error(INVALID_TOP_ERROR);
    parsed.top = parsedTop;
  } else {
    throw new Error(`${UNKNOWN_ARG_PREFIX}${token}`);
  }
}

function parseCensusCliArgs(argv) {
  const parsed = {
    sha: null, range: null, since: null, inputs: [], surface: null,
    sort: SORT_MODE.DUPLICATE_MS, top: DEFAULT_TOP, json: false, out: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === CLI_FLAG.JSON) {
      parsed.json = true;
    } else if (Object.prototype.hasOwnProperty.call(SIMPLE_VALUE_FLAGS, token)) {
      parsed[SIMPLE_VALUE_FLAGS[token]] = requireFlagArg(argv, index++, token);
    } else if (Object.values(CLI_FLAG).includes(token)) {
      applyValidatedCliFlag(parsed, token, requireFlagArg(argv, index++, token));
    } else {
      throw new Error(`${UNKNOWN_ARG_PREFIX}${token}`);
    }
  }
  return parsed;
}

function formatExecutionCensusSummary(report) {
  const totals = report.totals;
  const lines = [
    `Execution Census (${report.schema})`,
    `  observations=${totals.observationCount} unique=${totals.uniqueItems} ` +
      `reuses=${totals.reuseClaimCount} unmeasured=${totals.unmeasuredDurationCount}`,
    `  totalWorkerMs=${totals.totalWorkerMs} repeatedWorkerMs=${totals.repeatedWorkerMs} ` +
      `unnecessaryDuplicateMs=${totals.unnecessaryDuplicateMs}`,
    `  invariants.ok=${report.invariants.ok}`,
  ];
  for (const item of report.topRepeatedItems) {
    lines.push(`  - ${item.itemKey}: dupMs=${item.unnecessaryDuplicateMs} ` +
      `repMs=${item.repeatedWorkerMs} count=${item.totalCount}`);
  }
  return lines.join(NEWLINE) + NEWLINE;
}

function main(argv = process.argv.slice(2)) {
  const args = parseCensusCliArgs(argv);
  const report = buildExecutionCensusReport({
    cwd: process.cwd(), env: process.env, ...args,
    includeDefaultSources: args.inputs.length === 0,
  });
  const payload = `${JSON.stringify(report, null, JSON_INDENT)}${NEWLINE}`;
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), {recursive: true});
    fs.writeFileSync(args.out, payload, UTF8);
  }
  process.stdout.write(args.json ? payload : formatExecutionCensusSummary(report));
  return EXIT_SUCCESS;
}

const IS_MAIN = path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url);
if (IS_MAIN) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`${error.message}${NEWLINE}`);
    process.exitCode = EXIT_FAILURE;
  }
}

export {
  AUDIT_PROBLEM, CENSUS_REPORT_SCHEMA, DIMENSION, SORT_MODE, SUB_REASON,
  auditCensusInvariants, buildExecutionCensusReport, canonicalItemKey, classifyExecutionRepeat,
  diffEnvironmentDimensions, evaluateDependencyCurrency, formatExecutionCensusSummary,
  ingestExecutionObservations, isQualifyingPass, parseCensusCliArgs,
};

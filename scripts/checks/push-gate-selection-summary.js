// Pure read-only selection attribution and owner-backed recovery guidance
// derived strictly from an already-built effective push-gate plan.

import {
  CHECK_BASE_ENV,
  HELPER_IMPORT_GRAPH_HINT,
  OBSERVATION_DRIFT_HINT,
  REASON_OBSERVER,
  REASON_SAFETY_SPINE,
  REFUSAL_RELEASE_PROOF_REQUIRED,
  REFUSAL_UNKNOWN_SCOPE,
  REFUSED_IMPORT_GRAPH_PROBLEM,
  REFUSED_UNCLASSIFIED_TEST_PROBLEM,
  REFUSED_UNKNOWN_OWNER_PROBLEM,
  RELEASE_PROOF_HINT,
} from './change-selection-constants.js';
import {
  OBSERVATION_DRIFT_PROBLEM,
  OBSERVATION_KIND_FILE,
} from './test-subsystem-classification-constants.js';

const arrayJoin = Function.call.bind(Array.prototype.join);
const arraySlice = Function.call.bind(Array.prototype.slice);
const arraySort = Function.call.bind(Array.prototype.sort);
const objectHasOwn = Object.hasOwn;
const stringIncludes = Function.call.bind(String.prototype.includes);
const stringSlice = Function.call.bind(String.prototype.slice);
const stringStartsWith = Function.call.bind(String.prototype.startsWith);

const DEFAULT_TOP_OBSERVER_LIMIT = 5;
const COMMA_SPACE = ', ';
const REASON_SEPARATOR = ': ';
const REASON_DEVELOPER_SMOKE = 'developer-smoke';
const REASON_PREDECESSOR_SELECTED = 'predecessor-selected';
const REASON_PREDECESSOR_RETAINED = 'predecessor-retained';
const REASON_FULL_CORPUS = 'full-corpus';
const OBSERVER_PREFIX = `${REASON_OBSERVER}${REASON_SEPARATOR}`;
const OBSERVER_FILE_PREFIX =
  `${REASON_OBSERVER}${REASON_SEPARATOR}${OBSERVATION_KIND_FILE}${REASON_SEPARATOR}`;
const PROVENANCE_REASONS = Object.freeze(new Set([
  REASON_PREDECESSOR_SELECTED,
  REASON_PREDECESSOR_RETAINED,
  REASON_FULL_CORPUS,
]));
const POSTPUSH_MANIFEST_PATH = 'test/manifests/project-hardening-proof-postpush-manifest.json';
const CODE = Object.freeze({
  PREDECESSOR_REFUSED: 'PREDECESSOR_REFUSED',
  LANE_ESTIMATION_REFUSED: 'LANE_ESTIMATION_REFUSED',
  MANIFEST_UNREADABLE: 'MANIFEST_UNREADABLE',
});
const ATTRIBUTION_STATUS = Object.freeze({
  REFUSED: 'refused',
  EMPTY: 'empty',
  UNAVAILABLE: 'unavailable',
  READY: 'ready',
});
const FILE_REASONS_OUTCOME = Object.freeze({
  PRESENT: 'present',
  MISSING: 'missing',
});
const UNIT = Object.freeze({
  FILE_SINGULAR: 'file',
  FILE_PLURAL: 'files',
});
const TEXT = Object.freeze({
  ATTR_REFUSED: 'Selection attribution: unavailable (proof plan refused).',
  ATTR_EMPTY: 'Selection attribution: none (0 effective test files).',
  ATTR_UNAVAILABLE: 'Selection attribution: unavailable (per-file selection reasons missing).',
  ATTR_HEADER:
    'Selection attribution (from effective plan; read-only, does not authorize omitting tests):',
  NO_OBSERVERS: '  Top observer triggers: none.',
  PROVENANCE_CANDIDATE_ONLY:
    '  Provenance: candidate selection only (0 predecessor-selected, 0 predecessor-retained).',
  RECOVERY_HEADER: 'Recovery guidance:',
  RECOVERY_RELEASE:
    `Release proof required: ${RELEASE_PROOF_HINT} ` +
    'and record the verified result before publishing.',
  RECOVERY_OBSERVATION_DRIFT:
    `Observation census drift: ${OBSERVATION_DRIFT_HINT}, inspect the diff, and preview again.`,
  RECOVERY_IMPORT_GRAPH:
    `Missing or stale import graph: ${HELPER_IMPORT_GRAPH_HINT}, ` +
    'check for tracked drift, and preview again.',
  RECOVERY_UNCLASSIFIED:
    'Unclassified test file: regenerate classifications with ' +
    '`node scripts/generate-test-subsystem-classes.js` (or stage the test and run ' +
    '`npm run -s generate:integration-metadata`), inspect the diff, and preview again.',
  RECOVERY_UNOWNED:
    'Unowned path: classify the path in `scripts/checks/change-selection-constants.js` ' +
    'or isolate unrelated untracked files before previewing again.',
  RECOVERY_SCOPE_GENERIC:
    'Scope refused: resolve the reported classification, observation, or impact-contract ' +
    'refusal and preview again.',
  RECOVERY_DELETED_BASE:
    'Deleted base obligation: restore the deleted required test or carry it under its ' +
    'renamed path (retiring a required test requires an explicit owner decision).',
  RECOVERY_NO_BASE:
    `Missing base commit: set \`${CHECK_BASE_ENV}=<base>\` to a valid ancestor commit ` +
    'and preview again.',
  RECOVERY_PREDECESSOR_GENERIC:
    'Predecessor refused: resolve the reported base-machinery or predecessor-selection ' +
    'refusal and preview again.',
  RECOVERY_LANE_ESTIMATION:
    'Lane estimation refused: resolve the reported test classification or missing-file ' +
    'error and preview again.',
  RECOVERY_GENERIC_REFUSAL:
    'Resolve the reported refusal above and preview again from the clean committed candidate.',
  RECOVERY_PRED_RESUME:
    'If interrupted: re-run publication on the exact same clean candidate and base to ' +
    'validate and resume retained predecessor progress after active workers close ' +
    '(blocking failures and exhausted retries do not auto-retry; `--rerun-outstanding` ' +
    'does not apply to predecessor unions).',
  RECOVERY_PRED_CONSUME_DISABLED:
    'If interrupted: predecessor progress persistence is supported, but consumption is ' +
    'disabled; re-run the full predecessor union cleanly (`--rerun-outstanding` does not ' +
    'apply to predecessor unions).',
  RECOVERY_PRED_FRESH:
    'If interrupted: this base predecessor does not persist partial progress; re-run ' +
    'the full predecessor union cleanly (`--rerun-outstanding` does not apply to ' +
    'predecessor unions).',
  RECOVERY_CONTINUATION_AUTO:
    'If interrupted: same-SHA continuation resumes unsettled files automatically on the ' +
    'next quiet run within the automatic rerun budget (blocking or exhausted failures ' +
    'stop for investigation).',
  RECOVERY_CONTINUATION_EXPLICIT:
    'After investigating a stopped or failed run with retained test evidence (and no ' +
    'changed continuation owner): run `npm run publish -- --rerun-outstanding "<why>"` ' +
    'for this exact SHA.',
  RECOVERY_INSPECT_STALL:
    'On stall or failure: check `node scripts/lab.js fleet` and preserve ' +
    '`test-output/push-gate/<sha>/` before another attempt replaces it.',
});

function countLabel(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareObservers(left, right) {
  if (right.fileCount !== left.fileCount) return right.fileCount - left.fileCount;
  if (right.soleCandidateCount !== left.soleCandidateCount) {
    return right.soleCandidateCount - left.soleCandidateCount;
  }
  const triggerOrder = compareCodeUnits(left.trigger, right.trigger);
  if (triggerOrder !== 0) return triggerOrder;
  return compareCodeUnits(left.reason, right.reason);
}

function observerTriggerOf(reason) {
  if (stringStartsWith(reason, OBSERVER_FILE_PREFIX)) {
    return stringSlice(reason, OBSERVER_FILE_PREFIX.length);
  }
  return stringSlice(reason, OBSERVER_PREFIX.length);
}

function emptyAttribution(status) {
  return {
    status,
    effectiveCount: 0,
    overlappingCandidateCount: 0,
    singleCandidateCount: 0,
    provenanceOnlyCount: 0,
    missingReasonCount: 0,
    fixed: {
      uniqueCount: 0,
      fixedOnlyCount: 0,
      fixedAndVariableCount: 0,
      variableOnlyCount: 0,
      safetySpineCount: 0,
      developerSmokeCount: 0,
    },
    provenance: {
      predecessorSelectedCount: 0,
      predecessorRetainedCount: 0,
      fullCorpusCount: 0,
      provenanceOnlyCount: 0,
    },
    observerUniqueFileCount: 0,
    observerTriggerCount: 0,
    topObservers: [],
  };
}

function resolveObserverLimit(options) {
  const limit = options?.topObserverLimit;
  if (Number.isInteger(limit) && limit >= 1) return limit;
  return DEFAULT_TOP_OBSERVER_LIMIT;
}

function readFileReasons(reasonsByFile, file) {
  const raw = reasonsByFile !== null && typeof reasonsByFile === 'object' &&
    !Array.isArray(reasonsByFile) && objectHasOwn(reasonsByFile, file) &&
    Array.isArray(reasonsByFile[file]) ? reasonsByFile[file] : null;
  const seen = new Set();
  if (raw !== null) {
    for (let index = 0; index < raw.length; index += 1) {
      const entry = raw[index];
      if (typeof entry === 'string' && entry.length > 0) seen.add(entry);
    }
  }
  if (seen.size === 0) return {outcome: FILE_REASONS_OUTCOME.MISSING};
  return {outcome: FILE_REASONS_OUTCOME.PRESENT, entries: [...seen]};
}

function recordFixedBreakdown(state, candidateReasons) {
  let hasSpine = false;
  let hasSmoke = false;
  let hasVariable = false;
  for (let index = 0; index < candidateReasons.length; index += 1) {
    const reason = candidateReasons[index];
    if (reason === REASON_SAFETY_SPINE) hasSpine = true;
    else if (reason === REASON_DEVELOPER_SMOKE) hasSmoke = true;
    else hasVariable = true;
  }
  if (hasSpine) state.safetySpineCount += 1;
  if (hasSmoke) state.developerSmokeCount += 1;
  const hasFixed = hasSpine || hasSmoke;
  if (hasFixed) state.fixedUniqueCount += 1;
  if (hasFixed && !hasVariable) state.fixedOnlyCount += 1;
  else if (hasFixed && hasVariable) state.fixedAndVariableCount += 1;
  else if (hasVariable) state.variableOnlyCount += 1;
}

function recordObserverReasons(state, candidateReasons) {
  const isSole = candidateReasons.length === 1;
  let sawObserver = false;
  for (let index = 0; index < candidateReasons.length; index += 1) {
    const reason = candidateReasons[index];
    if (!stringStartsWith(reason, OBSERVER_PREFIX)) continue;
    sawObserver = true;
    const entry = state.observers.get(reason) ?? {
      reason,
      trigger: observerTriggerOf(reason),
      fileCount: 0,
      soleCandidateCount: 0,
    };
    entry.fileCount += 1;
    if (isSole) entry.soleCandidateCount += 1;
    state.observers.set(reason, entry);
  }
  if (sawObserver) state.observerUniqueFileCount += 1;
}

function recordFileReasons(state, record) {
  if (record.outcome === FILE_REASONS_OUTCOME.MISSING) {
    state.missingReasonCount += 1;
    return;
  }
  const candidates = [];
  for (let index = 0; index < record.entries.length; index += 1) {
    const entry = record.entries[index];
    if (PROVENANCE_REASONS.has(entry)) {
      if (entry === REASON_PREDECESSOR_SELECTED) state.predecessorSelectedCount += 1;
      else if (entry === REASON_PREDECESSOR_RETAINED) state.predecessorRetainedCount += 1;
      else if (entry === REASON_FULL_CORPUS) state.fullCorpusCount += 1;
    } else {
      candidates.push(entry);
    }
  }
  if (candidates.length === 0) {
    state.provenanceOnlyCount += 1;
    return;
  }
  if (candidates.length === 1) state.singleCandidateCount += 1;
  else state.overlappingCandidateCount += 1;
  recordFixedBreakdown(state, candidates);
  recordObserverReasons(state, candidates);
}

/**
 * Compute bounded, deterministic selection attribution strictly from an
 * already-built effective push-gate plan without rerunning selection.
 * @param {Object} plan
 * @param {{topObserverLimit?: number}} [options]
 * @return {Object}
 */
export function summarizeSelectionAttribution(plan, options = {}) {
  if (!plan || plan.ok !== true) return emptyAttribution(ATTRIBUTION_STATUS.REFUSED);
  const rawEffective = Array.isArray(plan?.tests?.effective) ? plan.tests.effective : [];
  const effective = [...new Set(rawEffective)];
  if (effective.length === 0) return emptyAttribution(ATTRIBUTION_STATUS.EMPTY);

  const reasonsByFile = plan?.tests?.reasonsByFile ?? null;
  const state = {
    overlappingCandidateCount: 0,
    singleCandidateCount: 0,
    provenanceOnlyCount: 0,
    missingReasonCount: 0,
    fixedUniqueCount: 0,
    fixedOnlyCount: 0,
    fixedAndVariableCount: 0,
    variableOnlyCount: 0,
    safetySpineCount: 0,
    developerSmokeCount: 0,
    predecessorSelectedCount: 0,
    predecessorRetainedCount: 0,
    fullCorpusCount: 0,
    observerUniqueFileCount: 0,
    observers: new Map(),
  };

  for (let index = 0; index < effective.length; index += 1) {
    recordFileReasons(state, readFileReasons(reasonsByFile, effective[index]));
  }
  if (state.missingReasonCount === effective.length) {
    return {
      ...emptyAttribution(ATTRIBUTION_STATUS.UNAVAILABLE),
      effectiveCount: effective.length,
      missingReasonCount: state.missingReasonCount,
    };
  }

  const sortedObservers = arraySort([...state.observers.values()], compareObservers);
  const limit = resolveObserverLimit(options);
  return {
    status: ATTRIBUTION_STATUS.READY,
    effectiveCount: effective.length,
    overlappingCandidateCount: state.overlappingCandidateCount,
    singleCandidateCount: state.singleCandidateCount,
    provenanceOnlyCount: state.provenanceOnlyCount,
    missingReasonCount: state.missingReasonCount,
    fixed: {
      uniqueCount: state.fixedUniqueCount,
      fixedOnlyCount: state.fixedOnlyCount,
      fixedAndVariableCount: state.fixedAndVariableCount,
      variableOnlyCount: state.variableOnlyCount,
      safetySpineCount: state.safetySpineCount,
      developerSmokeCount: state.developerSmokeCount,
    },
    provenance: {
      predecessorSelectedCount: state.predecessorSelectedCount,
      predecessorRetainedCount: state.predecessorRetainedCount,
      fullCorpusCount: state.fullCorpusCount,
      provenanceOnlyCount: state.provenanceOnlyCount,
    },
    observerUniqueFileCount: state.observerUniqueFileCount,
    observerTriggerCount: sortedObservers.length,
    topObservers: arraySlice(sortedObservers, 0, limit),
  };
}

function provenanceSummaryLine(provenance) {
  const {predecessorSelectedCount, predecessorRetainedCount, fullCorpusCount} = provenance;
  if (predecessorSelectedCount === 0 && predecessorRetainedCount === 0 && fullCorpusCount === 0) {
    return TEXT.PROVENANCE_CANDIDATE_ONLY;
  }
  const parts = [
    `${predecessorSelectedCount} ${REASON_PREDECESSOR_SELECTED}`,
    `${predecessorRetainedCount} ${REASON_PREDECESSOR_RETAINED}`,
  ];
  if (fullCorpusCount > 0) parts.push(`${fullCorpusCount} ${REASON_FULL_CORPUS}`);
  return `  Provenance: ${arrayJoin(parts, COMMA_SPACE)}.`;
}

function observerSummaryLines(attribution) {
  if (attribution.topObservers.length === 0) return [TEXT.NO_OBSERVERS];
  const uniqueLabel = countLabel(
    attribution.observerUniqueFileCount, UNIT.FILE_SINGULAR, UNIT.FILE_PLURAL,
  );
  const lines = [
    `  Top observer triggers (showing ${attribution.topObservers.length} of ` +
      `${attribution.observerTriggerCount}; ${uniqueLabel} with observer reasons):`,
  ];
  for (let index = 0; index < attribution.topObservers.length; index += 1) {
    const entry = attribution.topObservers[index];
    const files = countLabel(entry.fileCount, UNIT.FILE_SINGULAR, UNIT.FILE_PLURAL);
    lines.push(
      `    ${entry.trigger}: ${files} (${entry.soleCandidateCount} sole candidate reason).`,
    );
  }
  return lines;
}

/**
 * Render concise, read-only selection cost attribution lines from an already-built
 * effective push-gate plan.
 * @param {Object} plan
 * @param {{topObserverLimit?: number}} [options]
 * @return {string[]}
 */
export function renderSelectionAttributionLines(plan, options = {}) {
  const attribution = summarizeSelectionAttribution(plan, options);
  if (attribution.status === ATTRIBUTION_STATUS.REFUSED) return [TEXT.ATTR_REFUSED];
  if (attribution.status === ATTRIBUTION_STATUS.EMPTY) return [TEXT.ATTR_EMPTY];
  if (attribution.status === ATTRIBUTION_STATUS.UNAVAILABLE) return [TEXT.ATTR_UNAVAILABLE];

  const missingSuffix = attribution.missingReasonCount > 0 ?
    `, ${attribution.missingReasonCount} without recorded reasons` : '';
  const {fixed} = attribution;
  return [
    TEXT.ATTR_HEADER,
    `  Candidate reasons: ${attribution.overlappingCandidateCount} overlapping, ` +
      `${attribution.singleCandidateCount} single-candidate-reason, ` +
      `${attribution.provenanceOnlyCount} provenance-only${missingSuffix} ` +
      `(${attribution.effectiveCount} effective).`,
    `  Fixed safety baseline: ${fixed.uniqueCount} unique ` +
      `(${fixed.safetySpineCount} ${REASON_SAFETY_SPINE}, ` +
      `${fixed.developerSmokeCount} ${REASON_DEVELOPER_SMOKE}; ` +
      `${fixed.fixedOnlyCount} fixed-only, ${fixed.fixedAndVariableCount} also change-selected).`,
    provenanceSummaryLine(attribution.provenance),
    ...observerSummaryLines(attribution),
  ];
}

function addUniqueLine(lines, seen, line) {
  if (seen.has(line)) return;
  seen.add(line);
  lines.push(line);
}

function unknownScopeRecoveryLines(refusals) {
  const lines = [];
  const seen = new Set();
  for (let index = 0; index < refusals.length; index += 1) {
    const message = String(refusals[index] ?? '');
    if (stringIncludes(message, OBSERVATION_DRIFT_PROBLEM)) {
      addUniqueLine(lines, seen, TEXT.RECOVERY_OBSERVATION_DRIFT);
    }
    if (stringIncludes(message, REFUSED_IMPORT_GRAPH_PROBLEM)) {
      addUniqueLine(lines, seen, TEXT.RECOVERY_IMPORT_GRAPH);
    }
    if (stringIncludes(message, REFUSED_UNCLASSIFIED_TEST_PROBLEM)) {
      addUniqueLine(lines, seen, TEXT.RECOVERY_UNCLASSIFIED);
    }
    if (stringIncludes(message, REFUSED_UNKNOWN_OWNER_PROBLEM)) {
      addUniqueLine(lines, seen, TEXT.RECOVERY_UNOWNED);
    }
  }
  if (lines.length === 0) lines.push(TEXT.RECOVERY_SCOPE_GENERIC);
  return lines;
}

function predecessorRefusalRecoveryLines(plan) {
  const deleted = Array.isArray(plan?.predecessor?.outstandingDeleted) ?
    plan.predecessor.outstandingDeleted : [];
  if (deleted.length > 0) return [TEXT.RECOVERY_DELETED_BASE];
  if (plan?.range?.base === null) return [TEXT.RECOVERY_NO_BASE];
  return [TEXT.RECOVERY_PREDECESSOR_GENERIC];
}

function refusalRecoveryLines(plan) {
  const code = plan?.refusalCode ?? null;
  const refusals = Array.isArray(plan?.refusals) ? plan.refusals : [];
  if (code === REFUSAL_RELEASE_PROOF_REQUIRED) return [TEXT.RECOVERY_RELEASE];
  if (code === REFUSAL_UNKNOWN_SCOPE) return unknownScopeRecoveryLines(refusals);
  if (code === CODE.PREDECESSOR_REFUSED) return predecessorRefusalRecoveryLines(plan);
  if (code === CODE.MANIFEST_UNREADABLE) {
    const manifestPath = plan?.staticObligations?.manifestPath ?? POSTPUSH_MANIFEST_PATH;
    return [`Unreadable manifest: repair ${manifestPath} and preview again.`];
  }
  if (code === CODE.LANE_ESTIMATION_REFUSED) return [TEXT.RECOVERY_LANE_ESTIMATION];
  return [TEXT.RECOVERY_GENERIC_REFUSAL];
}

function interruptionRecoveryLines(plan) {
  const effective = Array.isArray(plan?.tests?.effective) ? plan.tests.effective : [];
  if (effective.length === 0) return [];
  if (plan?.predecessor?.active === true) {
    let resume = TEXT.RECOVERY_PRED_FRESH;
    if (plan.predecessor.supportsProgressPersistence === true) {
      resume = plan.predecessor.progressConsumptionEnabled === true ?
        TEXT.RECOVERY_PRED_RESUME : TEXT.RECOVERY_PRED_CONSUME_DISABLED;
    }
    return [resume, TEXT.RECOVERY_INSPECT_STALL];
  }
  return [
    TEXT.RECOVERY_CONTINUATION_AUTO,
    TEXT.RECOVERY_CONTINUATION_EXPLICIT,
    TEXT.RECOVERY_INSPECT_STALL,
  ];
}

/**
 * Render owner-backed recovery guidance for refused or interruptible plans.
 * @param {Object} plan
 * @return {string[]}
 */
export function renderRecoveryGuidanceLines(plan) {
  const guidance = !plan || plan.ok !== true ?
    refusalRecoveryLines(plan) :
    interruptionRecoveryLines(plan);
  if (guidance.length === 0) return [];
  const lines = [TEXT.RECOVERY_HEADER];
  for (let index = 0; index < guidance.length; index += 1) {
    lines.push(`  ${guidance[index]}`);
  }
  return lines;
}

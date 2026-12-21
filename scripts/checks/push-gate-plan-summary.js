// Human-readable presentation of the effective push proof plan.

import {formatResourceLaneSummary} from './change-selection-cli.js';
import {
  renderRecoveryGuidanceLines,
  renderSelectionAttributionLines,
} from './push-gate-selection-summary.js';
import {isMachineWideRefusal} from './test-resource-classification-prerequisites.js';
import {deriveTestRequirements} from './test-resource-classification-requirements.js';
import {EXECUTION_ROUTE} from '../predecessor-progress-constants.js';

const arrayJoin = Function.call.bind(Array.prototype.join);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySort = Function.call.bind(Array.prototype.sort);
const mathCeil = Math.ceil;
const objectEntries = Object.entries;
const objectKeys = Object.keys;

const EMPTY_LIST = 'none';
const UNKNOWN = 'unknown';
const UNAVAILABLE = 'unavailable';
const NEWLINE = '\n';
const COMMA_SPACE = ', ';
const MS_PER_SECOND = 1000;
const REQUIREMENTS_LABEL = 'Declared test requirements (advisory)';
const GATE_LOG_PREFIX = '[push-gate-change-proof]';
const DEFAULT_PLACEMENT_MODE = 'auto';
const LABEL_PLANNED_ROUTE = 'planned-route:';
const LABEL_EFFECTIVE_TESTS = 'effective-tests:';
const LABEL_EFFECTIVE_LANES = 'effective-lanes:';
const LABEL_PLANNED_PLACEMENT = 'planned-placement:';
const LABEL_REQUESTED_PLACEMENT = 'requested-placement:';
const PLANNED_PLACEMENT_BY_ROUTE = Object.freeze({
  [EXECUTION_ROUTE.REFUSED]: 'none (refused)',
  [EXECUTION_ROUTE.INERT]: 'none (inert)',
  [EXECUTION_ROUTE.CONE]: 'classified-runner (per-batch placement decided at dispatch)',
  [EXECUTION_ROUTE.FULL_CORPUS]: 'classified-runner (per-batch placement decided at dispatch)',
});
const UNIT = Object.freeze({
  FILE_SINGULAR: 'file',
  FILE_PLURAL: 'files',
  JOB_SINGULAR: 'job',
  JOB_PLURAL: 'jobs',
});
const TEXT = Object.freeze({
  TITLE: 'Publication proof preview (read-only)',
  ESTIMATE_LIMITS: 'These advisory estimates use prior timings and defaults for the unique test files. ' +
    'Timings can be stale and may come from the main checkout. ' +
    'Allow additional time for setup, static and live checks, retries, duplicate executions ' +
    'across proof stages, and placement or resource waits.',
  PLACEMENT_ELIGIBLE: 'eligible for placement',
  CONTROLLER_ROUTE: 'local execution',
  CONTROLLER_GUIDANCE: 'The predecessor union runs on the controller. If the tooling and product changes ' +
    'can land independently, preview each separately against its publication base. ' +
    'Keep coupled changes and their witnesses together.',
  PROGRESS_SUPPORTED: 'supported',
  CONSUMPTION_ENABLED: 'enabled',
  CONSUMPTION_DISABLED: 'disabled',
  PROGRESS_VALIDATION: 'Publication validates any retained progress before deciding whether it can be reused.',
  CHECKOUT_UNKNOWN: 'Checkout: unknown.',
  CHECKOUT_CLEAN: 'Checkout: clean.',
  CHECKOUT_DIRTY: 'Checkout: dirty or unreadable. The plan can include working-tree changes.',
  PREVIEW_AGAIN: 'Preview again from the clean committed candidate before publication.',
  DUPLICATION_REQUIRED: 'required',
});

function countLabel(count, singular, plural) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function list(values) {
  return values.length === 0 ? EMPTY_LIST : arrayJoin(values, COMMA_SPACE);
}

function testCounts(tests) {
  const fullCorpusCount = Array.isArray(tests.fullCorpus) ? tests.fullCorpus.length : 0;
  const fullCorpusPart = fullCorpusCount > 0 ?
    `, ${fullCorpusCount} additive full-corpus` : '';
  return `Test files (counts can overlap): ${tests.candidate.length} candidate, ` +
    `${tests.predecessor.length} predecessor-selected, ${tests.retained.length} retained` +
    `${fullCorpusPart}, ${tests.effective.length} unique effective.`;
}

function formatEffectiveTestBreakdown(tests) {
  const fullCorpusCount = Array.isArray(tests.fullCorpus) ? tests.fullCorpus.length : 0;
  return `${tests.effective.length} unique (${tests.candidate.length} candidate, ` +
    `${tests.predecessor.length} predecessor-selected, ${tests.retained.length} retained, ` +
    `${fullCorpusCount} additive full-corpus)`;
}

function formatPlannedPlacement(effective) {
  if (effective.ok && effective.predecessor?.active) {
    const mode = effective.predecessor.placementEligible ?
      TEXT.PLACEMENT_ELIGIBLE : TEXT.CONTROLLER_ROUTE;
    const reason = effective.predecessor.placementReason ?? UNKNOWN;
    return `${mode} (${reason})`;
  }
  return PLANNED_PLACEMENT_BY_ROUTE[effective.route] ?? UNKNOWN;
}

function summarizeRequirements(derived) {
  const counts = new Map();
  const unknownFiles = new Map();
  for (const [file, needs] of objectEntries(derived)) {
    for (const name of objectKeys(needs)) {
      if (isMachineWideRefusal({capability: name})) {
        if (!unknownFiles.has(file)) unknownFiles.set(file, name);
        continue;
      }
      const entry = counts.get(name) ?? {count: 0, file};
      entry.count += 1;
      counts.set(name, entry);
    }
  }
  const lines = arrayMap(arraySort([...counts.keys()]), (name) => {
    const {count, file} = counts.get(name);
    return `  ${name}: ${count} file(s), including ${file}.`;
  });
  if (unknownFiles.size > 0) {
    const [file, diagnostic] = unknownFiles.entries().next().value;
    lines.push(
      `  Unknown for ${unknownFiles.size} selected file(s), ` +
      `including ${file} (${diagnostic}).`);
  }
  return lines;
}

function requirementsLines(plan, checkoutRoot) {
  if (!plan.ok) return [`${REQUIREMENTS_LABEL}: unknown (proof plan refused).`];
  if (plan.tests.effective.length === 0) return [`${REQUIREMENTS_LABEL}: none.`];
  let derived;
  try {
    derived = deriveTestRequirements(checkoutRoot, plan.tests.effective);
  } catch {
    return [`${REQUIREMENTS_LABEL}: unknown (source inventory unavailable).`];
  }
  const lines = summarizeRequirements(derived);
  if (lines.length === 0) return [`${REQUIREMENTS_LABEL}: none.`];
  return [`${REQUIREMENTS_LABEL}:`, ...lines];
}

function estimateLines({lanes, totalEstimatedMs, unknownCount, unavailableReason = null}) {
  if (typeof unavailableReason === 'string' && unavailableReason.length > 0) {
    return [`Test lane estimate (advisory): unavailable (${unavailableReason}).`];
  }
  if (lanes.length === 0) return [];
  const unknownFiles = countLabel(unknownCount, UNIT.FILE_SINGULAR, UNIT.FILE_PLURAL);
  return [
    `Test lane estimate: ~${mathCeil(totalEstimatedMs / MS_PER_SECOND)} s total, ` +
      `${unknownFiles} without usable timing.`,
    ...arrayMap(lanes, (lane) => {
      const files = countLabel(lane.fileCount, UNIT.FILE_SINGULAR, UNIT.FILE_PLURAL);
      const jobs = countLabel(lane.jobs, UNIT.JOB_SINGULAR, UNIT.JOB_PLURAL);
      return `  ${lane.lane}: ${files}, ${jobs}, ` +
        `~${mathCeil(lane.estimatedMs / MS_PER_SECOND)} s, ` +
        `${lane.unknownCount} without usable timing.`;
    }),
    TEXT.ESTIMATE_LIMITS,
  ];
}

function predecessorLines({predecessor, machineryChanges, ok}) {
  if (!predecessor.active) return [];
  const lines = [
    `Proof machinery changes (base owns predecessor proof): ${list(machineryChanges)}.`,
    `Deleted predecessor obligations: ${list(predecessor.outstandingDeleted)}.`,
  ];
  if (!ok) return lines;
  const placement = predecessor.placementEligible ?
    TEXT.PLACEMENT_ELIGIBLE : TEXT.CONTROLLER_ROUTE;
  lines.push(`Predecessor route: ${placement} (${predecessor.placementReason}).`);
  if (!predecessor.placementEligible) {
    lines.push(TEXT.CONTROLLER_GUIDANCE);
  }
  const persistence = predecessor.supportsProgressPersistence ?
    TEXT.PROGRESS_SUPPORTED : UNAVAILABLE;
  const consumption = predecessor.progressConsumptionEnabled ?
    TEXT.CONSUMPTION_ENABLED : TEXT.CONSUMPTION_DISABLED;
  lines.push(`Predecessor progress persistence: ${persistence}. Consumption: ${consumption}. ` +
    TEXT.PROGRESS_VALIDATION);
  return lines;
}

function checkoutLines({head}, exactCheckout) {
  if (head === null) return [TEXT.CHECKOUT_UNKNOWN];
  if (exactCheckout) return [TEXT.CHECKOUT_CLEAN];
  return [TEXT.CHECKOUT_DIRTY, TEXT.PREVIEW_AGAIN];
}

export function renderPushGatePlanSummary(plan, {baseCommit, exactCheckout, checkoutRoot}) {
  const {range, staticObligations} = plan;
  const duplication = staticObligations.duplicationRequired ?
    TEXT.DUPLICATION_REQUIRED : EMPTY_LIST;
  return arrayJoin([
    TEXT.TITLE,
    `Candidate: ${range.head ?? UNKNOWN} (tree ${range.headTree ?? UNKNOWN}).`,
    `Base: ${baseCommit ?? UNAVAILABLE} (source ${range.source ?? UNKNOWN}).`,
    ...checkoutLines(range, exactCheckout),
    `Route: ${plan.route} (mode ${plan.mode ?? UNKNOWN}).`,
    `Changed paths: ${plan.changedPaths.length}.`,
    ...arrayMap(plan.reasons, (reason) => `  ${reason}`),
    ...arrayMap(plan.refusals, (refusal) =>
      `Refusal (${plan.refusalCode ?? UNKNOWN}): ${refusal}`),
    testCounts(plan.tests),
    ...renderSelectionAttributionLines(plan),
    ...requirementsLines(plan, checkoutRoot),
    ...predecessorLines(plan),
    ...estimateLines(plan.laneEstimates),
    `Live checks: ${list(plan.liveChecks)}.`,
    `Pre-push manifest commands: ${list(staticObligations.manifestCommandIds)}.`,
    `Duplication check in the change proof: ${duplication}.`,
    ...renderRecoveryGuidanceLines(plan),
    '',
  ], NEWLINE);
}

export function renderPushGateExecutionBanner(effective, {
  resourceClasses = null,
  requestedPlacement = DEFAULT_PLACEMENT_MODE,
} = {}) {
  const lanes = formatResourceLaneSummary(effective.tests.effective, resourceClasses);
  const plannedPlacement = formatPlannedPlacement(effective);
  const route = effective.route ?? UNKNOWN;
  const effectiveSummary = formatEffectiveTestBreakdown(effective.tests);
  return `${GATE_LOG_PREFIX} ${LABEL_PLANNED_ROUTE} ${route}; ` +
    `${LABEL_EFFECTIVE_TESTS} ${effectiveSummary}${NEWLINE}` +
    `${GATE_LOG_PREFIX} ${LABEL_EFFECTIVE_LANES} ${lanes}; ` +
    `${LABEL_PLANNED_PLACEMENT} ${plannedPlacement}; ` +
    `${LABEL_REQUESTED_PLACEMENT} ${requestedPlacement}${NEWLINE}`;
}

export function renderPushGateExplain(decisionText, effective, {
  resourceClasses = null,
  requestedPlacement = DEFAULT_PLACEMENT_MODE,
} = {}) {
  const lanes = formatResourceLaneSummary(effective.tests.effective, resourceClasses);
  const duplication = effective.staticObligations.duplicationRequired ?
    TEXT.DUPLICATION_REQUIRED : EMPTY_LIST;
  const lines = [
    `${GATE_LOG_PREFIX} effective route: ${effective.route ?? UNKNOWN}`,
    `${GATE_LOG_PREFIX} effective tests: ${formatEffectiveTestBreakdown(effective.tests)}`,
  ];
  if (effective.predecessor.active) {
    lines.push(`${GATE_LOG_PREFIX} predecessor base: ${effective.predecessor.base ?? UNAVAILABLE}`);
    if (effective.predecessor.outstandingDeleted.length > 0) {
      lines.push(
        `${GATE_LOG_PREFIX} deleted predecessor obligations: ` +
        list(effective.predecessor.outstandingDeleted),
      );
    }
    if (effective.predecessor.blocked) {
      lines.push(`${GATE_LOG_PREFIX} predecessor refusal: ${effective.predecessor.blocked}`);
    }
  }
  for (let index = 0; index < effective.refusals.length; index += 1) {
    lines.push(
      `${GATE_LOG_PREFIX} effective refusal (${effective.refusalCode ?? UNKNOWN}): ` +
      effective.refusals[index],
    );
  }
  const advisoryWarnings = Array.isArray(effective.advisoryWarnings) ?
    effective.advisoryWarnings : [];
  for (let index = 0; index < advisoryWarnings.length; index += 1) {
    lines.push(`${GATE_LOG_PREFIX} advisory warning: ${advisoryWarnings[index]}`);
  }
  lines.push(
    `${GATE_LOG_PREFIX} effective lanes: ${lanes}`,
    `${GATE_LOG_PREFIX} planned placement: ${formatPlannedPlacement(effective)}; ` +
      `${LABEL_REQUESTED_PLACEMENT} ${requestedPlacement}`,
    `${GATE_LOG_PREFIX} live checks: ${list(effective.liveChecks)}`,
    `${GATE_LOG_PREFIX} duplication check: ${duplication}`,
  );
  return `${decisionText}${arrayJoin(lines, NEWLINE)}${NEWLINE}`;
}

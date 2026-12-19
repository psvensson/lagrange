// Human-readable presentation of the effective push proof plan.

import {
  renderRecoveryGuidanceLines,
  renderSelectionAttributionLines,
} from './push-gate-selection-summary.js';
import {isMachineWideRefusal} from './test-resource-classification-prerequisites.js';
import {deriveTestRequirements} from './test-resource-classification-requirements.js';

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
  return `Test files (counts can overlap): ${tests.candidate.length} candidate, ` +
    `${tests.predecessor.length} predecessor-selected, ${tests.retained.length} retained, ` +
    `${tests.effective.length} unique effective.`;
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

function estimateLines({lanes, totalEstimatedMs, unknownCount}) {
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

// Byte-budget trimming, bounded text helpers, and human rendering for the
// opt-in single-quest resumption view (`board --id <id> --resume`).

import {text} from './schema.js';
import {formatRecordedDate} from './board-detail.js';

const TEXT_ENCODING = 'utf8';
const LINE_SEPARATOR = '\n';
const LIST_SEPARATOR = ', ';
const ABSENT = null;
const ELLIPSIS = '…';
const MAX_RESUME_BYTES = 16384;
const MAX_TEXT_CHARS = 240;
const MAX_BYTE_CONVERGENCE_PASSES = 4;
const TRIM_FLOORS = Object.freeze([1, 0]);
const RESUME_LABEL = Object.freeze({
  SEALED: 'sealed',
  UNSEALED: 'unsealed',
  UNRECORDED: 'unrecorded',
  NONE: 'none',
});
const SECTION_LABEL = Object.freeze({
  ACTIVE_HYPOTHESES: 'active-hypotheses',
  FALSIFIED_HYPOTHESES: 'falsified-hypotheses',
  RULED_OUT: 'ruled-out',
});
const TRIM_FIELD = Object.freeze({
  RECORDED_UPLOADS: 'recordedUploads',
  OMITTED_COUNT: 'omittedCount',
  FALSIFIED: 'falsified',
  OMITTED_FALSIFIED: 'omittedFalsified',
  ITEMS: 'items',
  ACTIVE: 'active',
  OMITTED_ACTIVE: 'omittedActive',
  CHANGED_PATHS: 'changedPaths',
  OMITTED_CHANGED_PATHS: 'omittedChangedPaths',
  OUTSIDE_ASSIGNMENT_PATHS: 'outsideAssignmentPaths',
  OMITTED_OUTSIDE_ASSIGNMENT_PATHS: 'omittedOutsideAssignmentPaths',
  RELEVANT_CHANGED_PATHS: 'relevantChangedPaths',
  PATHS: 'paths',
  OMITTED_PATHS: 'omittedPaths',
  OUTSTANDING: 'outstanding',
  OMITTED_OUTSTANDING: 'omittedOutstanding',
});

function truncateText(value, limit) {
  const cleaned = text(value);
  if (!cleaned) return {text: ABSENT, truncated: false, omittedChars: 0};
  if (cleaned.length <= limit) return {text: cleaned, truncated: false, omittedChars: 0};
  return {
    text: `${cleaned.slice(0, limit - 1)}${ELLIPSIS}`,
    truncated: true,
    omittedChars: cleaned.length - (limit - 1),
  };
}

function convergeActualBytes(payload) {
  let bytes = Buffer.byteLength(JSON.stringify(payload), TEXT_ENCODING);
  for (let pass = 0; pass < MAX_BYTE_CONVERGENCE_PASSES; pass += 1) {
    payload.omissions.actualBytes = bytes;
    const next = Buffer.byteLength(JSON.stringify(payload), TEXT_ENCODING);
    if (next === bytes) return next;
    bytes = next;
  }
  payload.omissions.actualBytes = bytes;
  return bytes;
}

function trimBoundedArray(payload, container, key, omittedKey, floor) {
  if (!container || !Array.isArray(container[key])) return;
  while (convergeActualBytes(payload) > MAX_RESUME_BYTES && container[key].length > floor) {
    container[key].shift();
    container[omittedKey] = (container[omittedKey] || 0) + 1;
  }
}

function trimOptionalSections(payload) {
  if (payload.epicSummary?.excerpt && convergeActualBytes(payload) > MAX_RESUME_BYTES) {
    const trimmed = truncateText(payload.epicSummary.excerpt, MAX_TEXT_CHARS);
    if (trimmed.truncated) {
      payload.epicSummary.omittedChars += trimmed.omittedChars;
      payload.epicSummary.excerpt = trimmed.text;
      payload.epicSummary.truncated = true;
    }
  }
  for (const floor of TRIM_FLOORS) {
    trimBoundedArray(payload, payload.originalEvidence, TRIM_FIELD.RECORDED_UPLOADS,
      TRIM_FIELD.OMITTED_COUNT, floor);
    trimBoundedArray(payload, payload.hypotheses, TRIM_FIELD.FALSIFIED,
      TRIM_FIELD.OMITTED_FALSIFIED, floor);
    trimBoundedArray(payload, payload.ruledOut, TRIM_FIELD.ITEMS,
      TRIM_FIELD.OMITTED_COUNT, floor);
    trimBoundedArray(payload, payload.hypotheses, TRIM_FIELD.ACTIVE,
      TRIM_FIELD.OMITTED_ACTIVE, floor);
    trimBoundedArray(payload, payload.actualCandidate, TRIM_FIELD.CHANGED_PATHS,
      TRIM_FIELD.OMITTED_CHANGED_PATHS, floor);
    trimBoundedArray(payload, payload.actualCandidate, TRIM_FIELD.OUTSIDE_ASSIGNMENT_PATHS,
      TRIM_FIELD.OMITTED_OUTSIDE_ASSIGNMENT_PATHS, floor);
    trimBoundedArray(payload, payload.ownerDrift, TRIM_FIELD.RELEVANT_CHANGED_PATHS,
      TRIM_FIELD.OMITTED_COUNT, floor);
    trimBoundedArray(payload, payload.activeExecution.declaredReceipt, TRIM_FIELD.OUTSTANDING,
      TRIM_FIELD.OMITTED_OUTSTANDING, floor);
  }
}

function trimOverflowSections(payload) {
  if (convergeActualBytes(payload) <= MAX_RESUME_BYTES) return;
  if (payload.epicSummary?.excerpt) {
    payload.epicSummary.omittedChars += payload.epicSummary.excerpt.length;
    payload.epicSummary.excerpt = ABSENT;
    payload.epicSummary.truncated = true;
  }
  if (payload.nextExperiment && convergeActualBytes(payload) > MAX_RESUME_BYTES) {
    payload.nextExperiment = ABSENT;
    payload.omissions.nextExperimentOmitted = true;
  }
  if (payload.assignment?.paths) {
    for (const floor of TRIM_FLOORS) {
      trimBoundedArray(payload, payload.assignment, TRIM_FIELD.PATHS,
        TRIM_FIELD.OMITTED_PATHS, floor);
    }
  }
  while (convergeActualBytes(payload) > MAX_RESUME_BYTES && payload.staleInputs.length > 0) {
    payload.staleInputs.pop();
    payload.omissions.omittedStaleInputs = (payload.omissions.omittedStaleInputs || 0) + 1;
  }
}

function enforceResumeByteBudget(payload) {
  if (convergeActualBytes(payload) <= MAX_RESUME_BYTES) return payload;
  payload.omissions.budgetEnforced = true;
  trimOptionalSections(payload);
  trimOverflowSections(payload);
  convergeActualBytes(payload);
  return payload;
}

function boundAssignmentForResume(assignment) {
  if (!assignment) return ABSENT;
  return {
    ...assignment,
    paths: [...assignment.paths],
    omittedPaths: 0,
    text: truncateText(assignment.text, MAX_TEXT_CHARS).text,
  };
}

function boundAttemptsForResume(attempts) {
  if (!attempts?.latest) return attempts;
  return {
    ...attempts,
    latest: {
      ...attempts.latest,
      text: truncateText(attempts.latest.text, MAX_TEXT_CHARS).text,
    },
  };
}

function pushFindingSection(lines, label, items, omitted) {
  if (items.length === 0) return;
  lines.push(`  ${label} (${items.length}, omitted=${omitted}):`);
  for (const item of items) {
    lines.push(`    - L${item.line} [${item.applicability}]: ${item.text}`);
  }
}

function renderQuestResume(resume) {
  const sealTag = resume.claim.sealed ? RESUME_LABEL.SEALED : RESUME_LABEL.UNSEALED;
  const lines = [
    `quest ${resume.id} [resume]: ${resume.status} (${sealTag})`,
    `  claim: ${resume.claim.statement || RESUME_LABEL.UNRECORDED}`,
    `  base: recorded=${resume.recordedBase.commit || RESUME_LABEL.UNRECORDED} ` +
      `(${resume.recordedBase.source}), ` +
      `head=${resume.actualCandidate.head || RESUME_LABEL.UNRECORDED}, ` +
      `drift=${resume.ownerDrift.status}`,
    `  assignment: ${resume.assignment ? `${resume.assignment.pathCount} paths (${resume.assignment.authority})` : RESUME_LABEL.NONE}`,
    `  review: ${resume.review.applicability} (${resume.review.note})`,
    `  hold: ${resume.hold ? `ref=${resume.hold.ref || RESUME_LABEL.UNRECORDED} next-owner=${resume.hold.nextOwner}: ${resume.hold.text}` : RESUME_LABEL.NONE}`,
    `  prepared: ${resume.prepared ? `parent=${resume.prepared.parent} digest=${resume.prepared.contentDigest}` : RESUME_LABEL.NONE} ` +
      `(service=${resume.claimSeparation.service}, ` +
      `publication=${resume.claimSeparation.publication}, ` +
      `release=${resume.claimSeparation.release})`,
  ];
  if (resume.uncertain) {
    lines.push(`  uncertainty: ${resume.integrityProblems.join(LIST_SEPARATOR)}`);
  }
  lines.push(`  execution: ${resume.activeExecution.note}`);
  if (resume.unresolvedWork.length > 0) {
    lines.push(`  unresolved: ${resume.unresolvedWork.join(LIST_SEPARATOR)}`);
  }
  pushFindingSection(lines, SECTION_LABEL.ACTIVE_HYPOTHESES, resume.hypotheses.active,
    resume.hypotheses.omittedActive);
  pushFindingSection(lines, SECTION_LABEL.FALSIFIED_HYPOTHESES, resume.hypotheses.falsified,
    resume.hypotheses.omittedFalsified);
  pushFindingSection(lines, SECTION_LABEL.RULED_OUT, resume.ruledOut.items,
    resume.ruledOut.omittedCount);
  if (resume.epicSummary) {
    lines.push(`  epic-summary: ${resume.epicSummary.file} (${resume.epicSummary.anchorStatus}, heading=${resume.epicSummary.heading || RESUME_LABEL.NONE})`);
  }
  lines.push(`  last-recorded: ${formatRecordedDate(resume.lastRecordedAt)} (${resume.omissions.totalLogEntries} entries; ${resume.omissions.actualBytes} B)`);
  lines.push(`  next: ${resume.resume.hint}`);
  return lines.join(LINE_SEPARATOR);
}

export {
  MAX_RESUME_BYTES, MAX_TEXT_CHARS, boundAssignmentForResume, boundAttemptsForResume,
  enforceResumeByteBudget, renderQuestResume, truncateText,
};

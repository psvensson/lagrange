// Read-only single-quest board view: targeted lookup by canonical quest ID,
// latest assignment scope and recorded base, attempt and review applicability
// (never inferring approval), active hold/next owner, and resume pointers.

import {
  DIGEST_PATTERN, ENTRY_TYPE, EPICS_DIR, ID_PATTERN, LOG_FILE, QUEST_FILE,
  QUEST_STATUS, QUESTS_DIR, TERMINAL_STATUSES, VERDICT, assignmentProblems, text,
} from './schema.js';
import {
  classifyEntry, questDir, questExists, questState, readEpic, readLog,
  readQuest, terminalStatusOf, verdictOf,
} from './store.js';
import {latestAssignment} from './guards.js';
import {computeCandidateDigest} from './candidate-review.js';

const QUEST_DETAIL_VIEW = 'quest';
const RECORDED_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:T|$)/u;
const ISO_DATE_TIME_SEPARATOR = 'T';
const LINE_SEPARATOR = '\n';
const LIST_SEPARATOR = ', ';
const SPACE_SEPARATOR = ' ';
const PATH_PREVIEW_LIMIT = 12;
const DEFAULT_ALTITUDE_BUDGET = 3;
const ABSENT = null;
const UNRECORDED_LABEL = 'unrecorded';
const NONE_LABEL = 'none';
const FIX_CLASS = 'fix';
const PREPARED_HINT = ' (publication proof or closure pending)';
const SEALED_LABEL = 'sealed';
const UNSEALED_LABEL = 'unsealed';
const EPIC_CURRENT_WORK_SUFFIX = '.md#current-work';
const DETAIL_MESSAGE = Object.freeze({
  ID_REQUIRED: '--id <quest> is required',
  INVALID_ID_PREFIX: 'invalid quest id ',
  INVALID_ID_SUFFIX: ': must be a kebab-case slug',
  NO_QUEST_PREFIX: 'no quest ',
  NO_QUEST_INFIX: ' under ',
  ASSIGNMENT_UNTYPED: 'package assignment must be an untyped finding',
});
const BASE_SOURCE = Object.freeze({
  ASSIGNMENT: 'assignment',
  PREPARED: 'prepared',
  VERIFICATION: 'verification',
  ATTEMPT: 'attempt',
  SEAL: 'seal',
  UNRECORDED: 'unrecorded',
});
const REVIEW_APPLICABILITY = Object.freeze({
  NONE: 'none',
  REJECTED: 'rejected',
  ATTEMPT_AFTER_REJECTION: 'attempt-after-rejection',
  UNAPPROVED: 'unapproved',
  STALE_AFTER_ATTEMPT: 'stale-after-attempt',
  STALE_AFTER_ASSIGNMENT: 'stale-after-assignment',
  MISSING_CANDIDATE_DIGEST: 'missing-candidate-digest',
  PREPARED_CANDIDATE: 'prepared-candidate',
  STALE_PREPARED_MISMATCH: 'stale-prepared-mismatch',
  HISTORICAL_TERMINAL: 'historical-terminal',
  STALE_CANDIDATE_CHANGED: 'stale-candidate-changed',
  UNVERIFIED_IN_CHECKOUT: 'unverified-in-checkout',
  MATCHES_CURRENT_CANDIDATE: 'matches-current-candidate',
});
const REVIEW_NOTES = Object.freeze({
  [REVIEW_APPLICABILITY.NONE]:
    'no verification recorded',
  [REVIEW_APPLICABILITY.REJECTED]:
    'standing review rejection; repair and record a newer attempt first',
  [REVIEW_APPLICABILITY.ATTEMPT_AFTER_REJECTION]:
    'a newer attempt followed the last rejection; re-review before landing if required',
  [REVIEW_APPLICABILITY.UNAPPROVED]:
    'recorded verification is not an approval',
  [REVIEW_APPLICABILITY.STALE_AFTER_ATTEMPT]:
    'a newer attempt was recorded after the last verification; re-review required',
  [REVIEW_APPLICABILITY.STALE_AFTER_ASSIGNMENT]:
    'package assignment was amended after the last verification; re-review required',
  [REVIEW_APPLICABILITY.MISSING_CANDIDATE_DIGEST]:
    'recorded approval lacks a valid candidate digest and cannot satisfy content-bound review',
  [REVIEW_APPLICABILITY.PREPARED_CANDIDATE]:
    'recorded approval bound the prepared candidate; publication proof or closure pending',
  [REVIEW_APPLICABILITY.STALE_PREPARED_MISMATCH]:
    'recorded approval digest does not match the prepared candidate digest',
  [REVIEW_APPLICABILITY.HISTORICAL_TERMINAL]:
    'historical verification on a terminal quest',
  [REVIEW_APPLICABILITY.STALE_CANDIDATE_CHANGED]:
    'candidate content, base HEAD, acceptance, assignment, or proof input changed after review; ' +
    're-review required',
  [REVIEW_APPLICABILITY.UNVERIFIED_IN_CHECKOUT]:
    'could not verify current candidate digest in this checkout; approval is not inferred',
  [REVIEW_APPLICABILITY.MATCHES_CURRENT_CANDIDATE]:
    'recorded approval digest matches the current checkout candidate; probes and guards not run',
});
const RESUME_HINT = Object.freeze({
  SOLVED:
    'Terminal (solved): do not append entries; cite the retained record or open a successor quest.',
  EXHAUSTED:
    'Terminal (exhausted): do not append entries; open a successor quest if a new path is owned.',
  SUPERSEDED_GENERIC:
    'Terminal (superseded): do not append entries; inspect the replacement quest.',
  PREPARED:
    'Prepared locally: publication proof or closure pending (closure is inactive; retain the ' +
    'publication receipt or record a new attempt to void prepared).',
  REJECTED:
    'Standing review rejection: address findings and record a repair with note --attempt.',
  STALE_ASSIGNMENT:
    'Assignment amended after last review: complete bounded work, record note --attempt, and ' +
    'obtain independent re-review before land.',
  STALE_CANDIDATE:
    'Candidate changed after last review: record any remaining attempt and obtain current ' +
    'independent verification before land.',
  MATCHES_CANDIDATE:
    'Recorded approval matches current candidate digest: verify probe is green and guards pass ' +
    'before land.',
  HOLD_PREFIX: 'resolve the recorded blocker explicitly with ',
  HOLD_SUFFIX: ' --explanation "<why>" --basis "<input-or-decision>"',
  HOLD_PERIOD: '.',
  HOLD_REF_PLACEHOLDER: '<ref>',
  HOLD_PREPARED_RETAINED: ' Prepared candidate remains retained underneath.',
  UNCERTAIN_PREFIX: 'Log uncertainty detected: inspect and repair forward before mutating (',
  MISSING_ASSIGNMENT_PREFIX: 'Missing or invalid assignment: record scope with ' +
    '`node scripts/solve.js note ',
  UNSEALED_SUFFIX: 'on a measuring red probe.',
  OPEN_SUFFIX: 'record attempts, and obtain required independent verification before land.',
});

function defaultRefuse(message) {
  throw new Error(message);
}

function optionalText(value) {
  const trimmed = text(value);
  return trimmed ? trimmed : ABSENT;
}

function recordedTimestampOf(entry) {
  if (typeof entry?.ts !== 'string') return ABSENT;
  if (!RECORDED_DATE_PREFIX.test(entry.ts)) return ABSENT;
  return Number.isFinite(Date.parse(entry.ts)) ? entry.ts : ABSENT;
}

function latestRecordedAt(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const timestamp = recordedTimestampOf(entries[index]);
    if (timestamp) return timestamp;
  }
  return ABSENT;
}

function formatRecordedDate(timestamp) {
  if (typeof timestamp !== 'string' || !timestamp) return UNRECORDED_LABEL;
  return timestamp.split(ISO_DATE_TIME_SEPARATOR)[0] || UNRECORDED_LABEL;
}

function countUndatedEntries(entries) {
  let count = 0;
  for (const entry of entries) {
    if (!recordedTimestampOf(entry)) count += 1;
  }
  return count;
}

function validateQuestId(id, refuse) {
  if (typeof id !== 'string' || !text(id)) refuse(DETAIL_MESSAGE.ID_REQUIRED);
  if (!ID_PATTERN.test(id)) {
    refuse(`${DETAIL_MESSAGE.INVALID_ID_PREFIX}${JSON.stringify(id)}` +
      `${DETAIL_MESSAGE.INVALID_ID_SUFFIX}`);
  }
  return id;
}

function assignmentScopeProblems(entry) {
  const problems = assignmentProblems(entry.assignment);
  if (entry.kind !== undefined) problems.push(DETAIL_MESSAGE.ASSIGNMENT_UNTYPED);
  return problems;
}

function projectAssignment(entry) {
  if (!entry) return ABSENT;
  const paths = Array.isArray(entry.assignment?.paths) ? [...entry.assignment.paths] : [];
  return {
    paths,
    pathCount: paths.length,
    authority: optionalText(entry.assignment?.authority),
    at: optionalText(entry.at),
    recordedAt: recordedTimestampOf(entry),
    text: optionalText(entry.text),
    problems: assignmentScopeProblems(entry),
  };
}

function projectAttempts(state, altitudeBudget) {
  const lastAttempt = state.attempts.at(-1) || ABSENT;
  const latest = lastAttempt ? {
    at: optionalText(lastAttempt.at),
    recordedAt: recordedTimestampOf(lastAttempt),
    pathCount: typeof lastAttempt.pathCount === 'number' ? lastAttempt.pathCount :
      (Array.isArray(lastAttempt.paths) ? lastAttempt.paths.length : ABSENT),
    truncated: lastAttempt.truncated === true,
    text: optionalText(lastAttempt.text),
  } : ABSENT;
  return {
    count: state.attempts.length,
    sinceAltitudeCheck: state.attemptsSinceAltitudeCheck.length,
    altitudeBudget,
    altitudeCheckRequired: state.attemptsSinceAltitudeCheck.length > altitudeBudget,
    latest,
  };
}

function entryRecordedBase(entry, voidedPrepared) {
  if (!voidedPrepared?.has(entry)) {
    const preparedParent = optionalText(entry?.prepared?.parent);
    if (preparedParent) return {commit: preparedParent, source: BASE_SOURCE.PREPARED};
  }
  const entryAt = optionalText(entry?.at);
  if (entryAt) {
    if (entry.type === ENTRY_TYPE.FINDING && entry.assignment !== undefined) {
      return {commit: entryAt, source: BASE_SOURCE.ASSIGNMENT};
    }
    const entryType = classifyEntry(entry);
    if (entryType === ENTRY_TYPE.VERIFICATION) {
      return {commit: entryAt, source: BASE_SOURCE.VERIFICATION};
    }
    if (entryType === ENTRY_TYPE.ATTEMPT) return {commit: entryAt, source: BASE_SOURCE.ATTEMPT};
  }
  const sealedAt = optionalText(entry?.seal?.sealedAt);
  if (sealedAt) return {commit: sealedAt, source: BASE_SOURCE.SEAL};
  return ABSENT;
}

function resolveRecordedBase(entries, sealedAt, voidedPrepared) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const base = entryRecordedBase(entries[index], voidedPrepared);
    if (base) return base;
  }
  if (sealedAt) return {commit: sealedAt, source: BASE_SOURCE.SEAL};
  return {commit: ABSENT, source: BASE_SOURCE.UNRECORDED};
}

function readCheckoutCandidateDigest(root, quest) {
  try {
    const digest = computeCandidateDigest(root, quest);
    return {available: typeof digest === 'string' && DIGEST_PATTERN.test(digest), digest};
  } catch (_error) {
    return {available: false, digest: ABSENT};
  }
}

function classifyLiveApprovedDigest(root, quest, recordedDigest) {
  const checked = readCheckoutCandidateDigest(root, quest);
  if (!checked.available) {
    return {applicability: REVIEW_APPLICABILITY.UNVERIFIED_IN_CHECKOUT, currentDigest: ABSENT};
  }
  const applicability = checked.digest === recordedDigest ?
    REVIEW_APPLICABILITY.MATCHES_CURRENT_CANDIDATE :
    REVIEW_APPLICABILITY.STALE_CANDIDATE_CHANGED;
  return {applicability, currentDigest: checked.digest};
}

function classifyApprovedReview(
  root, quest, state, assignmentIndex, verificationIndex, preparedIndex,
) {
  const recordedDigest = optionalText(state.lastVerification?.candidateDigest);
  if (!state.verificationIsCurrent) {
    return {applicability: REVIEW_APPLICABILITY.STALE_AFTER_ATTEMPT, currentDigest: ABSENT};
  } else if (assignmentIndex > verificationIndex) {
    return {applicability: REVIEW_APPLICABILITY.STALE_AFTER_ASSIGNMENT, currentDigest: ABSENT};
  } else if (state.terminal) {
    return {applicability: REVIEW_APPLICABILITY.HISTORICAL_TERMINAL, currentDigest: ABSENT};
  } else if (!recordedDigest || !DIGEST_PATTERN.test(recordedDigest)) {
    return {applicability: REVIEW_APPLICABILITY.MISSING_CANDIDATE_DIGEST, currentDigest: ABSENT};
  } else if (state.prepared) {
    const preparedDigest = optionalText(state.prepared?.prepared?.contentDigest);
    const matchesPrepared = preparedIndex > verificationIndex &&
      preparedDigest && preparedDigest === recordedDigest;
    const applicability = matchesPrepared ?
      REVIEW_APPLICABILITY.PREPARED_CANDIDATE : REVIEW_APPLICABILITY.STALE_PREPARED_MISMATCH;
    return {applicability, currentDigest: ABSENT};
  }
  return classifyLiveApprovedDigest(root, quest, recordedDigest);
}

function evaluateReview(root, quest, entries, state, assignmentEntry) {
  const last = state.lastVerification;
  if (!last) {
    return {
      recorded: false,
      applicability: REVIEW_APPLICABILITY.NONE,
      verdict: ABSENT,
      verifier: ABSENT,
      at: ABSENT,
      recordedAt: ABSENT,
      candidateDigest: ABSENT,
      currentCandidateDigest: ABSENT,
      newerThanLastAttempt: false,
      note: REVIEW_NOTES[REVIEW_APPLICABILITY.NONE],
    };
  }
  const verdict = verdictOf(last);
  const assignmentIndex = assignmentEntry ? entries.lastIndexOf(assignmentEntry) : -1;
  const verificationIndex = entries.lastIndexOf(last);
  const preparedIndex = state.prepared ? entries.lastIndexOf(state.prepared) : -1;
  let evaluated;
  if (verdict === VERDICT.REJECT) {
    const applicability = state.verificationIsCurrent ?
      REVIEW_APPLICABILITY.REJECTED : REVIEW_APPLICABILITY.ATTEMPT_AFTER_REJECTION;
    evaluated = {applicability, currentDigest: ABSENT};
  } else if (verdict !== VERDICT.APPROVE) {
    evaluated = {applicability: REVIEW_APPLICABILITY.UNAPPROVED, currentDigest: ABSENT};
  } else {
    evaluated = classifyApprovedReview(
      root, quest, state, assignmentIndex, verificationIndex, preparedIndex,
    );
  }
  return {
    recorded: true,
    applicability: evaluated.applicability,
    verdict,
    verifier: optionalText(last.verifier),
    at: optionalText(last.at),
    recordedAt: recordedTimestampOf(last),
    candidateDigest: optionalText(last.candidateDigest),
    currentCandidateDigest: evaluated.currentDigest,
    newerThanLastAttempt: state.verificationIsCurrent,
    note: REVIEW_NOTES[evaluated.applicability],
  };
}

function projectTerminalRecord(entries, state) {
  if (!state.terminal) return ABSENT;
  const entry = entries.findLast((item) => TERMINAL_STATUSES.includes(terminalStatusOf(item)));
  if (!entry) return {status: state.status, text: ABSENT, supersededBy: ABSENT, recordedAt: ABSENT};
  return {
    status: state.status,
    text: optionalText(entry.text),
    supersededBy: optionalText(entry.supersededBy),
    recordedAt: recordedTimestampOf(entry),
  };
}

function projectPrepared(state) {
  if (!state.prepared) return ABSENT;
  const details = state.prepared.prepared;
  return {
    parent: optionalText(details.parent),
    contentDigest: optionalText(details.contentDigest),
    contentIdentity: optionalText(details.contentIdentity),
    reviewedBy: optionalText(details.reviewedBy),
    pathCount: typeof details.pathCount === 'number' ? details.pathCount : ABSENT,
    recordedAt: recordedTimestampOf(state.prepared),
  };
}

function projectHold(state) {
  if (!state.blocked) return ABSENT;
  return {
    ref: optionalText(state.holdRef),
    nextOwner: optionalText(state.blocked.nextOwner),
    text: optionalText(state.blocked.text),
    recordedAt: recordedTimestampOf(state.blocked),
  };
}

const REVIEW_RESUME_HINT = Object.freeze({
  [REVIEW_APPLICABILITY.REJECTED]: RESUME_HINT.REJECTED,
  [REVIEW_APPLICABILITY.STALE_AFTER_ASSIGNMENT]: RESUME_HINT.STALE_ASSIGNMENT,
  [REVIEW_APPLICABILITY.STALE_AFTER_ATTEMPT]: RESUME_HINT.STALE_CANDIDATE,
  [REVIEW_APPLICABILITY.STALE_CANDIDATE_CHANGED]: RESUME_HINT.STALE_CANDIDATE,
  [REVIEW_APPLICABILITY.MATCHES_CURRENT_CANDIDATE]: RESUME_HINT.MATCHES_CANDIDATE,
});

function terminalResumeHint(status, terminalRecord) {
  if (status === QUEST_STATUS.SOLVED) return RESUME_HINT.SOLVED;
  else if (status === QUEST_STATUS.EXHAUSTED) return RESUME_HINT.EXHAUSTED;
  return terminalRecord?.supersededBy ?
    `Terminal (superseded by ${terminalRecord.supersededBy}): resume from ` +
    `${QUESTS_DIR}/${terminalRecord.supersededBy}/.` : RESUME_HINT.SUPERSEDED_GENERIC;
}

function openResumeHint({id, state, assignment, attempts, review}) {
  if (!state.seal) {
    return `Unsealed draft: seal with \`node scripts/solve.js start --id ${id}\` ` +
      `${RESUME_HINT.UNSEALED_SUFFIX}`;
  } else if (!assignment || assignment.problems.length > 0) {
    return `${RESUME_HINT.MISSING_ASSIGNMENT_PREFIX}--id ${id} --assignment ...\`.`;
  } else if (review.applicability === REVIEW_APPLICABILITY.REJECTED) {
    return RESUME_HINT.REJECTED;
  } else if (attempts.altitudeCheckRequired) {
    return `Altitude-check budget exceeded (${attempts.sinceAltitudeCheck}/` +
      `${attempts.altitudeBudget}): record a finding with --kind altitude-check before land.`;
  }
  return REVIEW_RESUME_HINT[review.applicability] ||
    `Open work: inspect \`node scripts/solve.js probe --id ${id}\`, ${RESUME_HINT.OPEN_SUFFIX}`;
}

function buildResumeHint({id, state, assignment, attempts, review, terminalRecord}) {
  if (state.uncertain) {
    return `${RESUME_HINT.UNCERTAIN_PREFIX}${state.integrityProblems.join(LIST_SEPARATOR)}).`;
  }
  if (state.terminal) return terminalResumeHint(state.status, terminalRecord);
  else if (state.status === QUEST_STATUS.BLOCKED) {
    const preparedNote = state.prepared ? RESUME_HINT.HOLD_PREPARED_RETAINED : '';
    return `Hold active (${state.holdRef || UNRECORDED_LABEL}, next owner: ` +
      `${state.blocked.nextOwner}): ${RESUME_HINT.HOLD_PREFIX}` +
      `\`node scripts/solve.js note --id ${id} --resolve-hold ` +
      `${state.holdRef || RESUME_HINT.HOLD_REF_PLACEHOLDER}` +
      `${RESUME_HINT.HOLD_SUFFIX}\`${RESUME_HINT.HOLD_PERIOD}${preparedNote}`;
  } else if (state.status === QUEST_STATUS.PREPARED) return RESUME_HINT.PREPARED;
  return openResumeHint({id, state, assignment, attempts, review});
}

function epicCurrentWorkPointer(root, epicId) {
  if (!epicId || !ID_PATTERN.test(epicId)) return ABSENT;
  const epic = readEpic(root, epicId);
  if (!epic) return ABSENT;
  return `${EPICS_DIR}/${epicId}${EPIC_CURRENT_WORK_SUFFIX}`;
}

/**
 * Targeted read-only view of one named quest without scanning other quests.
 * @param {string} root
 * @param {string} rawId
 * @param {{refuse?: Function, altitudeBudget?: number}} [options]
 * @return {Object}
 */
function boardQuestDetail(root, rawId, options = {}) {
  const refuse = options.refuse || defaultRefuse;
  const altitudeBudget = options.altitudeBudget ?? DEFAULT_ALTITUDE_BUDGET;
  const id = validateQuestId(rawId, refuse);
  if (!questExists(root, id)) {
    refuse(`${DETAIL_MESSAGE.NO_QUEST_PREFIX}${id}${DETAIL_MESSAGE.NO_QUEST_INFIX}` +
      `${questDir(root, id)}`);
  }
  const quest = readQuest(root, id);
  const entries = readLog(root, id);
  const state = questState(entries, {questId: id});
  const assignmentEntry = latestAssignment(entries);
  const assignment = projectAssignment(assignmentEntry);
  const attempts = projectAttempts(state, altitudeBudget);
  const sealedAt = optionalText(quest.sealedAt) || optionalText(state.seal?.seal?.sealedAt);
  const recordedBase = resolveRecordedBase(entries, sealedAt, state.voidedPrepared);
  const review = evaluateReview(root, quest, entries, state, assignmentEntry);
  const lastRecordedAt = latestRecordedAt(entries);
  const hold = projectHold(state);
  const prepared = projectPrepared(state);
  const terminalRecord = projectTerminalRecord(entries, state);
  const epic = optionalText(quest.epic);
  const resume = {
    questFile: `${QUESTS_DIR}/${id}/${QUEST_FILE}`,
    logFile: `${QUESTS_DIR}/${id}/${LOG_FILE}`,
    epicCurrentWork: epicCurrentWorkPointer(root, epic),
    hint: buildResumeHint({id, state, assignment, attempts, review, terminalRecord}),
  };
  return {
    view: QUEST_DETAIL_VIEW,
    id,
    epic,
    class: optionalText(quest.class),
    status: state.status,
    sealed: Boolean(state.seal),
    terminal: state.terminal,
    uncertain: state.uncertain,
    integrityProblems: state.integrityProblems,
    statement: optionalText(quest.statement),
    lastRecordedAt,
    lastRecordedDate: lastRecordedAt ? formatRecordedDate(lastRecordedAt) : ABSENT,
    undatedEntries: countUndatedEntries(entries),
    sealedAt,
    recordedBase,
    assignment,
    attempts,
    review,
    nextOwner: hold ? hold.nextOwner : ABSENT,
    hold,
    prepared,
    terminalRecord,
    resume,
  };
}

function isQuestDetailResult(result) {
  return result?.view === QUEST_DETAIL_VIEW;
}

function renderAssignmentLines(assignment) {
  if (!assignment) return [`  assignment: ${NONE_LABEL}`];
  const recorded = formatRecordedDate(assignment.recordedAt);
  const lines = [
    `  assignment: ${assignment.pathCount} paths at ${assignment.at || UNRECORDED_LABEL} ` +
    `(${recorded})`,
    `    authority: ${assignment.authority || UNRECORDED_LABEL}`,
  ];
  const shown = assignment.paths.slice(0, PATH_PREVIEW_LIMIT);
  const extra = assignment.paths.length - shown.length;
  const suffix = extra > 0 ? `, ... (+${extra} more)` : '';
  lines.push(`    paths: ${shown.length ? `${shown.join(LIST_SEPARATOR)}${suffix}` : NONE_LABEL}`);
  if (assignment.problems.length > 0) {
    lines.push(`    problems: ${assignment.problems.join(LIST_SEPARATOR)}`);
  }
  return lines;
}

function renderReviewLines(review) {
  if (!review.recorded) return [`  review: ${review.applicability} (${review.note})`];
  const parts = [
    `verdict=${review.verdict || UNRECORDED_LABEL}`,
    `verifier=${review.verifier || UNRECORDED_LABEL}`,
    `at=${review.at || UNRECORDED_LABEL}`,
    `recorded=${formatRecordedDate(review.recordedAt)}`,
  ];
  return [
    `  review: ${review.applicability} (${parts.join(LIST_SEPARATOR)})`,
    `    note: ${review.note}`,
  ];
}

function renderLastRecordedLine(detail) {
  const date = formatRecordedDate(detail.lastRecordedAt);
  const details = [];
  if (detail.lastRecordedAt) details.push(detail.lastRecordedAt);
  if (detail.undatedEntries > 0) details.push(`${detail.undatedEntries} undated`);
  return details.length > 0 ?
    `  last-recorded: ${date} (${details.join(LIST_SEPARATOR)})` :
    `  last-recorded: ${date}`;
}

function renderBaseLine(detail) {
  if (!detail.recordedBase.commit) return `  base: ${UNRECORDED_LABEL}`;
  const notes = [`from ${detail.recordedBase.source}`];
  if (detail.sealedAt && detail.sealedAt !== detail.recordedBase.commit) {
    notes.push(`sealed ${detail.sealedAt}`);
  }
  return `  base: ${detail.recordedBase.commit} (${notes.join(LIST_SEPARATOR)})`;
}

function renderAttemptsLine(attempts) {
  const summary = `  attempts: ${attempts.count} ` +
    `(${attempts.sinceAltitudeCheck} since altitude-check, budget ${attempts.altitudeBudget})`;
  if (!attempts.latest) return summary;
  const parts = [
    `at ${attempts.latest.at || UNRECORDED_LABEL}`,
    attempts.latest.pathCount === ABSENT ? null : `${attempts.latest.pathCount} paths`,
    formatRecordedDate(attempts.latest.recordedAt),
  ].filter(Boolean);
  return `${summary}; latest ${parts.join(LIST_SEPARATOR)}`;
}

function renderHoldLine(detail) {
  if (!detail.hold) return `  hold: ${NONE_LABEL}`;
  const recorded = formatRecordedDate(detail.hold.recordedAt);
  const ref = detail.hold.ref ? ` ref=${detail.hold.ref}` : '';
  const message = detail.hold.text ? `: ${detail.hold.text}` : '';
  return `  hold: next-owner=${detail.hold.nextOwner || UNRECORDED_LABEL}${ref} (${recorded})${message}`;
}

function renderUncertaintyLines(detail) {
  if (!detail.uncertain || !Array.isArray(detail.integrityProblems) ||
      detail.integrityProblems.length === 0) {
    return [];
  }
  return [`  uncertainty: ${detail.integrityProblems.join(LIST_SEPARATOR)}`];
}

function renderPreparedLine(prepared) {
  if (!prepared) return [];
  return [`  prepared: parent=${prepared.parent || UNRECORDED_LABEL}, ` +
    `paths=${prepared.pathCount ?? UNRECORDED_LABEL}, ` +
    `reviewed-by=${prepared.reviewedBy || UNRECORDED_LABEL} ` +
    `(${formatRecordedDate(prepared.recordedAt)})`];
}

function renderTerminalLine(terminalRecord) {
  if (!terminalRecord) return [];
  const by = terminalRecord.supersededBy ? ` by ${terminalRecord.supersededBy}` : '';
  const note = terminalRecord.text ? `: ${terminalRecord.text}` : '';
  return [`  terminal: ${terminalRecord.status}${by} ` +
    `(${formatRecordedDate(terminalRecord.recordedAt)})${note}`];
}

function renderQuestDetail(detail) {
  const prepared = detail.status === QUEST_STATUS.PREPARED ? PREPARED_HINT : '';
  const tags = [detail.sealed ? SEALED_LABEL : UNSEALED_LABEL];
  if (detail.epic) tags.push(`epic=${detail.epic}`);
  else tags.push(`class=${detail.class || FIX_CLASS}`);
  const resumeTargets = [
    detail.resume.questFile,
    detail.resume.logFile,
    detail.resume.epicCurrentWork,
  ].filter(Boolean);
  return [
    `quest ${detail.id}: ${detail.status}${prepared} (${tags.join(LIST_SEPARATOR)})`,
    renderLastRecordedLine(detail),
    renderBaseLine(detail),
    ...renderAssignmentLines(detail.assignment),
    renderAttemptsLine(detail.attempts),
    ...renderReviewLines(detail.review),
    renderHoldLine(detail),
    ...renderUncertaintyLines(detail),
    ...renderPreparedLine(detail.prepared),
    ...renderTerminalLine(detail.terminalRecord),
    `  resume: ${resumeTargets.join(LIST_SEPARATOR)}`,
    `    next:${SPACE_SEPARATOR}${detail.resume.hint}`,
  ].join(LINE_SEPARATOR);
}

export {
  BASE_SOURCE, QUEST_DETAIL_VIEW, REVIEW_APPLICABILITY,
  boardQuestDetail, formatRecordedDate, isQuestDetailResult,
  latestRecordedAt, renderQuestDetail,
};

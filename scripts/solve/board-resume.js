// Opt-in bounded single-quest resumption view (`board --id <id> --resume`).
// Derived strictly from existing owners without scanning unrelated quests,
// network access, proof execution, dispatch or edits. Preserves claim, scope,
// active hold + ref, review, prepared, uncertainty and unresolved work under
// truncation while labeling negative findings conservatively.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {spawnGit} from '../checks/git-invocation.js';
import {
  ENTRY_TYPE, EPICS_DIR, FINDING_KIND, ID_PATTERN, LOG_FILE, PROBE,
  QUESTS_DIR, SHA_PATTERN, THEORY_STATUS, isPlainObject, text,
} from './schema.js';
import {questState, readEpic, readLog, readQuest} from './store.js';
import {changedPaths} from './guards.js';
import {pathsOutsideQuest} from './candidate-review.js';
import {requiredProofArtifacts} from './probes.js';
import {
  REVIEW_APPLICABILITY, boardQuestDetail,
} from './board-detail.js';
import {
  MAX_RESUME_BYTES, MAX_TEXT_CHARS, boundAssignmentForResume, boundAttemptsForResume,
  enforceResumeByteBudget, renderQuestResume, truncateText,
} from './board-resume-budget.js';

const QUEST_RESUME_VIEW = 'quest-resume';
const TEXT_ENCODING = 'utf8';
const LINE_SEPARATOR = '\n';
const LIST_SEPARATOR = ', ';
const NUL = '\0';
const PATH_SEPARATOR = '/';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const ABSENT = null;
const UNASSESSED = 'unassessed';
const RECEIPT_SCHEMA = 'test-receipt/1';
const EXACT_CURRENT_WORK_HEADING = 'Current work';
const CURRENT_WORK_PREFIX = /^Current\b/iu;
const HEADING_PATTERN = /^(#{1,6})\s+(.+?)\s*#*\s*$/u;
const FENCE_PATTERN = /^\s{0,3}(`{3,}|~{3,})(.*)$/u;
const BACKTICK_CHAR = '`';
const GIT_HEAD_VERIFY = Object.freeze(['rev-parse', '--verify', 'HEAD^{commit}']);
const GIT_VERIFY_COMMIT = Object.freeze(['rev-parse', '--verify']);
const GIT_DIFF_NAMES = Object.freeze(['--literal-pathspecs', 'diff', '--name-only', '-z']);
const COMMIT_SUFFIX = '^{commit}';
const END_OPTIONS = '--';
const MAX_EVIDENCE_ITEMS = 8;
const MAX_ACTIVE_HYPOTHESES = 6;
const MAX_FALSIFIED_HYPOTHESES = 6;
const MAX_RULED_OUT = 6;
const MAX_CHANGED_PATHS = 20;
const MAX_DRIFT_PATHS = 12;
const MAX_EPIC_EXCERPT_CHARS = 800;
const MAX_STATEMENT_CHARS = 600;
const SOURCE_KIND = Object.freeze({
  UPLOAD: 'evidence-upload',
  FINDING: 'finding-evidence',
  PROOF_INPUT: 'declared-proof-input',
  CLAIM: 'recorded-claim',
});
const APPLICABILITY = Object.freeze({
  UNCHANGED_INPUTS: 'unchanged-inputs',
  RECHECK_INPUTS_CHANGED: 'recheck-inputs-changed',
});
const DRIFT_STATUS = Object.freeze({
  CURRENT: 'current',
  DRIFTED: 'drifted',
  UNKNOWN: 'unknown',
});
const ANCHOR_STATUS = Object.freeze({
  EXACT: 'exact-current-work',
  DATED_OR_VARIANT: 'dated-or-variant-heading',
  ABSENT: 'absent',
  NOT_APPLICABLE: 'not-applicable',
});
const PROOF_STATUS = Object.freeze({
  PRESENT: 'present',
  MISSING: 'missing',
  NOT_FILE: 'not-file',
  UNREADABLE: 'unreadable',
});
const RECEIPT_STATUS = Object.freeze({
  PRESENT: 'present',
  MISSING: 'missing',
  INVALID: 'invalid',
});
const MISSING_FILE_CODE = 'ENOENT';
const RESUME_MESSAGE = Object.freeze({
  BASE_OR_HEAD_UNAVAILABLE: 'recorded base commit or HEAD is unavailable',
  BASE_UNREACHABLE: 'recorded base commit is not reachable in local git history',
  DIFF_FAILED: 'git diff against recorded base failed',
  EPIC_ABSENT: 'owning epic file is absent',
  EPIC_NO_CURRENT_WORK: 'epic has no Current work section',
  UNSEALED: 'quest is unsealed (run start on a measuring red probe)',
  ASSIGNMENT_MISSING: 'package assignment missing or invalid',
  STANDING_REJECTION: 'standing independent review rejection',
  PREPARED_PENDING: 'prepared locally; publication proof or closure pending (unassessed)',
});
const RECONSIDER_NOTE = 'revisit when relevant source, assignment, base commit, or proof inputs change';
const LIVE_EXECUTION_NOTE = 'no live run or observer is established by Solver records';
const NEXT_EXPERIMENT_PATTERN = /\bnext(?:\s+(?:experiment|step|check|action))?\s*[:-]\s*(.+)/iu;

function tryHeadSha(root) {
  const result = spawnGit([...GIT_HEAD_VERIFY], {cwd: root, encoding: TEXT_ENCODING});
  if (result.status !== 0) return ABSENT;
  const sha = String(result.stdout || '').trim();
  return SHA_PATTERN.test(sha) ? sha : ABSENT;
}

function tryChangedPaths(root) {
  try {
    return changedPaths(root);
  } catch (_error) {
    return null;
  }
}

function pathWithinAssignment(filePath, assignmentPaths) {
  return assignmentPaths.some((entry) => (entry.endsWith(PATH_SEPARATOR) ?
    filePath.startsWith(entry) : filePath === entry));
}

function unknownDrift(base, head, reason) {
  return {
    status: DRIFT_STATUS.UNKNOWN,
    base: base || ABSENT,
    head: head || ABSENT,
    reason,
    totalChangedFiles: ABSENT,
    relevantChangedPaths: [],
    omittedCount: 0,
    advisoryOnly: true,
  };
}

function diffFromVerifiedBase(root, recordedBaseCommit, head, assignmentPaths) {
  const allDiff = spawnGit([...GIT_DIFF_NAMES, `${recordedBaseCommit}..${head}`],
    {cwd: root, encoding: TEXT_ENCODING});
  if (allDiff.status !== 0) {
    return unknownDrift(recordedBaseCommit, head, RESUME_MESSAGE.DIFF_FAILED);
  }
  const allChanged = String(allDiff.stdout || '').split(NUL).filter(Boolean);
  let relevant = allChanged;
  if (Array.isArray(assignmentPaths) && assignmentPaths.length > 0) {
    const scopedDiff = spawnGit([
      ...GIT_DIFF_NAMES, `${recordedBaseCommit}..${head}`, END_OPTIONS, ...assignmentPaths,
    ], {cwd: root, encoding: TEXT_ENCODING});
    relevant = scopedDiff.status === 0 ?
      String(scopedDiff.stdout || '').split(NUL).filter(Boolean) :
      allChanged.filter((filePath) => pathWithinAssignment(filePath, assignmentPaths));
  }
  const shown = relevant.slice(0, MAX_DRIFT_PATHS);
  return {
    status: DRIFT_STATUS.DRIFTED,
    base: recordedBaseCommit,
    head,
    reason: ABSENT,
    totalChangedFiles: allChanged.length,
    relevantChangedPaths: shown,
    omittedCount: Math.max(0, relevant.length - shown.length),
    advisoryOnly: true,
  };
}

function computeOwnerDrift(root, recordedBaseCommit, head, assignmentPaths) {
  if (!recordedBaseCommit || !head) {
    return unknownDrift(recordedBaseCommit, head, RESUME_MESSAGE.BASE_OR_HEAD_UNAVAILABLE);
  } else if (recordedBaseCommit === head) {
    return {
      status: DRIFT_STATUS.CURRENT,
      base: recordedBaseCommit,
      head,
      reason: ABSENT,
      totalChangedFiles: 0,
      relevantChangedPaths: [],
      omittedCount: 0,
      advisoryOnly: true,
    };
  }
  const verify = spawnGit([...GIT_VERIFY_COMMIT, `${recordedBaseCommit}${COMMIT_SUFFIX}`],
    {cwd: root, encoding: TEXT_ENCODING});
  return verify.status === 0 ?
    diffFromVerifiedBase(root, recordedBaseCommit, head, assignmentPaths) :
    unknownDrift(recordedBaseCommit, head, RESUME_MESSAGE.BASE_UNREACHABLE);
}

function inspectProofInput(root, relative) {
  const absolute = path.resolve(root, relative);
  try {
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile()) return {relative, status: PROOF_STATUS.NOT_FILE, sha256: ABSENT};
    const bytes = fs.readFileSync(absolute);
    const sha256 = crypto.createHash(HASH_ALGORITHM).update(bytes).digest(HASH_ENCODING);
    return {relative, status: PROOF_STATUS.PRESENT, sha256, bytes: bytes.length};
  } catch (error) {
    const status = error.code === MISSING_FILE_CODE ?
      PROOF_STATUS.MISSING : PROOF_STATUS.UNREADABLE;
    return {relative, status, sha256: ABSENT};
  }
}

function parseReceiptFile(absolute, relative, requiredReceipts) {
  try {
    const data = JSON.parse(fs.readFileSync(absolute, TEXT_ENCODING));
    if (!isPlainObject(data) || data.schema !== RECEIPT_SCHEMA || !Array.isArray(data.receipts)) {
      return {path: relative, status: RECEIPT_STATUS.INVALID, receiptStatus: ABSENT,
        outstandingCount: ABSENT};
    }
    const byId = new Map(data.receipts.map((item) => [item?.id, item]));
    const outstanding = requiredReceipts.filter((id) => byId.get(id)?.passed !== true);
    return {
      path: relative,
      status: RECEIPT_STATUS.PRESENT,
      receiptStatus: text(data.status) || ABSENT,
      generatedAt: text(data.generatedAt) || ABSENT,
      outstandingCount: outstanding.length,
      outstanding,
      omittedOutstanding: 0,
    };
  } catch (_error) {
    return {path: relative, status: RECEIPT_STATUS.INVALID, receiptStatus: ABSENT,
      outstandingCount: ABSENT};
  }
}

function inspectDeclaredReceipt(root, quest) {
  if (quest.doneWhen?.probe !== PROBE.TEST_RECEIPT) return ABSENT;
  const relative = text(quest.doneWhen?.args?.file);
  if (!relative) return ABSENT;
  const absolute = path.resolve(root, relative);
  const required = Array.isArray(quest.doneWhen?.args?.requiredReceipts) ?
    quest.doneWhen.args.requiredReceipts : [];
  return fs.existsSync(absolute) ?
    parseReceiptFile(absolute, relative, required) :
    {path: relative, status: RECEIPT_STATUS.MISSING, receiptStatus: ABSENT,
      outstandingCount: ABSENT};
}

function nextFenceState(fenceState, line) {
  const fence = FENCE_PATTERN.exec(line);
  if (!fence) {
    return {isFenceLine: false, state: fenceState};
  }
  const marker = fence[1];
  const trailing = fence[2] || '';
  const opensFence = !fenceState.inFence &&
    (marker[0] !== BACKTICK_CHAR || !trailing.includes(BACKTICK_CHAR));
  const closesFence = fenceState.inFence && marker[0] === fenceState.char &&
    marker.length >= fenceState.len && !trailing.trim();
  const state = opensFence ?
    {inFence: true, char: marker[0], len: marker.length} :
    closesFence ? {inFence: false, char: '', len: 0} : fenceState;
  return {isFenceLine: true, state};
}

function extractHeadingFromLines(lines, matcher) {
  let fenceState = {inFence: false, char: '', len: 0};
  let matchedIndex = -1;
  let matchedLevel = 0;
  let matchedTitle = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const step = nextFenceState(fenceState, line);
    fenceState = step.state;
    if (step.isFenceLine || fenceState.inFence) continue;
    const heading = HEADING_PATTERN.exec(line);
    if (!heading) continue;
    const level = heading[1].length;
    const title = heading[2].trim();
    if (matchedIndex === -1) {
      if (matcher(level, title)) {
        matchedIndex = index;
        matchedLevel = level;
        matchedTitle = title;
      }
    } else if (level <= matchedLevel) {
      return {
        heading: matchedTitle,
        level: matchedLevel,
        body: lines.slice(matchedIndex + 1, index).join(LINE_SEPARATOR).trim(),
      };
    }
  }
  if (matchedIndex === -1) return null;
  return {
    heading: matchedTitle,
    level: matchedLevel,
    body: lines.slice(matchedIndex + 1).join(LINE_SEPARATOR).trim(),
  };
}

function absentEpicSummary(epicId, file, note) {
  return {
    epic: epicId,
    file,
    anchorStatus: ANCHOR_STATUS.ABSENT,
    anchorPointer: ABSENT,
    heading: ABSENT,
    excerpt: ABSENT,
    truncated: false,
    omittedChars: 0,
    note,
  };
}

function summarizeMatchedEpicSection(epicId, file, exact, matched) {
  const trimmed = truncateText(matched.body, MAX_EPIC_EXCERPT_CHARS);
  return {
    epic: epicId,
    file,
    anchorStatus: exact ? ANCHOR_STATUS.EXACT : ANCHOR_STATUS.DATED_OR_VARIANT,
    anchorPointer: exact ? `${file}#current-work` : file,
    heading: matched.heading,
    excerpt: trimmed.text,
    truncated: trimmed.truncated,
    omittedChars: trimmed.omittedChars,
    note: exact ? ABSENT :
      `exact ## Current work anchor is absent; showing dated/variant section "${matched.heading}"`,
  };
}

function extractEpicSummary(root, epicId) {
  if (!epicId || !ID_PATTERN.test(epicId)) return ABSENT;
  const epic = readEpic(root, epicId);
  const file = `${EPICS_DIR}/${epicId}.md`;
  if (!epic) return absentEpicSummary(epicId, file, RESUME_MESSAGE.EPIC_ABSENT);
  const lines = String(epic.body || '').split(LINE_SEPARATOR);
  const exact = extractHeadingFromLines(lines, (level, title) =>
    level === 2 && title === EXACT_CURRENT_WORK_HEADING);
  const matched = exact || extractHeadingFromLines(lines, (level, title) =>
    level === 2 && CURRENT_WORK_PREFIX.test(title));
  return matched ?
    summarizeMatchedEpicSection(epicId, file, exact, matched) :
    absentEpicSummary(epicId, file, RESUME_MESSAGE.EPIC_NO_CURRENT_WORK);
}

function entryCommitSha(entry) {
  if (!isPlainObject(entry)) return ABSENT;
  if (typeof entry.at === 'string' && SHA_PATTERN.test(entry.at)) return entry.at;
  if (typeof entry.seal?.sealedAt === 'string' && SHA_PATTERN.test(entry.seal.sealedAt)) {
    return entry.seal.sealedAt;
  }
  if (typeof entry.prepared?.parent === 'string' && SHA_PATTERN.test(entry.prepared.parent)) {
    return entry.prepared.parent;
  }
  return ABSENT;
}

function latestCommitAtOrBefore(entries, findingIndex) {
  for (let index = findingIndex; index >= 0; index -= 1) {
    const sha = entryCommitSha(entries[index]);
    if (sha) return sha;
  }
  return ABSENT;
}

function hasPostFindingStateChange(entries, findingIndex, findingBase) {
  return entries.slice(findingIndex + 1).some((entry) => {
    if (!isPlainObject(entry)) return true;
    if (entry.type === ENTRY_TYPE.ATTEMPT) return true;
    if (entry.type === ENTRY_TYPE.FINDING && entry.assignment !== undefined) return true;
    if (entry.seal !== undefined || entry.prepared !== undefined ||
        entry.preparedVoided !== undefined) {
      return true;
    }
    const laterSha = entryCommitSha(entry);
    return Boolean(laterSha && laterSha !== findingBase);
  });
}

function classifyFindingApplicability(
  findingIndex,
  {entries, detail, ownerDrift, actualCandidate, declaredReceipt},
) {
  if (detail.uncertain) return APPLICABILITY.RECHECK_INPUTS_CHANGED;
  const findingBase = latestCommitAtOrBefore(entries, findingIndex);
  if (!findingBase || findingBase !== detail.recordedBase?.commit) {
    return APPLICABILITY.RECHECK_INPUTS_CHANGED;
  }
  if (hasPostFindingStateChange(entries, findingIndex, findingBase)) {
    return APPLICABILITY.RECHECK_INPUTS_CHANGED;
  }
  if (ownerDrift.status !== DRIFT_STATUS.CURRENT) return APPLICABILITY.RECHECK_INPUTS_CHANGED;
  if (actualCandidate.workingTreeAvailable !== true ||
      actualCandidate.nonLogChangedCount > 0 ||
      actualCandidate.proofInputs.some((item) => item.status !== PROOF_STATUS.PRESENT) ||
      (declaredReceipt && declaredReceipt.status !== RECEIPT_STATUS.PRESENT)) {
    return APPLICABILITY.RECHECK_INPUTS_CHANGED;
  }
  return APPLICABILITY.UNCHANGED_INPUTS;
}

function recordFindingIntoBuckets(entry, meta, buckets) {
  const {line, recordedAt, applicability, snippet} = meta;
  if (entry.kind === FINDING_KIND.EVIDENCE) {
    buckets.uploads.push({
      line,
      recordedAt,
      source: entry.asset ? SOURCE_KIND.UPLOAD : SOURCE_KIND.FINDING,
      evidence: text(entry.evidence) || ABSENT,
      asset: text(entry.asset) || ABSENT,
      bytes: typeof entry.bytes === 'number' ? entry.bytes : ABSENT,
      applicability,
      text: snippet,
    });
  } else if (entry.kind === FINDING_KIND.THEORY) {
    const record = {
      line,
      recordedAt,
      source: SOURCE_KIND.CLAIM,
      status: entry.status,
      evidence: text(entry.evidence) || ABSENT,
      applicability,
      text: snippet,
    };
    const isNegative = entry.status === THEORY_STATUS.FALSIFIED ||
      entry.status === THEORY_STATUS.SUPERSEDED;
    if (isNegative) buckets.falsified.push({...record, reconsiderWhen: RECONSIDER_NOTE});
    else buckets.active.push(record);
  } else if (entry.kind === FINDING_KIND.RULED_OUT) {
    buckets.ruledOut.push({
      line,
      recordedAt,
      source: SOURCE_KIND.CLAIM,
      evidence: text(entry.evidence) || ABSENT,
      applicability,
      reconsiderWhen: RECONSIDER_NOTE,
      text: snippet,
    });
  }
}

function extractNextExperiment(entry, meta) {
  const eligible = entry.kind === FINDING_KIND.DECISION ||
    entry.kind === FINDING_KIND.ALTITUDE_CHECK ||
    (entry.kind === FINDING_KIND.THEORY && entry.status === THEORY_STATUS.ACTIVE);
  if (!eligible) return ABSENT;
  const match = NEXT_EXPERIMENT_PATTERN.exec(String(entry.text || ''));
  if (!match) return ABSENT;
  return {
    line: meta.line,
    recordedAt: meta.recordedAt,
    source: SOURCE_KIND.CLAIM,
    applicability: meta.applicability,
    text: truncateText(match[1], MAX_TEXT_CHARS).text,
  };
}

function collectFindingsBreakdown(entries, context, logFilePath) {
  const buckets = {uploads: [], active: [], falsified: [], ruledOut: []};
  let nextExperiment = ABSENT;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!isPlainObject(entry) || entry.type !== ENTRY_TYPE.FINDING) continue;
    const meta = {
      line: index + 1,
      recordedAt: typeof entry.ts === 'string' ? entry.ts : ABSENT,
      applicability: classifyFindingApplicability(index, context),
      snippet: truncateText(entry.text, MAX_TEXT_CHARS).text,
    };
    recordFindingIntoBuckets(entry, meta, buckets);
    const candidateNext = extractNextExperiment(entry, meta);
    if (candidateNext) nextExperiment = candidateNext;
  }
  const boundTail = (items, limit) => {
    const shown = items.slice(-limit);
    return {items: shown, totalCount: items.length, omittedCount: items.length - shown.length,
      pointer: logFilePath};
  };
  return {
    uploads: boundTail(buckets.uploads, MAX_EVIDENCE_ITEMS),
    activeHypotheses: boundTail(buckets.active, MAX_ACTIVE_HYPOTHESES),
    falsifiedHypotheses: boundTail(buckets.falsified, MAX_FALSIFIED_HYPOTHESES),
    ruledOut: boundTail(buckets.ruledOut, MAX_RULED_OUT),
    nextExperiment,
  };
}

function buildStaleAndUnresolved(detail, actualCandidate, ownerDrift) {
  const staleInputs = [];
  const unresolvedWork = [];
  if (detail.uncertain) {
    unresolvedWork.push(`log integrity/version uncertainty: ${detail.integrityProblems.join(LIST_SEPARATOR)}`);
  }
  if (detail.hold) {
    unresolvedWork.push(`active hold ${detail.hold.ref || ''} (next-owner=${detail.hold.nextOwner}): ${detail.hold.text}`);
  }
  if (!detail.sealed) unresolvedWork.push(RESUME_MESSAGE.UNSEALED);
  if (!detail.assignment || detail.assignment.problems.length > 0) {
    unresolvedWork.push(RESUME_MESSAGE.ASSIGNMENT_MISSING);
  }
  for (const input of actualCandidate.proofInputs) {
    if (input.status !== PROOF_STATUS.PRESENT) {
      staleInputs.push(`proof input ${input.relative}: ${input.status}`);
      unresolvedWork.push(`missing or unreadable proof input ${input.relative}`);
    }
  }
  if (detail.review.applicability === REVIEW_APPLICABILITY.REJECTED) {
    unresolvedWork.push(RESUME_MESSAGE.STANDING_REJECTION);
  } else if ([
    REVIEW_APPLICABILITY.STALE_AFTER_ATTEMPT,
    REVIEW_APPLICABILITY.STALE_AFTER_ASSIGNMENT,
    REVIEW_APPLICABILITY.STALE_CANDIDATE_CHANGED,
    REVIEW_APPLICABILITY.MISSING_CANDIDATE_DIGEST,
  ].includes(detail.review.applicability)) {
    staleInputs.push(`review is ${detail.review.applicability}`);
    unresolvedWork.push(`review requires renewal (${detail.review.applicability})`);
  }
  if (detail.attempts.altitudeCheckRequired) {
    unresolvedWork.push(`altitude-check required (${detail.attempts.sinceAltitudeCheck}/${detail.attempts.altitudeBudget})`);
  }
  if (actualCandidate.outsideAssignmentCount > 0) {
    staleInputs.push(`${actualCandidate.outsideAssignmentCount} changed path(s) outside package assignment`);
  }
  const totalDriftedRelevant = ownerDrift.relevantChangedPaths.length + ownerDrift.omittedCount;
  if (ownerDrift.status === DRIFT_STATUS.DRIFTED && totalDriftedRelevant > 0) {
    staleInputs.push(`owner drift since recorded base (${totalDriftedRelevant} relevant path(s))`);
  }
  if (detail.prepared && !detail.terminal) {
    unresolvedWork.push(RESUME_MESSAGE.PREPARED_PENDING);
  }
  return {staleInputs, unresolvedWork};
}

/**
 * Bounded opt-in single-quest resumption view for a fresh agent.
 * @param {string} root
 * @param {string} rawId
 * @param {{refuse?: Function, altitudeBudget?: number}} [options]
 * @return {Object}
 */
function boardQuestResume(root, rawId, options = {}) {
  const detail = boardQuestDetail(root, rawId, options);
  const id = detail.id;
  const quest = readQuest(root, id);
  const entries = readLog(root, id);
  const state = questState(entries, {questId: id});
  const logFilePath = detail.resume.logFile;
  const head = tryHeadSha(root);
  const allChanged = tryChangedPaths(root);
  const ownLog = `${QUESTS_DIR}/${id}/${LOG_FILE}`;
  const outsideQuest = allChanged ? pathsOutsideQuest(root, id, allChanged) : [];
  const nonLogChanged = allChanged ? allChanged.filter((filePath) => filePath !== ownLog) : [];
  const assignedPaths = detail.assignment?.paths || [];
  const outsideAssignment = assignedPaths.length > 0 ?
    outsideQuest.filter((filePath) => !pathWithinAssignment(filePath, assignedPaths)) : [];
  const proofInputs = requiredProofArtifacts(quest.doneWhen)
    .map((rel) => inspectProofInput(root, rel));
  const actualCandidate = {
    head,
    workingTreeAvailable: allChanged !== null,
    outsideQuestPathCount: outsideQuest.length,
    nonLogChangedCount: nonLogChanged.length,
    changedPaths: outsideQuest.slice(0, MAX_CHANGED_PATHS),
    omittedChangedPaths: Math.max(0, outsideQuest.length - MAX_CHANGED_PATHS),
    outsideAssignmentCount: outsideAssignment.length,
    outsideAssignmentPaths: outsideAssignment.slice(0, MAX_CHANGED_PATHS),
    omittedOutsideAssignmentPaths: Math.max(0, outsideAssignment.length - MAX_CHANGED_PATHS),
    currentCandidateDigest: detail.review.currentCandidateDigest,
    proofInputs,
  };
  const ownerDrift = computeOwnerDrift(root, detail.recordedBase.commit, head, assignedPaths);
  const declaredReceipt = inspectDeclaredReceipt(root, quest);
  const breakdown = collectFindingsBreakdown(
    entries, {entries, detail, ownerDrift, actualCandidate, declaredReceipt}, logFilePath,
  );
  const epicSummary = extractEpicSummary(root, detail.epic);
  const {staleInputs, unresolvedWork} = buildStaleAndUnresolved(
    detail, actualCandidate, ownerDrift,
  );
  const payload = {
    view: QUEST_RESUME_VIEW,
    id,
    epic: detail.epic,
    class: detail.class,
    status: detail.status,
    terminal: detail.terminal,
    uncertain: detail.uncertain,
    integrityProblems: detail.integrityProblems,
    lastRecordedAt: detail.lastRecordedAt,
    claim: {
      statement: truncateText(quest.statement, MAX_STATEMENT_CHARS).text,
      sealed: detail.sealed,
      sealedAt: detail.sealedAt,
      doneWhen: quest.doneWhen,
      constraints: Array.isArray(quest.constraints) ? quest.constraints : [],
      verificationTemplates: Array.isArray(quest.verificationTemplates) ?
        quest.verificationTemplates : [],
    },
    assignment: boundAssignmentForResume(detail.assignment),
    recordedBase: detail.recordedBase,
    actualCandidate,
    attempts: boundAttemptsForResume(detail.attempts),
    review: detail.review,
    hold: detail.hold,
    prepared: detail.prepared,
    claimSeparation: {
      service: UNASSESSED,
      repairSealed: detail.sealed,
      candidatePrepared: Boolean(detail.prepared),
      publication: UNASSESSED,
      release: UNASSESSED,
    },
    activeExecution: {
      run: ABSENT,
      observer: ABSENT,
      declaredReceipt,
      note: LIVE_EXECUTION_NOTE,
    },
    originalEvidence: {
      declaredProofInputs: proofInputs.map((item) => ({...item, source: SOURCE_KIND.PROOF_INPUT})),
      recordedUploads: breakdown.uploads.items,
      omittedCount: breakdown.uploads.omittedCount,
      pointer: logFilePath,
    },
    hypotheses: {
      active: breakdown.activeHypotheses.items,
      falsified: breakdown.falsifiedHypotheses.items,
      omittedActive: breakdown.activeHypotheses.omittedCount,
      omittedFalsified: breakdown.falsifiedHypotheses.omittedCount,
      pointer: logFilePath,
    },
    ruledOut: {
      items: breakdown.ruledOut.items,
      omittedCount: breakdown.ruledOut.omittedCount,
      pointer: logFilePath,
    },
    nextExperiment: breakdown.nextExperiment,
    epicSummary,
    ownerDrift,
    staleInputs,
    unresolvedWork,
    omissions: {
      totalLogEntries: entries.length,
      budgetEnforced: false,
      maxBytes: MAX_RESUME_BYTES,
      actualBytes: 0,
      logFile: logFilePath,
      epicFile: epicSummary ? epicSummary.file : ABSENT,
    },
    resume: detail.resume,
    deliberateHolds: state.deliberateHolds,
  };
  return enforceResumeByteBudget(payload);
}

function isQuestResumeResult(result) {
  return result?.view === QUEST_RESUME_VIEW;
}

export {
  ANCHOR_STATUS, APPLICABILITY, DRIFT_STATUS, MAX_RESUME_BYTES, QUEST_RESUME_VIEW,
  boardQuestResume, isQuestResumeResult, renderQuestResume,
};

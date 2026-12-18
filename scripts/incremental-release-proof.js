/**
 * Incremental release-proof planning and verification owner.
 *
 * A bounded commit on top of an ancestor with an exact-SHA corpus-full-v1
 * receipt can satisfy release-full-v1 by proving the affected change-proof
 * cone (zero retries) plus the static/model/chart/hardening release tail.
 *
 * Every decision is a pure fail-closed function of immutable committed Git
 * objects `(baseSha, subjectSha)` and uses ONLY Node built-ins plus
 * zero-external repository checks, so `record` and `check` run the exact same
 * full verification everywhere (including bare CI before `npm ci`, identity
 * reuse where `HEAD !== subjectSha`, and dirty working trees).
 */

import {
  appendArrayValue, createOrderedStringSet, orderedStringSetAdd,
  orderedStringSetHas,
} from './checks/change-proof-string-collections.js';
import {
  PROOF_MODE, REFUSAL_UNKNOWN_SCOPE, SELECTION_REFUSED,
} from './checks/change-selection-constants.js';
import {spawnGit} from './checks/git-invocation.js';
import {gitProcessEnvironment} from './checks/git-process-environment.js';
import {evaluateCommittedChangeSelection} from './committed-change-selection.js';

const arrayIsArray = Array.isArray;
const arrayJoin = Function.call.bind(Array.prototype.join);
const numberIsInteger = Number.isInteger;
const objectHasOwn = Object.hasOwn;
const regExpTest = Function.call.bind(RegExp.prototype.test);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const UTF8 = 'utf8';
const NEWLINE = '\n';
const WHITESPACE_SPLIT = /\s+/u;
const FULL_SHA = /^[0-9a-f]{40}$/u;
const PERCENT = 100;
const INCREMENTAL_ANCESTOR_LIMIT = 25;
const FULL_CORPUS_SHARE = 0.5;
const FIELD_BASE_SHA = 'baseSha';
const FIELD_AFFECTED_COUNT = 'affectedCount';
const STDIO_IGNORE = 'ignore';
const STDIO_PIPE = 'pipe';
const GIT_MERGE_BASE = 'merge-base';
const GIT_IS_ANCESTOR = '--is-ancestor';
const GIT_REV_LIST = 'rev-list';
const GIT_FIRST_PARENT = '--first-parent';
const GIT_LS_REMOTE = 'ls-remote';
const GIT_REFS_FLAG = '--refs';
const REASON_SEPARATOR = '; ';
const UNKNOWN_OUTCOME = 'unknown';
const NO_REASONS = Object.freeze([]);
const NO_FILES = Object.freeze([]);
const CITATION_VALID = Object.freeze({valid: true});

const INCREMENTAL_VALIDATION_MODE = Object.freeze({
  RECORD: 'record',
  CHECK: 'check',
});

const INCREMENTAL_PROBLEM = Object.freeze({
  EMPTY_AFFECTED_PLAN: 'incremental affected test plan is empty',
  MULTIPLE_CITATIONS: 'incremental release proof must cite exactly one ancestor corpus proof',
  NOT_CITABLE_CONTRACT:
    'incremental corpus citation is allowed only for release-full-v1 citing corpus-full-v1',
  INVALID_BASE_SHA: 'incremental baseSha must be a full 40-char commit SHA',
  SELF_BASE_SHA: 'incremental baseSha must not equal subject SHA',
  INVALID_AFFECTED_COUNT: 'incremental affectedCount must be a positive integer',
  SUMMARY_SHORTFALL: 'receipt execution summary does not cover incremental affectedCount',
  NOT_ANCESTOR: 'incremental baseSha is not an ancestor of subject SHA',
});

function defaultGit(args, {cwd = process.cwd()} = {}) {
  return spawnGit(args, {
    cwd,
    encoding: UTF8,
    env: gitProcessEnvironment(),
    stdio: [STDIO_IGNORE, STDIO_PIPE, STDIO_PIPE],
  });
}

function trimmedText(value) {
  return typeof value === 'string' ? stringTrim(value) : '';
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !arrayIsArray(value);
}

/**
 * Whether a reusedProofs entry carries incremental-composition fields.
 * Any own baseSha or affectedCount field routes strictly through fail-closed
 * incremental verification and never through exact-SHA citation.
 * @param {unknown} cited
 * @return {boolean}
 */
function isIncrementalCitation(cited) {
  if (!isPlainRecord(cited)) return false;
  return (objectHasOwn(cited, FIELD_BASE_SHA) && cited.baseSha !== undefined) ||
    (objectHasOwn(cited, FIELD_AFFECTED_COUNT) && cited.affectedCount !== undefined);
}

function refusedIncrementalPlan(
  reasons, changedPaths = NO_FILES, selectionKind = SELECTION_REFUSED,
) {
  return {
    admitted: false,
    mode: PROOF_MODE.FULL_CORPUS,
    status: selectionKind,
    files: NO_FILES,
    reasons,
    changedPaths,
  };
}

function collectPlanBlockers({selection, rangeProblems, corpusSize}) {
  const blockers = [];
  if (selection.kind === SELECTION_REFUSED) {
    appendArrayValue(blockers, `selection refused: ${REFUSAL_UNKNOWN_SCOPE}`);
    for (let index = 0; index < selection.refusals.length; index += 1) {
      appendArrayValue(blockers, selection.refusals[index]);
    }
  }
  for (let index = 0; index < rangeProblems.length; index += 1) {
    appendArrayValue(blockers, rangeProblems[index]);
  }
  if (selection.kind !== SELECTION_REFUSED &&
      selection.files.length > corpusSize * FULL_CORPUS_SHARE) {
    appendArrayValue(blockers, `cone is ${selection.files.length} of ${corpusSize} ` +
      `classified tests, above ${FULL_CORPUS_SHARE * PERCENT}%`);
  }
  if (selection.kind !== SELECTION_REFUSED && selection.files.length === 0) {
    appendArrayValue(blockers, INCREMENTAL_PROBLEM.EMPTY_AFFECTED_PLAN);
  }
  return blockers;
}

/**
 * Pure committed-object incremental release-proof plan for `baseSha..subjectSha`.
 * Reads ONLY immutable Git objects from `baseSha` and `subjectSha` — never the
 * working tree or gitignored artifacts.
 * @param {{baseSha: string, subjectSha: string, cwd?: string, git?: Function}} input
 * @return {{admitted: boolean, mode: string, status: string, files: string[],
 *   reasons: string[], changedPaths: string[]}}
 */
function planIncrementalReleaseProof({
  baseSha, subjectSha, cwd = process.cwd(), git = defaultGit,
}) {
  const evaluated = evaluateCommittedChangeSelection({baseSha, subjectSha, cwd, git});
  if (!evaluated.ok) {
    return refusedIncrementalPlan(evaluated.rangeProblems, evaluated.changedPaths);
  }
  const blockers = collectPlanBlockers({
    selection: evaluated.selection,
    rangeProblems: evaluated.rangeProblems,
    corpusSize: evaluated.corpusSize,
  });
  if (blockers.length > 0) {
    return refusedIncrementalPlan(blockers, evaluated.changedPaths, evaluated.selection.kind);
  }
  return {
    admitted: true,
    mode: PROOF_MODE.CHANGE_PROOF,
    status: evaluated.selection.kind,
    files: evaluated.selection.files,
    reasons: NO_REASONS,
    changedPaths: evaluated.changedPaths,
  };
}

function isGitAncestor({ancestorSha, descendantSha, cwd, git = defaultGit}) {
  const check = git([GIT_MERGE_BASE, GIT_IS_ANCESTOR, ancestorSha, descendantSha], {cwd});
  return check.status === 0;
}

function summaryCoversIncremental(summary, affectedCount) {
  return isPlainRecord(summary) &&
    numberIsInteger(summary.planned) && summary.planned >= affectedCount &&
    numberIsInteger(summary.executed) && summary.executed >= affectedCount &&
    numberIsInteger(summary.assertions) && summary.assertions > 0 &&
    numberIsInteger(summary.runs) && summary.runs > 0;
}

function invalidCitation(code, detail) {
  return {valid: false, problem: {code, detail}};
}

function validateCitationShape({
  cited, subjectSha, contract, releaseContract, corpusProofId, summary, mode, problemCodes,
}) {
  if (contract !== releaseContract || cited.proofId !== corpusProofId) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_NOT_CITABLE, INCREMENTAL_PROBLEM.NOT_CITABLE_CONTRACT);
  }
  if (typeof cited.baseSha !== 'string' || !regExpTest(FULL_SHA, cited.baseSha)) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.INVALID_BASE_SHA);
  }
  if (cited.baseSha === subjectSha) {
    return invalidCitation(problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.SELF_BASE_SHA);
  }
  if (!numberIsInteger(cited.affectedCount) || cited.affectedCount <= 0) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.INVALID_AFFECTED_COUNT);
  }
  if (mode === INCREMENTAL_VALIDATION_MODE.CHECK &&
      !summaryCoversIncremental(summary, cited.affectedCount)) {
    return invalidCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.SUMMARY_SHORTFALL);
  }
  return CITATION_VALID;
}

function refusedCitation(code, detail) {
  return {problems: [{code, detail}], requiredFiles: NO_FILES, resolvedCitations: NO_FILES};
}

function resolveAncestorCorpusProof({
  cited, corpusProofId, remote, cwd, git, resolveProof, provenOutcome, exactResolution,
  problemCodes,
}) {
  const resolved = resolveProof({proofId: corpusProofId, sha: cited.baseSha, remote, cwd, git});
  if (resolved?.outcome === provenOutcome &&
      resolved.resolution === exactResolution &&
      resolved.objectSha === cited.objectSha) {
    return {
      valid: true,
      citation: {
        proofId: corpusProofId,
        objectSha: resolved.objectSha,
        subjectSha: cited.baseSha,
        receipt: resolved.receipt,
      },
    };
  }
  const outcome = resolved?.outcome ? resolved.outcome : UNKNOWN_OUTCOME;
  return invalidCitation(
    problemCodes.REUSED_PROOF_UNPROVEN,
    `${corpusProofId} ${cited.baseSha} ${cited.objectSha}: ${outcome}`,
  );
}

function verifyIncrementalPlan({cited, subjectSha, cwd, git, problemCodes, citation}) {
  const plan = planIncrementalReleaseProof({baseSha: cited.baseSha, subjectSha, cwd, git});
  if (!plan.admitted || plan.mode !== PROOF_MODE.CHANGE_PROOF) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN,
      `incremental range ${cited.baseSha}..${subjectSha} requires full-corpus: ` +
        arrayJoin(plan.reasons, REASON_SEPARATOR),
    );
  }
  if (plan.files.length !== cited.affectedCount) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN,
      `incremental affectedCount ${cited.affectedCount} != planned ${plan.files.length}`,
    );
  }
  return {problems: NO_REASONS, requiredFiles: plan.files, resolvedCitations: [citation]};
}

/**
 * Validate incremental reusedProofs entries at record time or check time.
 * Both record and check execute the exact same full committed-object plan
 * verification with zero weakened fallback.
 * @param {Object} options
 * @return {{problems: Array<{code: string, detail: string}>, requiredFiles: string[]}}
 */
function evaluateIncrementalCitations({
  reusedProofs,
  subjectSha,
  contract,
  releaseContract,
  corpusProofId,
  summary = null,
  mode,
  remote,
  cwd,
  git = defaultGit,
  resolveProof,
  provenOutcome,
  exactResolution,
  problemCodes,
}) {
  if (!arrayIsArray(reusedProofs) || reusedProofs.length !== 1) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN, INCREMENTAL_PROBLEM.MULTIPLE_CITATIONS);
  }
  const [cited] = reusedProofs;
  const shape = validateCitationShape({
    cited, subjectSha, contract, releaseContract, corpusProofId, summary, mode, problemCodes,
  });
  if (!shape.valid) {
    return {problems: [shape.problem], requiredFiles: NO_FILES, resolvedCitations: NO_FILES};
  }
  if (!cwd || !isGitAncestor({ancestorSha: cited.baseSha, descendantSha: subjectSha, cwd, git})) {
    return refusedCitation(
      problemCodes.REUSED_PROOF_UNPROVEN,
      `${INCREMENTAL_PROBLEM.NOT_ANCESTOR}: ${cited.baseSha} !<= ${subjectSha}`,
    );
  }
  const ancestorProof = resolveAncestorCorpusProof({
    cited, corpusProofId, remote, cwd, git, resolveProof, provenOutcome, exactResolution,
    problemCodes,
  });
  if (!ancestorProof.valid) {
    return {
      problems: [ancestorProof.problem], requiredFiles: NO_FILES, resolvedCitations: NO_FILES,
    };
  }
  return verifyIncrementalPlan({
    cited, subjectSha, cwd, git, problemCodes, citation: ancestorProof.citation,
  });
}

function listFirstParentAncestors({headSha, cwd, git}) {
  const revList = git([
    GIT_REV_LIST, GIT_FIRST_PARENT, `--max-count=${INCREMENTAL_ANCESTOR_LIMIT + 1}`, headSha,
  ], {cwd});
  if (revList.status !== 0) return NO_FILES;
  const lines = stringSplit(trimmedText(revList.stdout), NEWLINE);
  const ancestors = [];
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = stringTrim(lines[index]);
    if (candidate === headSha || !regExpTest(FULL_SHA, candidate)) continue;
    appendArrayValue(ancestors, candidate);
    if (ancestors.length >= INCREMENTAL_ANCESTOR_LIMIT) break;
  }
  return ancestors;
}

function parsePresentRefs(stdout) {
  const present = createOrderedStringSet();
  const lines = stringSplit(trimmedText(stdout), NEWLINE);
  for (let index = 0; index < lines.length; index += 1) {
    const line = stringTrim(lines[index]);
    if (line.length === 0) continue;
    const fields = stringSplit(line, WHITESPACE_SPLIT);
    if (fields.length === 2 && regExpTest(FULL_SHA, fields[0])) {
      orderedStringSetAdd(present, fields[1]);
    }
  }
  return present;
}

/**
 * Walk up to 25 first-parent ancestors (skipping HEAD) and return the nearest
 * ancestor with a PROVEN exact-SHA corpus-full-v1 receipt, or null.
 * @param {Object} options
 * @return {{baseSha: string, proof: Object}|null}
 */
function findNearestProvenCorpusAncestor({
  headSha,
  remote,
  cwd = process.cwd(),
  git = defaultGit,
  resolveProof,
  proofRef,
  corpusProofId,
  provenOutcome,
  exactResolution,
}) {
  const ancestors = listFirstParentAncestors({headSha, cwd, git});
  if (ancestors.length === 0) return null;
  const refs = [];
  for (let index = 0; index < ancestors.length; index += 1) {
    appendArrayValue(refs, proofRef(corpusProofId, ancestors[index]));
  }
  const listed = git([GIT_LS_REMOTE, GIT_REFS_FLAG, remote, ...refs], {cwd});
  if (listed.status !== 0) return null;
  const present = parsePresentRefs(listed.stdout);
  for (let index = 0; index < ancestors.length; index += 1) {
    const baseSha = ancestors[index];
    if (!orderedStringSetHas(present, proofRef(corpusProofId, baseSha))) continue;
    const resolved = resolveProof({proofId: corpusProofId, sha: baseSha, remote, cwd, git});
    if (resolved?.outcome === provenOutcome && resolved.resolution === exactResolution) {
      return {baseSha, proof: resolved};
    }
  }
  return null;
}

export {
  INCREMENTAL_ANCESTOR_LIMIT,
  INCREMENTAL_VALIDATION_MODE,
  evaluateIncrementalCitations,
  findNearestProvenCorpusAncestor,
  isIncrementalCitation,
  planIncrementalReleaseProof,
};

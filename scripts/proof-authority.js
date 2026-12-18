#!/usr/bin/env node
/**
 * Durable proof authority (`refs/lagrange-proofs/<proof-id>/<40-char-sha>`).
 *
 * Each ref points to an annotated tag object targeting the proven commit whose
 * message is the immutable receipt. Only immutable-SHA proofs are recorded;
 * live external prerequisites (registry auth, availability) are never stored.
 */

import {createHash} from 'node:crypto';

import {spawnGit} from './checks/git-invocation.js';
import {CONVERGENCE_PROBES_SHARD_PATH} from './checks/test-primary-classification-constants.js';
import {isTestCensusPath} from './checks/test-primary-classification.js';
import {isDirectExecution} from './entrypoint-identity.js';
import {computeReleaseProofIdentity} from './release-proof-identity.js';
import {
  RELEASE_COMMAND_LABEL, RELEASE_EXECUTION_SEMANTICS_VERSION, buildTagBody,
  collectInheritedQualifications, defaultProducer, deriveReleaseTailObligations, parseAnnotatedTag,
  releaseCommandObligationProblems, releaseModeOfCitations, releaseReceiptV2Problems,
  summarizeEffectiveReceiptVerdict,
} from './release-proof-obligations.js';
import {verifyReleaseTailEvidenceAtRecordTime} from './release-tail-evidence.js';
import {
  INCREMENTAL_VALIDATION_MODE, evaluateIncrementalCitations, isIncrementalCitation,
} from './incremental-release-proof.js';
import {
  EXECUTION_PROBLEM, RETRY_POLICY, citesContractProof, describeCheckout,
  executionReportProblems, hasProducerIdentity, readExecutionReport,
  receiptExecutionStructureProblems, receiptIdentityProblems,
} from './test-execution-report.js';

import {
  ACTION, authorizeAction, isAuthorized,
} from './action-authority.js';
import {
  artifactReportProblems, readArtifactReport, receiptArtifactStructureProblems,
} from './release/artifact-proof-validator.js';

const RECEIPT_SCHEMA = 'lagrange-proof-receipt/v1';
const RECEIPT_REF_ROOT = 'refs/lagrange-proofs';
const RECEIPT_TAG_ROOT = 'lagrange-proof';
const DEFAULT_REMOTE = 'origin';
const FULL_SHA = /^[0-9a-f]{40}$/u;
const PROOF_ID = /^[a-z0-9][a-z0-9._-]*$/u;
const ZERO_SHA = '0'.repeat(40);
const EMPTY_TEXT = '';

const GIT_STATUS_UNKNOWN = 'unknown';
const GIT_FLAG_DELETE = '-d';
const GIT_COMMAND_UPDATE_REF = 'update-ref';
const GIT_COMMAND_PUSH = 'push';
const SPAWN_ENCODING_UTF8 = 'utf8';
const STDIO_MODE_IGNORE = 'ignore';
const STDIO_MODE_PIPE = 'pipe';
const OBJECT_TYPE_TAG = 'tag';
const OBJECT_TYPE_COMMIT = 'commit';
const RECEIPT_OUTCOME_PASSED = 'passed';
// A pass a contract's sealed retry policy admitted with a qualification: the
// receipt names it and is never a clean pass (proof-receipt-bound-to-
// validated-execution).
const RECEIPT_OUTCOME_QUALIFIED = 'passed-qualified';
const RECORD_REFUSED = 'proof-record-refused';
const RECORD_REFUSED_NAME = 'ProofRecordRefused';
const REPORT_DIGEST = Object.freeze({ALGORITHM: 'sha256', ENCODING: 'hex'});
const IDENTITY_UNVERIFIABLE =
  'the recorder is not in a clean checkout of the subject: its identity is unverifiable';
const RECEIPT_PROBLEM_SEPARATOR = '; ';
const RECEIPT_MESSAGE_NEWLINE = '\n';

const PARSE_KIND_ABSENT = 'absent';
const PARSE_KIND_INVALID = 'invalid';
const PARSE_KIND_PRESENT = 'present';
const MALFORMED_PROOF_REF = 'remote returned a malformed proof ref';

const PROOF_REF_NOT_TAG = 'proof ref does not point to an annotated tag object';
const TAG_TARGET_MISMATCH = 'tag target does not equal subject SHA';
const TAG_TARGET_NOT_COMMIT = 'tag target is not a commit';
const TAG_IDENTITY_MISMATCH = 'tag identity does not equal proof identity';
const RECEIPT_SCHEMA_MISMATCH = 'receipt schema mismatch';
const RECEIPT_PROOF_ID_MISMATCH = 'receipt proof id mismatch';
const RECEIPT_SUBJECT_SHA_MISMATCH = 'receipt subject SHA mismatch';
const RECEIPT_NOT_A_PASS = 'receipt does not record a pass';
const RECEIPT_NOT_IMMUTABLE = 'receipt is not immutable-SHA reusable';
const RECEIPT_TIME_INVALID = 'receipt completion time is invalid';
const RECEIPT_PRODUCER_MISSING = 'receipt producer is missing';
const RECEIPT_CORPUS_INCOMPLETE = 'receipt execution does not cover the subject corpus';
const SUBJECT_CORPUS_UNREADABLE = 'subject-corpus-unreadable';
const SUBJECT_NOT_FULL_SHA = 'subject is not a full commit SHA';
const SUBJECT_NOT_COMMIT = 'proof subject is not an available commit object';

const FLAG_JSON = '--json';
const FLAG_REMOTE = '--remote';
const FLAG_PRODUCER_KIND = '--producer-kind';
const FLAG_PRODUCER_ID = '--producer-id';
const FLAG_PRODUCER_URL = '--producer-url';
const FLAG_REPORT = '--report';
const EXIT_REFUSED = 3;
const COMMAND_CHECK = 'check';
const COMMAND_RECORD = 'record';
const COMMAND_REF = 'ref';
const USAGE_TEXT =
  'usage: proof-authority.js <check|record|index|ref> <proof-id> <full-sha> ' +
  '[--remote name] [--json] [--report execution-report.json]\n';

const REUSE = Object.freeze({
  IMMUTABLE_SHA: 'immutable-sha',
});
// How a PROVEN outcome was reached: the exact commit's own receipt, or a
// receipt for a commit with the same release proof identity (the shipped
// logic, version authorities masked - scripts/release-proof-identity.js).
const RESOLUTION = Object.freeze({
  EXACT_SHA: 'exact-sha',
  RELEASE_CONTENT_IDENTITY: 'release-content-identity',
});
const IDENTITY_REF_SEGMENT = 'identity';
const COMMAND_INDEX = 'index';
const RECEIPT_IDENTITY_MISMATCH = 'receipt identity does not match subject identity';
const IDENTITY_NEEDS_CHECKOUT =
  'release proof identity needs the subject commit checked out in a clean tree';

const PROOF = Object.freeze({
  RELEASE_FULL: 'release-full-v1',
  CORPUS_FULL: 'corpus-full-v1',
  RELEASE_ARTIFACT: 'release-artifact-v1',
});

const EVIDENCE_KIND = Object.freeze({
  TEST_EXECUTION: 'test-execution',
  ARTIFACT_MANIFEST: 'artifact-manifest',
});

const CONTRACTS = Object.freeze({
  [PROOF.RELEASE_FULL]: Object.freeze({
    reuse: REUSE.IMMUTABLE_SHA,
    identityReuse: true,
    evidenceKind: EVIDENCE_KIND.TEST_EXECUTION,
    retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    citableProofs: Object.freeze([PROOF.CORPUS_FULL]),
    description: 'complete release proof for one immutable repository commit',
  }),
  // No identity reuse: corpus tests read unmasked files (CHANGELOG, version).
  [PROOF.CORPUS_FULL]: Object.freeze({
    reuse: REUSE.IMMUTABLE_SHA,
    identityReuse: false,
    evidenceKind: EVIDENCE_KIND.TEST_EXECUTION,
    retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    citableProofs: Object.freeze([]),
    description: 'whole behavioural corpus green for one immutable commit',
  }),
  // No identity reuse: artifacts embed literal version, gitHead, OCI labels, and binary digests.
  [PROOF.RELEASE_ARTIFACT]: Object.freeze({
    reuse: REUSE.IMMUTABLE_SHA,
    identityReuse: false,
    evidenceKind: EVIDENCE_KIND.ARTIFACT_MANIFEST,
    citableProofs: Object.freeze([]),
    description: 'qualified release candidate artifact bundle for one immutable commit',
  }),
});

const OUTCOME = Object.freeze({
  PROVEN: 'proven',
  UNPROVEN: 'unproven',
  UNAVAILABLE: 'unavailable',
});

function text(value) {
  return typeof value === 'string' ? value.trim() : EMPTY_TEXT;
}

function validSha(sha) {
  return FULL_SHA.test(text(sha));
}

function contractFor(proofId) {
  return Object.hasOwn(CONTRACTS, proofId) ? CONTRACTS[proofId] : null;
}

function proofRef(proofId, sha) {
  if (!PROOF_ID.test(text(proofId))) {
    throw new Error(`invalid proof id: ${proofId}`);
  }
  if (!validSha(sha)) throw new Error(`invalid full commit SHA: ${sha}`);
  return `${RECEIPT_REF_ROOT}/${proofId}/${sha}`;
}

function identityRef(proofId, digest) {
  if (!PROOF_ID.test(text(proofId))) {
    throw new Error(`invalid proof id: ${proofId}`);
  }
  if (!/^[0-9a-f]{64}$/u.test(text(digest))) {
    throw new Error(`invalid release proof identity digest: ${digest}`);
  }
  return `${RECEIPT_REF_ROOT}/${proofId}/${IDENTITY_REF_SEGMENT}/${digest}`;
}

// The identity of the tree at cwd, only when cwd has the subject commit
// checked out: an identity computed from some other tree proves nothing
// about the subject.
function checkedOutIdentity({sha, cwd, git}) {
  const head = git(['rev-parse', 'HEAD'], {cwd});
  if (head.status !== 0 || text(head.stdout) !== sha) return null;
  const top = git(['rev-parse', '--show-toplevel'], {cwd});
  if (top.status !== 0) return null;
  // The identity is of the COMMIT's bytes: a working tree with edits outside
  // Solver records is not that commit, and answers nothing.
  const status = git(['status', '--porcelain', '--untracked-files=no', '--', '.', ':!solve/'],
    {cwd: text(top.stdout)});
  if (status.status !== 0 || text(status.stdout) !== EMPTY_TEXT) return null;
  return computeReleaseProofIdentity(text(top.stdout));
}

/**
 * The candidate a producer sets out to prove: the checkout at cwd, its tree,
 * whether it is that commit's bytes, and its release proof identity. Taken
 * before anything runs, and carried by the execution report.
 * @param {{cwd?: string, git?: Function}} [options]
 * @return {{sha: string|null, tree: string|null, clean: boolean,
 *   identity: Object|null}}
 */
function describeCandidate({cwd = process.cwd(), git = runGit} = {}) {
  const checkout = describeCheckout(cwd);
  const identity = checkout.clean ? checkedOutIdentity({sha: checkout.head, cwd, git}) : null;
  return {sha: checkout.head, tree: checkout.tree, clean: identity !== null,
    identity: identity ? {algorithm: identity.algorithm, digest: identity.digest} : null};
}

function receiptTagName(proofId, sha) {
  return `${RECEIPT_TAG_ROOT}/${proofId}/${sha}`;
}

function runGit(args, {cwd = process.cwd(), input = undefined} = {}) {
  return spawnGit(args, {
    cwd,
    encoding: SPAWN_ENCODING_UTF8,
    input,
    stdio: input === undefined ?
      [STDIO_MODE_IGNORE, STDIO_MODE_PIPE, STDIO_MODE_PIPE] :
      [STDIO_MODE_PIPE, STDIO_MODE_PIPE, STDIO_MODE_PIPE],
  });
}

function gitFailure(result) {
  return text(result?.stderr) || text(result?.stdout) ||
    `git exited with status ${result?.status ?? GIT_STATUS_UNKNOWN}`;
}

function absentParse() {
  return {kind: PARSE_KIND_ABSENT};
}

function invalidParse(because) {
  return {kind: PARSE_KIND_INVALID, because};
}

function parseLsRemoteProblem({lines, fields, expectedRef}) {
  if (lines.length !== 1) return `remote returned ${lines.length} matches`;
  if (fields.length !== 2 || fields[1] !== expectedRef || !validSha(fields[0])) {
    return MALFORMED_PROOF_REF;
  }
  return EMPTY_TEXT;
}

function parseLsRemote(stdout, expectedRef) {
  const lines = text(stdout).split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return absentParse();
  const fields = lines[0].split(/\s+/u);
  const because = parseLsRemoteProblem({lines, fields, expectedRef});
  if (because) return invalidParse(because);
  return {kind: PARSE_KIND_PRESENT, objectSha: fields[0]};
}

// A clean pass always; a qualified pass only under a contract whose sealed
// retry policy admits qualified results.
function passOutcome(proofId, outcome) {
  if (outcome === RECEIPT_OUTCOME_PASSED) return true;
  return outcome === RECEIPT_OUTCOME_QUALIFIED &&
    contractFor(proofId)?.retryPolicy === RETRY_POLICY.ADMIT_QUALIFIED;
}

function receiptCitationCheck({summary, subject, contract, remote, cwd, git}) {
  const checked = hasIncrementalReusedProof(summary) ?
    evaluateIncremental({
      report: summary, sha: subject, contract, remote, cwd, git,
      mode: INCREMENTAL_VALIDATION_MODE.CHECK, summary,
    }) :
    checkReusedProofs({report: summary, sha: subject, contract, remote, cwd, git});
  return {
    problems: checked.problems.map((entry) => `${entry.code} (${entry.detail})`),
    resolvedCitations: checked.resolvedCitations ?? [],
  };
}

function receiptExecutionCheck({receipt, contract, subject, remote, cwd, git}) {
  if (contract?.evidenceKind === EVIDENCE_KIND.ARTIFACT_MANIFEST) {
    return {
      problems: receiptArtifactStructureProblems({
        execution: receipt?.execution, outcome: receipt?.outcome, subjectSha: subject,
      }),
      resolvedCitations: [],
    };
  }
  const structure = receiptExecutionStructureProblems({
    execution: receipt?.execution, outcome: receipt?.outcome, contract,
  });
  if (structure.length > 0 || !contract || !validSha(subject)) {
    return {problems: structure, resolvedCitations: []};
  }
  const summary = receipt.execution.summary;
  const cited = receiptCitationCheck({summary, subject, contract, remote, cwd, git});
  const problems = [...cited.problems];
  if (!citesContractProof(summary, contract) && cwd) {
    const corpus = subjectCorpusFiles({sha: subject, cwd, git});
    if (!corpus.ok) problems.push(corpus.reason || SUBJECT_CORPUS_UNREADABLE);
    else if (summary.planned < corpus.files.length ||
        summary.executed < corpus.files.length) {
      problems.push(RECEIPT_CORPUS_INCOMPLETE);
    }
  }
  const isReleaseContract = contract === CONTRACTS[PROOF.RELEASE_FULL];
  if (receipt.execution.semanticsVersion >= RELEASE_EXECUTION_SEMANTICS_VERSION) {
    const mode = isReleaseContract ?
      releaseModeOfCitations(summary.reusedProofs, isIncrementalCitation) : null;
    const tailObligations = isReleaseContract && cwd ?
      deriveReleaseTailObligations({sha: subject, cwd, git}) : null;
    problems.push(...releaseReceiptV2Problems({
      receipt, isReleaseContract, mode, resolvedCitations: cited.resolvedCitations,
      tailObligations, subjectSha: subject,
      subjectTree: cwd ? subjectTree({sha: subject, cwd, git}) : null,
    }));
  }
  return {problems, resolvedCitations: cited.resolvedCitations};
}

function receiptValidation({
  proofId, sha, objectType, parsed, identity = null,
  remote = DEFAULT_REMOTE, cwd = undefined, git = runGit,
}) {
  if (objectType !== OBJECT_TYPE_TAG) return {problems: [PROOF_REF_NOT_TAG], resolvedCitations: []};
  if (!parsed.ok) return {problems: [parsed.because], resolvedCitations: []};
  const {headers, receipt} = parsed;
  const contract = contractFor(proofId);
  const subject = identity ? text(receipt?.subjectSha) : sha;
  const expectedTag = receiptTagName(proofId, subject);
  const problems = [];
  if (headers.object !== subject) problems.push(TAG_TARGET_MISMATCH);
  if (headers.type !== OBJECT_TYPE_COMMIT) problems.push(TAG_TARGET_NOT_COMMIT);
  if (headers.tag !== expectedTag) problems.push(TAG_IDENTITY_MISMATCH);
  if (receipt?.schema !== RECEIPT_SCHEMA) problems.push(RECEIPT_SCHEMA_MISMATCH);
  if (receipt?.proofId !== proofId) problems.push(RECEIPT_PROOF_ID_MISMATCH);
  if (receipt?.subjectSha !== subject) problems.push(RECEIPT_SUBJECT_SHA_MISMATCH);
  if (!passOutcome(proofId, receipt?.outcome)) problems.push(RECEIPT_NOT_A_PASS);
  if (receipt?.reuse !== REUSE.IMMUTABLE_SHA) problems.push(RECEIPT_NOT_IMMUTABLE);
  if (!receipt?.completedAt || Number.isNaN(Date.parse(receipt.completedAt))) {
    problems.push(RECEIPT_TIME_INVALID);
  }
  if (!hasProducerIdentity(receipt?.producer)) problems.push(RECEIPT_PRODUCER_MISSING);
  problems.push(...receiptIdentityProblems({
    contract, receipt, identity, mismatchMessage: RECEIPT_IDENTITY_MISMATCH,
  }));
  const exec = receiptExecutionCheck({receipt, contract, subject, remote, cwd, git});
  problems.push(...exec.problems);
  return {problems, resolvedCitations: exec.resolvedCitations};
}

function evaluateReceipt({
  proofId, sha, objectSha, objectType, objectBody, identity = null,
  remote = DEFAULT_REMOTE, cwd = undefined, git = runGit,
}) {
  const parsed = parseAnnotatedTag(objectBody);
  const {problems, resolvedCitations} = receiptValidation({
    proofId, sha, objectType, parsed, identity, remote, cwd, git,
  });
  if (problems.length === 0) {
    return {
      outcome: OUTCOME.PROVEN,
      proofId,
      subjectSha: sha,
      objectSha,
      resolution: identity ?
        RESOLUTION.RELEASE_CONTENT_IDENTITY : RESOLUTION.EXACT_SHA,
      provenBy: parsed.receipt.subjectSha,
      receipt: parsed.receipt,
      verdict: summarizeEffectiveReceiptVerdict(parsed.receipt, resolvedCitations),
    };
  }
  return {outcome: OUTCOME.UNAVAILABLE,
    because: problems.join(RECEIPT_PROBLEM_SEPARATOR)};
}

/**
 * Resolve a permanent proof from its authoritative Git ref.
 * @return {{outcome: string, proofId?: string, subjectSha?: string,
 *   objectSha?: string, receipt?: Object, because?: string}}
 */
function unavailableProof(because) {
  return {outcome: OUTCOME.UNAVAILABLE, because};
}

function registrationProblem(proofId, sha) {
  const contract = contractFor(proofId);
  if (!contract) return `unregistered proof contract: ${proofId}`;
  if (contract.reuse !== REUSE.IMMUTABLE_SHA) {
    return `proof contract ${proofId} is not permanently reusable`;
  }
  if (!validSha(sha)) return SUBJECT_NOT_FULL_SHA;
  return EMPTY_TEXT;
}

function resolveProof({proofId, sha, remote = DEFAULT_REMOTE, cwd = process.cwd(), git = runGit}) {
  const registered = registrationProblem(proofId, sha);
  if (registered) {
    return unavailableProof(registered);
  }
  const exact = cataloguedProof({proofId, sha, remote, cwd, git});
  if (exact.outcome !== OUTCOME.UNPROVEN) return exact;
  // A contract that is not identity-reusable is answered by its own commit's
  // receipt alone: no sibling may lend it.
  if (contractFor(proofId).identityReuse !== true) return exact;
  return identityCataloguedProof({proofId, sha, remote, cwd, git});
}

// Resolve a sibling receipt sharing the same release proof identity when the subject is checked out.
function identityCataloguedProof({proofId, sha, remote, cwd, git}) {
  const identity = checkedOutIdentity({sha, cwd, git});
  if (!identity) return {outcome: OUTCOME.UNPROVEN, proofId, subjectSha: sha};
  return remoteProof({
    proofId, sha, ref: identityRef(proofId, identity.digest), remote, cwd, git, identity,
  });
}

function cataloguedProof({proofId, sha, remote, cwd, git}) {
  let ref;
  try {
    ref = proofRef(proofId, sha);
  } catch (error) {
    return {outcome: OUTCOME.UNAVAILABLE, because: error.message};
  }
  return remoteProof({proofId, sha, ref, remote, cwd, git});
}

function remoteProof({proofId, sha, ref, remote, cwd, git, identity = null}) {
  const listed = git(['ls-remote', '--refs', remote, ref], {cwd});
  if (listed.status !== 0) {
    return unavailableProof(`proof store lookup failed: ${gitFailure(listed)}`);
  }
  const match = parseLsRemote(listed.stdout, ref);
  if (match.kind === PARSE_KIND_ABSENT) {
    return {outcome: OUTCOME.UNPROVEN, proofId, subjectSha: sha, ...(identity ? {identity} : {})};
  }
  if (match.kind !== PARSE_KIND_PRESENT) return unavailableProof(match.because);
  const fetched = git(['fetch', '--quiet', '--no-tags', remote, ref], {cwd});
  if (fetched.status !== 0) {
    return unavailableProof(`proof object fetch failed: ${gitFailure(fetched)}`);
  }
  return materializedProofObject({
    proofId, sha, remote, cwd, git, objectSha: match.objectSha, identity,
  });
}

function materializedProofObject({proofId, sha, remote, cwd, git, objectSha, identity = null}) {
  const typed = git(['cat-file', '-t', objectSha], {cwd});
  if (typed.status !== 0) {
    return unavailableProof(`proof object type unavailable: ${gitFailure(typed)}`);
  }
  const body = git(['cat-file', '-p', objectSha], {cwd});
  if (body.status !== 0) {
    return unavailableProof(`proof object unavailable: ${gitFailure(body)}`);
  }
  return evaluateReceipt({
    proofId, sha, objectSha, objectType: text(typed.stdout), objectBody: body.stdout,
    identity, remote, cwd, git,
  });
}

function buildReceipt({
  proofId, sha, completedAt = new Date().toISOString(), producer = {},
  identity = null, execution = null, env = process.env,
}) {
  const attributableProducer = defaultProducer(producer, env);
  const qualified = (execution?.qualification?.length > 0) ||
    (execution?.inheritedQualification?.length > 0);
  return Object.freeze({
    schema: RECEIPT_SCHEMA,
    proofId,
    subjectSha: sha,
    outcome: qualified ? RECEIPT_OUTCOME_QUALIFIED : RECEIPT_OUTCOME_PASSED,
    reuse: REUSE.IMMUTABLE_SHA,
    completedAt,
    producer: Object.freeze({...attributableProducer}),
    ...(identity ? {identity: Object.freeze({
      algorithm: identity.algorithm, digest: identity.digest,
    })} : {}),
    ...(execution ? {execution: Object.freeze({...execution})} : {}),
  });
}

/**
 * A recording the authority refused: the typed problems of its execution
 * report. Nothing was written.
 */
class ProofRecordRefused extends Error {
  constructor(proofId, sha, problems) {
    super(`${RECORD_REFUSED}: ${proofId} ${sha}: ${problems.map((entry) =>
      `${entry.code} (${entry.detail})`).join(RECEIPT_PROBLEM_SEPARATOR)}`);
    this.name = RECORD_REFUSED_NAME;
    this.code = RECORD_REFUSED;
    this.problems = problems;
  }
}

function subjectTree({sha, cwd, git}) {
  const tree = git(['rev-parse', '--verify', '--quiet', `${sha}^{tree}`], {cwd});
  return tree.status === 0 ? text(tree.stdout) : null;
}

const GIT_LS_TREE_ARGS = Object.freeze(['ls-tree', '-r', '--name-only']);
const GIT_SHOW_COMMAND = 'show';
const POSIX_SLASH = '/';
const [TEST_TREE_ROOT] = CONVERGENCE_PROBES_SHARD_PATH.split(POSIX_SLASH);
const SHARD_COMMENT_PREFIX = '#';

function readConvergenceProbes({sha, entries, cwd, git}) {
  if (!entries.includes(CONVERGENCE_PROBES_SHARD_PATH)) {
    return new Set();
  }
  const shard = git([GIT_SHOW_COMMAND, `${sha}:${CONVERGENCE_PROBES_SHARD_PATH}`], {cwd});
  if (shard.status !== 0) return null;
  return new Set(text(shard.stdout).split(RECEIPT_MESSAGE_NEWLINE)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(SHARD_COMMENT_PREFIX)));
}

function subjectCorpusFiles({sha, cwd, git = runGit}) {
  const listed = git([...GIT_LS_TREE_ARGS, sha, TEST_TREE_ROOT], {cwd});
  const entries = listed.status === 0 ?
    text(listed.stdout).split(RECEIPT_MESSAGE_NEWLINE).map((line) => line.trim()).filter(Boolean) :
    null;
  const probes = entries === null ? null : readConvergenceProbes({sha, entries, cwd, git});
  if (entries === null || probes === null) {
    return {ok: false, reason: SUBJECT_CORPUS_UNREADABLE, files: []};
  }
  return {
    ok: true,
    files: entries.filter((entry) => isTestCensusPath(entry) && !probes.has(entry)),
  };
}

function hasIncrementalReusedProof(report) {
  return Array.isArray(report?.reusedProofs) && report.reusedProofs.some(isIncrementalCitation);
}

function evaluateIncremental({report, sha, contract, remote, cwd, git, mode, summary = null}) {
  return evaluateIncrementalCitations({
    reusedProofs: report.reusedProofs, subjectSha: sha, contract,
    releaseContract: CONTRACTS[PROOF.RELEASE_FULL], corpusProofId: PROOF.CORPUS_FULL,
    summary, mode, remote, cwd, git, resolveProof,
    provenOutcome: OUTCOME.PROVEN, exactResolution: RESOLUTION.EXACT_SHA,
    problemCodes: EXECUTION_PROBLEM,
  });
}

function requiredCorpusFiles({sha, contract, report, cwd, git}) {
  if (!report || typeof report !== 'object' || Array.isArray(report) ||
      citesContractProof(report, contract)) {
    return {ok: true, files: []};
  }
  return subjectCorpusFiles({sha, cwd, git});
}

function checkReusedProofs({report, sha, contract, remote, cwd, git}) {
  const problems = [];
  const resolvedCitations = [];
  for (const cited of report.reusedProofs) {
    if (!contract.citableProofs.includes(cited?.proofId)) {
      problems.push({code: EXECUTION_PROBLEM.REUSED_PROOF_NOT_CITABLE,
        detail: String(cited?.proofId)});
      continue;
    }
    const resolved = resolveProof({proofId: cited.proofId, sha, remote, cwd, git});
    if (resolved?.outcome !== OUTCOME.PROVEN || resolved.resolution !== RESOLUTION.EXACT_SHA ||
      resolved.objectSha !== cited?.objectSha) {
      problems.push({code: EXECUTION_PROBLEM.REUSED_PROOF_UNPROVEN,
        detail: `${cited?.proofId} ${cited?.objectSha}: ${resolved.outcome}`});
    } else {
      resolvedCitations.push({
        proofId: cited.proofId, objectSha: resolved.objectSha,
        subjectSha: resolved.provenBy ?? sha, receipt: resolved.receipt,
      });
    }
  }
  return {problems, resolvedCitations};
}

function executionCorpusPlan({sha, contract, report, remote, cwd, git}) {
  if (hasIncrementalReusedProof(report)) {
    const inc = evaluateIncremental({
      report, sha, contract, remote, cwd, git, mode: INCREMENTAL_VALIDATION_MODE.RECORD,
    });
    return {
      files: inc.requiredFiles, corpusProblems: [],
      reused: {problems: inc.problems, resolvedCitations: inc.resolvedCitations ?? []},
    };
  }
  const corpus = requiredCorpusFiles({sha, contract, report, cwd, git});
  const corpusProblems = corpus.ok ? [] :
    [{code: EXECUTION_PROBLEM.PLANNED_FILE_NOT_EXECUTED, detail: corpus.reason}];
  return {files: corpus.files, corpusProblems, reused: null};
}

function validatedArtifactExecution({proofId, sha, report, cwd, git}) {
  const checked = artifactReportProblems(report, {sha, tree: subjectTree({sha, cwd, git})});
  if (checked.problems.length > 0) throw new ProofRecordRefused(proofId, sha, checked.problems);
  const execution = {
    reportDigest: createHash(REPORT_DIGEST.ALGORITHM).update(JSON.stringify(report))
      .digest(REPORT_DIGEST.ENCODING),
    producer: {...report.producer},
    summary: checked.summary,
  };
  const structure = receiptArtifactStructureProblems({
    execution, outcome: RECEIPT_OUTCOME_PASSED, subjectSha: sha,
  });
  if (structure.length > 0) {
    throw new ProofRecordRefused(proofId, sha,
      structure.map((detail) => ({code: EXECUTION_PROBLEM.REPORT_PARTIAL, detail})));
  }
  return execution;
}

function validatedExecution({proofId, sha, report, remote = DEFAULT_REMOTE,
  cwd = process.cwd(), git = runGit}) {
  const contract = contractFor(proofId);
  if (!contract || contract.reuse !== REUSE.IMMUTABLE_SHA) {
    throw new Error(`proof contract is not permanently recordable: ${proofId}`);
  }
  if (!validSha(sha)) throw new Error(SUBJECT_NOT_FULL_SHA);
  if (contract.evidenceKind === EVIDENCE_KIND.ARTIFACT_MANIFEST) {
    return validatedArtifactExecution({proofId, sha, report, cwd, git});
  }
  const identity = contract.identityReuse === true ? checkedOutIdentity({sha, cwd, git}) : null;
  const unverifiable = contract.identityReuse === true && identity === null ?
    [{code: EXECUTION_PROBLEM.IDENTITY_MISMATCH, detail: IDENTITY_UNVERIFIABLE}] : [];
  const plan = executionCorpusPlan({sha, contract, report, remote, cwd, git});
  const isRelease = proofId === PROOF.RELEASE_FULL;
  const tail = isRelease ? deriveReleaseTailObligations({sha, cwd, git}) : null;
  const tree = subjectTree({sha, cwd, git});
  const checked = executionReportProblems(report, {sha, tree,
    identity, retryPolicy: contract.retryPolicy, requiredFiles: plan.files, root: cwd});
  const reused = plan.reused || (checked.summary ?
    checkReusedProofs({report, sha, contract, remote, cwd, git}) :
    {problems: [], resolvedCitations: []});
  const releaseProblems = isRelease && checked.summary ? releaseCommandObligationProblems({
    commands: report.commands,
    mode: releaseModeOfCitations(report.reusedProofs, isIncrementalCitation),
    tailObligations: tail,
  }) : [];
  const tailEvidence = isRelease && checked.summary ? verifyReleaseTailEvidenceAtRecordTime({
    report, sha, tree, cwd, tailObligations: tail,
    tailCommandLabel: RELEASE_COMMAND_LABEL.HARDENING_TAIL,
  }) : {problems: [], evidence: null};
  const problems = checked.summary ? [
    ...unverifiable, ...plan.corpusProblems, ...checked.problems,
    ...reused.problems, ...releaseProblems, ...tailEvidence.problems,
  ] : checked.problems;
  if (problems.length > 0) throw new ProofRecordRefused(proofId, sha, problems);
  const inheritedQualification = collectInheritedQualifications(reused.resolvedCitations);
  const execution = {
    semanticsVersion: RELEASE_EXECUTION_SEMANTICS_VERSION,
    reportDigest: createHash(REPORT_DIGEST.ALGORITHM).update(JSON.stringify(report))
      .digest(REPORT_DIGEST.ENCODING),
    producer: {...report.producer},
    summary: {...checked.summary, inheritedPassedOnRetry: inheritedQualification.length},
    ...(tailEvidence.evidence ? {releaseTailEvidence: tailEvidence.evidence} : {}),
    ...(checked.qualification.length > 0 ? {qualification: checked.qualification} : {}),
    ...(inheritedQualification.length > 0 ? {inheritedQualification} : {}),
  };
  const outcome = checked.qualification.length > 0 || inheritedQualification.length > 0 ?
    RECEIPT_OUTCOME_QUALIFIED : RECEIPT_OUTCOME_PASSED;
  const structure = receiptExecutionStructureProblems({execution, outcome, contract});
  if (structure.length > 0) {
    throw new ProofRecordRefused(proofId, sha,
      structure.map((detail) => ({code: EXECUTION_PROBLEM.REPORT_PARTIAL, detail})));
  }
  return execution;
}

// Publish the identity ref for a receipt object. First receipt for an
// identity wins; a later one is simply not indexed (its exact ref stands).
function publishIdentityRef({proofId, identity, objectSha, remote, cwd, git, now}) {
  const finalRef = identityRef(proofId, identity.digest);
  const tempRef = `${RECEIPT_REF_ROOT}-stage/${IDENTITY_REF_SEGMENT}-${process.pid}-${now}`;
  const staged = git([GIT_COMMAND_UPDATE_REF, tempRef, objectSha, ZERO_SHA], {cwd});
  if (staged.status !== 0) return false;
  try {
    return git([GIT_COMMAND_PUSH, remote, `${tempRef}:${finalRef}`], {cwd}).status === 0;
  } finally {
    git([GIT_COMMAND_UPDATE_REF, GIT_FLAG_DELETE, tempRef], {cwd});
  }
}

// Persist a permanent proof idempotently; existing malformed receipts fail closed.
function recordProof({
  proofId, sha, remote = DEFAULT_REMOTE, cwd = process.cwd(), producer = {},
  completedAt = new Date().toISOString(), now = Date.now(), git = runGit,
  env = process.env, report,
}) {
  const execution = validatedExecution({proofId, sha, report, remote, cwd, git});

  const authorization = authorizeAction({action: ACTION.RECORD_PROOF, signal: null});
  if (!isAuthorized(authorization)) {
    throw new Error(`recording proof is refused: ${authorization.because || authorization.requires}`);
  }

  const existing = resolveProof({proofId, sha, remote, cwd, git});
  if (existing.outcome === OUTCOME.PROVEN) return {...existing, reused: true};
  if (existing.outcome === OUTCOME.UNAVAILABLE) {
    throw new Error(`proof store unavailable: ${existing.because}`);
  }

  const commitType = git(['cat-file', '-t', sha], {cwd});
  if (commitType.status !== 0 ||
      text(commitType.stdout) !== OBJECT_TYPE_COMMIT) {
    throw new Error(SUBJECT_NOT_COMMIT);
  }

  const identity = contractFor(proofId).identityReuse === true ?
    checkedOutIdentity({sha, cwd, git}) : null;
  const receipt = buildReceipt({proofId, sha, completedAt, producer, identity, execution, env});
  const tagBody = buildTagBody({proofId, sha, receipt, now});
  const made = git(['mktag'], {cwd, input: tagBody});
  if (made.status !== 0 || !validSha(text(made.stdout))) {
    throw new Error(`could not create proof receipt object: ${gitFailure(made)}`);
  }
  const objectSha = text(made.stdout);
  const finalRef = proofRef(proofId, sha);
  const tempRef = `${RECEIPT_REF_ROOT}-stage/${process.pid}-${now}`;
  const staged = git([GIT_COMMAND_UPDATE_REF, tempRef, objectSha, ZERO_SHA], {cwd});
  if (staged.status !== 0) {
    throw new Error(`could not stage proof receipt: ${gitFailure(staged)}`);
  }
  try {
    const pushed = git([GIT_COMMAND_PUSH, remote, `${tempRef}:${finalRef}`], {cwd});
    if (pushed.status !== 0) {
      const raced = resolveProof({proofId, sha, remote, cwd, git});
      if (raced.outcome === OUTCOME.PROVEN) return {...raced, reused: true};
      throw new Error(`could not persist proof receipt: ${gitFailure(pushed)}`);
    }
  } finally {
    git([GIT_COMMAND_UPDATE_REF, GIT_FLAG_DELETE, tempRef], {cwd});
  }

  const recorded = resolveProof({proofId, sha, remote, cwd, git});
  if (recorded.outcome !== OUTCOME.PROVEN) {
    throw new Error(`persisted proof did not verify: ${recorded.because || recorded.outcome}`);
  }
  if (identity) {
    publishIdentityRef({proofId, identity, objectSha, remote, cwd, git, now});
  }
  return {...recorded, reused: false};
}

// Index an existing exact receipt under its release proof identity (idempotent).
function indexableReceipt({proofId, sha, remote, cwd, git, identity}) {
  const exact = cataloguedProof({proofId, sha, remote, cwd, git});
  if (exact.outcome !== OUTCOME.PROVEN) {
    throw new Error(`no exact receipt to index: ${exact.because || exact.outcome}`);
  }
  const carried = exact.receipt?.identity;
  if (carried && (carried.algorithm !== identity.algorithm ||
      carried.digest !== identity.digest)) {
    throw new Error(`${RECEIPT_IDENTITY_MISMATCH}: ${carried.digest}`);
  }
  return exact;
}

function existingIdentityObject({proofId, identity, remote, cwd, git}) {
  const ref = identityRef(proofId, identity.digest);
  const listed = git(['ls-remote', '--refs', remote, ref], {cwd});
  if (listed.status !== 0) return null;
  const match = parseLsRemote(listed.stdout, ref);
  return match.kind === PARSE_KIND_PRESENT ? match.objectSha : null;
}

function indexProof({
  proofId, sha, remote = DEFAULT_REMOTE, cwd = process.cwd(), now = Date.now(), git = runGit,
}) {
  const identity = checkedOutIdentity({sha, cwd, git});
  if (!identity) throw new Error(IDENTITY_NEEDS_CHECKOUT);
  const exact = indexableReceipt({proofId, sha, remote, cwd, git, identity});
  const existing = existingIdentityObject({proofId, identity, remote, cwd, git});
  if (existing) return {...exact, identity, indexed: false, indexedObject: existing};
  if (!publishIdentityRef({proofId, identity, objectSha: exact.objectSha, remote, cwd, git, now})) {
    throw new Error(`could not persist identity ref ${identityRef(proofId, identity.digest)}`);
  }
  return {...exact, identity, indexed: true, indexedObject: exact.objectSha};
}

function registeredProofs() {
  return Object.keys(CONTRACTS);
}

// Valued flags: where each value lands, and what an absent value becomes.
// Valued flags: target property path and default when value is absent.
const VALUED_FLAGS = Object.freeze({
  [FLAG_REMOTE]: (options, value) => Object.assign(options, {remote: value || DEFAULT_REMOTE}),
  [FLAG_PRODUCER_KIND]: (options, value) =>
    Object.assign(options.producer, {kind: value || EMPTY_TEXT}),
  [FLAG_PRODUCER_ID]: (options, value) =>
    Object.assign(options.producer, {id: value || EMPTY_TEXT}),
  [FLAG_PRODUCER_URL]: (options, value) =>
    Object.assign(options.producer, {url: value || EMPTY_TEXT}),
  [FLAG_REPORT]: (options, value) => Object.assign(options, {reportFile: value || EMPTY_TEXT}),
});

function parseCli(argv) {
  const [command, proofId, sha, ...rest] = argv;
  const options = {command, proofId, sha, remote: DEFAULT_REMOTE, json: false, producer: {}};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === FLAG_JSON) options.json = true;
    else if (Object.hasOwn(VALUED_FLAGS, arg)) VALUED_FLAGS[arg](options, rest[++index]);
  }
  return options;
}

function render(result, json) {
  if (json) return `${JSON.stringify(result, null, 2)}\n`;
  if (result.outcome !== OUTCOME.PROVEN) return `${result.outcome.toUpperCase()} ${result.because || ''}\n`;
  const via = result.resolution === RESOLUTION.RELEASE_CONTENT_IDENTITY ?
    ` (release content identity of ${result.provenBy})` : '';
  const v = result.verdict;
  const qual = v && (v.ownPassedOnRetry > 0 || v.inheritedPassedOnRetry > 0) ?
    ` [${v.effectiveVerdict}: own=${v.ownPassedOnRetry} inherited=${v.inheritedPassedOnRetry}]` : '';
  return `PROVEN ${result.proofId} ${result.subjectSha} ${result.objectSha}${via}${qual}\n`;
}

// A refused record is a typed answer, not a crash: its problems on stderr.
function runRecord(options, write) {
  const isArtifact = contractFor(options.proofId)?.evidenceKind === EVIDENCE_KIND.ARTIFACT_MANIFEST;
  const reader = isArtifact ? readArtifactReport : readExecutionReport;
  const report = options.reportFile ? reader(options.reportFile) : null;
  try {
    write(render(recordProof({...options, report}), options.json));
    return 0;
  } catch (error) {
    if (error?.code !== RECORD_REFUSED) throw error;
    process.stderr.write(`${error.message}\n`);
    return EXIT_REFUSED;
  }
}

function runCli(argv = process.argv.slice(2), write = (value) => process.stdout.write(value)) {
  const options = parseCli(argv);
  if (options.command === COMMAND_CHECK) {
    const result = resolveProof(options);
    write(render(result, options.json));
    if (result.outcome === OUTCOME.PROVEN) return 0;
    if (result.outcome === OUTCOME.UNPROVEN) return 1;
    return 2;
  }
  if (options.command === COMMAND_RECORD) {
    return runRecord(options, write);
  }
  if (options.command === COMMAND_INDEX) {
    const result = indexProof(options);
    write(render(result, options.json));
    return 0;
  }
  if (options.command === COMMAND_REF) {
    write(`${proofRef(options.proofId, options.sha)}\n`);
    return 0;
  }
  write(USAGE_TEXT);
  return 2;
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  process.exitCode = runCli();
}

// Exact-SHA whole-corpus lookup (never identity-reusable).
function resolveCorpusProof({sha, remote = DEFAULT_REMOTE, cwd = process.cwd(),
  git = runGit}) {
  return resolveProof({proofId: PROOF.CORPUS_FULL, sha, remote, cwd, git})
    .outcome === OUTCOME.PROVEN;
}

const CORPUS_FULL_PROOF = PROOF.CORPUS_FULL;

export {
  CONTRACTS, CORPUS_FULL_PROOF, EVIDENCE_KIND, OUTCOME, PROOF, ProofRecordRefused,
  RECEIPT_REF_ROOT, RECEIPT_SCHEMA, RESOLUTION, REUSE,
  buildReceipt, buildTagBody, defaultProducer, describeCandidate,
  evaluateReceipt, identityRef, indexProof, proofRef, recordProof,
  registeredProofs, resolveCorpusProof, resolveProof, runCli,
  subjectCorpusFiles, validatedExecution,
};

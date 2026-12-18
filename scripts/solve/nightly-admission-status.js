/** Publish a dated admission or verified observation to its exact commit. */
import {
  NIGHTLY_ACCOUNTS, evidenceUrl,
  inspectNightlyEvidenceCustody, nightlyAssetUrl, nightlyOwner, nightlyPublicEvidence,
  publishNightlyEvidence, recordNightlyDeliveryState,
} from './nightly-evidence.js';
import {
  NIGHTLY_CUSTODY_STATE, NIGHTLY_DELIVERY_DISPOSITION, NIGHTLY_DELIVERY_RETRY_SCHEMA,
  NIGHTLY_DELIVERY_STAGE, NIGHTLY_DISPOSITION, NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
  NIGHTLY_MAX_EXCERPT_CHARS, NIGHTLY_STAFF_UNAVAILABLE_REASONS, NIGHTLY_UNSTAFFED_REASONS,
  NIGHTLY_VALIDATED_CORPUS_PROOF,
} from './nightly-coverage-constants.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';
import {
  NIGHTLY_EXECUTION_PHASES, NIGHTLY_INSUFFICIENT_HOSTS_REASON, NIGHTLY_OBSERVATIONS_DIRECTORY,
  NIGHTLY_UNSTAFFED_REASON,
} from '../nightly-lab-observation.js';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission,
} from '../nightly-lab-admission.js';

const API = 'https://api.github.com/repos/psvensson/lagrange';
const CREDENTIAL = 'github-status-token';
const CONTEXT = 'nightly/lab';
const PENDING = 'pending';
const TERMINAL = 'terminal';
const SUCCESS = 'success';
const ERROR = 'error';
const PHASE_FAILURE = 'failure';
const PHASE_COMPLETE = 'complete';
const STATUS_TEXT = Object.freeze({pending: 'Source admitted', failure: 'Observed regression',
  error: 'Qualification incomplete', success: 'Verified all lab obligations'});
const STATUS_DATE = /^(\d{4}-\d{2}-\d{2}) /u;
const INSTANCE = /^(pending|terminal)-(\d{4}-\d{2}-\d{2})$/u;
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;
const API_HEADERS = Object.freeze({'accept': 'application/vnd.github+json',
  'content-type': 'application/json', 'x-github-api-version': '2022-11-28'});
const READ = Object.freeze({method: 'GET', status: 200});
const CREATE = Object.freeze({method: 'POST', status: 201});
const REDIRECT_POLICY = 'error';
const UNKNOWN_STATUS = 'unknown';
const DELIVERY = Object.freeze({EXISTING: 'already delivered', CREATED: 'delivered',
  SUPERSEDED: 'terminal status already delivered'});
const ISSUE = Object.freeze({
  CONFLICT: 'nightly status already has a different observation',
  CREDENTIAL: 'invalid status credential', PAGE: 'invalid GitHub combined status response',
  INCOMPLETE: 'incomplete GitHub combined status response',
  RECEIPT: 'GitHub did not confirm the requested admission status',
  ARGUMENTS: 'one Stockholm admission date required',
  CONFIGURATION: 'trusted admission or service configuration unavailable',
});
const CLI_ARGUMENT_COUNT = 3;
const UTF8 = 'utf8';
const EVIDENCE_UPLOAD_FAILED = 'nightly evidence upload failed';
const STAFF_OR_UNSTAFFED_REASONS = new Set([
  ...NIGHTLY_UNSTAFFED_REASONS,
  ...NIGHTLY_STAFF_UNAVAILABLE_REASONS,
]);

// Only errors defined here may supply text to the local service journal.
class DeliveryError extends Error {}

function matches(status, desired) {
  return status.state === desired.state && status.description === desired.description &&
    status.target_url === desired.target_url;
}

function statusFor(date, state, targetUrl) {
  return {context: CONTEXT, state, description: `${date} ${STATUS_TEXT[state]}`, target_url: targetUrl};
}

function evidenceProblem(observation) {
  return Boolean(observation.corpus?.problem || Object.values(observation.phaseDetails)
    .some((detail) => detail?.problem));
}

function verdict(observation) {
  const phases = Object.values(observation.phases);
  if (phases.some((phase) => phase.outcome === PHASE_FAILURE)) return PHASE_FAILURE;
  return !evidenceProblem(observation) &&
    phases.every((phase) => phase.outcome === PHASE_COMPLETE) ? SUCCESS : ERROR;
}

export function classifyNightlyObservationExecution(observation) {
  if (evidenceProblem(observation)) return NIGHTLY_DISPOSITION.FAILED_EXECUTION;
  const phases = observation.phases;
  if (Object.values(phases).some((entry) => entry.outcome === PHASE_FAILURE)) {
    return NIGHTLY_DISPOSITION.FAILED_EXECUTION;
  }
  if (phases.cleanup.outcome !== PHASE_COMPLETE) return NIGHTLY_DISPOSITION.FAILED_EXECUTION;
  let staffUnavailable = false;
  for (const name of NIGHTLY_EXECUTION_PHASES) {
    const entry = phases[name];
    if (entry.outcome === PHASE_COMPLETE) continue;
    if (!STAFF_OR_UNSTAFFED_REASONS.has(entry.reason)) {
      return NIGHTLY_DISPOSITION.FAILED_EXECUTION;
    }
    staffUnavailable = true;
  }
  if (staffUnavailable) return NIGHTLY_DISPOSITION.UNAVAILABLE_STAFF;
  if (phases.corpus.reason === NIGHTLY_VALIDATED_CORPUS_PROOF) {
    return NIGHTLY_DISPOSITION.VALID_REUSE;
  }
  return NIGHTLY_DISPOSITION.VERIFIED;
}

const PHASE_OUTSTANDING = 'outstanding';
const PHYSICAL_ROLE = 'physical';
const CORPUS_PHASE = 'corpus';
const EXISTING_CORPUS_PROOF = 'validated-corpus-proof';
const NIGHTLY_ACTIVATION = Object.freeze({COMPLETE: 'complete',
  STAFFED_COMPLETE: 'staffed-complete', INCOMPLETE: 'incomplete'});
export {NIGHTLY_ACTIVATION};
const NIGHTLY_CORPUS_PROOF = Object.freeze({REQUIRED: 'required', NOT_REQUIRED: 'not-required'});
const NOT_ACTIVATABLE = Object.freeze({activation: NIGHTLY_ACTIVATION.INCOMPLETE,
  state: null, description: null, corpusProof: null});

// The reason a phase is legitimately unstaffed for this commissioned
// inventory, or null when the inventory staffs it.
function unstaffedReason(phase, workers, physicalHostsRequired) {
  if (phase === PHYSICAL_ROLE) {
    const physical = workers.filter((worker) => worker.roles.includes(PHYSICAL_ROLE)).length;
    return physical < physicalHostsRequired ? NIGHTLY_INSUFFICIENT_HOSTS_REASON : null;
  }
  return workers.some((worker) => worker.roles.includes(phase)) ? null : NIGHTLY_UNSTAFFED_REASON;
}

// A phase ran tonight: complete by its own execution, not by reusing an earlier proof.
function executedPhase(result) {
  return result.outcome === PHASE_COMPLETE && result.reason !== EXISTING_CORPUS_PROOF;
}

// An unstaffed corpus phase may also be complete from an existing exact-SHA
// proof: proof reuse needs no corpus worker.
function acceptedPhase(phase, result, workers, physicalHostsRequired) {
  const reason = unstaffedReason(phase, workers, physicalHostsRequired);
  if (reason === null) return result.outcome === PHASE_COMPLETE;
  return (result.outcome === PHASE_OUTSTANDING && result.reason === reason) ||
    (phase === CORPUS_PHASE && result.outcome === PHASE_COMPLETE &&
      result.reason === EXISTING_CORPUS_PROOF);
}

/**
 * Activation accepts a fully verified night, or a night whose only open
 * phases are exactly those the commissioned inventory cannot staff, and in
 * which at least one commissioned phase executed and passed. Every night is
 * held to the sealed inventory: a phase it does not staff cannot have run.
 * The expected GitHub status is the one this module delivers for the night.
 */
export function nightlyActivation(observation, {workers}, physicalHostsRequired) {
  const state = verdict(observation);
  if (state === PHASE_FAILURE) return NOT_ACTIVATABLE;
  if (!NIGHTLY_EXECUTION_PHASES.some((phase) => executedPhase(observation.phases[phase]))) {
    return NOT_ACTIVATABLE;
  }
  if (evidenceProblem(observation) || observation.phases.cleanup.outcome !== PHASE_COMPLETE ||
      !NIGHTLY_EXECUTION_PHASES.every((phase) => acceptedPhase(phase,
        observation.phases[phase], workers, physicalHostsRequired))) {
    return NOT_ACTIVATABLE;
  }
  return Object.freeze({
    activation: state === SUCCESS ?
      NIGHTLY_ACTIVATION.COMPLETE : NIGHTLY_ACTIVATION.STAFFED_COMPLETE,
    state, description: statusFor(observation.date, state, null).description,
    corpusProof: observation.phases[CORPUS_PHASE].outcome === PHASE_COMPLETE ?
      NIGHTLY_CORPUS_PROOF.REQUIRED : NIGHTLY_CORPUS_PROOF.NOT_REQUIRED,
  });
}

/** The CLI takes a date only. Code under test cannot select a state or destination. */
export async function reportNightlyAdmission({directory, date, mode, ownerUid, credential, request,
  observations = NIGHTLY_OBSERVATIONS_DIRECTORY, observerUid, evidenceUid, custody}) {
  const admission = readNightlyAdmission(directory, date, ownerUid);
  if (mode === PENDING) {
    return deliverPendingAdmission({sha: admission.sha, date, credential, request});
  }
  if (mode !== TERMINAL) throw new DeliveryError(ISSUE.ARGUMENTS);
  const observation = nightlyPublicEvidence(admission, observations, observerUid);
  const url = evidenceUrl(observation, evidenceUid, custody);
  const desired = statusFor(date, verdict(observation), url);
  return deliverStatus(admission.sha, desired, credential, request);
}

function buildDeliveryRetryResult({
  date, sha, disposition, executionDisposition, stage, evidenceUploaded, receiptVerified,
  statusDelivered, assetUrl, statusResult, retryable, failureReason,
}) {
  return {
    schema: NIGHTLY_DELIVERY_RETRY_SCHEMA,
    date,
    sha,
    disposition,
    executionDisposition,
    stage,
    evidenceUploaded,
    receiptVerified,
    statusDelivered,
    assetUrl,
    statusResult,
    phasesReexecuted: 0,
    retryable,
    failureReason,
  };
}

function safeUploadFailureReason(error) {
  const raw = error && typeof error.message === 'string' && error.message.length > 0 ?
    error.message : EVIDENCE_UPLOAD_FAILED;
  return scrubDiagnosticExcerpt(raw, NIGHTLY_MAX_EXCERPT_CHARS) ?? EVIDENCE_UPLOAD_FAILED;
}

function evidenceStepOutcome(ok, assetUrl, failure) {
  return {ok, assetUrl, failure};
}

function recordUploadFailure({
  custody, date, sha, evidenceUid, executionDisposition, failureReason, retryable, recordedAt,
}) {
  recordNightlyDeliveryState({
    custody, date, sha, uid: evidenceUid,
    disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
    stage: NIGHTLY_DELIVERY_STAGE.EVIDENCE_UPLOAD,
    evidenceUploaded: false, receiptVerified: false, statusDelivered: false,
    assetUrl: null, failureReason, recordedAt,
  });
  const failure = buildDeliveryRetryResult({
    date, sha, disposition: NIGHTLY_DISPOSITION.DELIVERY_FAILURE, executionDisposition,
    stage: NIGHTLY_DELIVERY_STAGE.EVIDENCE_UPLOAD, evidenceUploaded: false,
    receiptVerified: false, statusDelivered: false, assetUrl: null,
    statusResult: null, retryable, failureReason,
  });
  return evidenceStepOutcome(false, null, failure);
}

function ensureEvidenceDelivered({
  date, sha, executionDisposition, admissionUid, observerUid, evidenceUid,
  directory, observations, custody, run, recordedAt,
}) {
  const custodyCheck = inspectNightlyEvidenceCustody({
    admission: readNightlyAdmission(directory, date, admissionUid),
    observations,
    custody,
    observerUid,
    evidenceUid,
  });
  if (custodyCheck.state === NIGHTLY_CUSTODY_STATE.VERIFIED) {
    return evidenceStepOutcome(true, custodyCheck.url, null);
  }
  if (custodyCheck.state === NIGHTLY_CUSTODY_STATE.INVALID) {
    return recordUploadFailure({
      custody, date, sha, evidenceUid, executionDisposition,
      failureReason: custodyCheck.reason ?? EVIDENCE_UPLOAD_FAILED,
      retryable: false, recordedAt,
    });
  }
  try {
    const assetUrl = publishNightlyEvidence({
      date, admissionUid, observerUid, evidenceUid, directory, observations, custody, run,
    });
    return evidenceStepOutcome(true, assetUrl, null);
  } catch (error) {
    return recordUploadFailure({
      custody, date, sha, evidenceUid, executionDisposition,
      failureReason: safeUploadFailureReason(error),
      retryable: true, recordedAt,
    });
  }
}

/**
 * Retry evidence upload and/or terminal GitHub commit-status delivery strictly
 * from the retained protected admission and observation without re-executing
 * any completed phase.
 */
export async function retryNightlyDelivery({
  date,
  directory = NIGHTLY_ADMISSIONS_DIRECTORY,
  observations = NIGHTLY_OBSERVATIONS_DIRECTORY,
  custody = NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
  admissionUid,
  observerUid,
  evidenceUid,
  run,
  credential,
  request,
  now = () => new Date(),
}) {
  const admission = readNightlyAdmission(directory, date, admissionUid);
  const observation = nightlyPublicEvidence(admission, observations, observerUid);
  const executionDisposition = classifyNightlyObservationExecution(observation);
  const recordedAt = now().toISOString();
  const evidenceStep = ensureEvidenceDelivered({
    date, sha: admission.sha, executionDisposition, admissionUid, observerUid, evidenceUid,
    directory, observations, custody, run, recordedAt,
  });
  if (!evidenceStep.ok) return evidenceStep.failure;
  const assetUrl = evidenceStep.assetUrl;
  try {
    const statusResult = await reportNightlyAdmission({
      directory, date, mode: TERMINAL, ownerUid: admissionUid, credential, request,
      observations, observerUid, evidenceUid, custody,
    });
    recordNightlyDeliveryState({
      custody, date, sha: admission.sha, uid: evidenceUid,
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERED,
      stage: NIGHTLY_DELIVERY_STAGE.COMPLETE,
      evidenceUploaded: true, receiptVerified: true, statusDelivered: true,
      assetUrl, failureReason: null, recordedAt,
    });
    return buildDeliveryRetryResult({
      date, sha: admission.sha, disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERED,
      executionDisposition, stage: NIGHTLY_DELIVERY_STAGE.COMPLETE,
      evidenceUploaded: true, receiptVerified: true, statusDelivered: true,
      assetUrl, statusResult, retryable: false, failureReason: null,
    });
  } catch (error) {
    const failureReason = error instanceof DeliveryError ? error.message : ISSUE.CONFIGURATION;
    recordNightlyDeliveryState({
      custody, date, sha: admission.sha, uid: evidenceUid,
      disposition: NIGHTLY_DELIVERY_DISPOSITION.DELIVERY_FAILURE,
      stage: NIGHTLY_DELIVERY_STAGE.STATUS_REPORT,
      evidenceUploaded: true, receiptVerified: true, statusDelivered: false,
      assetUrl, failureReason, recordedAt,
    });
    return buildDeliveryRetryResult({
      date, sha: admission.sha, disposition: NIGHTLY_DISPOSITION.DELIVERY_FAILURE,
      executionDisposition, stage: NIGHTLY_DELIVERY_STAGE.STATUS_REPORT,
      evidenceUploaded: true, receiptVerified: true, statusDelivered: false,
      assetUrl, statusResult: null, retryable: true, failureReason,
    });
  }
}

function statusRequest(credential, request) {
  const token = credential().replace(/\r?\n$/u, '');
  if (!BEARER_TOKEN.test(token)) throw new DeliveryError(ISSUE.CREDENTIAL);
  const headers = {...API_HEADERS, authorization: `Bearer ${token}`};
  return async (route, operation, body) => {
    const {method} = operation;
    let response;
    try {
      response = await request(`${API}/${route}`, {method, headers,
        redirect: REDIRECT_POLICY,
        signal: globalThis.AbortSignal.timeout(REQUEST_TIMEOUT_MS), body});
    } catch {
      throw new DeliveryError(`nightly status ${method} transport unavailable`);
    }
    if (response.status !== operation.status) {
      const status = Number.isInteger(response.status) ? response.status : UNKNOWN_STATUS;
      throw new DeliveryError(`nightly status ${method} returned HTTP ${status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new DeliveryError(`nightly status ${method} response unreadable`);
    }
  };
}

function validStatusPage(result, sha, seen) {
  return result?.sha === sha && Array.isArray(result.statuses) &&
    Number.isSafeInteger(result.total_count) && result.statuses.length <= PAGE_SIZE &&
    result.total_count >= seen + result.statuses.length &&
    result.statuses.every((status) => typeof status?.context === 'string');
}

// The combined status endpoint returns the latest status for each context.
// Consume every page before deciding that this context has never been set.
async function priorDelivery(github, sha, desired) {
  let seen = 0;
  for (let page = 1; ; page++) {
    const result = await github(`commits/${sha}/status?per_page=${PAGE_SIZE}&page=${page}`, READ);
    if (!validStatusPage(result, sha, seen)) throw new DeliveryError(ISSUE.PAGE);
    const existing = result.statuses.find((status) =>
      status.context.toLowerCase() === CONTEXT);
    if (existing) return existingDelivery(existing, desired, sha);
    seen += result.statuses.length;
    if (seen === result.total_count) return null;
    if (result.statuses.length !== PAGE_SIZE) {
      throw new DeliveryError(ISSUE.INCOMPLETE);
    }
  }
}

function existingDelivery(existing, desired, sha) {
  if (matches(existing, desired)) return DELIVERY.EXISTING;
  const previous = STATUS_DATE.exec(existing.description)?.[1];
  const next = STATUS_DATE.exec(desired.description)[1];
  if (!previous || !validPrevious(existing, previous, sha)) throw new DeliveryError(ISSUE.CONFLICT);
  if (previous < next) return null;
  if (previous === next) {
    if (desired.state === PENDING) return DELIVERY.SUPERSEDED;
    if (existing.state === PENDING) return null;
  }
  throw new DeliveryError(ISSUE.CONFLICT);
}

function validPrevious(existing, date, sha) {
  if (!Object.hasOwn(STATUS_TEXT, existing.state)) return false;
  const url = existing.state === PENDING ? null : nightlyAssetUrl({date, sha});
  return matches(existing, statusFor(date, existing.state, url));
}

export function deliverPendingAdmission({sha, date, credential, request}) {
  return deliverStatus(sha, statusFor(date, PENDING, null), credential, request);
}

async function deliverStatus(sha, desired, credential, request = fetch) {
  const github = statusRequest(credential, request);
  const prior = await priorDelivery(github, sha, desired);
  if (prior) return prior;
  const created = await github(`statuses/${sha}`, CREATE, JSON.stringify(desired));
  if (created?.context !== CONTEXT || created.url !== `${API}/statuses/${sha}` ||
      !matches(created, desired)) throw new DeliveryError(ISSUE.RECEIPT);
  return DELIVERY.CREATED;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== CLI_ARGUMENT_COUNT) throw new DeliveryError(ISSUE.ARGUMENTS);
    const instance = INSTANCE.exec(process.argv[2]);
    if (!instance) throw new DeliveryError(ISSUE.ARGUMENTS);
    const [, mode, date] = instance;
    const ownerUid = nightlyOwner(NIGHTLY_ACCOUNTS.admission);
    const result = await reportNightlyAdmission({
      directory: NIGHTLY_ADMISSIONS_DIRECTORY, date, mode, ownerUid,
      observerUid: nightlyOwner(NIGHTLY_ACCOUNTS.observer),
      evidenceUid: nightlyOwner(NIGHTLY_ACCOUNTS.evidence),
      credential: () => fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY,
        CREDENTIAL), UTF8)});
    process.stdout.write(`nightly/lab ${date}: ${result}\n`);
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.message : ISSUE.CONFIGURATION;
    process.stderr.write(`nightly status delivery incomplete: ${reason}\n`);
    process.exitCode = 1;
  }
}

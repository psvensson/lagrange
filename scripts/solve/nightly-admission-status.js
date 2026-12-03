/** Publish a dated admission or verified observation to its exact commit. */
import {NIGHTLY_ACCOUNTS, evidenceUrl, nightlyAssetUrl, nightlyOwner, nightlyPublicEvidence}
  from './nightly-evidence.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from '../nightly-lab-observation.js';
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

// Only errors defined here may supply text to the local service journal.
class DeliveryError extends Error {}

function matches(status, desired) {
  return status.state === desired.state && status.description === desired.description &&
    status.target_url === desired.target_url;
}

function statusFor(date, state, targetUrl) {
  return {context: CONTEXT, state, description: `${date} ${STATUS_TEXT[state]}`, target_url: targetUrl};
}

function verdict(observation) {
  const phases = Object.values(observation.phases);
  if (phases.some((phase) => phase.outcome === PHASE_FAILURE)) return PHASE_FAILURE;
  const issue = observation.corpus?.problem || Object.values(observation.phaseDetails)
    .some((detail) => detail?.problem);
  return !issue && phases.every((phase) => phase.outcome === PHASE_COMPLETE) ?
    SUCCESS : ERROR;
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

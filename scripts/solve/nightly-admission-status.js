/** Report a protected nightly source admission to its exact commit. */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
  NIGHTLY_ADMISSIONS_DIRECTORY, readNightlyAdmission, stockholmDate,
} from '../nightly-lab-admission.js';

const API = 'https://api.github.com/repos/psvensson/lagrange';
const CREDENTIAL = 'github-status-token';
const STATUS = Object.freeze({context: 'nightly/lab', state: 'pending',
  description: 'Source admitted; lab verification outstanding'});
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/-]+=*$/u;
const API_HEADERS = Object.freeze({'accept': 'application/vnd.github+json',
  'content-type': 'application/json', 'x-github-api-version': '2022-11-28'});
const READ = Object.freeze({method: 'GET', status: 200});
const CREATE = Object.freeze({method: 'POST', status: 201});
const REDIRECT_POLICY = 'error';
const UNKNOWN_STATUS = 'unknown';
const DELIVERY = Object.freeze({EXISTING: 'already delivered', CREATED: 'delivered'});
const ISSUE = Object.freeze({
  CONFLICT: 'nightly status already has a different observation',
  CREDENTIAL: 'invalid status credential', PAGE: 'invalid GitHub combined status response',
  INCOMPLETE: 'incomplete GitHub combined status response',
  RECEIPT: 'GitHub did not confirm the requested admission status',
  ARGUMENTS: 'one Stockholm admission date required',
  CONFIGURATION: 'trusted admission or service configuration unavailable',
});
const CLI_ARGUMENT_COUNT = 3;
const TODAY = 'today';
const ID_COMMAND = '/usr/bin/id';
const ADMISSION_UID_ARGUMENTS = Object.freeze(['-u', 'lagrange-admission']);
const UTF8 = 'utf8';

// Only errors defined here may supply text to the local service journal.
class DeliveryError extends Error {}

function matchesPending(status) {
  return status.state === STATUS.state && status.description === STATUS.description &&
    status.target_url === null;
}

/** Reads the canonical admission before opening a GitHub connection. */
export async function reportNightlyAdmission({directory, date, ownerUid, credential}) {
  const {sha} = readNightlyAdmission(directory, date, ownerUid);
  return deliverPendingAdmission({sha, credential});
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
    Number.isSafeInteger(result.total_count) && result.total_count >= seen &&
    result.statuses.every((status) => typeof status?.context === 'string');
}

// The combined status endpoint returns the latest status for each context.
// Consume every page before deciding that this context has never been set.
async function alreadyDelivered(github, sha) {
  let seen = 0;
  for (let page = 1; ; page++) {
    const result = await github(`commits/${sha}/status?per_page=${PAGE_SIZE}&page=${page}`, READ);
    if (!validStatusPage(result, sha, seen)) throw new DeliveryError(ISSUE.PAGE);
    const existing = result.statuses.find((status) =>
      status.context.toLowerCase() === STATUS.context);
    if (existing) {
      // An older date for this SHA must never replace a terminal or conflicting observation.
      if (!matchesPending(existing)) throw new DeliveryError(ISSUE.CONFLICT);
      return true;
    }
    seen += result.statuses.length;
    if (seen === result.total_count) return false;
    if (seen > result.total_count || result.statuses.length !== PAGE_SIZE) {
      throw new DeliveryError(ISSUE.INCOMPLETE);
    }
  }
}

/** Deliver the one public projection of an admitted commit. */
export async function deliverPendingAdmission({sha, credential, request = fetch}) {
  const github = statusRequest(credential, request);
  if (await alreadyDelivered(github, sha)) return DELIVERY.EXISTING;
  const created = await github(`statuses/${sha}`, CREATE, JSON.stringify(STATUS));
  if (created?.context !== STATUS.context || created.url !== `${API}/statuses/${sha}` ||
      !matchesPending(created)) throw new DeliveryError(ISSUE.RECEIPT);
  return DELIVERY.CREATED;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== CLI_ARGUMENT_COUNT) throw new DeliveryError(ISSUE.ARGUMENTS);
    const date = process.argv[2] === TODAY ? stockholmDate() : process.argv[2];
    const ownerUid = Number(execFileSync(ID_COMMAND, ADMISSION_UID_ARGUMENTS,
      {encoding: UTF8}).trim());
    const result = await reportNightlyAdmission({
      directory: NIGHTLY_ADMISSIONS_DIRECTORY, date, ownerUid,
      credential: () => fs.readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY,
        CREDENTIAL), UTF8)});
    process.stdout.write(`nightly/lab ${date}: ${result}\n`);
  } catch (error) {
    const reason = error instanceof DeliveryError ? error.message : ISSUE.CONFIGURATION;
    process.stderr.write(`nightly status delivery incomplete: ${reason}\n`);
    process.exitCode = 1;
  }
}

/** Publish only the installed observer's validated public projection. */
import {createHash, randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {ASSET_SEPARATOR, EVIDENCE_RELEASE_TAG, uploadAndVerify} from './evidence-store.js';
import {NIGHTLY_ADMISSIONS_DIRECTORY, assertNightlyDirectory, persistNightlyRecord,
  readNightlyAdmission, readNightlyFile} from '../nightly-lab-admission.js';
import {MALFORMED_NIGHTLY_PHASE, NIGHTLY_OBSERVATIONS_DIRECTORY, readNightlyObservation,
  readProtectedPhase} from '../nightly-lab-observation.js';
import {
  NIGHTLY_CUSTODY_STATE, NIGHTLY_DELIVERY_DISPOSITION, NIGHTLY_DELIVERY_STAGE,
  NIGHTLY_DELIVERY_STATE_SCHEMA, NIGHTLY_DELIVERY_STATE_SUFFIX,
  NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY, NIGHTLY_MAX_EXCERPT_CHARS,
} from './nightly-coverage-constants.js';
import {scrubDiagnosticExcerpt} from '../test-retry-policy.js';

const STORE = 'nightly-lab';
const REPO = 'psvensson/lagrange';
const RELEASE = `https://github.com/${REPO}/releases/download/${EVIDENCE_RELEASE_TAG}/`;
const CUSTODY = NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY;
const DIRECTORY = '/usr/local/lib/lagrange-nightly';
const GH = DIRECTORY + '/gh';
const CREDENTIAL = 'github-evidence-token';
const UTF8 = 'utf8';
const NEWLINE = '\n';
const JSON_SUFFIX = '.json';
const RECEIPT_LIMIT = 1024;
const SCRATCH = 'nightly-public-';
const ID = '/usr/bin/id';
const USER_ID_FLAG = '-u';
const GH_TIMEOUT_MS = 60_000;
const ARG_COUNT = 3;
const STORAGE_ERROR = 'verified nightly evidence does not match the protected observation';
const DIGEST = {algorithm: 'sha256', encoding: 'hex'};
const REPO_OPTION = '--repo';
const GH_OPTIONS = {cwd: '/', encoding: UTF8, timeout: GH_TIMEOUT_MS,
  stdio: ['ignore', 'pipe', 'pipe']};
const GH_ENV = {PATH: '/usr/bin:/bin', HOME: '/nonexistent', GH_CONFIG_DIR: '/nonexistent'};
const INCOMPLETE = 'Nightly evidence delivery incomplete. Protected observations retained.\n';
const RUNS = 'runs';
const CORPUS_REPORT = 'corpus-report.json';
const REPORT_LIMIT = 64 * 1024 * 1024;
const COST_RANK = 20;
const PHASES = Object.freeze(['corpus', 'static', 'models', 'physical']);
const DECISIVE = Object.freeze(['complete', 'failure']);
const INVALID_PHASE = Object.freeze({problem: 'invalid-phase-report'});
const MISSING_PHASE = Object.freeze({problem: 'missing-phase-report'});
const NEW_EXECUTION = 'validated-corpus-execution';
const ABSENT = 'ENOENT';
const EMPTY_REPORT = 'nightly corpus report is inconsistent with its frozen source';
const INVALID_REPORT = Object.freeze({problem: 'invalid-corpus-report'});
const MISSING_REPORT = Object.freeze({problem: 'missing-corpus-report'});
const NIGHTLY_ACCOUNTS = Object.freeze({admission: 'lagrange-admission', observer: 'lagrange-observer',
  evidence: 'lagrange-evidence'});
const DELIVERY_STATE_LIMIT = 4096;
const PENDING_DELIVERY_PREFIX = '.delivery-pending-';
const DELIVERY_FILE_MODE = 0o640;
const EXCLUSIVE_CREATE_FLAG = 'wx';
const DELIVERY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DELIVERY_SHA_PATTERN = /^[0-9a-f]{40}$/u;
const DELIVERY_DISPOSITIONS = new Set(Object.values(NIGHTLY_DELIVERY_DISPOSITION));
const DELIVERY_STAGES = new Set(Object.values(NIGHTLY_DELIVERY_STAGE));
const INVALID_DELIVERY_STATE_CODE = 'invalid-nightly-delivery-state';
const INVALID_DELIVERY_STATE_MESSAGE = 'invalid nightly delivery state record';
const MISSING_RECEIPT_REASON = 'evidence-receipt-missing';
const INVALID_RECEIPT_REASON = 'evidence-receipt-invalid';

export {NIGHTLY_ACCOUNTS};

export function nightlyOwner(role) {
  return Number(execFileSync(ID, [USER_ID_FLAG, role], {encoding: UTF8}).trim());
}

export function observedAdmission(admission, directory, ownerUid) {
  const {sha, date, admittedAt} = admission;
  const observed = readNightlyObservation({directory, date, sha, ownerUid});
  if (observed.observedAt < admittedAt) throw new Error(STORAGE_ERROR);
  return observed;
}

export function readNightlyCorpusReport({date}, directory, uid) {
  const run = path.join(directory, RUNS, date);
  return JSON.parse(readNightlyFile(run, CORPUS_REPORT, uid, REPORT_LIMIT));
}

function digest(value) {
  return createHash(DIGEST.algorithm).update(value).digest(DIGEST.encoding);
}

// Only opaque project file IDs, supervisor timings and counts leave custody.
// Test output, assertion text, machine names and checkout paths stay private.
function observedCost(run, planned, sha) {
  const [file] = run.planned;
  const [result] = run.results;
  const exact = run.planned.length === 1 && run.results.length === 1 && result?.file === file;
  const measured = Number.isSafeInteger(run.elapsedMs) && run.elapsedMs >= 0;
  if (!exact || !measured || !planned.has(file) || run.checkout?.head !== sha) {
    throw new Error(EMPTY_REPORT);
  }
  const attempts = result.attempts;
  if (!Array.isArray(attempts) || !attempts.length ||
      !attempts.every((a) => typeof a.ok === 'boolean') ||
      result.ok !== attempts.at(-1).ok) throw new Error(EMPTY_REPORT);
  return {fileSha256: digest(file), elapsedMs: run.elapsedMs, attempts: attempts.length,
    failedAttempts: attempts.filter((a) => !a.ok).length};
}

function corpusDetails(report, sha, complete) {
  if (report.candidate?.sha !== sha || !Array.isArray(report.planned) ||
      !Array.isArray(report.runs)) throw new Error(EMPTY_REPORT);
  const planned = new Set(report.planned);
  if (!planned.size || planned.size !== report.planned.length ||
      !report.planned.every((file) => typeof file === 'string')) throw new Error(EMPTY_REPORT);
  const costs = report.runs.map((run) => observedCost(run, planned, sha));
  const reported = new Set(costs.map((row) => row.fileSha256));
  if (reported.size !== costs.length) throw new Error(EMPTY_REPORT);
  const failures = costs.filter((cost) => cost.failedAttempts > 0);
  if (complete && (costs.length !== planned.size || failures.length)) throw new Error(EMPTY_REPORT);
  costs.sort((a, b) => b.elapsedMs - a.elapsedMs || a.fileSha256.localeCompare(b.fileSha256));
  return {reportSha256: digest(JSON.stringify(report)), plannedFiles: planned.size,
    observedFiles: costs.length, attempts: costs.reduce((total, cost) => total + cost.attempts, 0),
    slowest: costs.slice(0, COST_RANK), failures};
}

function phaseDetail(run, phase, observed, uid) {
  const verdict = observed.phases[phase];
  const decisive = DECISIVE.includes(verdict.outcome);
  try {
    const row = readProtectedPhase(run, phase, uid, observed.sha);
    if (!isDeepStrictEqual(row.verdict, verdict)) return INVALID_PHASE;
    const {elapsedMs, progress} = row;
    return progress ? {elapsedMs, progress} : {elapsedMs};
  } catch (error) {
    if (error.code === ABSENT) return decisive ? MISSING_PHASE : null;
    if (error.code === MALFORMED_NIGHTLY_PHASE) return INVALID_PHASE;
    throw error;
  }
}

export function nightlyPublicEvidence(admission, directory, uid) {
  const observed = observedAdmission(admission, directory, uid);
  let corpus = null;
  const complete = observed.phases.corpus.reason === NEW_EXECUTION;
  try {
    const report = readNightlyCorpusReport(admission, directory, uid);
    corpus = corpusDetails(report, admission.sha, complete);
  } catch (error) {
    if (error.code === ABSENT) {
      if (complete) corpus = MISSING_REPORT;
    } else if (error instanceof SyntaxError || error instanceof TypeError ||
        error.message === EMPTY_REPORT) {
      corpus = INVALID_REPORT;
    } else {
      throw error;
    }
  }
  const run = path.join(directory, RUNS, observed.date);
  const phaseDetails = Object.fromEntries(PHASES.map((phase) =>
    [phase, phaseDetail(run, phase, observed, uid)]));
  return {...observed, corpus, phaseDetails};
}

function publicName({date, sha}) {
  return `${date}-${sha}${JSON_SUFFIX}`;
}

export function nightlyAssetUrl(observation) {
  return RELEASE + STORE + ASSET_SEPARATOR + publicName(observation);
}

function publicBytes(observation) {
  return Buffer.from(JSON.stringify(observation) + NEWLINE);
}

// Only a digest and canonical URL independently derived from the exact public
// bytes can authorize a terminal status. The uploader owns the store receipt.
function assertReceipt(record, observation) {
  const {date, sha} = observation;
  const bytes = publicBytes(observation);
  const expected = digest(bytes);
  const asset = STORE + ASSET_SEPARATOR + publicName(observation);
  if (record?.date !== date || record.sha !== sha || record.sha256 !== expected ||
      record.bytes !== bytes.length || record.asset !== asset ||
      record.url !== nightlyAssetUrl(observation)) {
    throw new Error(STORAGE_ERROR);
  }
  return record.url;
}

export function evidenceUrl(observation, ownerUid, custody = CUSTODY) {
  const bytes = readNightlyFile(custody, observation.date + JSON_SUFFIX, ownerUid, RECEIPT_LIMIT);
  return assertReceipt(JSON.parse(bytes), observation);
}

function buildCustodyInspection(state, url, reason) {
  return {state, url, reason};
}

export function inspectNightlyEvidenceCustody({
  admission,
  observations = NIGHTLY_OBSERVATIONS_DIRECTORY,
  custody = CUSTODY,
  observerUid,
  evidenceUid,
}) {
  const observation = nightlyPublicEvidence(admission, observations, observerUid);
  try {
    const url = evidenceUrl(observation, evidenceUid, custody);
    return buildCustodyInspection(NIGHTLY_CUSTODY_STATE.VERIFIED, url, null);
  } catch (error) {
    if (error.code === ABSENT) {
      return buildCustodyInspection(NIGHTLY_CUSTODY_STATE.MISSING, null, MISSING_RECEIPT_REASON);
    }
    return buildCustodyInspection(NIGHTLY_CUSTODY_STATE.INVALID, null, INVALID_RECEIPT_REASON);
  }
}

function invalidDeliveryStateError() {
  return Object.assign(new Error(INVALID_DELIVERY_STATE_MESSAGE),
    {code: INVALID_DELIVERY_STATE_CODE});
}

function hasValidDeliveryBooleans(record) {
  return typeof record.evidenceUploaded === 'boolean' &&
    typeof record.receiptVerified === 'boolean' &&
    typeof record.statusDelivered === 'boolean';
}

function isDeliveredRecordComplete(record, hasAssetUrl) {
  return record.stage === NIGHTLY_DELIVERY_STAGE.COMPLETE && record.evidenceUploaded &&
    record.receiptVerified && record.statusDelivered && hasAssetUrl &&
    record.failureReason === null;
}

function hasConsistentDeliveryFields(record) {
  const hasAssetUrl = typeof record.assetUrl === 'string' && record.assetUrl.length > 0;
  if (record.receiptVerified && (!record.evidenceUploaded || !hasAssetUrl)) return false;
  if (record.statusDelivered &&
      (!record.receiptVerified || record.disposition !== NIGHTLY_DELIVERY_DISPOSITION.DELIVERED)) {
    return false;
  }
  if (record.disposition === NIGHTLY_DELIVERY_DISPOSITION.DELIVERED) {
    return isDeliveredRecordComplete(record, hasAssetUrl);
  }
  return true;
}

function hasValidDeliveryHeader(record, date, sha) {
  return Boolean(record) && typeof record === 'object' && !Array.isArray(record) &&
    record.schema === NIGHTLY_DELIVERY_STATE_SCHEMA &&
    DELIVERY_DATE_PATTERN.test(date) && DELIVERY_SHA_PATTERN.test(sha) &&
    record.date === date && record.sha === sha &&
    DELIVERY_DISPOSITIONS.has(record.disposition) && DELIVERY_STAGES.has(record.stage);
}

function validateDeliveryState(record, date, sha) {
  if (!hasValidDeliveryHeader(record, date, sha) || !hasValidDeliveryBooleans(record) ||
      !hasConsistentDeliveryFields(record)) {
    throw invalidDeliveryStateError();
  }
  const instant = new Date(record.recordedAt);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== record.recordedAt) {
    throw invalidDeliveryStateError();
  }
  return record;
}

function syncCustodyDirectory(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function recordNightlyDeliveryState({
  custody = CUSTODY,
  date,
  sha,
  uid = process.getuid(),
  disposition,
  stage,
  evidenceUploaded,
  receiptVerified,
  statusDelivered,
  assetUrl = null,
  failureReason = null,
  recordedAt,
}) {
  const safeReason = failureReason === null || failureReason === undefined ? null :
    scrubDiagnosticExcerpt(String(failureReason), NIGHTLY_MAX_EXCERPT_CHARS);
  const record = validateDeliveryState({
    schema: NIGHTLY_DELIVERY_STATE_SCHEMA,
    date,
    sha,
    disposition,
    stage,
    evidenceUploaded,
    receiptVerified,
    statusDelivered,
    assetUrl: typeof assetUrl === 'string' && assetUrl.length > 0 ? assetUrl : null,
    failureReason: safeReason,
    recordedAt,
  }, date, sha);
  assertNightlyDirectory(custody, uid);
  const staging = path.join(custody, PENDING_DELIVERY_PREFIX + randomUUID());
  const target = path.join(custody, date + NIGHTLY_DELIVERY_STATE_SUFFIX);
  const fd = fs.openSync(staging, EXCLUSIVE_CREATE_FLAG, DELIVERY_FILE_MODE);
  let moved = false;
  try {
    fs.writeFileSync(fd, JSON.stringify(record) + NEWLINE);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(staging, target);
    moved = true;
  } finally {
    if (!moved) fs.unlinkSync(staging);
  }
  syncCustodyDirectory(custody);
  return record;
}

export function readNightlyDeliveryState({custody = CUSTODY, date, sha, ownerUid}) {
  if (!DELIVERY_DATE_PATTERN.test(date) || !DELIVERY_SHA_PATTERN.test(sha)) {
    throw Object.assign(new Error(INVALID_DELIVERY_STATE_MESSAGE),
      {code: INVALID_DELIVERY_STATE_CODE});
  }
  const raw = readNightlyFile(custody, date + NIGHTLY_DELIVERY_STATE_SUFFIX, ownerUid,
    DELIVERY_STATE_LIMIT);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw Object.assign(new Error(INVALID_DELIVERY_STATE_MESSAGE),
        {code: INVALID_DELIVERY_STATE_CODE});
    }
    throw error;
  }
  return validateDeliveryState(parsed, date, sha);
}

function releaseCommand(args) {
  const credential = path.join(process.env.CREDENTIALS_DIRECTORY, CREDENTIAL);
  const GH_TOKEN = fs.readFileSync(credential, UTF8).trim();
  return execFileSync(GH, [...args, REPO_OPTION, REPO],
    {...GH_OPTIONS, env: {...GH_ENV, GH_TOKEN}});
}

export function publishNightlyEvidence({date, admissionUid, observerUid, evidenceUid,
  directory = NIGHTLY_ADMISSIONS_DIRECTORY, observations = NIGHTLY_OBSERVATIONS_DIRECTORY,
  custody = CUSTODY, run = releaseCommand}) {
  const admission = readNightlyAdmission(directory, date, admissionUid);
  const {sha} = admission;
  const observed = nightlyPublicEvidence(admission, observations, observerUid);
  assertNightlyDirectory(custody, evidenceUid);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH));
  try {
    const file = path.join(scratch, publicName(observed));
    fs.writeFileSync(file, publicBytes(observed));
    const upload = uploadAndVerify({file, questId: STORE, reuseVerified: true, run});
    const record = {date, sha, ...upload};
    assertReceipt(record, observed);
    persistNightlyRecord(custody, record, () => true);
    return evidenceUrl(observed, evidenceUid, custody);
  } finally {
    fs.rmSync(scratch, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== ARG_COUNT) throw new Error(STORAGE_ERROR);
    publishNightlyEvidence({date: process.argv[2],
      admissionUid: nightlyOwner(NIGHTLY_ACCOUNTS.admission),
      observerUid: nightlyOwner(NIGHTLY_ACCOUNTS.observer), evidenceUid: process.getuid()});
  } catch {
    // Child process diagnostics may contain credentials, private paths or service responses.
    process.stderr.write(INCOMPLETE);
    process.exitCode = 1;
  }
}

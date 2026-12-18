// Pure payload and cross-file validation for append-only research archive
// pushes under `data/tidb-comparison/gcp-research-*`.
//
// Zero external dependencies (Node built-ins only) so `.githooks/pre-push` and
// `.github/workflows/ci.yml` can classify and validate archives before
// installing toolchains or running unrelated product proof stages.

import {
  ARCHIVE_FILE_KIND,
  COMMIT_SHA_PATTERN,
} from './validate-research-archive-constants.js';

const arrayFilter = Function.call.bind(Array.prototype.filter);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const arrayMap = Function.call.bind(Array.prototype.map);
const arraySome = Function.call.bind(Array.prototype.some);
const stringSplit = Function.call.bind(String.prototype.split);
const stringTrim = Function.call.bind(String.prototype.trim);

const {isArray} = Array;
const {isInteger} = Number;
const {parse: parseJson} = JSON;

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const MANIFEST_SCHEMA = 'lagrange-comparative-campaign-manifest/v1';
const SUMMARY_SCHEMA = 'lagrange-comparative-campaign-summary/v1';
const RESEARCH_ADMISSION_NOT_ADMISSIBLE = 'not-admissible';
const CAMPAIGN_HEADER_TYPE = 'campaign-header';
const RUN_RECORD_TYPE = 'run';
const RUN_STATUS_COMPLETED = 'completed';
const FINAL_STATE_RECONCILED = 'reconciled';
const ALLOWED_STORAGE_STATUSES = Object.freeze([
  'collected',
  'partial',
  'unavailable',
  'failed',
]);

const PERMITTED_FILE_PATTERN =
  /^data\/tidb-comparison\/(gcp-research-[a-z0-9][a-z0-9._-]*?)-(manifest|research-session-summary|semantic-evidence|storage-breakdown|summary)\.json$|^data\/tidb-comparison\/(gcp-research-[a-z0-9][a-z0-9._-]*?)-(raw-observations)\.ndjson$/u;

const REDACTION_PATTERNS = Object.freeze([
  Object.freeze({code: 'private-key-pem', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u}),
  Object.freeze({code: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u}),
  Object.freeze({code: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/u}),
  Object.freeze({code: 'google-oauth-token', pattern: /\bya29\.[0-9A-Za-z._-]{20,}\b/u}),
  Object.freeze({code: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{16}\b/u}),
  Object.freeze({
    code: 'bearer-secret',
    pattern: /Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{12,}/iu,
  }),
]);

const ZERO = 0;
const ONE = 1;
const GROUP_JSON_PREFIX = 1;
const GROUP_JSON_KIND = 2;
const GROUP_NDJSON_PREFIX = 3;
const GROUP_NDJSON_KIND = 4;
const NEWLINE = '\n';
const EMPTY = '';
const COMMA_SEP = ', ';
const TYPE_STRING = 'string';
const TYPE_OBJECT = 'object';

const MSG = Object.freeze({
  REDACTION_PREFIX: ': redaction failure (',
  CLOSE_PAREN: ')',
  MANIFEST_OBJECT: ': manifest must be a JSON object',
  MANIFEST_SCHEMA_ERR: ': unexpected manifest schema (',
  MANIFEST_CAMPAIGN: ': missing manifest campaignId',
  MANIFEST_COMPARABLE: ': research manifest must declare comparable=false',
  MANIFEST_COMMIT: ': missing or invalid plan.product.declaredCommit',
  MANIFEST_RUNS: ': manifest must declare non-empty runs array',
  RUN_RECORD_TYPE: ': expected recordType=',
  RUN_CAMPAIGN_MISMATCH: ': run campaignId does not match campaign-header',
  RUN_MISSING_ID: ': missing runId',
  RUN_COMMIT: ': missing or invalid product.declaredCommit',
  RUN_MISSING_STATUS: ': missing observations.runStatus',
  RUN_FORGED_RECONCILED_A: ': non-completed run (',
  RUN_FORGED_RECONCILED_B: ') cannot claim reconciled finalState',
  RUN_ORACLE_A: ': oracleVerifiedCount (',
  RUN_ORACLE_B: ') exceeds requests (',
  RAW_EMPTY: ': raw observations NDJSON is empty',
  INVALID_JSON_PREFIX: ': invalid JSON (',
  RAW_HEADER_TYPE: ':1: first record must be campaign-header',
  RAW_HEADER_CAMPAIGN: ':1: missing header campaignId',
  RAW_HEADER_COMPARABLE: ':1: research raw observations must declare comparable=false',
  RAW_HEADER_DIGEST: ':1: missing or invalid header manifestDigest',
  SUMMARY_OBJECT: ': summary must be a JSON object',
  SUMMARY_SCHEMA_ERR: ': unexpected summary schema (',
  SUMMARY_CAMPAIGN: ': missing summary campaignId',
  SUMMARY_DIGEST: ': missing or invalid summary manifestDigest',
  SUMMARY_ADMISSION:
    `: research archive summary must remain segregated (admission.status=${RESEARCH_ADMISSION_NOT_ADMISSIBLE})`,
  SUMMARY_ATTEMPTED: ': summary must contain attempted array',
  SUMMARY_FORGED_EXIT: ': failed or incomplete attempted run cannot claim exitCode=0',
  OTHER_OBJECT_MID: ' payload must be a JSON object',
  SESSION_CAMPAIGN: ': research-session-summary missing campaignId',
  STORAGE_RUN_ID: ': storage-breakdown missing runId',
  STORAGE_STATUS: ': invalid storage-breakdown status (',
  STORAGE_NODES: ': storage-breakdown missing nodes array',
  CONFLICTING_CAMPAIGN: ': conflicting campaignIds across archive files (',
  DIGEST_MISMATCH: ': raw-observations manifestDigest does not match summary manifestDigest',
  SUMMARY_PROMOTES_A: ': summary promotes non-completed run ',
  SUMMARY_PROMOTES_B: ' (',
  SUMMARY_PROMOTES_C: ') to completed',
  RAW_UNKNOWN_RUN_A: ': raw observation runId ',
  RAW_UNKNOWN_RUN_B: ' is absent from manifest',
  COLON_SPACE: ': ',
  COLON: ':',
});

function isNonEmptyString(value) {
  return typeof value === TYPE_STRING && stringTrim(value) !== EMPTY;
}

function isPlainObject(value) {
  return value !== null && typeof value === TYPE_OBJECT && !isArray(value);
}

/**
 * Classify a repo-relative path under the permitted research archive schema.
 * @param {string} filePath
 * @return {{matched: boolean, prefix: string|null, kind: string|null}}
 */
export function classifyResearchPath(filePath) {
  const match = PERMITTED_FILE_PATTERN.exec(filePath);
  if (!match) {
    return {matched: false, prefix: null, kind: ARCHIVE_FILE_KIND.UNMATCHED};
  }
  return {
    matched: true,
    prefix: match[GROUP_JSON_PREFIX] || match[GROUP_NDJSON_PREFIX],
    kind: match[GROUP_JSON_KIND] || match[GROUP_NDJSON_KIND],
  };
}

/**
 * Scan archive text for accidental secret/credential leakage.
 * @param {string} text
 * @param {string} filePath
 * @param {string[]} violations
 */
export function scanRedaction(text, filePath, violations) {
  for (const {code, pattern} of REDACTION_PATTERNS) {
    if (pattern.test(text)) {
      violations.push(`${filePath}${MSG.REDACTION_PREFIX}${code}${MSG.CLOSE_PAREN}`);
    }
  }
}

function requireCommitSha(value, message, violations) {
  const text = typeof value === TYPE_STRING ? value : EMPTY;
  if (!COMMIT_SHA_PATTERN.test(text)) violations.push(message);
}

function requireDigest(value, message, violations) {
  const text = typeof value === TYPE_STRING ? value : EMPTY;
  if (!SHA256_DIGEST_PATTERN.test(text)) violations.push(message);
}

function validateManifestPayload(filePath, parsed, violations) {
  if (!isPlainObject(parsed)) {
    violations.push(`${filePath}${MSG.MANIFEST_OBJECT}`);
    return {valid: false, campaignId: null, runIds: []};
  }
  if (parsed.schema !== MANIFEST_SCHEMA) {
    violations.push(
      `${filePath}${MSG.MANIFEST_SCHEMA_ERR}${String(parsed.schema)}${MSG.CLOSE_PAREN}`,
    );
  }
  if (!isNonEmptyString(parsed.campaignId)) {
    violations.push(`${filePath}${MSG.MANIFEST_CAMPAIGN}`);
  }
  if (parsed.comparable !== false) {
    violations.push(`${filePath}${MSG.MANIFEST_COMPARABLE}`);
  }
  const product = isPlainObject(parsed.plan) && isPlainObject(parsed.plan.product) ?
    parsed.plan.product : null;
  requireCommitSha(product ? product.declaredCommit : EMPTY, `${filePath}${MSG.MANIFEST_COMMIT}`, violations);
  const runs = isArray(parsed.runs) ? parsed.runs : [];
  if (runs.length === ZERO) violations.push(`${filePath}${MSG.MANIFEST_RUNS}`);
  const runIds = arrayFilter(arrayMap(runs, (entry) => entry?.runId), Boolean);
  return {valid: true, campaignId: parsed.campaignId || null, runIds};
}

function checkRunOracleAndReconciliation(prefix, record, runStatus, violations) {
  const correctness = isPlainObject(record.correctness) ? record.correctness : {};
  const finalState = isPlainObject(correctness.finalState) ? correctness.finalState : {};
  const finalStatus = finalState.status ?? null;
  if (runStatus !== RUN_STATUS_COMPLETED && finalStatus === FINAL_STATE_RECONCILED) {
    violations.push(
      `${prefix}${MSG.RUN_FORGED_RECONCILED_A}${runStatus}${MSG.RUN_FORGED_RECONCILED_B}`,
    );
  }
  const observations = isPlainObject(record.observations) ? record.observations : {};
  const verification = isPlainObject(correctness.scenarioBVerification) ?
    correctness.scenarioBVerification : {};
  const requests = observations.requests;
  const oracleCount = verification.oracleVerifiedCount;
  if (isInteger(oracleCount) && isArray(requests) && oracleCount > requests.length) {
    violations.push(
      `${prefix}${MSG.RUN_ORACLE_A}${oracleCount}${MSG.RUN_ORACLE_B}${requests.length}${MSG.CLOSE_PAREN}`,
    );
  }
  return finalStatus;
}

function validateRawRunRecordChecks(prefix, record, headerCampaignId, violations) {
  if (record.campaignId !== headerCampaignId) {
    violations.push(`${prefix}${MSG.RUN_CAMPAIGN_MISMATCH}`);
  }
  if (!isNonEmptyString(record.runId)) {
    violations.push(`${prefix}${MSG.RUN_MISSING_ID}`);
  }
  const product = isPlainObject(record.product) ? record.product : {};
  requireCommitSha(product.declaredCommit, `${prefix}${MSG.RUN_COMMIT}`, violations);
  const observations = isPlainObject(record.observations) ? record.observations : {};
  const runStatus = observations.runStatus;
  if (!isNonEmptyString(runStatus)) {
    violations.push(`${prefix}${MSG.RUN_MISSING_STATUS}`);
  }
  const finalStatus = checkRunOracleAndReconciliation(prefix, record, runStatus, violations);
  return {runId: record.runId || null, runStatus: runStatus || null, finalStatus};
}

function validateRawRunRecord(filePath, lineNumber, record, headerCampaignId, violations) {
  const prefix = `${filePath}${MSG.COLON}${lineNumber}`;
  if (!isPlainObject(record) || record.recordType !== RUN_RECORD_TYPE) {
    violations.push(`${prefix}${MSG.RUN_RECORD_TYPE}${RUN_RECORD_TYPE}`);
    return {valid: false, run: null};
  }
  const run = validateRawRunRecordChecks(prefix, record, headerCampaignId, violations);
  return {valid: true, run};
}

function parseJsonLine(text, errorPrefix, violations) {
  try {
    return {ok: true, value: parseJson(text)};
  } catch (error) {
    violations.push(`${errorPrefix}${MSG.INVALID_JSON_PREFIX}${error.message}${MSG.CLOSE_PAREN}`);
    return {ok: false, value: null};
  }
}

function validateRawHeaderFields(filePath, header, violations) {
  if (!isNonEmptyString(header.campaignId)) {
    violations.push(`${filePath}${MSG.RAW_HEADER_CAMPAIGN}`);
  }
  if (header.comparable !== false) {
    violations.push(`${filePath}${MSG.RAW_HEADER_COMPARABLE}`);
  }
  if (!SHA256_DIGEST_PATTERN.test(String(header.manifestDigest || EMPTY))) {
    violations.push(`${filePath}${MSG.RAW_HEADER_DIGEST}`);
  }
}

function validateRawObservationsPayload(filePath, text, violations) {
  const lines = arrayFilter(stringSplit(text, NEWLINE), (line) => line.length > ZERO);
  if (lines.length === ZERO) {
    violations.push(`${filePath}${MSG.RAW_EMPTY}`);
    return {valid: false, campaignId: null, manifestDigest: null, runs: []};
  }
  const headerResult = parseJsonLine(lines[ZERO], `${filePath}${MSG.COLON}${ONE}`, violations);
  if (!headerResult.ok) {
    return {valid: false, campaignId: null, manifestDigest: null, runs: []};
  }
  const header = headerResult.value;
  if (!isPlainObject(header) || header.recordType !== CAMPAIGN_HEADER_TYPE) {
    violations.push(`${filePath}${MSG.RAW_HEADER_TYPE}`);
    return {valid: false, campaignId: null, manifestDigest: null, runs: []};
  }
  validateRawHeaderFields(filePath, header, violations);
  const runs = [];
  for (let index = ONE; index < lines.length; index += ONE) {
    const lineNum = index + ONE;
    const parsedLine = parseJsonLine(lines[index], `${filePath}${MSG.COLON}${lineNum}`, violations);
    if (!parsedLine.ok) continue;
    const checked = validateRawRunRecord(
      filePath, lineNum, parsedLine.value, header.campaignId, violations,
    );
    if (checked.valid) runs.push(checked.run);
  }
  return {
    valid: true,
    campaignId: header.campaignId || null,
    manifestDigest: header.manifestDigest || null,
    runs,
  };
}

function isAttemptFailed(entry) {
  return entry?.state !== RUN_STATUS_COMPLETED || entry?.failureCode != null;
}

function checkSummaryAttempts(filePath, parsed, violations) {
  if (!isArray(parsed.attempted)) {
    violations.push(`${filePath}${MSG.SUMMARY_ATTEMPTED}`);
    return [];
  }
  if (arraySome(parsed.attempted, isAttemptFailed) && parsed.exitCode === ZERO) {
    violations.push(`${filePath}${MSG.SUMMARY_FORGED_EXIT}`);
  }
  return parsed.attempted;
}

function validateSummaryPayload(filePath, parsed, violations) {
  if (!isPlainObject(parsed)) {
    violations.push(`${filePath}${MSG.SUMMARY_OBJECT}`);
    return {valid: false, campaignId: null, manifestDigest: null, attempted: [], exitCode: null};
  }
  if (parsed.schema !== SUMMARY_SCHEMA) {
    violations.push(
      `${filePath}${MSG.SUMMARY_SCHEMA_ERR}${String(parsed.schema)}${MSG.CLOSE_PAREN}`,
    );
  }
  if (!isNonEmptyString(parsed.campaignId)) {
    violations.push(`${filePath}${MSG.SUMMARY_CAMPAIGN}`);
  }
  requireDigest(parsed.manifestDigest, `${filePath}${MSG.SUMMARY_DIGEST}`, violations);
  const admissionStatus = isPlainObject(parsed.admission) ? parsed.admission.status : null;
  if (admissionStatus !== RESEARCH_ADMISSION_NOT_ADMISSIBLE) {
    violations.push(`${filePath}${MSG.SUMMARY_ADMISSION}`);
  }
  const attempted = checkSummaryAttempts(filePath, parsed, violations);
  return {
    valid: true,
    campaignId: parsed.campaignId || null,
    manifestDigest: parsed.manifestDigest || null,
    attempted,
    exitCode: parsed.exitCode,
  };
}

function validateOtherResearchJson(filePath, kind, parsed, violations) {
  if (!isPlainObject(parsed)) {
    violations.push(`${filePath}${MSG.COLON_SPACE}${kind}${MSG.OTHER_OBJECT_MID}`);
    return {campaignId: null, runId: null};
  }
  if (kind === ARCHIVE_FILE_KIND.RESEARCH_SESSION_SUMMARY) {
    if (!isNonEmptyString(parsed.campaignId)) {
      violations.push(`${filePath}${MSG.SESSION_CAMPAIGN}`);
    }
    return {campaignId: parsed.campaignId || null, runId: null};
  }
  if (kind === ARCHIVE_FILE_KIND.STORAGE_BREAKDOWN) {
    if (!isNonEmptyString(parsed.runId)) {
      violations.push(`${filePath}${MSG.STORAGE_RUN_ID}`);
    }
    if (!arrayIncludes(ALLOWED_STORAGE_STATUSES, parsed.status)) {
      violations.push(
        `${filePath}${MSG.STORAGE_STATUS}${String(parsed.status)}${MSG.CLOSE_PAREN}`,
      );
    }
    if (!isArray(parsed.nodes)) {
      violations.push(`${filePath}${MSG.STORAGE_NODES}`);
    }
    return {campaignId: null, runId: parsed.runId || null};
  }
  return {campaignId: null, runId: null};
}

/**
 * Validate a single archive file's UTF-8 text payload and populate its prefix
 * group record for cross-file verification.
 * @param {string} filePath
 * @param {string} kind
 * @param {string} text
 * @param {Object} group
 * @param {string[]} violations
 * @return {string|null}
 */
export function validateArchiveTextPayload(filePath, kind, text, group, violations) {
  if (kind === ARCHIVE_FILE_KIND.RAW_OBSERVATIONS) {
    group.raw = validateRawObservationsPayload(filePath, text, violations);
    return group.raw.campaignId;
  }
  const parsedResult = parseJsonLine(text, filePath, violations);
  if (!parsedResult.ok) return null;
  if (kind === ARCHIVE_FILE_KIND.MANIFEST) {
    group.manifest = validateManifestPayload(filePath, parsedResult.value, violations);
    return group.manifest.campaignId;
  }
  if (kind === ARCHIVE_FILE_KIND.SUMMARY) {
    group.summary = validateSummaryPayload(filePath, parsedResult.value, violations);
    return group.summary.campaignId;
  }
  const info = validateOtherResearchJson(filePath, kind, parsedResult.value, violations);
  if (kind === ARCHIVE_FILE_KIND.RESEARCH_SESSION_SUMMARY) {
    group.sessionSummary = info;
    return info.campaignId;
  }
  return null;
}

function crossCheckSummaryAgainstRaw(prefix, raw, summary, violations) {
  const rawByRunId = new Map(arrayMap(raw.runs, (run) => [run.runId, run]));
  for (const attempt of summary.attempted) {
    const observed = rawByRunId.get(attempt?.runId);
    const promoted = observed &&
      observed.runStatus !== RUN_STATUS_COMPLETED &&
      attempt.state === RUN_STATUS_COMPLETED;
    if (promoted) {
      violations.push(
        `${prefix}${MSG.SUMMARY_PROMOTES_A}${attempt.runId}${MSG.SUMMARY_PROMOTES_B}` +
        `${observed.runStatus}${MSG.SUMMARY_PROMOTES_C}`,
      );
    }
  }
}

function crossCheckRawAgainstManifest(prefix, manifest, raw, violations) {
  const allowedRunIds = new Set(manifest.runIds);
  for (const run of raw.runs) {
    if (run.runId && !allowedRunIds.has(run.runId)) {
      violations.push(`${prefix}${MSG.RAW_UNKNOWN_RUN_A}${run.runId}${MSG.RAW_UNKNOWN_RUN_B}`);
    }
  }
}

function collectGroupCampaignIds(group) {
  const candidates = [
    group.manifest ? group.manifest.campaignId : null,
    group.raw ? group.raw.campaignId : null,
    group.summary ? group.summary.campaignId : null,
    group.sessionSummary ? group.sessionSummary.campaignId : null,
  ];
  return new Set(arrayFilter(candidates, Boolean));
}

/**
 * Cross-check campaign IDs, manifest digests, failure preservation and run-ID
 * membership across all files sharing a research archive prefix.
 * @param {string} prefix
 * @param {Object} group
 * @param {string[]} violations
 */
export function crossCheckPrefixGroup(prefix, group, violations) {
  const campaignIds = collectGroupCampaignIds(group);
  if (campaignIds.size > ONE) {
    violations.push(
      `${prefix}${MSG.CONFLICTING_CAMPAIGN}${[...campaignIds].join(COMMA_SEP)}${MSG.CLOSE_PAREN}`,
    );
  }
  const rawDigest = group.raw ? group.raw.manifestDigest : null;
  const summaryDigest = group.summary ? group.summary.manifestDigest : null;
  if (rawDigest && summaryDigest && rawDigest !== summaryDigest) {
    violations.push(`${prefix}${MSG.DIGEST_MISMATCH}`);
  }
  if (group.raw && group.summary) {
    crossCheckSummaryAgainstRaw(prefix, group.raw, group.summary, violations);
  }
  if (group.manifest && group.raw) {
    crossCheckRawAgainstManifest(prefix, group.manifest, group.raw, violations);
  }
}

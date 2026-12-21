/**
 * Controller-host access inspection, service-account UID resolution, and
 * strict CLI argument parsing for nightly coverage status and catch-up.
 */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';

import {NIGHTLY_ADMISSIONS_DIRECTORY} from '../nightly-lab-admission.js';
import {NIGHTLY_OBSERVATIONS_DIRECTORY} from '../nightly-lab-observation.js';
import {
  NIGHTLY_CONTROLLER_REASON, NIGHTLY_CONTROLLER_STATE, NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY,
} from './nightly-coverage-constants.js';
import {NIGHTLY_ACCOUNTS} from './nightly-evidence.js';

export {NIGHTLY_CONTROLLER_STATE as CONTROLLER_STATE} from './nightly-coverage-constants.js';

const ID_BINARY = '/usr/bin/id';
const ID_USER_FLAG = '-u';
const ID_SPAWN_OPTIONS = Object.freeze({
  encoding: 'utf8', stdio: Object.freeze(['ignore', 'pipe', 'ignore']),
});
const NEWLINE = '\n';
const COMMA_SPACE = ', ';
const DASH_PREFIX = '-';
const DOUBLE_DASH = '--';
const EQUALS_SIGN = '=';
const HELP_LONG_FLAG = '--help';
const HELP_SHORT_FLAG = '-h';
const JSON_FLAG = '--json';
const DRY_RUN_FLAG = '--dry-run';
const NO_ENTRY_CODES = Object.freeze(new Set(['ENOENT', 'ENOTDIR']));
const UNREADABLE_CODES = Object.freeze(new Set(['EACCES', 'EPERM']));
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/u;
const NON_NEGATIVE_INT_PATTERN = /^(?:0|[1-9]\d*)$/u;
const NO_VALUE = null;
const NO_ERROR = null;
const NO_ACCESS = null;
const NO_UID = null;
const NO_UIDS = Object.freeze({admissionUid: NO_UID, observerUid: NO_UID, evidenceUid: NO_UID});
const ACCESS_TEXT = Object.freeze({
  PRESENT: 'controller admission directory is present and readable',
  NOT_DIR: 'controller admission path is not a directory',
  ABSENT: 'admission directory absent on this host: ',
  UNREADABLE: 'admission directory unreadable: ',
  ACCOUNT_MISSING: 'controller service account(s) unavailable on this host: ',
});
const CLI_TEXT = Object.freeze({
  ERROR: 'error: ',
  HINT: 'hint: ',
  UNKNOWN: 'unknown option ',
  POSITIONAL: 'unexpected positional argument ',
  SEPARATOR: 'unexpected argument separator "--"',
  MISSING_VALUE: 'missing value for ',
  BOOL_VALUE: 'boolean flag does not take a value: ',
  DUPLICATE: 'duplicate option ',
  INVALID_INT: 'invalid integer value for ',
  NON_EMPTY_HINT: ' (expected a non-empty value not starting with "-")',
});
const VALUE_KIND = Object.freeze({
  STRING: 'string',
  POSITIVE_INT: 'positive-int',
  NON_NEGATIVE_INT: 'non-negative-int',
});
const ADMISSION_DIR_OPTION_KEY = 'admissionDirectory';
const SERVICE_ACCOUNT_SPECS = Object.freeze([
  Object.freeze({key: 'admissionUid', account: NIGHTLY_ACCOUNTS.admission}),
  Object.freeze({key: 'observerUid', account: NIGHTLY_ACCOUNTS.observer}),
  Object.freeze({key: 'evidenceUid', account: NIGHTLY_ACCOUNTS.evidence}),
]);

const STATUS_CLI_SPEC = Object.freeze({
  usage:
    'usage: node scripts/solve/nightly-coverage-status.js [--lookback <1..90>] ' +
    '[--since <YYYY-MM-DD>] [--admissions <dir>] [--observations <dir>] [--custody <dir>] ' +
    '[--repo <dir>] [--head <sha>] [--admission-uid <uid>] [--observer-uid <uid>] ' +
    '[--evidence-uid <uid>] [--json] [--help]',
  positionalHint: 'Pass named flags only; see --help for supported options.',
  dryRunHint: NO_VALUE,
  valueFlags: Object.freeze({
    '--since': Object.freeze({key: 'sinceDate', kind: VALUE_KIND.STRING}),
    '--lookback': Object.freeze({key: 'lookbackNights', kind: VALUE_KIND.POSITIVE_INT}),
    '--admissions': Object.freeze({key: ADMISSION_DIR_OPTION_KEY, kind: VALUE_KIND.STRING}),
    '--observations': Object.freeze({key: 'observationsDirectory', kind: VALUE_KIND.STRING}),
    '--custody': Object.freeze({key: 'custodyDirectory', kind: VALUE_KIND.STRING}),
    '--repo': Object.freeze({key: 'repoRoot', kind: VALUE_KIND.STRING}),
    '--head': Object.freeze({key: 'headSha', kind: VALUE_KIND.STRING}),
    '--admission-uid': Object.freeze({key: 'admissionUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
    '--observer-uid': Object.freeze({key: 'observerUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
    '--evidence-uid': Object.freeze({key: 'evidenceUid', kind: VALUE_KIND.NON_NEGATIVE_INT}),
  }),
});

const CATCHUP_CLI_SPEC = Object.freeze({
  usage:
    'usage: node scripts/lab/nightly-catchup.js [--admissions <dir>] [--observations <dir>] ' +
    '[--locks <dir>] [--approval <file>] [--date <YYYY-MM-DD>] [--json] [--help]',
  positionalHint: 'Pass named flags only; see --help for supported options.',
  dryRunHint:
    'nightly-catchup.js does not support --dry-run; use the read-only status reader instead: ' +
    'node scripts/solve/nightly-coverage-status.js --lookback 7',
  valueFlags: Object.freeze({
    '--admissions': Object.freeze({key: 'directory', kind: VALUE_KIND.STRING}),
    '--observations': Object.freeze({key: 'observationsDirectory', kind: VALUE_KIND.STRING}),
    '--locks': Object.freeze({key: 'lockDirectory', kind: VALUE_KIND.STRING}),
    '--approval': Object.freeze({key: 'approval', kind: VALUE_KIND.STRING}),
    '--date': Object.freeze({key: 'targetDate', kind: VALUE_KIND.STRING}),
  }),
});

const STATUS_HELP_LINES = Object.freeze([
  STATUS_CLI_SPEC.usage,
  '',
  'Read-only nightly coverage status reader across expected Europe/Stockholm nights.',
  'Distinguishes uncommissioned workstations from commissioned controllers with missed nights.',
  '',
  'Options:',
  '  --lookback <N>         Stockholm nights to inspect (1..90, default: 7)',
  '  --since <YYYY-MM-DD>   Start Stockholm date (overrides --lookback)',
  '  --admissions <dir>     Override controller admissions directory',
  '  --observations <dir>   Override controller observations directory',
  '  --custody <dir>        Override evidence custody directory',
  '  --repo <dir>           Git repository root for local proof refs and diff inspection',
  '  --head <sha>           Override target HEAD commit SHA',
  '  --admission-uid <uid>  Override expected owner UID for admission records',
  '  --observer-uid <uid>   Override expected owner UID for observation records',
  '  --evidence-uid <uid>   Override expected owner UID for custody/delivery records',
  '  --json                 Emit machine-readable JSON report',
  '  -h, --help             Show this help and exit 0 without touching disk or git',
]);

const CATCHUP_HELP_LINES = Object.freeze([
  CATCHUP_CLI_SPEC.usage,
  '',
  'Bounded controller catch-up admission entrypoint for the 00:00-06:00 Stockholm window.',
  'Read-only inspection: node scripts/solve/nightly-coverage-status.js --lookback 7',
  '',
  'Options:',
  '  --admissions <dir>     Override controller admissions directory',
  '  --observations <dir>   Override controller observations directory',
  '  --locks <dir>          Override catch-up lock directory',
  '  --approval <file>      Override reviewed-main-sha approval file',
  '  --date <YYYY-MM-DD>    Target Stockholm date (must equal today inside window)',
  '  --json                 Emit machine-readable JSON result',
  '  -h, --help             Show this help and exit 0 without touching disk or locks',
]);

function isValidUid(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function defaultLookupServiceAccountUid(accountName) {
  const result = spawnSync(ID_BINARY, [ID_USER_FLAG, accountName], ID_SPAWN_OPTIONS);
  if (result.status !== 0 || typeof result.stdout !== 'string') return NO_UID;
  const trimmed = result.stdout.trim();
  const parsed = NON_NEGATIVE_INT_PATTERN.test(trimmed) ? Number(trimmed) : NaN;
  return isValidUid(parsed) ? parsed : NO_UID;
}

function classifyDirectoryError(error, admissionDirectory) {
  const code = error?.code ?? '';
  if (NO_ENTRY_CODES.has(code)) {
    return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNCOMMISSIONED_HOST,
      reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_ABSENT,
      detail: `${ACCESS_TEXT.ABSENT}${admissionDirectory}`};
  }
  const suffix = UNREADABLE_CODES.has(code) ? `${admissionDirectory} (${code})` :
    `${admissionDirectory} (${error?.message ?? code})`;
  return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNREADABLE,
    reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_UNREADABLE,
    detail: `${ACCESS_TEXT.UNREADABLE}${suffix}`};
}

function probeAdmissionDirectory(admissionDirectory, statFn, accessFn) {
  let stat;
  try {
    stat = statFn(admissionDirectory);
  } catch (error) {
    return classifyDirectoryError(error, admissionDirectory);
  }
  if (!stat?.isDirectory?.()) {
    return {ok: false, state: NIGHTLY_CONTROLLER_STATE.UNREADABLE,
      reason: NIGHTLY_CONTROLLER_REASON.DIRECTORY_UNREADABLE,
      detail: `${ACCESS_TEXT.NOT_DIR}: ${admissionDirectory}`};
  }
  try {
    accessFn(admissionDirectory, fs.constants.R_OK | fs.constants.X_OK);
  } catch (error) {
    return classifyDirectoryError(error, admissionDirectory);
  }
  return {ok: true};
}

function resolveControllerUids({
  admissionUid, observerUid, evidenceUid, usingDefaultPaths, lookupUid,
}) {
  const explicit = {admissionUid, observerUid, evidenceUid};
  if (!usingDefaultPaths) {
    const uid = process.getuid();
    return {ok: true, resolvedUids: {
      admissionUid: isValidUid(admissionUid) ? admissionUid : uid,
      observerUid: isValidUid(observerUid) ? observerUid : uid,
      evidenceUid: isValidUid(evidenceUid) ? evidenceUid : uid,
    }};
  }
  const resolved = {};
  const missing = [];
  for (const spec of SERVICE_ACCOUNT_SPECS) {
    const provided = explicit[spec.key];
    const resolvedUid = isValidUid(provided) ? provided : lookupUid(spec.account);
    if (isValidUid(resolvedUid)) resolved[spec.key] = resolvedUid;
    else missing.push(spec.account);
  }
  if (missing.length > 0) {
    return {ok: false, detail: `${ACCESS_TEXT.ACCOUNT_MISSING}${missing.join(COMMA_SPACE)}`};
  }
  return {ok: true, resolvedUids: resolved};
}

function buildAccessRecord(base, state, reason, detail, resolvedUids) {
  return {state, reason, detail, ...base, resolvedUids};
}

export function inspectNightlyControllerAccess(options = {}) {
  const admissionDirectory = options.admissionDirectory ?? NIGHTLY_ADMISSIONS_DIRECTORY;
  const observationsDirectory = options.observationsDirectory ??
    options.observationDirectory ?? NIGHTLY_OBSERVATIONS_DIRECTORY;
  const custodyDirectory = options.custodyDirectory ?? NIGHTLY_EVIDENCE_CUSTODY_DIRECTORY;
  const usingDefaultPaths = typeof options.usingDefaultPaths === 'boolean' ?
    options.usingDefaultPaths : admissionDirectory === NIGHTLY_ADMISSIONS_DIRECTORY;
  const base = {admissionDirectory, observationsDirectory, custodyDirectory, usingDefaultPaths};
  const probe = probeAdmissionDirectory(
    admissionDirectory, options.statFn ?? fs.lstatSync, options.accessFn ?? fs.accessSync,
  );
  if (!probe.ok) {
    return buildAccessRecord(base, probe.state, probe.reason, probe.detail, {...NO_UIDS});
  }
  const uidResolution = resolveControllerUids({
    admissionUid: options.admissionUid, observerUid: options.observerUid,
    evidenceUid: options.evidenceUid, usingDefaultPaths,
    lookupUid: options.lookupUid ?? defaultLookupServiceAccountUid,
  });
  if (!uidResolution.ok) {
    return buildAccessRecord(base, NIGHTLY_CONTROLLER_STATE.UNREADABLE,
      NIGHTLY_CONTROLLER_REASON.ACCOUNT_UNAVAILABLE, uidResolution.detail, {...NO_UIDS});
  }
  return buildAccessRecord(base, NIGHTLY_CONTROLLER_STATE.COMMISSIONED,
    NIGHTLY_CONTROLLER_REASON.DIRECTORY_PRESENT, ACCESS_TEXT.PRESENT, uidResolution.resolvedUids);
}

export function applyControllerAccessOptions(options, merged, skipWhenAdmissionProvided = false) {
  const controllerAccess = options.controllerAccess ?? (
    skipWhenAdmissionProvided && merged.admission ? NO_ACCESS : inspectNightlyControllerAccess({
      admissionDirectory: merged.admissionDirectory,
      observationsDirectory: merged.observationsDirectory,
      custodyDirectory: merged.custodyDirectory,
      admissionUid: options.admissionUid, observerUid: options.observerUid,
      evidenceUid: options.evidenceUid, usingDefaultPaths: options.usingDefaultPaths,
      statFn: options.statFn, accessFn: options.accessFn, lookupUid: options.lookupUid,
    }));
  const uid = process.getuid();
  const uids = controllerAccess?.state === NIGHTLY_CONTROLLER_STATE.COMMISSIONED ?
    controllerAccess.resolvedUids : {admissionUid: uid, observerUid: uid, evidenceUid: uid};
  return {
    ...merged,
    admissionUid: options.admissionUid ?? uids.admissionUid,
    observerUid: options.observerUid ?? uids.observerUid,
    evidenceUid: options.evidenceUid ?? uids.evidenceUid,
    controllerAccess,
  };
}

function failCli(lines) {
  return {ok: false, error: lines.join(NEWLINE)};
}

function splitOption(token) {
  const equalsIndex = token.indexOf(EQUALS_SIGN);
  return equalsIndex === -1 ? {rawFlag: token, hasEquals: false, inlineValue: NO_VALUE} :
    {rawFlag: token.slice(0, equalsIndex), hasEquals: true,
      inlineValue: token.slice(equalsIndex + 1)};
}

function coerceOptionValue(rawFlag, candidate, kind, usage) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0 ||
      candidate.startsWith(DASH_PREFIX)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.MISSING_VALUE}${rawFlag}${CLI_TEXT.NON_EMPTY_HINT}`,
      usage]);
  }
  if (kind === VALUE_KIND.STRING) return {ok: true, value: candidate};
  const pattern = kind === VALUE_KIND.POSITIVE_INT ?
    POSITIVE_INT_PATTERN : NON_NEGATIVE_INT_PATTERN;
  const numeric = pattern.test(candidate) ? Number(candidate) : NaN;
  if (!Number.isSafeInteger(numeric)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.INVALID_INT}${rawFlag}: ` +
      `${JSON.stringify(candidate)}`, usage]);
  }
  return {ok: true, value: numeric};
}

function parseBoolOption(canonicalFlag, rawFlag, hasEquals, token, state) {
  if (hasEquals) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.BOOL_VALUE}${JSON.stringify(token)}`,
      state.spec.usage]);
  }
  if (state.seen.has(canonicalFlag)) {
    return failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.DUPLICATE}${rawFlag}`, state.spec.usage]);
  }
  state.seen.add(canonicalFlag);
  if (canonicalFlag === HELP_LONG_FLAG) state.help = true;
  else state.json = true;
  return NO_ERROR;
}

function parseValueOption(rawFlag, hasEquals, inlineValue, argv, index, state) {
  if (state.seen.has(rawFlag)) {
    return {error: failCli([`${CLI_TEXT.ERROR}${CLI_TEXT.DUPLICATE}${rawFlag}`, state.spec.usage]),
      nextIndex: index};
  }
  const rawValue = hasEquals ? inlineValue :
    (index + 1 < argv.length ? argv[index + 1] : NO_VALUE);
  const flagSpec = state.spec.valueFlags[rawFlag];
  const checked = coerceOptionValue(rawFlag, rawValue, flagSpec.kind, state.spec.usage);
  if (!checked.ok) return {error: checked, nextIndex: index};
  state.seen.add(rawFlag);
  state.options[flagSpec.key] = checked.value;
  return {error: NO_ERROR, nextIndex: hasEquals ? index : index + 1};
}

function formatUnknownOption(rawFlag, spec) {
  const lines = [`${CLI_TEXT.ERROR}${CLI_TEXT.UNKNOWN}${JSON.stringify(rawFlag)}`];
  if (rawFlag === DRY_RUN_FLAG && spec.dryRunHint) lines.push(`${CLI_TEXT.HINT}${spec.dryRunHint}`);
  lines.push(spec.usage);
  return failCli(lines);
}

function parseOptionStep(token, argv, index, state) {
  const {rawFlag, hasEquals, inlineValue} = splitOption(token);
  if (rawFlag === HELP_LONG_FLAG || rawFlag === HELP_SHORT_FLAG) {
    return {error: parseBoolOption(HELP_LONG_FLAG, rawFlag, hasEquals, token, state),
      nextIndex: index};
  }
  if (rawFlag === JSON_FLAG) {
    return {error: parseBoolOption(JSON_FLAG, rawFlag, hasEquals, token, state), nextIndex: index};
  }
  if (Object.hasOwn(state.spec.valueFlags, rawFlag)) {
    return parseValueOption(rawFlag, hasEquals, inlineValue, argv, index, state);
  }
  return {error: formatUnknownOption(rawFlag, state.spec), nextIndex: index};
}

function parseStrictNightlyArgs(argv, spec) {
  const state = {seen: new Set(), help: false, json: false, options: {}, spec};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const isPositional = typeof token !== 'string' || token.length === 0 ||
      token === DASH_PREFIX || token === DOUBLE_DASH || !token.startsWith(DASH_PREFIX);
    if (isPositional) {
      const display = token === DOUBLE_DASH && index + 1 < argv.length ? argv[index + 1] : token;
      const detail = display === DOUBLE_DASH ? `${CLI_TEXT.ERROR}${CLI_TEXT.SEPARATOR}` :
        `${CLI_TEXT.ERROR}${CLI_TEXT.POSITIONAL}${JSON.stringify(display)}`;
      return failCli([detail, `${CLI_TEXT.HINT}${spec.positionalHint}`, spec.usage]);
    }
    const step = parseOptionStep(token, argv, index, state);
    if (step.error) return step.error;
    index = step.nextIndex;
  }
  return {ok: true, help: state.help, json: state.json, options: state.options};
}

export function parseNightlyCoverageStatusArgs(argv = []) {
  const parsed = parseStrictNightlyArgs(argv, STATUS_CLI_SPEC);
  if (!parsed.ok) return parsed;
  return {...parsed, usingDefaultPaths: !Object.hasOwn(parsed.options, ADMISSION_DIR_OPTION_KEY)};
}

export function formatNightlyCoverageStatusHelp() {
  return STATUS_HELP_LINES.join(NEWLINE) + NEWLINE;
}

export function parseNightlyCatchUpArgs(argv = []) {
  return parseStrictNightlyArgs(argv, CATCHUP_CLI_SPEC);
}

export function formatNightlyCatchUpHelp() {
  return CATCHUP_HELP_LINES.join(NEWLINE) + NEWLINE;
}
